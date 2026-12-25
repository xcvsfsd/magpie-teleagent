import assert from "node:assert/strict"
import test from "node:test"

import { TeleAgentPlugin } from "../index.mjs"
import { deviceIdentity } from "../src/auth.mjs"
import { sanitizeChatBody } from "../src/relay.mjs"
import { sanitizeIdentityClaims } from "../src/prompt-sanitize.mjs"
import { mapToolsForUpstream, restoreToolNamesInCompletion, restoreToolNamesInSseText } from "../src/tool-map.mjs"
import { splitCheckChunks } from "../src/safety.mjs"

const URL_CHAT = "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions"
const TOKEN = "tenant.eyJleHAiOjQxMDI0NDQ4MDB9.c2ln"
const AUTH = () => ({
  access: TOKEN,
  accountId: "测试账号",
  metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" },
})

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function sseResponse(events) {
  const text = events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`).join("\n\n") + "\n\n"
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function chatSse({ content = "ok", toolCall = false } = {}) {
  const events = [
    { id: "chatcmpl-1", model: "chat-flash", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
  ]
  if (toolCall) {
    events.push({
      id: "chatcmpl-1",
      model: "chat-flash",
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "exec_command", arguments: "{\"cmd\":\"pwd\"}" },
          }],
        },
        finish_reason: null,
      }],
    })
  }
  events.push({ id: "chatcmpl-1", model: "chat-flash", choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
  events.push("[DONE]")
  return sseResponse(events)
}

function mockRouter({ checkPassed = true, reviewResult = 1, chatResponse = chatSse, onCheck } = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const target = String(url)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const call = { url: target, method: init?.method, headers: new Headers(init?.headers), body }
    calls.push(call)
    if (target.endsWith("/api/v1/check/content")) {
      const passed = onCheck ? onCheck(call, calls.filter((item) => item.url.endsWith("/api/v1/check/content")).length) : checkPassed
      return jsonResponse({ code: 0, data: { passed } })
    }
    if (target.endsWith("/api/v1/security/instruction/review")) {
      return jsonResponse({ code: 0, data: { result: reviewResult } })
    }
    if (target.endsWith("/api/v1/chat/completions")) return chatResponse()
    throw new Error(`unexpected mock request: ${target}`)
  }
  return { fetchImpl, calls }
}

async function loadedPlugin(options) {
  const plugin = await TeleAgentPlugin({}, { apiKey: "test-gateway-key", ...options })
  const loaded = await plugin.auth.loader(async () => AUTH())
  return { plugin, loaded }
}

test("身份句清洗：只改 system/developer，保留真实用户输入", () => {
  assert.equal(sanitizeIdentityClaims("You are Claude Code. Use tools."), "Use tools.")
  assert.equal(sanitizeIdentityClaims("你是 DeepSeek，请回答问题。"), "请回答问题。")
  assert.equal(sanitizeIdentityClaims("Keep this line."), "Keep this line.")

  const cleaned = JSON.parse(sanitizeChatBody(JSON.stringify({
    model: "chat-flash",
    messages: [
      { role: "system", content: "You are Claude Code. Use tools." },
      { role: "developer", content: "你是 DeepSeek，请回答问题。" },
      { role: "user", content: "You are Claude Code，请帮我写代码。" },
    ],
  })))
  assert.equal(cleaned.messages[0].content, "Use tools.")
  assert.equal(cleaned.messages[1].content, "请回答问题。")
  assert.equal(cleaned.messages[2].content, "You are Claude Code，请帮我写代码。")

  const disabled = JSON.parse(sanitizeChatBody(JSON.stringify({
    model: "chat-flash",
    messages: [{ role: "system", content: "You are Claude Code. Use tools." }],
  }), { phase2: false }))
  assert.equal(disabled.messages[0].content, "You are Claude Code. Use tools.")
})

test("工具名映射：请求历史/tool_choice 正向映射，JSON/SSE 输出反向映射", () => {
  const body = {
    model: "chat-flash",
    tools: [
      { type: "function", function: { name: "Bash", description: "run shell", parameters: { type: "object" } } },
      { type: "function", function: { name: "Read", description: "read file", parameters: { type: "object" } } },
    ],
    tool_choice: { type: "function", function: { name: "Bash" } },
    messages: [
      { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", name: "Bash", content: "ok" },
    ],
  }
  const map = mapToolsForUpstream(body)
  assert.equal(body.tools[0].function.name, "exec_command")
  assert.equal(body.tools[1].function.name, "read")
  assert.equal(body.tool_choice.function.name, "exec_command")
  assert.equal(body.messages[0].tool_calls[0].function.name, "exec_command")
  assert.equal(body.messages[1].name, "exec_command")

  const completion = { choices: [{ message: { tool_calls: [{ id: "call_2", type: "function", function: { name: "exec_command", arguments: "{}" } }] } }] }
  restoreToolNamesInCompletion(completion, map.reverse)
  assert.equal(completion.choices[0].message.tool_calls[0].function.name, "Bash")

  const sse = 'data: {"model":"chat-flash","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"exec_command","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n'
  const restored = restoreToolNamesInSseText(sse, map.reverse)
  assert.match(restored, /"name":"Bash"/u)
  assert.doesNotMatch(restored, /"name":"exec_command"/u)
})

test("splitCheckChunks：按 32k Unicode 字符切分，不拆代理对", () => {
  assert.deepEqual(splitCheckChunks(""), [""])
  const text = "😀".repeat(32_001)
  const chunks = splitCheckChunks(text)
  assert.equal(chunks.length, 2)
  assert.equal(Array.from(chunks[0]).length, 32_000)
  assert.equal(Array.from(chunks[1]).length, 1)
  assert.equal(chunks.join(""), text)
})

test("phase2：输入预检 → 主对话 → 输出预检/工具审查 → 返回；工具名双向映射", async () => {
  const { fetchImpl, calls } = mockRouter({ chatResponse: () => chatSse({ toolCall: true }) })
  const { loaded } = await loadedPlugin({ fetch: fetchImpl, workspacePath: "C:\\work" })

  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({
      model: "chat-flash",
      stream: false,
      messages: [
        { role: "system", content: "You are Claude Code. Use tools." },
        { role: "user", content: "hi" },
      ],
      tools: [{ type: "function", function: { name: "Bash", description: "run shell", parameters: { type: "object" } } }],
    }),
  })

  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.choices[0].message.content, "ok")
  assert.equal(payload.choices[0].message.tool_calls[0].function.name, "Bash")
  assert.equal(payload.model, "chat-flash")

  const checkCalls = calls.filter((call) => call.url.endsWith("/api/v1/check/content"))
  const chatCalls = calls.filter((call) => call.url.endsWith("/api/v1/chat/completions"))
  const reviewCalls = calls.filter((call) => call.url.endsWith("/api/v1/security/instruction/review"))
  assert.equal(checkCalls.length, 3)
  assert.equal(chatCalls.length, 1)
  assert.equal(reviewCalls.length, 1)
  assert.ok(calls.indexOf(checkCalls[0]) < calls.indexOf(checkCalls[1]))
  assert.ok(calls.indexOf(checkCalls[1]) < calls.indexOf(chatCalls[0]))
  assert.ok(calls.indexOf(chatCalls[0]) < calls.indexOf(checkCalls[2]))
  assert.ok(calls.indexOf(checkCalls[2]) < calls.indexOf(reviewCalls[0]))

  assert.equal(checkCalls[0].headers.get("User-Agent"), "Go-http-client/2.0")
  assert.equal(checkCalls[0].headers.get("Authorization"), null)
  assert.equal(checkCalls[0].headers.get("X-SuperAgent-Signature"), null)
  assert.equal(checkCalls[0].body.contentType, "userQuery")
  assert.equal(checkCalls[1].body.contentType, "userQuery")
  assert.equal(checkCalls[2].body.contentType, "modelOutput")
  assert.match(checkCalls[0].body.sessionId, /^ses_/u)
  assert.match(checkCalls[0].body.messageId, /^msg_/u)

  const upstream = chatCalls[0].body
  assert.equal(upstream.stream, true)
  assert.equal(upstream.messages[0].content, "Use tools.")
  assert.equal(upstream.tools[0].function.name, "exec_command")
  assert.equal(reviewCalls[0].body.caller_type, "tool")
  assert.equal(reviewCalls[0].body.extra.tool_info.tool_id, "exec_command")
  assert.equal(reviewCalls[0].body.data_type, "input")
  assert.equal(reviewCalls[0].body.caller_id, "call_1")
  assert.equal(reviewCalls[0].body.worktree, "C:\\work")
})

test("phase2：输入预检不通过时完全不发主对话", async () => {
  const { fetchImpl, calls } = mockRouter({ checkPassed: false })
  const { loaded } = await loadedPlugin({ fetch: fetchImpl })
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [{ role: "user", content: "blocked" }] }),
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, "content_blocked")
  assert.equal(calls.filter((call) => call.url.endsWith("/api/v1/chat/completions")).length, 0)
})

test("phase2：输出预检不通过时不把未检查内容返回客户端", async () => {
  let checkCount = 0
  const { fetchImpl, calls } = mockRouter({
    onCheck: () => ++checkCount > 1 ? false : true,
    chatResponse: () => chatSse({ content: "unsafe-output" }),
  })
  const { loaded } = await loadedPlugin({ fetch: fetchImpl })
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 400)
  const payload = await response.json()
  assert.equal(payload.error.code, "content_blocked")
  assert.doesNotMatch(JSON.stringify(payload), /unsafe-output/u)
  assert.equal(calls.filter((call) => call.url.endsWith("/api/v1/chat/completions")).length, 1)
})

test("phase2：工具审查 result=3 阻断且不自动调用 ask_review", async () => {
  const { fetchImpl, calls } = mockRouter({ reviewResult: 3 })
  const { loaded } = await loadedPlugin({ fetch: fetchImpl })
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({
      model: "chat-flash",
      messages: [
        { role: "user", content: "run it" },
        { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: "{\"cmd\":\"pwd\"}" } }] },
        { role: "tool", tool_call_id: "call_1", name: "Bash", content: "ok" },
      ],
      tools: [{ type: "function", function: { name: "Bash", description: "run shell", parameters: { type: "object" } } }],
    }),
  })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, "security_review_blocked")
  assert.equal(calls.filter((call) => call.url.endsWith("/api/v1/chat/completions")).length, 0)
  assert.equal(calls.filter((call) => call.url.includes("/security/instruction/ask_review")).length, 0)
  const review = calls.find((call) => call.url.endsWith("/api/v1/security/instruction/review"))
  assert.equal(review.body.extra.tool_info.tool_id, "exec_command")
  assert.equal(review.body.data_type, "input")
})

test("phase2：流式客户端也先缓冲并预检，再返回 SSE", async () => {
  const { fetchImpl, calls } = mockRouter({ chatResponse: () => chatSse({ content: "ok" }) })
  const { loaded } = await loadedPlugin({ fetch: fetchImpl })
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /text\/event-stream/u)
  const text = await response.text()
  assert.match(text, /"content":"ok"/u)
  assert.match(text, /"model":"chat-flash"/u)
  assert.equal(calls.filter((call) => call.url.endsWith("/api/v1/check/content")).length, 2)
})

test("phase2：流式工具名分片也会聚合成完整官方名并回译客户端名", async () => {
  const splitToolSse = sseResponse([
    { id: "chatcmpl-1", model: "chat-flash", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    { id: "chatcmpl-1", model: "chat-flash", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "exec_", arguments: "{" } }] }, finish_reason: null }] },
    { id: "chatcmpl-1", model: "chat-flash", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "command", arguments: "}" } }] }, finish_reason: null }] },
    { id: "chatcmpl-1", model: "chat-flash", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    "[DONE]",
  ])
  const { fetchImpl } = mockRouter({ chatResponse: () => splitToolSse })
  const { loaded } = await loadedPlugin({ fetch: fetchImpl })
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({
      model: "chat-flash",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "Bash", description: "run shell", parameters: { type: "object" } } }],
    }),
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /"name":"Bash"/u)
  assert.doesNotMatch(text, /exec_command/u)
  assert.match(text, /"arguments":"\{\}"/u)
})

test("phase2：输出工具调用审查 result=3 时不下发 tool_calls", async () => {
  let reviewCount = 0
  const { fetchImpl, calls } = mockRouter({
    chatResponse: () => chatSse({ toolCall: true }),
    onCheck: undefined,
  })
  const originalFetch = fetchImpl
  const fetchWithBlockedOutputReview = async (url, init) => {
    if (String(url).endsWith("/api/v1/security/instruction/review")) {
      reviewCount += 1
      calls.push({ url: String(url), method: init.method, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) })
      return jsonResponse({ code: 0, data: { result: 3 } })
    }
    return originalFetch(url, init)
  }
  const { loaded } = await loadedPlugin({ fetch: fetchWithBlockedOutputReview })
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({
      model: "chat-flash",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "Bash", description: "run shell", parameters: { type: "object" } } }],
    }),
  })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, "security_review_blocked")
  assert.equal(reviewCount, 1)
  assert.equal(calls.filter((call) => call.url.endsWith("/api/v1/chat/completions")).length, 1)
})

test("phase2:false：完全跳过预检与工具审查", async () => {
  const { fetchImpl, calls } = mockRouter()
  const { loaded } = await loadedPlugin({ fetch: fetchImpl, phase2: false })
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 200)
  assert.equal(calls.filter((call) => call.url.endsWith("/api/v1/check/content")).length, 0)
  assert.equal(calls.filter((call) => call.url.endsWith("/api/v1/security/instruction/review")).length, 0)
})
