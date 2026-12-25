// 动态模型目录：GET /api/v1/model-options?language=zh-CN
//
// 返回 { data: { version, models: [{ model, display_name, is_default,
// points_multiplier, context_limit, description }] } }。
// `context_limit` 实测恒 null：只有目录返回正数 context_limit / context_length /
// max_input_tokens 等字段时才写 limit.context；没有真实值不写、不猜默认窗口。
//
// 账号权限：目录接口本身带 X-Token 请求；条目若显式带 visible/enabled/access/
// available/hidden/disabled/status 或套餐白名单字段（plans / allowed_plans /
// required_plan 等）则据此过滤；过滤结果为空时只放宽账号/套餐门槛，显式
// hidden/disabled/status 永不列出，也不被回退放回。
// 已核实的目录响应没有账号权限字段，未观察到这些字段时不做过滤。

import { DISPLAY_NAMES, PATHS, VISION_MODELS, apiModelIdOf, modelEntry, publicModelIdOf } from "./provider.mjs"
import { getJson, unwrapBusiness } from "./client.mjs"

function positiveInteger(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}

function rateOf(value) {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : ""
  if (!text) return undefined
  const n = Number(text)
  return Number.isFinite(n) && n > 0 ? `x${text}` : undefined
}

/** 字段名归一：忽略大小写与下划线/连字符，兼容 visible / is_visible / isVisible / VISIBLE */
function normalizedKeyMap(obj) {
  const map = new Map()
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return map
  for (const [key, value] of Object.entries(obj)) {
    const norm = String(key).trim().toLowerCase().replace(/[_-]/gu, "")
    if (norm && !map.has(norm)) map.set(norm, value)
  }
  return map
}

const OFF_FLAG_KEYS = new Set([
  "visible", "isvisible",
  "show", "isshow",
  "display", "isdisplay",
  "enabled", "isenabled", "enable", "isenable",
  "available", "isavailable",
  "accessible", "isaccessible",
  "allowed", "isallowed",
  "permitted", "ispermitted",
  "authorized", "isauthorized",
  "active", "isactive",
  "hasaccess", "canuse", "usable", "access",
])

const DENY_FLAG_KEYS = new Set([
  "hidden", "ishidden",
  "disabled", "isdisabled", "disable", "isdisable",
  "forbidden", "isforbidden",
  "blocked", "isblocked",
  "unavailable", "isunavailable",
  "denied", "isdenied",
  "locked", "islocked",
  "off", "isoff",
])

const DENY_STATUS = new Set([
  "hidden", "disabled", "disable", "unavailable", "inactive", "blocked",
  "forbidden", "denied", "no_access", "removed", "deleted", "offline",
  "off", "not_available", "suspended", "locked", "private", "internal",
  "archived", "deprecated",
])

const PLAN_FIELD_KEYS = new Set([
  "plans", "plancodes",
  "allowedplans", "availableplans", "requiredplans",
  "requiredplan", "minplan",
  "allowedtiers", "tiers", "tier", "mintier",
  "plan", "plancode",
])

const OFF_TEXT = new Set([
  "false", "0", "no", "n", "off", "denied", "none", "disabled", "disable", "hidden",
  "unavailable", "inactive", "blocked", "forbidden", "suspended", "locked", "private",
])

function flagOff(value) {
  if (value === false || value === 0) return true
  if (typeof value === "string") return OFF_TEXT.has(value.trim().toLowerCase())
  return false
}

function flagOn(value) {
  if (value === true || value === 1) return true
  if (typeof value === "string") return ["true", "1", "yes", "y", "on"].includes(value.trim().toLowerCase())
  return false
}

function normalizeStatus(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[\s-]+/gu, "_")
}

function statusDenied(map) {
  const status = normalizeStatus(map.get("status"))
  return Boolean(status) && DENY_STATUS.has(status)
}

function hasDenyFields(map) {
  for (const [key, value] of map) {
    if (OFF_FLAG_KEYS.has(key) && flagOff(value)) return true
    if (DENY_FLAG_KEYS.has(key) && flagOn(value)) return true
  }
  return statusDenied(map)
}

/** 条目显式标记为隐藏 / 禁用 / 无权限时返回 true；没有这些字段时保持可见（上游无权限字段，见 README 限制） */
export function isModelUnavailable(raw) {
  if (!raw || typeof raw !== "object") return true
  const map = normalizedKeyMap(raw)
  const presentation = raw.presentation ?? map.get("presentation")
  if (presentation && typeof presentation === "object" && !Array.isArray(presentation)) {
    if (hasDenyFields(normalizedKeyMap(presentation))) return true
  }
  for (const [key, value] of map) {
    if (key === "presentation") continue
    if (OFF_FLAG_KEYS.has(key) && flagOff(value)) return true
    if (DENY_FLAG_KEYS.has(key) && flagOn(value)) return true
  }
  return statusDenied(map)
}

function normalizePlanKey(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[\s_\-·/]+/gu, "")
}

const ACCOUNT_PLAN_KEYS = ["plan", "plancode", "planname", "plandisplayname", "tier"]

/** 账号侧可读到的套餐标识（plan_display_name / plan_code / planCode / metadata 里的 plan） */
export function accountPlanKeys(account) {
  const keys = new Set()
  const add = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) add(item)
      return
    }
    const key = normalizePlanKey(value)
    if (key) keys.add(key)
  }
  if (typeof account === "string") {
    add(account)
  } else if (account && typeof account === "object") {
    for (const source of [account, account.metadata]) {
      const map = normalizedKeyMap(source)
      for (const key of ACCOUNT_PLAN_KEYS) add(map.get(key))
    }
  }
  return [...keys]
}

function modelPlanRestriction(raw) {
  const values = []
  for (const [key, value] of normalizedKeyMap(raw)) {
    if (!PLAN_FIELD_KEYS.has(key)) continue
    if (value === undefined || value === null || value === false) continue
    if (Array.isArray(value)) values.push(...value)
    else if (typeof value === "string" && value.trim()) values.push(...value.split(/[,;|]/u))
    else if (typeof value === "number") values.push(value)
  }
  return [...new Set(values.map(normalizePlanKey).filter(Boolean))]
}

/** 条目声明了套餐白名单且账号套餐已知时，按白名单匹配；账号套餐未知时不凭猜测过滤 */
export function isModelAllowedForAccount(raw, account) {
  const required = modelPlanRestriction(raw)
  if (required.length === 0) return true
  const accountKeys = accountPlanKeys(account)
  if (accountKeys.length === 0) return true
  return required.some((plan) => accountKeys.includes(plan))
}

function normalizeOptions(options) {
  if (options === undefined || options === null) return {}
  if (typeof options === "string") return { account: options }
  if (typeof options !== "object" || Array.isArray(options)) return {}
  if (
    Object.prototype.hasOwnProperty.call(options, "account")
    || Object.prototype.hasOwnProperty.call(options, "skipAvailability")
    || Object.prototype.hasOwnProperty.call(options, "skipAccountPlan")
  ) {
    return options
  }
  // 兼容直接传账号对象 / 账号套餐字符串
  return { account: options }
}

function firstPositive(obj, keys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined
  for (const key of keys) {
    const n = positiveInteger(obj[key])
    if (n !== undefined) return n
  }
  return undefined
}

/** 上下文窗口：数值 context_limit 或对象形态 { input, output, context }（2026-12-24 实时目录） */
function upstreamContextOf(raw) {
  const limit = raw?.context_limit
  if (limit && typeof limit === "object" && !Array.isArray(limit)) {
    const explicit = firstPositive(limit, ["context", "context_length", "max_input_tokens", "context_window", "max_context_tokens", "total_tokens"])
    if (explicit !== undefined) return explicit
    const input = firstPositive(limit, ["input", "input_tokens"])
    const output = firstPositive(limit, ["output", "output_tokens"])
    if (input !== undefined && output !== undefined) return input + output
    return input
  }
  return positiveInteger(limit)
    ?? firstPositive(raw, ["context_length", "max_input_tokens", "context_window", "max_context_tokens"])
}

function upstreamOutputOf(raw) {
  const limit = raw?.context_limit
  if (limit && typeof limit === "object" && !Array.isArray(limit)) {
    const nested = firstPositive(limit, ["output", "output_tokens", "max_output_tokens", "max_tokens"])
    if (nested !== undefined) return nested
  }
  return firstPositive(raw, ["max_output_tokens", "max_tokens", "max_completion_tokens", "output_limit"])
}

/** 图片输入能力：优先目录 capabilities.input.image（布尔/字符串布尔），缺省回退静态兜底表 */
function supportsImageInput(raw, rawId, id) {
  const capabilities = normalizedKeyMap(raw?.capabilities)
  const input = normalizedKeyMap(capabilities.get("input"))
  if (input.has("image")) {
    const value = input.get("image")
    if (typeof value === "boolean") return value
    if (flagOn(value)) return true
    if (flagOff(value)) return false
  }
  return VISION_MODELS.includes(rawId) || VISION_MODELS.includes(id)
}

export function normalizeModel(raw, options, legacyOptions) {
  const rawId = String(raw?.model ?? "").trim()
  if (!rawId) return undefined
  // 兼容旧签名 normalizeModel(raw, contextLength, options)：contextLength 不再作为兜底
  const resolvedOptions = typeof options === "number" ? legacyOptions ?? {} : options ?? legacyOptions ?? {}
  const { account, skipAvailability = false, skipAccountPlan = skipAvailability } = normalizeOptions(resolvedOptions)
  // 显式 hidden/disabled/status 永远排除；skipAvailability / skipAccountPlan 只放宽账号/套餐门槛
  if (isModelUnavailable(raw)) return undefined
  if (!skipAccountPlan && !isModelAllowedForAccount(raw, account)) return undefined
  const id = publicModelIdOf(rawId)
  const display = String(raw?.display_name ?? "").trim() || id
  // Known aliases use the local display table; unknown models keep upstream display_name.
  const name = DISPLAY_NAMES[id] ?? display
  const upstreamContext = upstreamContextOf(raw)
  const upstreamOutput = upstreamOutputOf(raw)
  const existingTag = typeof raw?.tag === "string" ? raw.tag : undefined
  return modelEntry({
    id,
    apiId: rawId,
    // 模型列表只显示名称，不把 ID 拼进去
    name,
    rate: rateOf(raw?.points_multiplier),
    description: raw?.description ? String(raw.description) : undefined,
    // 有真实值才写；没有上游真实值时省略 limit 字段
    context: upstreamContext,
    output: upstreamOutput,
    tag: existingTag,
    isDefault: raw?.is_default === true,
    // 目录 capabilities.input.image 优先；没有该字段时按静态兜底表，未知模型保守为 false
    vision: supportsImageInput(raw, rawId, id),
  })
}

export function modelMap(models, accountOrContext, legacyAccount) {
  const list = Array.isArray(models) ? models : []
  // 兼容旧签名 modelMap(models, contextLength, account)：数字参数不再作为窗口兜底
  const account = typeof accountOrContext === "number" || accountOrContext === undefined ? legacyAccount : accountOrContext
  const usable = {}
  for (const raw of list) {
    const entry = normalizeModel(raw, { account })
    if (entry) usable[entry.id] = entry
  }
  if (Object.keys(usable).length > 0) return usable
  // 过滤结果为空 → 只放宽账号/套餐门槛；显式 hidden/disabled/status 仍然排除
  const all = {}
  for (const raw of list) {
    const entry = normalizeModel(raw, { skipAccountPlan: true })
    if (entry) all[entry.id] = entry
  }
  return all
}

/** 一个模型 id 的候选形态：原值、公开 id、上游 raw id（剥掉 teleagent/ 前缀） */
export function modelIdVariants(value) {
  const raw = String(value ?? "").trim()
  if (!raw) return []
  return [...new Set([raw, publicModelIdOf(raw), apiModelIdOf(raw)].filter(Boolean))]
}

/** 显式不可用（hidden/disabled/status 等）条目的 raw id + 公开 id 集合（同时存小写便于稳健匹配） */
export function unavailableModelIds(models) {
  const ids = new Set()
  for (const raw of Array.isArray(models) ? models : []) {
    if (!isModelUnavailable(raw)) continue
    const rawId = String(raw?.model ?? "").trim()
    if (!rawId) continue
    for (const id of modelIdVariants(rawId)) {
      ids.add(id)
      ids.add(id.toLowerCase())
    }
  }
  return [...ids]
}

/** 请求/兜底条目是否命中账号目录里的显式不可用集合 */
export function isUnavailableModel(value, unavailable) {
  if (!unavailable) return false
  const set = unavailable instanceof Set ? unavailable : new Set(unavailable)
  if (set.size === 0) return false
  for (const id of modelIdVariants(value)) {
    if (set.has(id) || set.has(id.toLowerCase())) return true
  }
  return false
}

/** 失败抛错；成功但空表也抛（调用方退回缓存/兜底） */
export async function fetchCatalog({
  token,
  identity,
  fetchImpl = fetch,
  language = "zh-CN",
  account,
}) {
  const data = unwrapBusiness(
    await getJson(`${PATHS.models}?language=${encodeURIComponent(language)}`, { token, identity, fetchImpl }),
    "读取模型目录",
  )
  const rawModels = Array.isArray(data?.models) ? data.models : []
  const models = modelMap(rawModels, account)
  const unavailable = unavailableModelIds(rawModels)
  // 目录本身没有可用条目才抛；全部显式禁用/不可用时把禁用集合带回给调用方（列表仍为空，兜底也要剔除）
  if (Object.keys(models).length === 0 && unavailable.length === 0) throw new Error("模型目录为空")
  return { version: String(data?.version ?? ""), models, unavailable }
}
