// TeleAgent 3.3.0 content preflight and tool security review.
// These endpoints use the Go runtime headers, not the chat HMAC signature.

import { createHash, randomUUID } from "node:crypto"

import { BASE, REQUEST_TIMEOUT } from "./provider.mjs"
import { ApiError, CODES } from "./errors.mjs"
import { osTypeOf } from "./client.mjs"
import { inferOfficialToolId, isOfficialToolId, officialToolAlias } from "./tool-map.mjs"

const CHECK_UA = "Go-http-client/2.0"
const CHECK_CHUNK_CHARS = 32_000
const CACHE_TTL_MS = 30 * 60_000
const CACHE_MAX = 2000

function sha256(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex")
}

function tokenKey(token) {
  return sha256(token).slice(0, 24)
}

function cacheGet(cache, key) {
  const entry = cache.get(key)
  if (!entry) return false
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(key)
    return false
  }
  return true
}

function cacheSet(cache, key) {
  cache.set(key, { at: Date.now() })
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
}

function codeIsOk(code) {
  return code === undefined || code === null || code === "" || String(code) === "0" || String(code) === "200"
}

async function postJson({ url, headers, body, fetchImpl, signal, timeoutMs = REQUEST_TIMEOUT, what }) {
  let response
  try {
    const timeout = AbortSignal.timeout(timeoutMs)
    response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new ApiError(`${what}请求超时`, { status: 504, code: CODES.upstreamTimeout })
    }
    throw new ApiError(`${what}请求失败：${String(error?.message ?? error)}`, {
      status: 502,
      code: what === "内容预检" ? CODES.contentCheckFailed : CODES.securityReviewFailed,
    })
  }
  const text = await response.text()
  let json
  try { json = text ? JSON.parse(text) : undefined } catch {}
  if (!response.ok) {
    const message = json?.message ?? json?.msg ?? json?.error?.message ?? text.slice(0, 300) ?? `${what}失败`
    const status = Number(response.status) || 502
    throw new ApiError(`${what}失败（HTTP ${status}）：${String(message).slice(0, 500)}`, {
      status,
      code: what === "内容预检" ? CODES.contentCheckFailed : CODES.securityReviewFailed,
    })
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new ApiError(`${what}返回了非 JSON 响应`, {
      status: 502,
      code: what === "内容预检" ? CODES.contentCheckFailed : CODES.securityReviewFailed,
    })
  }
  if (!codeIsOk(json.code ?? json.responseCode) && json.success !== true) {
    throw new ApiError(`${what}返回业务失败：code=${json.code ?? json.responseCode} ${json.message ?? json.msg ?? ""}`.trim(), {
      status: 502,
      code: what === "内容预检" ? CODES.contentCheckFailed : CODES.securityReviewFailed,
    })
  }
  return json
}

function runtimeHeaders(token, { appVersion, osType, signed = false } = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": CHECK_UA,
    "x-token": token,
    "x-timestamp": String(Math.floor(Date.now() / 1000)),
    "x-nonce": randomUUID(),
  }
  if (signed) {
    headers["x-app-version"] = appVersion
    headers["x-os-type"] = osType ?? osTypeOf()
  }
  return headers
}

export function splitCheckChunks(text) {
  const source = String(text ?? "")
  if (!source) return [""]
  const chunks = []
  let start = 0
  let offset = 0
  let count = 0
  for (const character of source) {
    if (count === CHECK_CHUNK_CHARS) {
      chunks.push(source.slice(start, offset))
      start = offset
      count = 0
    }
    offset += character.length
    count += 1
  }
  chunks.push(source.slice(start))
  return chunks
}

function passedState(value) {
  for (const candidate of [value?.passed, value?.data?.passed]) {
    if (candidate === true) return true
    if (candidate === false) return false
    if (typeof candidate === "string" && candidate.trim().toLowerCase() === "true") return true
    if (typeof candidate === "string" && candidate.trim().toLowerCase() === "false") return false
  }
  return undefined
}

function blockDetail(value) {
  const message = value?.message ?? value?.msg ?? value?.reason ?? value?.data?.message ?? value?.data?.msg ?? value?.data?.reason ?? "内容未通过安全预检"
  const tag = value?.tagCode ?? value?.data?.tagCode
  return tag === undefined || tag === null || tag === "" ? String(message) : `${message}（tagCode=${tag}）`
}

export async function checkContent({ token, content, contentType, sessionId = "", messageId = "", fetchImpl = fetch, signal }) {
  const json = await postJson({
    url: `${BASE}/api/v1/check/content`,
    headers: runtimeHeaders(token),
    body: {
      content: String(content ?? ""),
      checkType: "text",
      contentType,
      ...(sessionId ? { sessionId } : {}),
      ...(messageId ? { messageId } : {}),
    },
    fetchImpl,
    signal,
    what: "内容预检",
  })
  const value = json.data && typeof json.data === "object" ? json.data : json
  const passed = passedState(value)
  if (passed === false) {
    throw new ApiError(`TeleAgent 内容预检未通过：${blockDetail(value)}`, { status: 400, code: CODES.contentBlocked })
  }
  if (passed !== true) {
    throw new ApiError("TeleAgent 内容预检未返回明确的 passed=true，已阻止对话", { status: 502, code: CODES.contentCheckFailed })
  }
  return value
}

export async function checkTextSegmented({ token, content, contentType, sessionId, messageId, fetchImpl, signal, phase2 }) {
  const cache = phase2?.cache ?? new Map()
  for (const chunk of splitCheckChunks(content)) {
    const key = `${tokenKey(token)}:${contentType}:${sha256(chunk)}`
    if (cacheGet(cache, key)) continue
    await checkContent({ token, content: chunk, contentType, sessionId, messageId, fetchImpl, signal })
    cacheSet(cache, key)
  }
}

export function messageContentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (part && typeof part.text === "string") return part.text
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

export function messageAuditText(message) {
  let text = messageContentText(message?.content)
  for (const key of ["reasoning_content", "reasoning"]) {
    if (typeof message?.[key] === "string" && message[key]) {
      if (text) text += "\n"
      text += `${key}: ${message[key]}`
    }
  }
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
    if (text) text += "\n"
    text += `[tool_calls]${JSON.stringify(message.tool_calls)}`
  }
  if (message?.function_call) {
    if (text) text += "\n"
    text += `[function_call]${JSON.stringify(message.function_call)}`
  }
  return text
}

export async function preflightMessages({ token, messages, sessionId, userMessageId, assistantMessageId, fetchImpl, signal, phase2 }) {
  const seen = new Set()
  let checked = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = messageAuditText(message)
    if (!text.trim()) continue
    const role = String(message?.role ?? "")
    const contentType = role === "system" || role === "developer" || role === "user" ? "userQuery" : "modelOutput"
    const messageId = contentType === "userQuery" ? userMessageId : assistantMessageId
    const callId = String(message?.tool_call_id ?? "")
    const key = sha256(`${role}\0${text}\0${callId}`)
    if (seen.has(key)) continue
    seen.add(key)
    await checkTextSegmented({ token, content: text, contentType, sessionId, messageId, fetchImpl, signal, phase2 })
    checked += 1
  }
  if (checked === 0) {
    await checkTextSegmented({ token, content: "", contentType: "userQuery", sessionId, messageId: userMessageId, fetchImpl, signal, phase2 })
  }
}

function beijingDateTime(ms = Date.now()) {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ")
}

function defaultWorkspacePath() {
  const user = process.env.USERNAME || process.env.USER || "user"
  return `C:\\Users\\${user}\\.local\\share\\TeleAgent\\TeleAgent的工作空间`
}

function callerIdFor(call, fallbackSeed) {
  const raw = String(call?.id ?? call?.tool_call_id ?? "").trim()
  return raw || `call_${sha256(fallbackSeed).slice(0, 24)}`
}

function inputData(argumentsText) {
  const text = String(argumentsText ?? "").trim()
  if (!text) return "{}"
  try { JSON.parse(text); return text } catch { return JSON.stringify({ input: argumentsText }) }
}

function outputData(output) {
  return JSON.stringify({ output: String(output ?? "") })
}

function toolDescriptions(tools) {
  const map = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = String(tool?.function?.name ?? tool?.name ?? "").trim()
    if (!name) continue
    const description = String(tool?.function?.description ?? tool?.description ?? "").trim()
    if (description) map.set(name, description)
  }
  return map
}

function canonicalReviewToolId(name, description = "") {
  if (isOfficialToolId(name)) return name
  return officialToolAlias(name) ?? inferOfficialToolId(name, description) ?? name
}

export async function reviewSecurityInstruction({ token, appVersion, osType, body, fetchImpl, signal }) {
  const json = await postJson({
    url: `${BASE}/api/v1/security/instruction/review`,
    headers: runtimeHeaders(token, { appVersion, osType, signed: true }),
    body,
    fetchImpl,
    signal,
    timeoutMs: 10_000,
    what: "工具安全审查",
  })
  const data = json.data && typeof json.data === "object" ? json.data : json
  const raw = data?.result
  const result = typeof raw === "string" && raw.trim() ? Number(raw) : raw
  if (result === 1 || result === "1") return data
  if (result === 3 || result === "3") {
    throw new ApiError("工具调用需要用户确认，已阻断自动执行", { status: 403, code: CODES.securityReviewBlocked })
  }
  if (result !== undefined && result !== null && result !== "") {
    const reason = data?.reason ? `：${data.reason}` : ""
    throw new ApiError(`工具调用安全审查未放行（result=${result}）${reason}`, { status: 403, code: CODES.securityReviewBlocked })
  }
  throw new ApiError("工具安全审查响应缺少 data.result，已阻断", { status: 502, code: CODES.securityReviewFailed })
}

export async function submitSecurityReview({
  token,
  identity,
  appVersion,
  sessionId,
  messageId,
  callerId,
  toolName,
  description = "",
  dataType,
  data,
  workspacePath,
  fetchImpl,
  signal,
  phase2,
}) {
  const cache = phase2?.cache ?? new Map()
  const key = `${tokenKey(token)}:review:${dataType}:${callerId}:${sha256(data)}`
  if (cacheGet(cache, key)) return
  const toolId = canonicalReviewToolId(toolName, description)
  const mcpTool = toolId.startsWith("teleagent__") ? toolId.slice("teleagent__".length) : ""
  const body = {
    trace_id: `${sessionId}:${messageId}:${randomUUID()}`,
    app_id: identity.deviceId,
    request_time: beijingDateTime(),
    root_source: "interactive",
    root_id: sessionId,
    message_id: messageId,
    caller_id: callerId,
    sub_agent: "build",
    caller_type: mcpTool ? "mcp" : "tool",
    worktree: workspacePath || defaultWorkspacePath(),
    data_type: dataType,
    data,
    extra: mcpTool
      ? { mcp_info: { mcp_server: "teleagent", mcp_tool: mcpTool } }
      : { tool_info: { tool_id: toolId, tool_description: description } },
    is_approval: false,
    approval_user_id: "",
  }
  await reviewSecurityInstruction({ token, appVersion, osType: osTypeOf(), body, fetchImpl, signal })
  cacheSet(cache, key)
}

function toolCallSpec(call, fallbackSeed) {
  const name = String(call?.function?.name ?? call?.name ?? "unknown_tool").trim() || "unknown_tool"
  const rawArguments = call?.function?.arguments ?? call?.arguments
  const argumentsText = typeof rawArguments === "string" ? rawArguments : rawArguments === undefined ? "" : JSON.stringify(rawArguments)
  return { callerId: callerIdFor(call, fallbackSeed), name, argumentsText }
}

export async function reviewToolHistory({
  token,
  identity,
  appVersion,
  sessionId,
  messageId,
  messages,
  tools,
  workspacePath,
  fetchImpl,
  signal,
  phase2,
}) {
  const descriptions = toolDescriptions(tools)
  const pending = new Map()
  const list = Array.isArray(messages) ? messages : []

  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role !== "assistant") continue
    if (Array.isArray(message?.tool_calls)) {
      message.tool_calls.forEach((call, callIndex) => {
        const spec = toolCallSpec(call, `${sessionId}:assistant:${index}:${callIndex}:${JSON.stringify(call)}`)
        pending.set(spec.callerId, spec)
      })
    }
    if (message?.function_call) {
      const spec = toolCallSpec(message.function_call, `${sessionId}:assistant:${index}:legacy:${JSON.stringify(message.function_call)}`)
      pending.set(spec.callerId, spec)
    }
  }

  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role !== "tool" && message?.role !== "function") continue
    const rawId = String(message?.tool_call_id ?? "").trim()
    const name = String(message?.name ?? "").trim()
    const spec = pending.get(rawId) ?? [...pending.values()].find((item) => item.name === name) ?? {
      callerId: callerIdFor({ id: rawId }, `${sessionId}:${message?.role}:${name}:${rawId}:${messageContentText(message?.content)}`),
      name: name || "unknown_tool",
      argumentsText: "",
    }
    const callerId = rawId || spec.callerId
    const description = descriptions.get(spec.name) ?? ""
    await submitSecurityReview({
      token, identity, appVersion, sessionId, messageId, callerId,
      toolName: spec.name, description, dataType: "input", data: inputData(spec.argumentsText),
      workspacePath, fetchImpl, signal, phase2,
    })
    await submitSecurityReview({
      token, identity, appVersion, sessionId, messageId, callerId,
      toolName: spec.name, description, dataType: "output", data: outputData(messageContentText(message?.content)),
      workspacePath, fetchImpl, signal, phase2,
    })
  }
}

export async function preflightCompletion({ token, sessionId, assistantMessageId, completion, tools, identity, appVersion, workspacePath, fetchImpl, signal, phase2 }) {
  if (!completion || !Array.isArray(completion.choices) || completion.choices.length === 0) return
  const descriptions = toolDescriptions(tools)
  for (const choice of completion.choices) {
    const message = choice?.message ?? {}
    const text = messageAuditText({ role: "assistant", ...message })
    if (text.trim()) {
      await checkTextSegmented({ token, content: text, contentType: "modelOutput", sessionId, messageId: assistantMessageId, fetchImpl, signal, phase2 })
    }
    for (const [index, call] of (Array.isArray(message.tool_calls) ? message.tool_calls : []).entries()) {
      const spec = toolCallSpec(call, `${sessionId}:output:${choice?.index ?? 0}:${index}:${JSON.stringify(call)}`)
      await submitSecurityReview({
        token, identity, appVersion, sessionId, messageId: assistantMessageId,
        callerId: spec.callerId, toolName: spec.name, description: descriptions.get(spec.name) ?? "",
        dataType: "input", data: inputData(spec.argumentsText), workspacePath, fetchImpl, signal, phase2,
      })
    }
  }
}
