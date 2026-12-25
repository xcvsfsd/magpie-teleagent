// 与上游的 HTTP 层：签名、两套业务头、GET 解析、对话 POST。

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import { release } from "node:os"

import {
  BASE,
  CLIENT_UA,
  CLIENT_VERSION,
  PATHS,
  REQUEST_TIMEOUT,
  ROUTE_TARGET,
  SIGN_PREFIX,
  SIGN_VERSION,
} from "./provider.mjs"
import { ApiError, CODES } from "./errors.mjs"
import { jwtParts } from "./auth.mjs"

const sha256Hex = (text) => createHash("sha256").update(text).digest("hex")
const hmacHex = (key, text) => createHmac("sha256", key).update(text).digest("hex")

/**
 * `superagent-auth-v1` 的规范串（签名测试锁这个格式）：
 *   derivedKey = HMAC(jwt 第三段, "superagent-auth-v1/{token}/{installId}/{ts}/{nonce}")
 *   request    = "superagent-auth-v1\n{METHOD}\n{path?query}\n{ts}\n{nonce}\n{version}\n{sha256(body)}"
 *   signature  = HMAC(derivedKey, request)  // hex
 */
export function canonicalRequest({ method, pathWithQuery, body, timestamp, nonce, appVersion = CLIENT_VERSION }) {
  return [
    SIGN_PREFIX,
    String(method).toUpperCase(),
    pathWithQuery,
    timestamp,
    nonce,
    appVersion,
    sha256Hex(body),
  ].join("\n")
}

/** RFC 9562 UUIDv7；随机源可注入，便于离线测试。 */
export function uuidV7(nowMs = Date.now(), random = randomBytes) {
  const bytes = random(16)
  const timestamp = BigInt(Math.floor(nowMs))
  for (let i = 0; i < 6; i += 1) bytes[i] = Number((timestamp >> BigInt((5 - i) * 8)) & 0xffn)
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function derivedKey({ token, installId, timestamp, nonce }) {
  const parts = jwtParts(token)
  if (parts.length !== 3 || !parts[2]) {
    throw new ApiError("token 不是三段式 JWT，无法生成签名", { status: 401, code: CODES.signInRequired })
  }
  return hmacHex(parts[2], [SIGN_PREFIX, token, installId, timestamp, nonce].join("/"))
}

/**
 * 平台 → usage 归因的 X-Device-OS 值。桌面端渲染进程按 `process.platform` 传
 * （win32 / darwin / linux），平台侧再翻译成 controlDeviceOs 展示文案。
 * 桌面端实际发的是小写名字（win32 → "windows"，darwin → "macos"）。
 * WSL 里平台是 linux，但桌面端/凭据来自宿主 Windows，按 windows 报。
 */
export function deviceOsOf(platform = process.platform, kernel = release()) {
  if (platform === "win32") return "windows"
  if (platform === "darwin") return "macos"
  if (platform === "linux" && /microsoft|wsl/iu.test(String(kernel ?? ""))) return "windows"
  return "linux"
}

/** 系统版本串（X-Device-OS-Version）：按桌面端格式（Windows 10.0.19045，macOS 15.x，Linux 内核串） */
export function deviceOsVersionOf(platform = process.platform, kernel = release()) {
  if (platform === "win32") return kernel
  if (platform === "darwin") {
    const m = /(\d+(?:\.\d+)+)/u.exec(kernel)
    return m ? `macOS ${m[1]}` : kernel
  }
  if (/microsoft|wsl/iu.test(String(kernel ?? ""))) return "10.0.19045"
  const m = /(\d+(?:\.\d+)+)/u.exec(kernel)
  return m ? m[1] : kernel
}

/** 3.3.0：外层 X-Device-OS 为首字母大写，Forward-Control 内层为小写。 */
export function deviceOsPairOf(platform = process.platform, kernel = release()) {
  const os = deviceOsOf(platform, kernel)
  return os === "windows" ? ["Windows", "windows"] : os === "macos" ? ["macOS", "macos"] : ["Linux", "linux"]
}

export function osTypeOf(platform = process.platform, kernel = release()) {
  return deviceOsPairOf(platform, kernel)[0]
}

export function rendererUa(appVersion = CLIENT_VERSION, platform = process.platform, kernel = release()) {
  const os = osTypeOf(platform, kernel)
  const platformPart = os === "Windows"
    ? "Windows NT 10.0; Win64; x64"
    : os === "macOS"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : "X11; Linux x86_64"
  return `Mozilla/5.0 (${platformPart}) AppleWebKit/537.36 (KHTML, like Gecko) TeleAgent/${appVersion} Chrome/150.0.7871.47 Electron/43.1.0 Safari/537.36 superagent/1.0.0`
}

/** Windows 客户端在对话头里的身份值：usage 归因 scene 用 desktop，不看 magpie */
export const DESKTOP_CLIENT_TYPE = "desktop"

/** 推理头：身份 + 签名（时间戳秒级，nonce UUID） */
export function signedHeaders({ token, deviceId, installId, method, pathWithQuery, body, appVersion = CLIENT_VERSION, nowMs = Date.now(), nonce = randomUUID() }) {
  const timestamp = String(Math.floor(nowMs / 1000))
  const key = derivedKey({ token, installId, timestamp, nonce })
  const signature = hmacHex(key, canonicalRequest({ method, pathWithQuery, body, timestamp, nonce, appVersion }))

  return {
    "X-Token": token,
    "X-Route-Target": ROUTE_TARGET,
    "X-App-Version": appVersion,
    "X-SuperAgent-Device-Id": deviceId,
    "X-SuperAgent-Install-Id": installId,
    "X-SuperAgent-Timestamp": timestamp,
    "X-SuperAgent-Nonce": nonce,
    "X-Timestamp": timestamp,
    "X-Nonce": nonce,
    "X-SuperAgent-Sign-Version": SIGN_VERSION,
    "X-SuperAgent-Signature": signature,
  }
}

/**
 * 业务头：两套一起发。
 * userCenter / points/detail 认 `X-SuperAgent-*`；`/api/v1/model-options`
 * 还要渲染进程那套 `X-Timestamp` / `X-Nonce` / `X-OS-Type`，少一个就 40101。
 */
export function businessHeaders({ token, deviceId, installId, appVersion = CLIENT_VERSION, nowMs = Date.now(), nonce = randomUUID() }) {
  const seconds = String(Math.floor(nowMs / 1000))
  return {
    "X-Token": token,
    "X-Route-Target": ROUTE_TARGET,
    "X-App-Version": appVersion,
    "X-SuperAgent-Timestamp": seconds,
    "X-SuperAgent-Nonce": nonce,
    "X-SuperAgent-Device-Id": deviceId,
    "X-SuperAgent-Install-Id": installId,
    "X-Timestamp": seconds,
    "X-Nonce": nonce,
    "X-OS-Type": osTypeOf(),
    "X-Channel-Id": "",
    "X-Runtime-Env": "",
    "User-Agent": rendererUa(appVersion),
    Accept: "application/json",
  }
}

/** 业务 GET：返回 { status, json, text, contentType }，不做业务判断 */
export async function getJson(pathWithQuery, { token, identity, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT }) {
  const response = await fetchImpl(`${BASE}${pathWithQuery}`, {
    method: "GET",
    headers: businessHeaders({ token, ...identity }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  const contentType = String(response.headers.get("content-type") ?? "")
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: response.status, json, text, contentType }
}

/**
 * 业务信封：`code` ∈ {0,200} 或 `success:true` 取 `data`。
 * 401/403 与「200 + 登录页 HTML」都判成登录失效。
 */
export function unwrapBusiness(result, what) {
  if (result.status === 401 || result.status === 403) {
    throw new ApiError(`${what}失败：登录已失效（HTTP ${result.status}），请重新登录`, {
      status: 401,
      code: CODES.sessionExpired,
    })
  }
  if (result.status === 429) {
    throw new ApiError(`${what}失败：请求过于频繁（HTTP 429）`, {
      status: 429,
      code: CODES.rateLimited,
    })
  }
  if (result.status >= 500) {
    const status = result.status === 504 ? 504 : 503
    throw new ApiError(`${what}失败：上游服务异常（HTTP ${result.status}）`, {
      status,
      code: status === 504 ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    })
  }
  if (!/json/i.test(result.contentType) || result.json === undefined) {
    const looksHtml = /<html|<!doctype\s+html/i.test(String(result.text ?? ""))
    if (looksHtml) {
      throw new ApiError(`${what}失败：上游返回了登录页 HTML（HTTP ${result.status}），请重新登录`, {
        status: 401,
        code: CODES.sessionExpired,
      })
    }
    throw new ApiError(`${what}失败：上游返回了非 JSON 响应（HTTP ${result.status}）`, {
      status: result.status >= 400 ? result.status : 502,
      code: CODES.upstreamError,
    })
  }
  const envelope = result.json
  if (envelope && typeof envelope === "object") {
    const code = String(envelope.code ?? "")
    if (code && code !== "0" && code !== "200" && envelope.success !== true) {
      throw new ApiError(
        `${what}失败：上游 code=${code} ${envelope.message ?? envelope.msg ?? ""}`.trim(),
        { status: 502, code: CODES.upstreamError },
      )
    }
  }
  const data = envelope?.data
  return data !== null && typeof data === "object" && !Array.isArray(data) ? data : envelope
}

/** 账号资料（登录校验 + 卡片名字） */
export async function fetchUserInfo(token, identity, { fetchImpl = fetch } = {}) {
  const data = unwrapBusiness(
    await getJson(PATHS.userInfo, { token, identity, fetchImpl }),
    "读取账号信息",
  )
  return {
    accountId: String(data?.accountId ?? data?.account_id ?? "").trim(),
    accountName: String(data?.accountName ?? data?.account_name ?? data?.nickname ?? "").trim(),
    phone: String(data?.phone ?? data?.mobile ?? "").trim(),
  }
}

/**
 * 续期：POST /cowork/auth/token-refresh。
 * 桌面端契约：body 为空；X-Token 是当前 token；响应 data.{accessToken,expiresIn,absoluteExpiresAt}。
 * 401/40112-40116 是终止态（要重新登录）；404/405 是旧服务端没有这个端点。
 */
export async function refreshAccessToken(token, identity, { fetchImpl = fetch, timeoutMs = 10_000, appVersion = CLIENT_VERSION } = {}) {
  const now = Date.now()
  const response = await fetchImpl(`${BASE}${PATHS.tokenRefresh}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Token": token,
      "X-Timestamp": String(Math.floor(now / 1000)),
      "X-Nonce": randomUUID(),
      "X-App-Version": appVersion,
      "X-OS-Type": osTypeOf(),
      "X-SuperAgent-Device-Id": identity.deviceId,
      "User-Agent": rendererUa(appVersion),
    },
    body: "",
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let json
  try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }

  const code = Number(json?.code ?? json?.responseCode ?? json?.data?.code)
  const terminal = [40112, 40113, 40114, 40115, 40116]
  const message = String(json?.message ?? json?.msg ?? text ?? "").slice(0, 200) || "续期失败"

  if (terminal.includes(code) || response.status === 401) {
    throw new ApiError(`token 续期失败：${message}`, { status: 401, code: CODES.sessionExpired })
  }
  if (response.status === 404 || response.status === 405) {
    throw new ApiError(`续期端点不存在（HTTP ${response.status}）`, { status: response.status, code: CODES.notImplemented })
  }
  if (response.status === 429) {
    throw new ApiError(`token 续期失败：请求过于频繁（${message}）`, {
      status: 429,
      code: CODES.rateLimited,
    })
  }
  if (!response.ok) {
    const status = response.status >= 500 || code === 50005 ? 503 : 502
    throw new ApiError(`token 续期失败：${message}`, {
      status,
      code: status === 503 ? CODES.upstreamUnavailable : CODES.upstreamError,
    })
  }

  const data = json?.data && typeof json.data === "object" ? json.data : json
  const access = String(data?.accessToken ?? data?.access_token ?? data?.token ?? "").trim()
  const expiresIn = Number(data?.expiresIn ?? data?.expires_in ?? json?.expiresIn ?? json?.expires_in)
  if (!access || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new ApiError("token 续期响应缺少 accessToken/expiresIn", { status: 502, code: CODES.upstreamError })
  }
  return { access, expires: now + expiresIn * 1000, ttlMs: expiresIn * 1000 }
}

/** 3.3.0 对话 POST：固定流式，body/version 先确定再签名。 */
export function postChat({
  url,
  token,
  identity,
  body,
  signal,
  fetchImpl = fetch,
  appVersion = CLIENT_VERSION,
  gatewayApiKey,
  messageId,
  sessionId,
  queryId,
  requestId,
  taskId,
  nonce,
  nowMs,
  clientType = DESKTOP_CLIENT_TYPE,
  deviceOs,
  deviceOsVersion,
  upstreamRequestId,
}) {
  const key = String(gatewayApiKey ?? "").trim()
  if (!key) {
    throw new ApiError("未配置 TeleAgent 网关 apiKey：请设置 TELEAGENT_API_KEY 或插件选项 apiKey", {
      status: 500,
      code: CODES.configurationError,
    })
  }

  const target = new URL(url)
  const msgId = messageId ?? `msg_${uuidV7(nowMs)}`
  const sesId = sessionId ?? `ses_${uuidV7(nowMs)}`
  const qid = queryId ?? `q_${uuidV7(nowMs)}`
  const reqId = requestId ?? uuidV7(nowMs)
  const [defaultOsName, defaultOsLower] = deviceOsPairOf()
  const osName = deviceOs ?? defaultOsName
  const osLower = deviceOs === undefined ? defaultOsLower : String(deviceOs).toLowerCase()
  const osVersion = deviceOsVersion ?? deviceOsVersionOf()
  const headers = {
    ...signedHeaders({
      token,
      deviceId: identity.deviceId,
      installId: identity.installId,
      method: "POST",
      pathWithQuery: `${target.pathname}${target.search}`,
      body,
      appVersion,
      nowMs,
      nonce,
    }),
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": CLIENT_UA,
    Authorization: `Bearer ${key}`,
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Request-ID": reqId,
    "x-message-id": msgId,
    "x-session-id": sesId,
    "X-TeleAI-Client-Type": clientType,
    "X-Device-OS": deviceOs ?? osName,
    "X-Device-OS-Version": osVersion,
    "X-TeleAI-Query-ID": qid,
    "X-TeleAI-Root-Session-ID": sesId,
    "X-TeleAI-Run-Unit-Type": "agent_loop",
    "X-TeleAI-Upstream-Request-ID": upstreamRequestId ?? randomUUID(),
    "X-Superagent-Forward-Control-Client-Type": clientType,
    "X-Superagent-Forward-Control-Client-Version": appVersion,
    "X-Superagent-Forward-Control-Device-Id": identity.deviceId,
    "X-Superagent-Forward-Control-Device-Os": osLower,
    "X-Superagent-Forward-Control-Device-Os-Version": osVersion,
    "X-Superagent-Forward-Experience-Improvement": "true",
    "X-Superagent-Forward-Task-Id": taskId ?? uuidV7(nowMs),
  }
  return fetchImpl(target.toString(), { method: "POST", headers, body, signal })
}

