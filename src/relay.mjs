// 对话通道：清洗请求体、透传响应、把上游错误整理成 OpenAI 形状。

import { CHAT_TIMEOUT, MAX_OUTPUT, fallbackModels, publicModelIdOf } from "./provider.mjs"
import { ApiError, CODES, asApiError, errorResponse } from "./errors.mjs"
import { postChat, uuidV7 } from "./client.mjs"
import { apiModelIdOf, rewriteJsonText, rewriteModelResponse } from "./echo-model.mjs"
import { aggregateSseCompletion, completionToSseText } from "./aggregate.mjs"
import { sanitizeMessageIdentities } from "./prompt-sanitize.mjs"
import { mapToolsForUpstream, restoreToolNamesInCompletion } from "./tool-map.mjs"
import { preflightCompletion, preflightMessages, reviewToolHistory } from "./safety.mjs"

// 3.3.0 Go runtime 接受的字段；白名单外字段会被上游整包拒绝。
const ALLOWED = new Set([
  "model",
  "messages",
  "stream",
  "temperature",
  "top_p",
  "max_tokens",
  "tools",
  "tool_choice",
  "tool_stream",
  "stream_options",
  // 上游接受：low 能显著缩短/关闭思维链（实测 reasoning_tokens 归零）
  "reasoning_effort",
])

/** 白名单 + `max_completion_tokens` 改名 + `max_tokens` 封顶 */
export function sanitizeChatBody(text, { reasoningEffort, phase2 = true } = {}) {
  let raw
  try {
    raw = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(`请求体不是合法 JSON：${String(text).slice(0, 200)}`, {
      status: 400,
      code: CODES.invalidRequest,
    })
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return text

  const cleaned = {}
  for (const [key, value] of Object.entries(raw)) {
    if (ALLOWED.has(key)) cleaned[key] = value
    else if (key === "max_completion_tokens" && cleaned.max_tokens === undefined) cleaned.max_tokens = value
  }
  if (typeof cleaned.max_tokens === "number" && cleaned.max_tokens > MAX_OUTPUT) {
    cleaned.max_tokens = MAX_OUTPUT
  }
  // 插件级默认思考档位；调用方显式传的 reasoning_effort 优先
  if (reasoningEffort && cleaned.reasoning_effort === undefined) {
    cleaned.reasoning_effort = reasoningEffort
  }
  if (cleaned.tool_stream === undefined) cleaned.tool_stream = true
  if (cleaned.stream_options === undefined) cleaned.stream_options = { include_usage: true }
  if (Array.isArray(cleaned.tools) && cleaned.tools.length > 0 && cleaned.tool_choice === undefined) {
    cleaned.tool_choice = "auto"
  }
  if (typeof cleaned.model === "string" && cleaned.model.trim()) {
    cleaned.model = apiModelIdOf(cleaned.model)
  }
  if (phase2 !== false) cleaned.messages = sanitizeMessageIdentities(cleaned.messages)
  return JSON.stringify(cleaned)
}

/** 有的客户端会把 max_tokens 设得比上游上限还大 */
export function isEmptyCompletion(text) {
  try {
    const choices = JSON.parse(text)?.choices
    if (!Array.isArray(choices) || choices.length === 0) return true
    return choices.every((choice) => {
      const message = choice?.message ?? {}
      return (
        !message.content
        && !message.reasoning_content
        && !(Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
      )
    })
  } catch {
    return false
  }
}

/** 40301/40104/40101 都是签名或头的问题，不是账号过期 */
export function isSigningError(json) {
  return ["40301", "40104", "40101"].includes(String(json?.code ?? ""))
}

function upstreamMessage(json, text) {
  const value = json?.message ?? json?.msg ?? json?.error?.message
  if (typeof value === "string" && value.trim()) return value.trim()
  return String(text ?? "").trim().slice(0, 300) || "上游没有给出错误信息"
}

function codeForStatus(status) {
  if (status === 400) return CODES.invalidRequest
  if (status === 401) return CODES.sessionExpired
  if (status === 404) return CODES.modelNotFound
  if (status === 429) return CODES.rateLimited
  if (status === 503) return CODES.upstreamUnavailable
  if (status === 504) return CODES.upstreamTimeout
  return CODES.upstreamError
}

/** 本地 /models（agent 有时会探），不打上游 */
export function modelsResponse(entries = fallbackModels()) {
  return new Response(
    JSON.stringify({
      object: "list",
      data: Object.values(entries).map((m) => ({
        id: m.id,
        object: "model",
        created: 0,
        owned_by: "teleagent",
        name: m.name,
      })),
    }),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
  )
}

function retryHeaders(response) {
  const headers = {}
  for (const name of ["retry-after", "retry-after-ms"]) {
    const value = response.headers.get(name)
    if (value) headers[name] = value
  }
  return headers
}

function cleanBodyHeaders(headers) {
  const next = new Headers(headers)
  next.delete("content-length")
  next.delete("content-encoding")
  return next
}

/** 上游响应 → 客户端 Response；stream 是请求里的 stream 标志，content-type 缺失时用它决定 SSE/JSON 改写 */
export async function toClientResponse(response, requestedModel = "", { stream = false } = {}) {
  const contentType = String(response.headers.get("content-type") ?? "")
  // 报错归属：非 2xx/错误页带实际发往上游的模型 id（头 x-magpie-error-model + 体 model/error.model）
  const errorModel = requestedModel ? apiModelIdOf(requestedModel) : ""
  const modelHeaders = (extra = {}) => (errorModel ? { "x-magpie-error-model": errorModel, ...extra } : extra)

  if (!response.ok) {
    const extra = retryHeaders(response)
    const text = await response.text()
    let json
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    if (isSigningError(json)) {
      return errorResponse(
        401,
        CODES.signingError,
        `${upstreamMessage(json, text)}（签名与上游不一致，不是账号问题）`,
        modelHeaders({ "X-Magpie-Sign-In": "kept", ...extra }),
        errorModel,
      )
    }
    const status = Number(response.status) || 502
    if (/html/i.test(contentType)) {
      return errorResponse(status, CODES.upstreamUnavailable, `上游返回了 HTML 错误页（HTTP ${status}）`, modelHeaders(extra), errorModel)
    }
    return errorResponse(
      status,
      codeForStatus(status),
      upstreamMessage(json, text),
      modelHeaders(status === 403 ? { "X-Magpie-Sign-In": "kept", ...extra } : extra),
      errorModel,
    )
  }

  if (/html/i.test(contentType)) {
    return errorResponse(401, CODES.sessionExpired, "token 已失效（上游返回登录页），请重新登录", modelHeaders(), errorModel)
  }

  if (!requestedModel) {
    const headers = cleanBodyHeaders(response.headers)
    if (stream || /event-stream/i.test(contentType)) {
      return new Response(response.body, { status: response.status, headers })
    }
    return new Response(await response.text(), { status: response.status, headers })
  }

  return rewriteModelResponse(response, requestedModel, { wantsStream: stream })
}

function requestedModelOf(body) {
  try {
    const value = JSON.parse(body)?.model
    return typeof value === "string" ? value : ""
  } catch {
    return ""
  }
}

/**
 * 繁忙（503）时是否值得原地再问一次。429 由 cooldown 管，这里只看上游忙。
 * 判断只看状态码与响应体：排队/繁忙是常见短时状态，而签名错、鉴权错、额度错（401/403/429）
 * 都不该在这里重试（重试也不会好，反而把账号打爆）。
 */
export function isBusyStatus(status) {
  return Number(status) === 503
}

/** 上游繁忙（503）时的重试节奏（毫秒）：第 n 次重试前等这一段。次数与等待由插件选项覆盖 */
export const BUSY_RETRY_DELAYS = Object.freeze([300, 700, 1500, 3000, 5000])

export const DEFAULT_BUSY_RETRIES = BUSY_RETRY_DELAYS.length

/** 插件选项 → 繁忙重试配置；默认跟官方客户端一样最多再问 5 次 */
export function busyRetryConfig(options) {
  const raw = options?.busyRetry && typeof options.busyRetry === "object" ? options.busyRetry : {}
  const countRaw = Number(raw.count ?? DEFAULT_BUSY_RETRIES)
  const count = Number.isInteger(countRaw) && countRaw > 0 ? Math.min(countRaw, 10) : 0
  const delays = Array.isArray(raw.delaysMs)
    ? raw.delaysMs.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0)
    : BUSY_RETRY_DELAYS
  // count 与 delays 取交集：第 n 次重试没有对应延时就不算重试
  const slots = Math.min(count, delays.length)
  return { count: slots, delays: delays.slice(0, slots) }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (!(ms > 0)) return resolve()
  const timer = setTimeout(() => {
    signal?.removeEventListener?.("abort", onAbort)
    resolve()
  }, ms)
  const onAbort = () => {
    clearTimeout(timer)
    reject(signal?.reason ?? new Error("aborted"))
  }
  if (signal?.aborted) return onAbort()
  signal?.addEventListener?.("abort", onAbort, { once: true })
})

async function nonstreamUpstreamResponse(response, requestedModel) {
  const contentType = String(response.headers.get("content-type") ?? "")
  const text = await response.text()
  const headers = cleanBodyHeaders(response.headers)
  const status = response.status
  const statusText = response.statusText
  const completed = { text, headers, status, statusText }

  // 上游固定回 SSE；非流式调用在本地聚合，绝不复用已读完的 Response。
  if (/html/i.test(contentType)) return completed
  const completion = aggregateSseCompletion(text, publicModelIdOf(requestedModel))
  if (completion || /event-stream/i.test(contentType)) {
    headers.set("content-type", "application/json; charset=utf-8")
    completed.text = JSON.stringify(completion ?? { object: "chat.completion", choices: [] })
    return completed
  }

  // 兼容上游/测试桩直接回 JSON：仍只保留一个最终 Response。
  if (text.trimStart().startsWith("{")) {
    try {
      const json = JSON.parse(text)
      if (Array.isArray(json?.choices)) {
        headers.set("content-type", "application/json; charset=utf-8")
        completed.text = rewriteJsonText(text, requestedModel)
      }
    } catch {}
  }
  return completed
}

function responseFromCompleted({ text, headers, status, statusText }) {
  return new Response(text, { status, statusText, headers })
}

async function phase2NonstreamUpstreamResponse(response, context) {
  const contentType = String(response.headers.get("content-type") ?? "")
  const text = await response.text()
  const headers = cleanBodyHeaders(response.headers)
  const status = response.status
  const statusText = response.statusText
  if (/html/i.test(contentType)) return { text, headers, status, statusText }

  let completion
  if (/event-stream/i.test(contentType)) {
    completion = aggregateSseCompletion(text, publicModelIdOf(context.requestedModel))
  } else if (text.trimStart().startsWith("{")) {
    try {
      const json = JSON.parse(text)
      if (Array.isArray(json?.choices)) completion = json
    } catch {}
  }

  if (completion) {
    await preflightCompletion({ ...context, completion })
    restoreToolNamesInCompletion(completion, context.toolNames.reverse)
    headers.set("content-type", "application/json; charset=utf-8")
    return { text: rewriteJsonText(JSON.stringify(completion), context.requestedModel), headers, status, statusText }
  }

  if (/event-stream/i.test(contentType)) {
    headers.set("content-type", "application/json; charset=utf-8")
    return { text: JSON.stringify({ object: "chat.completion", choices: [] }), headers, status, statusText }
  }
  throw new ApiError("TeleAgent 返回了无法识别的响应，已阻止输出", { status: 502, code: CODES.contentCheckFailed })
}

async function phase2StreamUpstreamResponse(response, context) {
  const contentType = String(response.headers.get("content-type") ?? "")
  const text = await response.text()
  const headers = cleanBodyHeaders(response.headers)
  const status = response.status
  const statusText = response.statusText

  let completion
  if (/event-stream/i.test(contentType)) {
    completion = aggregateSseCompletion(text, publicModelIdOf(context.requestedModel))
  } else if (text.trimStart().startsWith("{")) {
    try {
      const json = JSON.parse(text)
      if (Array.isArray(json?.choices)) completion = json
    } catch {}
  }

  if (completion) await preflightCompletion({ ...context, completion })
  if (/event-stream/i.test(contentType)) {
    if (!completion) {
      throw new ApiError("TeleAgent 流式响应无法聚合为聊天完成，已阻止输出", { status: 502, code: CODES.contentCheckFailed })
    }
    restoreToolNamesInCompletion(completion, context.toolNames.reverse)
    const output = completionToSseText(completion)
    return new Response(output, { status, statusText, headers })
  }
  if (completion) {
    restoreToolNamesInCompletion(completion, context.toolNames.reverse)
    headers.set("content-type", "application/json; charset=utf-8")
    return new Response(rewriteJsonText(JSON.stringify(completion), context.requestedModel), { status, statusText, headers })
  }
  throw new ApiError("TeleAgent 返回了无法识别的响应，已阻止输出", { status: 502, code: CODES.contentCheckFailed })
}

/** 整轮对话：上游固定流式；非流式本地聚合。繁忙重试复用链路 ID，每次尝试重新签名。 */
export async function relayChat({
  url,
  token,
  identity,
  body,
  stream,
  signal,
  fetchImpl = fetch,
  busyRetry = busyRetryConfig(),
  appVersion,
  gatewayApiKey,
  phase2 = { enabled: false },
}) {
  const requestedModel = requestedModelOf(body)
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new ApiError("请求体不是合法 JSON", { status: 400, code: CODES.invalidRequest })
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError("请求体必须是 JSON 对象", { status: 400, code: CODES.invalidRequest })
  }

  const toolNames = phase2.enabled ? mapToolsForUpstream(parsed) : { forward: new Map(), reverse: new Map(), descriptions: new Map() }
  // stream 只影响客户端响应形态；真正发往上游的字节在签名前固定为流式。
  const upstreamBody = JSON.stringify({ ...parsed, stream: true })
  const nowMs = Date.now()
  const ids = {
    messageId: `msg_${uuidV7(nowMs)}`,
    assistantMessageId: `msg_${uuidV7(nowMs)}`,
    sessionId: `ses_${uuidV7(nowMs)}`,
    queryId: `q_${uuidV7(nowMs)}`,
    requestId: uuidV7(nowMs),
    taskId: uuidV7(nowMs),
  }

  if (phase2.enabled) {
    await preflightMessages({
      token,
      messages: parsed.messages,
      sessionId: ids.sessionId,
      userMessageId: ids.messageId,
      assistantMessageId: ids.assistantMessageId,
      fetchImpl,
      signal,
      phase2,
    })
    await reviewToolHistory({
      token,
      identity,
      appVersion,
      sessionId: ids.sessionId,
      messageId: ids.messageId,
      messages: parsed.messages,
      tools: parsed.tools,
      workspacePath: phase2.workspacePath,
      fetchImpl,
      signal,
      phase2,
    })
  }

  const send = () => postChat({ url, token, identity, body: upstreamBody, signal, fetchImpl, appVersion, gatewayApiKey, ...ids })
  let response = await send()

  // 上游繁忙：按配置的退避原地再问；签名与消息/会话 id 复用，确保幂等
  for (const delay of busyRetry?.delays ?? []) {
    if (!isBusyStatus(response.status)) break
    await sleep(delay, signal)
    response = await send()
  }

  const contentType = String(response.headers.get("content-type") ?? "")
  if (!response.ok || /html/i.test(contentType)) {
    return toClientResponse(response, requestedModel, { stream })
  }

  if (phase2.enabled) {
    const context = {
      token,
      identity,
      appVersion,
      sessionId: ids.sessionId,
      assistantMessageId: ids.assistantMessageId,
      requestedModel,
      tools: parsed.tools,
      toolNames,
      workspacePath: phase2.workspacePath,
      fetchImpl,
      signal,
      phase2,
    }
    if (stream) return phase2StreamUpstreamResponse(response, context)

    let completed = await phase2NonstreamUpstreamResponse(response, context)
    if (!isEmptyCompletion(completed.text)) return responseFromCompleted(completed)

    const retried = await send()
    if (!retried.ok) return toClientResponse(retried, requestedModel, { stream: false })
    completed = await phase2NonstreamUpstreamResponse(retried, context)
    if (!isEmptyCompletion(completed.text)) return responseFromCompleted(completed)
    return errorResponse(503, CODES.upstreamUnavailable, "上游连续两次返回空响应，请稍后重试", {}, requestedModel ? apiModelIdOf(requestedModel) : "")
  }

  if (stream) return toClientResponse(response, requestedModel, { stream })
  let completed = await nonstreamUpstreamResponse(response, requestedModel)
  if (!isEmptyCompletion(completed.text)) return responseFromCompleted(completed)

  const retried = await send()
  if (!retried.ok) return toClientResponse(retried, requestedModel, { stream: false })
  completed = await nonstreamUpstreamResponse(retried, requestedModel)
  if (!isEmptyCompletion(completed.text)) return responseFromCompleted(completed)
  return errorResponse(503, CODES.upstreamUnavailable, "上游连续两次返回空响应，请稍后重试", {}, requestedModel ? apiModelIdOf(requestedModel) : "")
}

export function chatSignal(signal) {
  const signals = [AbortSignal.timeout(CHAT_TIMEOUT)]
  if (signal) signals.push(signal)
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0]
}

export function errorToResponse(error) {
  const err = asApiError(error)
  return errorResponse(err.status || 502, err.code || CODES.upstreamError, err.message, {
    ...(err.code === CODES.signingError ? { "X-Magpie-Sign-In": "kept" } : {}),
  })
}
