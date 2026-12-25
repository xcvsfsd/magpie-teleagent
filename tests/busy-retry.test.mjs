import assert from "node:assert/strict"
import test from "node:test"

import { TeleAgentPlugin } from "../index.mjs"
import { deviceIdentity } from "../src/auth.mjs"
import { BUSY_RETRY_DELAYS, busyRetryConfig, isBusyStatus } from "../src/relay.mjs"

const URL_CHAT = "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions"
const TOKEN = "tenant.eyJleHAiOjQxMDI0NDQ4MDB9.c2ln"
const AUTH = () => ({
  access: TOKEN,
  accountId: "测试账号",
  metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" },
})

const OK_JSON = {
  id: "chatcmpl-1",
  model: "chat-flash",
  choices: [{ message: { role: "assistant", content: "ok" } }],
}
const BUSY_JSON = { code: 503, message: "TeleAgent 星辰超级智能体: 抱歉！模型服务繁忙，请稍后或切换模型重试" }

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/** 先 busyTimes 次 503，之后 200 */
function busyFetch(busyTimes, { body = OK_JSON } = {}) {
  const state = { calls: 0, bodies: [], histories: [] }
  const fetchImpl = async (_url, init) => {
    state.calls += 1
    state.bodies.push(JSON.parse(String(init.body)))
    state.histories.push(init.headers)
    if (state.calls <= busyTimes) return jsonResponse(BUSY_JSON, 503)
    return jsonResponse(body, 200)
  }
  return { fetchImpl, state }
}

test("busy：只看 503，401/403/429/500 不在这里重试", () => {
  assert.equal(isBusyStatus(503), true)
  for (const status of [200, 400, 401, 403, 404, 429, 500, 502]) {
    assert.equal(isBusyStatus(status), false, String(status))
  }
})

test("busyRetryConfig：默认最多重试 5 次、沿用内置退避；count/delaysMs 可覆盖并封顶", () => {
  const defaults = busyRetryConfig(undefined)
  assert.equal(defaults.count, 5)
  assert.equal(defaults.delays.length, 5)
  assert.deepEqual(defaults.delays, [...BUSY_RETRY_DELAYS])

  const five = busyRetryConfig({ busyRetry: { count: 5, delaysMs: [0, 0, 0, 0, 0] } })
  assert.equal(five.count, 5)
  assert.equal(five.delays.length, 5)

  assert.equal(busyRetryConfig({ busyRetry: { count: 0 } }).count, 0)
  assert.equal(busyRetryConfig({ busyRetry: { count: 99, delaysMs: [1, 2] } }).count, 2, "count 不能超过 delays 长度")
  assert.equal(busyRetryConfig({ busyRetry: { count: 99, delaysMs: Array.from({ length: 20 }, () => 0) } }).count, 10, "count 封顶 10")
})

test("loader：503 后原地重试直到 200；请求体与消息/会话 id 不变", async () => {
  const { fetchImpl, state } = busyFetch(2)
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl, busyRetry: { count: 4, delaysMs: [0, 0, 0, 0] } })
  const loaded = await plugin.auth.loader(async () => AUTH())
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  assert.equal(state.calls, 3, "2 次 503 后第 3 次成功")
  assert.equal(response.status, 200)
  assert.equal((await response.json()).model, "chat-flash")
  assert.deepEqual(state.bodies[0], state.bodies[1])
  assert.deepEqual(state.bodies[1], state.bodies[2])
  assert.equal(state.bodies[0].stream, true)
  assert.equal(state.histories[0]["x-message-id"], state.histories[1]["x-message-id"])
  assert.equal(state.histories[0]["x-session-id"], state.histories[1]["x-session-id"])
  assert.equal(state.histories[0]["X-TeleAI-Query-ID"], state.histories[1]["X-TeleAI-Query-ID"])
  assert.equal(state.histories[0]["X-Request-ID"], state.histories[1]["X-Request-ID"])
  assert.notEqual(state.histories[0]["X-SuperAgent-Nonce"], state.histories[1]["X-SuperAgent-Nonce"], "每次重试重新签名 nonce")
  assert.equal(new Headers(state.histories[0]).get("Authorization"), "Bearer test-gateway-key")
})

test("loader：连续 503 用满重试次数后返回上游 503 原文", async () => {
  // 走路由组/直连路径：非流式 + 没有可选模型列表，loader 自己解析 stream 为 false，不再触发空响应重试
  const { fetchImpl, state } = busyFetch(99)
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl, busyRetry: { count: 2, delaysMs: [0, 0] } })
  const loaded = await plugin.auth.loader(async () => AUTH())
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [], stream: false }),
  })
  assert.equal(state.calls, 6, "1 次原始 + 2 次繁忙重试 + 插件内部 2 次重试")
  assert.equal(response.status, 503)
  assert.equal(state.calls, 6)
  const json = await response.json()
  assert.equal(json.error.code, "upstream_unavailable")
  assert.match(json.error.message, /模型服务繁忙/)
})

test("loader：流式请求也走 503 重试", async () => {
  const state = { calls: 0 }
  const sse = 'data: {"model":"chat-flash","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
  const fetchImpl = async () => {
    state.calls += 1
    if (state.calls === 1) return jsonResponse(BUSY_JSON, 503)
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl, busyRetry: { count: 1, delaysMs: [0] } })
  const loaded = await plugin.auth.loader(async () => AUTH())
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [], stream: true }),
  })
  assert.equal(state.calls, 2)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /"content":"ok"/)
})

test("loader：401 不触发 503 重试", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return jsonResponse({ code: 401, message: "unauthorized" }, 401)
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl, busyRetry: { count: 4, delaysMs: [0, 0, 0, 0] } })
  const loaded = await plugin.auth.loader(async () => AUTH())
  const response = await loaded.fetch(URL_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [], stream: false }),
  })
  assert.equal(calls, 1)
  assert.equal(response.status, 401)
})
