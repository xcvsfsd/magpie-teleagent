// 3.0.1 的固定事实：地址、版本、端点、模型兜底表。
// 来源只有两处：本机安装包（D:\TeleAgent\resources\app.asar）与对上游的真机实测。

export const PROVIDER = "teleagent"
export const PROVIDER_NAME = "TeleAgent 星辰超级智能体"

export const ORIGIN = "https://agent.teleai.com.cn"
export const BASE = `${ORIGIN}/superCowork/sapi`
export const API = `${BASE}/api/v1`

// Web 登录入口：登录 app 自己轮询 callback/redirect，完成后跳 /teleagent 并写 operationToken cookie。
export const LOGIN_URL = `${ORIGIN}/meter/teleagent-login/middle?redirect_url=${encodeURIComponent(`${ORIGIN}/teleagent`)}`

export const SDK = "@ai-sdk/openai-compatible"
export const CLIENT_VERSION = "3.0.1"
// 上游按 UA 认客户端；这个串是官方引擎的默认值。
export const CLIENT_UA = "opencode/1.2.27 ai-sdk/provider-utils/3.0.20 runtime/bun/1.3.10"
export const ROUTE_TARGET = "ops-gateway"

export const SIGN_PREFIX = "superagent-auth-v1"
export const SIGN_VERSION = "v1"

export const PATHS = Object.freeze({
  userInfo: "/cowork/user_info",
  points: "/user/portal/companyStore/userCenter",
  pointsDetail: "/user/portal/points/detail",
  welfare: "/user/portal/companyStore/v3/checkDayTask",
  models: "/api/v1/model-options",
  tokenRefresh: "/cowork/auth/token-refresh",
})

// 目录接口的 context_limit 实测恒 null：没有上游真实值就不写 limit.context，
// 不用未证实的 400K preset 兜底。MAX_OUTPUT 只用于请求体 max_tokens 封顶。
export const MAX_OUTPUT = 65_536
/** 满 1,000,000 的上下文统一写 1,000,000：前端 ctxShort 只在整除时画 1M，否则会显示 1.0M */
export const CONTEXT_CAP = 1_000_000
/** 模型 tag 的长度上限（magpie 前端约定不超过 16 字） */
export const TAG_MAX_LENGTH = 16

export const REQUEST_TIMEOUT = 30_000
// 官方桌面端给单轮 20 分钟；这里取 10 分钟，够长代码/推理任务，又不至于无限挂
export const CHAT_TIMEOUT = 600_000

/** 并发任务上限的兜底：官方账号中心 `max_concurrent_tasks` 取不到时用它 */
export const DEFAULT_MAX_CONCURRENCY = 3

/** token 续期返回的 TTL 实测约 7 天；没有拿到 TTL 时按它估算 refreshLead */
export const DEFAULT_TTL_MS = 7 * 24 * 3600_000

export const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjI4IiBmaWxsPSIjMDA2OGI3Ii8+PHBhdGggZD0iTTY0IDI0bDkuMiAyMi44TDk2IDU2bC0yMi44IDkuMkw2NCA4OGwtOS4yLTIyLjhMMzIgNTZsMjIuOC05LjJ6IiBmaWxsPSIjZmZmIi8+PGNpcmNsZSBjeD0iNjQiIGN5PSI2NCIgcj0iNDciIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2ZmZiIgc3Ryb2tlLW9wYWNpdHk9Ii4zNSIgc3Ryb2tlLXdpZHRoPSIzIi8+PC9zdmc+"

/**
 * 支持图片输入的兜底表（2026-12-24 实时目录 `capabilities.input.image`；目录带该字段时以目录为准）：
 * 目录标 image=true 的是 qwen4-max / kimi-k3.1-pro-a / deepseek-v4.1-flash-1214-53zmyk；
 * chat-pro / chat-flagship / chat-flash / xing4.1-preview 目录标 false（覆盖 2026-11-11 旧探测）。
 */
export const VISION_MODELS = Object.freeze([
  "qwen4-max",
  "kimi-k3.1-pro",
  "kimi-k3.1-pro-a",
  "deepseek-v4.1-flash-1214-53zmyk",
])

/**
 * Local display names: UI text only; id / api.id / api.url stay unchanged.
 * The underlying model version of the three tier aliases is not provable from
 * the vendor API, so the names keep the official alias + Chinese tier instead
 * of asserting an unverified GLM version. Each name contains the model id's
 * letters/numbers so Magpie does not print the raw id next to the display name.
 */
/** 公开 id 与上游 raw id 的差异（仅供内部映射，不显示 raw） */
export const PUBLIC_MODEL_IDS = Object.freeze({
  "kimi-k3.1-pro-a": "kimi-k3.1-pro",
})
export const API_MODEL_IDS = Object.freeze({
  "kimi-k3.1-pro": "kimi-k3.1-pro-a",
})

export const DISPLAY_NAMES = Object.freeze({
  "chat-pro": "Chat Pro · 智能",
  "chat-flagship": "Chat Flagship · 旗舰",
  "chat-flash": "Chat Flash · 极速",
  "xing4.1-preview": "Xing 4.1 Preview",
  "qwen4-max": "Qwen4 Max",
  "kimi-k3.1-pro": "Kimi K3.1 Pro",
  "deepseek-v4.1-flash-1214-53zmyk": "DeepSeek V4.1 Flash 1214 · 53zmyk",
})

function stripProviderPrefix(value) {
  return String(value ?? "").trim().replace(/^teleagent\//i, "")
}

export function publicModelIdOf(value) {
  const raw = stripProviderPrefix(value)
  if (!raw) return ""
  if (DISPLAY_NAMES[raw]) return raw
  if (PUBLIC_MODEL_IDS[raw]) return PUBLIC_MODEL_IDS[raw]
  const lower = raw.toLowerCase()
  for (const [id, name] of Object.entries(DISPLAY_NAMES)) {
    if (id.toLowerCase() === lower || String(name).toLowerCase() === lower) return id
  }
  for (const [apiId, publicId] of Object.entries(PUBLIC_MODEL_IDS)) {
    if (apiId.toLowerCase() === lower) return publicId
  }
  return raw
}

export function apiModelIdOf(value) {
  const raw = stripProviderPrefix(value)
  if (!raw) return ""
  if (API_MODEL_IDS[raw]) return API_MODEL_IDS[raw]
  if (DISPLAY_NAMES[raw]) return raw
  const publicId = publicModelIdOf(raw)
  return API_MODEL_IDS[publicId] ?? publicId
}

function positiveNumber(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 上下文窗口归一：>= 1,000,000 统一写 1,000,000，保证前端显示 1M（不显示 1.0M）；
 * 不满 1M 保留真实值；没有上游正值时返回 undefined（不猜默认值）。
 */
export function contextLimitFor(context) {
  const n = positiveNumber(context)
  if (!n) return undefined
  const rounded = Math.round(n)
  return rounded >= CONTEXT_CAP ? CONTEXT_CAP : rounded
}

function tagChars(text) {
  return Array.from(String(text ?? "").trim())
}

function tagLength(text) {
  return String(text ?? "").length
}

function truncateTag(text, max = TAG_MAX_LENGTH) {
  const chars = tagChars(text)
  if (tagLength(chars.join("")) <= max) return chars.join("")
  if (max <= 1) return chars.slice(0, Math.max(0, max)).join("")
  const budget = max - 1 // 预留一个省略号
  const kept = []
  let used = 0
  for (const ch of chars) {
    if (used + ch.length > budget) break
    kept.push(ch)
    used += ch.length
  }
  return `${kept.join("").trimEnd()}…`
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

function hasContextTag(existing, ctxTag) {
  const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(ctxTag)}(?=$|[^\\p{L}\\p{N}])`, "iu")
  return pattern.test(existing)
}

/**
 * 模型 tag：
 * - 不满 1M：返回 `${Math.round(context/1000)}K`（如 400K、259K、116K、40K）
 * - 已有 tag：合并为 `${ctxTag} · ${existingTag}`；已有的同值 K tag 不重复拼接；
 *   超过 16 字先试紧凑形式（去空格），仍超长再按字符截断原 tag（代理对安全）
 * - >= 1M 或无上下文：不写上下文 tag（前端自己画 1M 徽章）；原有 tag 保留
 */
export function contextTagFor(context, existingTag) {
  const existing = String(existingTag ?? "").trim()
  const n = positiveNumber(context)
  if (!n || n >= CONTEXT_CAP) return existing ? truncateTag(existing) : undefined
  const ctxTag = `${Math.round(n / 1000)}K`
  if (!existing) return ctxTag
  if (existing === ctxTag || hasContextTag(existing, ctxTag)) return truncateTag(existing)
  const spaced = `${ctxTag} · ${existing}`
  if (tagLength(spaced) <= TAG_MAX_LENGTH) return spaced
  // 先试紧凑形式，不丢原信息
  for (const sep of ["·", " "]) {
    const compact = `${ctxTag}${sep}${existing}`
    if (tagLength(compact) <= TAG_MAX_LENGTH) return compact
  }
  // 仍超长：保留上下文 tag，截断原 tag，不拆代理对
  const prefix = `${ctxTag}·`
  const budget = TAG_MAX_LENGTH - tagLength(prefix)
  if (budget <= 0) return truncateTag(ctxTag)
  return `${prefix}${truncateTag(existing, budget)}`
}

/** 模型条目（magpie 的 provider.models / config 共用）；没有真实值时不写 limit 字段 */
export function modelEntry({ id, apiId = id, name, rate, description, context, output, tag, isDefault = false, vision = false }) {
  const limitContext = contextLimitFor(context)
  const limitOutput = positiveNumber(output)
  const tagText = contextTagFor(limitContext, tag)
  const limit = {}
  if (limitContext !== undefined) limit.context = limitContext
  if (limitOutput !== undefined) limit.output = Math.round(limitOutput)
  return {
    id,
    name: name || id,
    api: { id: apiId, url: API, npm: SDK },
    status: "active",
    ...(Object.keys(limit).length > 0 ? { limit } : {}),
    ...(rate ? { rate } : {}),
    ...(tagText ? { tag: tagText } : {}),
    ...(isDefault ? { default: true } : {}),
    ...(description ? { description } : {}),
    modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
    attachment: vision,
    tool_call: true,
    capabilities: {
      temperature: true,
      reasoning: false,
      toolcall: true,
      attachment: vision,
      input: { text: true, image: vision, audio: false, video: false, pdf: false },
      output: { text: true },
    },
  }
}

/** 未登录 / 目录失败时的兜底：与 2026-12-24 在线目录的 7 个模型对齐（倍率/上下文/输出为目录真实值） */
export function fallbackModels() {
  return {
    "chat-pro": modelEntry({ id: "chat-pro", name: DISPLAY_NAMES["chat-pro"], rate: "x0.3", isDefault: true, vision: VISION_MODELS.includes("chat-pro") }),
    "chat-flagship": modelEntry({ id: "chat-flagship", name: DISPLAY_NAMES["chat-flagship"], rate: "x1.0", vision: VISION_MODELS.includes("chat-flagship") }),
    "chat-flash": modelEntry({ id: "chat-flash", name: DISPLAY_NAMES["chat-flash"], rate: "x0.1", vision: VISION_MODELS.includes("chat-flash") }),
    "xing4.1-preview": modelEntry({ id: "xing4.1-preview", name: DISPLAY_NAMES["xing4.1-preview"], context: 1_024_000, output: 128_000, vision: VISION_MODELS.includes("xing4.1-preview") }),
    "qwen4-max": modelEntry({ id: "qwen4-max", name: DISPLAY_NAMES["qwen4-max"], rate: "x1.7", context: 1_000_000, output: 65_536, vision: VISION_MODELS.includes("qwen4-max") }),
    "kimi-k3.1-pro": modelEntry({ id: "kimi-k3.1-pro", apiId: "kimi-k3.1-pro-a", name: DISPLAY_NAMES["kimi-k3.1-pro"], rate: "x2.3", context: 1_000_000, output: 65_536, vision: VISION_MODELS.includes("kimi-k3.1-pro") }),
    "deepseek-v4.1-flash-1214-53zmyk": modelEntry({ id: "deepseek-v4.1-flash-1214-53zmyk", name: DISPLAY_NAMES["deepseek-v4.1-flash-1214-53zmyk"], rate: "x0.4", context: 1_000_000, output: 65_536, vision: VISION_MODELS.includes("deepseek-v4.1-flash-1214-53zmyk") }),
  }
}
