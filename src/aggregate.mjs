// Aggregate an upstream OpenAI SSE stream into one non-streaming chat completion.

import { ApiError, CODES } from "./errors.mjs"

function ssePayloads(text) {
  const payloads = []
  for (const block of String(text ?? "").split(/\r?\n\r?\n/u)) {
    const values = []
    let event = ""
    for (const line of block.split(/\r?\n/u)) {
      if (line === "data") values.push("")
      else if (line.startsWith("data:")) values.push(line.slice(5).replace(/^ /u, ""))
      else if (line.startsWith("event:")) event = line.slice(6).replace(/^ /u, "").trim()
    }
    if (values.length === 0) continue
    const value = values.join("\n").trim()
    if (!value || value === "[DONE]") continue
    let payload
    try {
      payload = JSON.parse(value)
    } catch {
      continue
    }
    if (event === "error" && !payload?.error && payload?.success !== false) {
      throw new ApiError(errorMessage(payload), { status: errorStatus(payload), code: CODES.upstreamError })
    }
    payloads.push(payload)
  }
  return payloads
}

function errorMessage(json) {
  const value = json?.error?.message ?? json?.error?.msg ?? (typeof json?.error === "string" ? json.error : undefined)
    ?? json?.message ?? json?.msg ?? "上游返回了流式错误"
  return String(value).slice(0, 500)
}

function errorStatus(payload) {
  for (const value of [payload?.error?.status, payload?.status, payload?.code]) {
    const status = Number(value)
    if (Number.isInteger(status) && status >= 400 && status <= 599) return status
  }
  return 502
}

function isErrorPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  if (payload.error || payload.success === false || payload.object === "error") return true
  if (payload.type === "error" || String(payload.type ?? "").endsWith("_error")) return true
  return !Array.isArray(payload.choices) && payload.code !== undefined && Boolean(payload.message ?? payload.msg)
}

function choiceState(choice, index) {
  const delta = choice?.delta ?? choice?.message ?? {}
  const state = {
    index: Number.isInteger(choice?.index) ? choice.index : index,
    message: { role: typeof delta.role === "string" ? delta.role : "assistant", content: "" },
    finish_reason: null,
    tools: new Map(),
    sawReasoning: false,
  }
  return state
}

function appendChoice(state, choice) {
  const delta = choice?.delta ?? choice?.message ?? {}
  if (typeof delta.role === "string" && delta.role) state.message.role = delta.role
  if (typeof delta.content === "string") state.message.content += delta.content
  if (typeof delta.reasoning_content === "string") {
    state.message.reasoning_content = (state.message.reasoning_content ?? "") + delta.reasoning_content
    state.sawReasoning = true
  }
  if (choice?.finish_reason !== undefined && choice?.finish_reason !== null) state.finish_reason = choice.finish_reason

  if (Array.isArray(delta.tool_calls)) {
    delta.tool_calls.forEach((tool, position) => {
      const toolIndex = Number.isInteger(tool?.index) ? tool.index : position
      const current = state.tools.get(toolIndex) ?? { id: "", type: "function", function: { name: "", arguments: "" } }
      if (tool?.id) current.id = tool.id
      if (tool?.type) current.type = tool.type
      if (typeof tool?.function?.name === "string") current.function.name += tool.function.name
      if (typeof tool?.function?.arguments === "string") current.function.arguments += tool.function.arguments
      state.tools.set(toolIndex, current)
    })
  }
}

export function aggregateSseCompletion(text, requestedModel = "") {
  const payloads = ssePayloads(text)
  if (payloads.length === 0) return undefined

  let base
  let usage
  const choices = new Map()
  for (const payload of payloads) {
    if (isErrorPayload(payload)) {
      throw new ApiError(errorMessage(payload), {
        status: errorStatus(payload),
        code: CODES.upstreamError,
      })
    }
    if (!base && payload && typeof payload === "object" && !Array.isArray(payload)) {
      base = {}
      for (const [key, value] of Object.entries(payload)) {
        if (key !== "choices" && key !== "usage") base[key] = value
      }
    }
    if (payload?.usage && typeof payload.usage === "object") usage = payload.usage
    if (!Array.isArray(payload?.choices)) continue
    payload.choices.forEach((choice, index) => {
      const choiceIndex = Number.isInteger(choice?.index) ? choice.index : index
      let state = choices.get(choiceIndex)
      if (!state) {
        state = choiceState(choice, choiceIndex)
        choices.set(choiceIndex, state)
      }
      appendChoice(state, choice)
    })
  }

  if (choices.size === 0) return undefined
  const result = {
    ...(base ?? {}),
    object: "chat.completion",
    choices: [...choices.values()]
      .sort((a, b) => a.index - b.index)
      .map((state) => {
        if (!state.sawReasoning) delete state.message.reasoning_content
        if (state.tools.size > 0) state.message.tool_calls = [...state.tools.entries()].sort((a, b) => a[0] - b[0]).map(([, tool]) => tool)
        return { index: state.index, message: state.message, finish_reason: state.finish_reason }
      }),
  }
  if (requestedModel) result.model = requestedModel
  if (usage) result.usage = usage
  return result
}

export function completionToSseText(completion) {
  if (!completion || !Array.isArray(completion.choices) || completion.choices.length === 0) return ""
  const base = {}
  for (const [key, value] of Object.entries(completion)) {
    if (key !== "choices" && key !== "usage") base[key] = value
  }
  base.object = "chat.completion.chunk"
  const events = []
  for (const choice of completion.choices) {
    const message = choice?.message ?? {}
    const delta = { role: message.role ?? "assistant", content: message.content ?? "" }
    if (message.reasoning_content !== undefined) delta.reasoning_content = message.reasoning_content
    events.push({ ...base, choices: [{ index: choice.index ?? 0, delta, finish_reason: null }] })
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      events.push({
        ...base,
        choices: [{
          index: choice.index ?? 0,
          delta: { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) },
          finish_reason: null,
        }],
      })
    }
    events.push({ ...base, choices: [{ index: choice.index ?? 0, delta: {}, finish_reason: choice.finish_reason ?? "stop" }] })
  }
  if (completion.usage) events.push({ ...base, choices: [], usage: completion.usage })
  events.push("[DONE]")
  return events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`).join("\n\n") + "\n\n"
}
