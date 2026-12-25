// magpie 插件入口：只做装配，协议实现在 src/。
//
// 上游是 TeleAgent 桌面端（星辰超级智能体 / 中国电信天翼 AI）的私有后端：
//   · 用户身份走 X-Token；推理还要 superagent-auth-v1 签名
//   · 模型目录有公开端点，积分是带到期时间的包，签到是活动 + jump_url
//   · 有 /cowork/auth/token-refresh：refresh() 自动续期，优先采纳桌面端已续期的 token

import {
  API,
  CLIENT_UA,
  ICON,
  LOGIN_URL,
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_TTL_MS,
  fallbackModels,
  publicModelIdOf,
} from "./src/provider.mjs"
import { ApiError, CODES, errorResponse } from "./src/errors.mjs"
import {
  accountKey,
  deviceIdentity,
  identityOfAuth,
  importLocalToken,
  readDesktopDeviceMeta,
  jwtPayload,
  tokenExpiresAt,
} from "./src/auth.mjs"
import { fetchUserInfo, refreshAccessToken } from "./src/client.mjs"
import {
  claimActivity,
  dailyActivity,
  fetchPackages,
  fetchPoints,
  fetchWelfare,
  formatPoints,
  isClaimable,
  soonestExpiringPackage,
} from "./src/benefits.mjs"
import { accountPlanKeys, fetchCatalog, isUnavailableModel } from "./src/catalog.mjs"
import { createCooldownGate, createRateLimiter, holdConcurrencyUntilDone } from "./src/cooldown.mjs"
import { chatSignal, errorToResponse, modelsResponse, relayChat, sanitizeChatBody, busyRetryConfig } from "./src/relay.mjs"
import { chromiumLogin, findBrowser } from "./src/browser.mjs"
import { installedAppVersion, resolveGatewayKey } from "./src/installation.mjs"

const USAGE_TTL = 60_000
const CATALOG_TTL = 10 * 60_000
const LOCAL_PROBE_TTL = 5 * 60_000

/** 手机号打码（服务端没给昵称时用） */
function maskPhone(phone) {
  const text = String(phone ?? "").trim()
  if (!text || text.replace(/\D/gu, "").length < 7) return ""
  return `${text.slice(0, 3)}****${text.slice(-4)}`
}

let localProbe = { at: 0, token: "" }

const EMPTY_UNAVAILABLE = new Set()

/** 静态兜底表也要剔除账号目录里显式禁用/不可用的模型 */
function filterUnavailableModels(table, unavailable) {
  if (!unavailable || unavailable.size === 0) return table
  const out = {}
  for (const [key, entry] of Object.entries(table)) {
    if (isUnavailableModel(key, unavailable)) continue
    if (entry?.id && isUnavailableModel(entry.id, unavailable)) continue
    if (entry?.api?.id && isUnavailableModel(entry.api.id, unavailable)) continue
    out[key] = entry
  }
  return out
}

/** 目录过滤与缓存都按账号区分：账号标识 + 套餐（plan / planCode / plan_code 等） */
function catalogCacheKey(auth) {
  const plan = accountPlanKeys(auth).sort().join(",")
  return `${auth?.uid ?? auth?.accountId ?? auth?.access ?? ""}|${plan}`
}

function desktopToken() {
  const now = Date.now()
  if (localProbe.at && now - localProbe.at < LOCAL_PROBE_TTL) return localProbe.token
  let token = ""
  try { token = importLocalToken() } catch {}
  localProbe = { at: now, token }
  return token
}

/** token → magpie 登录态（会先打一次 user_info 验证）；来源只有浏览器 CDP / 本机桌面端 */
async function completeLogin(raw, fetchImpl, { desktopMeta } = {}) {
  const token = String(raw ?? "").trim()
  if (!token) throw new Error("登录凭据为空")

  const identity = desktopMeta && desktopMeta.deviceId && desktopMeta.installId
    ? { deviceId: String(desktopMeta.deviceId), installId: String(desktopMeta.installId) }
    : deviceIdentity(accountKey(token))
  // 账号中心与卡片一致：并发上限来自 userCenter.max_concurrent_tasks
  const [profile, points] = await Promise.all([
    fetchUserInfo(token, identity, { fetchImpl }),
    fetchPoints({ token, identity, fetchImpl }).catch(() => undefined),
  ])
  const name = profile.accountName || maskPhone(profile.phone)
  const claims = jwtPayload(token)
  const ttlMs = claims?.iat && claims?.exp && claims.exp > claims.iat
    ? (claims.exp - claims.iat) * 1000
    : undefined

  return {
    type: "success",
    access: token,
    // magpie 需要 refresh 字段才落盘；空串 = 没有 refresh_token
    refresh: "",
    expires: tokenExpiresAt(token) ?? 0,
    accountId: name,
    uid: profile.accountId || accountKey(token),
    metadata: {
      ...(name ? { email: name } : {}),
      accountId: profile.accountId,
      deviceId: identity.deviceId,
      installId: identity.installId,
      ...(points?.maxConcurrentTasks ? { maxConcurrentTasks: points.maxConcurrentTasks } : {}),
      ...(points?.plan ? { plan: points.plan } : {}),
      ...(points?.planCode ? { planCode: points.planCode } : {}),
      ...(ttlMs ? { ttlMs } : {}),
    },
  }
}

export const TeleAgentPlugin = async (_ctx = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : fetch
  const appVersion = installedAppVersion()
  const gatewayApiKey = resolveGatewayKey({ explicit: options?.apiKey }).key
  // 插件选项：thinking 档位（网关实测只认 low / high / max）
  const defaultEffort = ["low", "high", "max"].includes(String(options?.reasoningEffort ?? ""))
    ? String(options.reasoningEffort)
    : ""
  const rateLimitOptions = options?.rateLimit && typeof options.rateLimit === "object" ? options.rateLimit : undefined
  const busyRetry = busyRetryConfig(options?.busyRetry)
  const phase2 = {
    enabled: options?.phase2 !== false,
    cache: new Map(),
    workspacePath: String(options?.workspacePath ?? ""),
  }

  const usageCache = new Map()
  const catalogCache = new Map()
  const unavailableByAccount = new Map()
  const cooldown = createCooldownGate()
  const rateLimiter = createRateLimiter(rateLimitOptions)
  const checkinInFlight = new Map()
  // 账号的并发上限：默认 3，取到账号值就更新（Magpie 通过 getter 读）
  let maxConcurrency = DEFAULT_MAX_CONCURRENCY
  const syncConcurrency = (auth) => {
    const n = Number(auth?.metadata?.maxConcurrentTasks)
    if (Number.isInteger(n) && n > 0) maxConcurrency = Math.min(n, 1000)
  }

  // 续期提前量按 token 实际寿命算（不是固定值）：一半寿命，最少 1 分钟、最多 24 小时
  let lastTtlMs = DEFAULT_TTL_MS
  const refreshLeadMs = () => Math.min(Math.max(Math.floor(lastTtlMs / 2), 60_000), 24 * 3600_000)
  const syncTtl = (auth) => {
    const fromMeta = Number(auth?.metadata?.ttlMs)
    if (Number.isFinite(fromMeta) && fromMeta > 0) { lastTtlMs = fromMeta; return }
    const p = jwtPayload(auth?.access)
    if (p?.iat && p?.exp && p.exp > p.iat) lastTtlMs = (p.exp - p.iat) * 1000
  }

  const unavailableFor = (auth) => {
    const cachedEntry = catalogCache.get(catalogCacheKey(auth))
    if (cachedEntry?.unavailable) return cachedEntry.unavailable
    if (auth?.access) {
      const fromAccount = unavailableByAccount.get(accountKey(auth.access))
      if (fromAccount) return fromAccount
    }
    return EMPTY_UNAVAILABLE
  }

  return {
    // ═══ ① provider ═══════════════════════════════════════════════════
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: API,
        models: fallbackModels(), // 未登录也要有内容，否则显示 0 models
        searches: false,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      get maxConcurrency() {
        return maxConcurrency
      },
      // 续期提前量 = min(TOKEN 寿命 / 2, 24h)，最少 1 分钟；随登录/续期返回的 TTL 更新
      get refreshLead() {
        return refreshLeadMs()
      },

      // ═══ ② 登录 ═════════════════════════════════════════════════════
      methods: [
        {
          type: "oauth",
          label: "浏览器登录（天翼账号）",
          async authorize() {
            const browser = findBrowser()
            if (!browser) {
              throw new Error(
                "没有找到 Chromium 内核浏览器（Chrome / Edge / Brave）。装一个，"
                + "或用 MAGPIE_TELEAGENT_BROWSER 指向它的 exe；"
                + "也可以改用「从本机 TeleAgent 客户端导入」。",
              )
            }
            const controller = new AbortController()
            const login = chromiumLogin({
              browser,
              url: LOGIN_URL,
              timeoutMs: 5 * 60_000,
              signal: controller.signal,
            })
            login.catch(() => {}) // 用户取消时没人 await，避免未处理拒绝
            return {
              url: LOGIN_URL,
              opened: true, // 浏览器已经由插件打开，magpie 不要再开一个
              method: "auto",
              instructions:
                "已打开一个临时浏览器窗口，请完成天翼账号登录；登录成功后会自动完成，"
                + "不需要复制任何东西。若窗口没打开，改用「从本机 TeleAgent 客户端导入」。",
              close: () => controller.abort(),
              async callback(_value, { signal } = {}) {
                const onAbort = () => controller.abort()
                signal?.addEventListener("abort", onAbort, { once: true })
                try {
                  return await completeLogin(await login, fetchImpl)
                } catch (error) {
                  return { type: "failed", error: String(error?.message ?? error) }
                } finally {
                  signal?.removeEventListener("abort", onAbort)
                  controller.abort()
                }
              },
            }
          },
        },

        {
          type: "oauth",
          label: "从本机 TeleAgent 客户端导入",
          async authorize() {
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions: "正在读取本机 TeleAgent 登录态…",
              async callback() {
                try {
                  let desktopMeta
                  try { desktopMeta = readDesktopDeviceMeta() } catch {}
                  return await completeLogin(importLocalToken(), fetchImpl, { desktopMeta })
                } catch (error) {
                  return { type: "failed", error: String(error?.message ?? error) }
                }
              },
            }
          },
        },
      ],

      // ═══ ③ 续期 ═══════════════════════════════════════════════════
      // 3.0.1 有官方续期端点：POST /cowork/auth/token-refresh（空 body）。
      // 优先采纳桌面端自己续期后的新 token（不轮转，避免把桌面端顶掉）；没有再调端点。
      async refresh(auth) {
        if (!auth?.access) return undefined
        const identity = identityOfAuth(auth)
        const currentKey = accountKey(auth.access)
        const currentIat = jwtPayload(auth.access)?.iat ?? 0
        const currentExpires = tokenExpiresAt(auth.access)
        const nearExpiry = !currentExpires || currentExpires - Date.now() <= refreshLeadMs()
        let renewalIdentity = identity

        const adoptDesktop = async (token) => {
          if (!token || token === auth.access) return undefined
          if (accountKey(token) !== currentKey) return undefined
          if ((jwtPayload(token)?.iat ?? 0) <= currentIat) return undefined
          try {
            await fetchUserInfo(token, renewalIdentity, { fetchImpl })
            const expires = tokenExpiresAt(token) ?? 0
            if (expires > Date.now()) lastTtlMs = expires - Date.now()
            return { access: token, expires }
          } catch {
            return undefined
          }
        }

        // 1) 桌面端已经续期并写盘：采纳更新的同账号 token（不轮转）
        if (nearExpiry) {
          const localToken = desktopToken()
          if (localToken && accountKey(localToken) === currentKey) {
            try { renewalIdentity = readDesktopDeviceMeta() ?? identity } catch {}
          }
          const adopted = await adoptDesktop(localToken)
          if (adopted) return adopted
        }

        // 2) 官方续期端点
        try {
          const renewed = await refreshAccessToken(auth.access, renewalIdentity, { fetchImpl })
          lastTtlMs = Math.max(60_000, renewed.ttlMs ?? (renewed.expires - Date.now()))
          return { access: renewed.access, expires: renewed.expires }
        } catch (error) {
          if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
            // 旧服务端没有续期端点：先看桌面端，再退回探测有效性
            const adopted = await adoptDesktop(desktopToken())
            if (adopted) return adopted
            try {
              await fetchUserInfo(auth.access, renewalIdentity, { fetchImpl })
              return undefined
            } catch (probeError) {
              if (probeError instanceof ApiError && probeError.status === 401) {
                throw Object.assign(new Error("TeleAgent 登录已失效，请重新登录"), { signIn: "expired" })
              }
              return undefined
            }
          }
          if (error instanceof ApiError && error.status === 401) {
            const adopted = await adoptDesktop(desktopToken())
            if (adopted) return adopted
            throw Object.assign(new Error("TeleAgent 登录已失效，请重新登录"), { signIn: "expired" })
          }
          // 网络 / 5xx / 403：保持旧 token，宿主会重试
          return undefined
        }
      },

      // ═══ ④ 对话 ═════════════════════════════════════════════════════
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) return {}
        syncConcurrency(auth)
        syncTtl(auth)

        return {
          baseURL: API,
          apiKey: "", // 用户身份在 X-Token；网关 key 由对话层单独添加
          headers: { "user-agent": CLIENT_UA },

          async fetch(input, init) {
            const fresh = await getAuth()
            if (!fresh?.access) {
              throw new ApiError("登录已失效，请重新登录", { status: 401, code: CODES.sessionExpired })
            }

            const request = input instanceof Request ? input : null
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : (request?.url ?? "")
            const method = String(init?.method ?? request?.method ?? "GET").toUpperCase()

            if (/\/models\b/u.test(url) && method === "GET") {
              const cachedEntry = catalogCache.get(catalogCacheKey(fresh))
              if (cachedEntry) return modelsResponse(cachedEntry.models)
              return modelsResponse(filterUnavailableModels(fallbackModels(), unavailableFor(fresh)))
            }
            if (!/\/chat\/completions\b/u.test(url)) {
              return errorResponse(
                501,
                CODES.notImplemented,
                `该端点没有实现：${method} ${url}。本插件只提供 /chat/completions 与 /models。`,
              )
            }

            try {
              let text = ""
              if (typeof init?.body === "string") text = init.body
              else if (init?.body instanceof Uint8Array) text = new TextDecoder().decode(init.body)
              else if (init?.body && typeof init.body.getReader === "function") text = await new Response(init.body).text()
              else if (request) text = await request.text()

              const body = sanitizeChatBody(text, { reasoningEffort: defaultEffort, phase2: phase2.enabled })
              const payload = JSON.parse(body)
              const requestedModel = typeof payload?.model === "string" ? payload.model.trim() : ""
              if (requestedModel && isUnavailableModel(requestedModel, unavailableFor(fresh))) {
                return errorResponse(
                  400,
                  CODES.modelNotFound,
                  `模型已被当前账号禁用或不可用：${publicModelIdOf(requestedModel) || requestedModel}`,
                )
              }
              const account = accountKey(fresh.access)
              const waitMs = cooldown.remaining(account)
              if (waitMs > 0) {
                const seconds = Math.max(1, Math.ceil(waitMs / 1000))
                return errorResponse(
                  429,
                  CODES.rateLimited,
                  `TeleAgent 请求过于频繁，请约 ${seconds} 秒后重试`,
                  { "Retry-After": String(seconds) },
                )
              }
              const ticket = rateLimiter.acquire(account)
              if (!ticket.ok) {
                const seconds = Math.max(1, Math.ceil((ticket.retryAfterMs ?? 1000) / 1000))
                const message = ticket.reason === "circuit_open"
                  ? `TeleAgent 连续鉴权失败已熔断，请约 ${seconds} 秒后重试`
                  : ticket.reason === "concurrency"
                    ? `TeleAgent 并发已达上限（${rateLimiter.limits.maxConcurrent}），请稍后重试`
                    : `TeleAgent 请求过于频繁（每分钟 ${rateLimiter.limits.maxPerMinute} 次），请约 ${seconds} 秒后重试`
                return errorResponse(
                  429,
                  CODES.rateLimited,
                  message,
                  { "Retry-After": String(seconds) },
                )
              }
              let response
              try {
                response = await relayChat({
                  url,
                  token: fresh.access,
                  identity: identityOfAuth(fresh),
                  body,
                  stream: payload?.stream === true,
                  signal: chatSignal(init?.signal ?? request?.signal),
                  fetchImpl,
                  busyRetry,
                  appVersion,
                  gatewayApiKey,
                  phase2,
                })
              } catch (error) {
                rateLimiter.release(account)
                throw error
              }
              cooldown.observe(account, response)
              rateLimiter.observe(account, response)
              if (payload?.stream === true && response.ok && response.body) {
                return holdConcurrencyUntilDone(response, () => rateLimiter.release(account))
              }
              rateLimiter.release(account)
              return response
            } catch (error) {
              return errorToResponse(error)
            }
          },
        }
      },

      // ═══ ⑤ 额度 ═════════════════════════════════════════════════════
      // 只给一条「积分」：卡片头部显示剩余，窗口里显示 已用 / 总量。
      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) return { error: "未登录", windows: [] }
        syncConcurrency(auth)
        syncTtl(auth)

        const cacheKey = String(auth.uid ?? auth.accountId ?? auth.access).slice(-64)
        const cached = usageCache.get(cacheKey)
        if (cached && Date.now() - cached.at < USAGE_TTL) return cached.value

        try {
          const identity = identityOfAuth(auth)
          const [pointsResult, detailResult] = await Promise.allSettled([
            fetchPoints({ token: auth.access, identity, fetchImpl }),
            fetchPackages({ token: auth.access, identity, fetchImpl }),
          ])
          if (pointsResult.status === "rejected" && detailResult.status === "rejected") {
            throw detailResult.reason ?? pointsResult.reason
          }
          const points = pointsResult.status === "fulfilled" ? pointsResult.value : undefined
          const detail = detailResult.status === "fulfilled" ? detailResult.value : undefined

          const packages = (detail?.packages ?? []).filter((p) => !p.expired && p.totalQuota > 0)
          const totalQuota = packages.reduce((sum, p) => sum + p.totalQuota, 0)
          const usedQuota = packages.reduce((sum, p) => sum + p.usedQuota, 0)
          const balance = detail?.balance ?? points?.balance

          // 先到期的积分包：汇总窗口带 runsOutAt（最早作废时间）和 runsOut（该包剩余积分），
          // routing=expiring 和 Usage Board 据此把它排到最前、临近到期提醒。
          const soonest = soonestExpiringPackage(packages)

          const windows = []
          if (totalQuota > 0) {
            windows.push({
              name: "积分",
              used: Math.min(100, Math.max(0, (usedQuota / totalQuota) * 100)),
              amount: usedQuota,
              limit: totalQuota,
              unit: "积分",
              display: `${formatPoints(balance ?? totalQuota - usedQuota)} / ${formatPoints(totalQuota)} 积分`,
              ...(soonest?.runsOutAt ? { runsOutAt: soonest.runsOutAt, runsOut: soonest.runsOut } : {}),
            })
          } else if (balance !== undefined) {
            windows.push({
              name: "积分",
              used: 0,
              aside: true,
              unit: "积分",
              display: `${formatPoints(balance)} 积分`,
            })
          }

          if (points?.maxConcurrentTasks) maxConcurrency = Math.min(points.maxConcurrentTasks, 1000)
          const value = {
            ...(auth.accountId ? { user: String(auth.accountId) } : {}),
            ...(points?.plan ? { plan: points.plan } : {}),
            windows,
          }
          usageCache.set(cacheKey, { at: Date.now(), value })
          return value
        } catch (error) {
          usageCache.delete(cacheKey)
          if (error instanceof ApiError && error.status === 401) {
            return { error: "登录已失效，请重新登录", windows: [] }
          }
          return { error: String(error?.message ?? error), windows: [] }
        }
      },

      // ═══ ⑥ 签到（只在用量详情里出现，账号卡片不显示） ═════════════
      async checkin(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) return { outcome: "failed", message: "未登录" }
        const account = accountKey(auth.access)
        const running = checkinInFlight.get(account)
        if (running) return running

        const task = (async () => {
          try {
            const identity = identityOfAuth(auth)
            const welfare = await fetchWelfare({ token: auth.access, identity, fetchImpl }).catch(() => undefined)
            if (!welfare) return { outcome: "failed", message: "读取积分福利社失败，请稍后重试" }

            const activity = dailyActivity(welfare)
            const status = String(activity?.action_status ?? "")
            if (!activity) return { outcome: "inactive", message: "当前账号没有「积分福利社」每日签到" }
            if (status === "completed") return { outcome: "done", message: "今日已签到" }
            if (!isClaimable(activity)) {
              return { outcome: "inactive", message: `当前没有可领取的签到（status=${status || "未知"}）` }
            }

            const before = await fetchPackages({ token: auth.access, identity, fetchImpl })
              .then((d) => d.balance)
              .catch(() => undefined)
            await claimActivity(activity, { token: auth.access, identity, fetchImpl })
            const after = await fetchPackages({ token: auth.access, identity, fetchImpl })
              .then((d) => d.balance)
              .catch(() => undefined)
            const credit =
              Number.isFinite(before) && Number.isFinite(after) && after > before ? after - before : undefined

            const welfareAfter = await fetchWelfare({ token: auth.access, identity, fetchImpl }).catch(() => undefined)
            if (String(dailyActivity(welfareAfter)?.action_status ?? "") === "completed") {
              return {
                outcome: "claimed",
                ...(credit ? { credit } : {}),
                message: credit ? "签到成功，积分已到账" : "签到成功",
              }
            }
            return {
              outcome: "failed",
              message: "领取请求已发送，但活动状态未变成 completed（服务端可能延迟或被拦截），请稍后重试",
            }
          } catch (error) {
            if (error instanceof ApiError && error.status === 401) {
              return { outcome: "failed", message: "登录已失效，请重新登录" }
            }
            return { outcome: "failed", message: String(error?.message ?? error) }
          }
        })()
        checkinInFlight.set(account, task)
        try {
          return await task
        } finally {
          if (checkinInFlight.get(account) === task) checkinInFlight.delete(account)
        }
      },

    },

    // ═══ ⑦ 每账号模型目录 ═══════════════════════════════════════════
    provider: {
      id: PROVIDER,
      async models(_fallback, { auth } = {}) {
        if (!auth?.access) return fallbackModels()
        syncConcurrency(auth)
        syncTtl(auth)

        const cacheKey = catalogCacheKey(auth)
        const cached = catalogCache.get(cacheKey)
        if (cached && Date.now() - cached.at < CATALOG_TTL) return cached.models

        try {
          const { models, unavailable } = await fetchCatalog({
            token: auth.access,
            identity: identityOfAuth(auth),
            fetchImpl,
            account: auth,
          })
          const blocked = new Set(unavailable ?? [])
          // 目录全是显式禁用/不可用条目时，兜底表也剔除这些模型，绝不把禁用模型列出来
          const result = Object.keys(models).length > 0 ? models : filterUnavailableModels(fallbackModels(), blocked)
          catalogCache.set(cacheKey, { at: Date.now(), models: result, unavailable: blocked })
          unavailableByAccount.set(accountKey(auth.access), blocked)
          return result
        } catch {
          return cached?.models ?? fallbackModels()
        }
      },
    },
  }
}

// 入口只导出一个函数：多导出一个函数会被 magpie 当成第二个插件调
export const _internal = Object.freeze({ completeLogin, maskPhone })
