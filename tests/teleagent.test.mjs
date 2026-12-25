import assert from "node:assert/strict"
import test from "node:test"
import { createCipheriv, createHmac, pbkdf2Sync } from "node:crypto"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  accountKey,
  deviceIdentity,
  identityOfAuth,
  isWsl,
  jwtPayload,
  jwtParts,
  readDesktopContextLength,
  DEFAULT_CONTEXT_LENGTH,
  teleagentDataRoot,
  tokenExpiresAt,
  windowsDataRootFromWsl,
  decryptLocalValue,
  decryptSafeStorage,
  decryptSafeStorageCbc,
  importLocalToken,
  readDesktopDeviceMeta,
  readMasterKey,
  tokenFromRecord,
} from "../src/auth.mjs"
import { businessHeaders, canonicalRequest, derivedKey, deviceOsOf, deviceOsVersionOf, postChat, refreshAccessToken, rendererUa, signedHeaders, uuidV7 } from "../src/client.mjs"
import { isEmptyCompletion, isSigningError, sanitizeChatBody } from "../src/relay.mjs"
import { aggregateSseCompletion } from "../src/aggregate.mjs"
import { CLIENT_VERSION } from "../src/provider.mjs"
import { beijingIso, dailyPoints, fetchPackages, fetchPoints, soonestExpiringPackage } from "../src/benefits.mjs"
import { fetchCatalog } from "../src/catalog.mjs"
import { decodeTokenValue, findBrowser, tokenFromCookies } from "../src/browser.mjs"
import { TeleAgentPlugin, _internal } from "../index.mjs"

/* 固定向量：用独立脚本按 README 的算法算出，锁住 canonical string 的格式 */
const VECTOR = Object.freeze({
  // 真实形态：`<tenant>:<JWT>`，冒号前缀只影响第一段，签名取第三段
  token:
    "Em9xR4:eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE3OTM4MDAwMDAsImFjY291bnRJZCI6ImFjY3QtMTIzIiwiYWNjb3VudE5hbWUiOiLmtYvor5XotKblj7cifQ.c2lnbmF0dXJlLXNlZ21lbnQ",
  installId: "11111111-2222-4333-8444-555555555555",
  deviceId: "0123456789ab",
  nowMs: 1793000000000,
  timestamp: "1793000000",
  nonce: "00000000-0000-4000-8000-000000000000",
  path: "/superCowork/sapi/api/v1/chat/completions",
  appVersion: "3.0.1",
  body: "{\"model\":\"chat-flash\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}],\"stream\":false}",
  derivedKey: "7ae1273e27ac6c0d13e0627084f450b32122cc15fd406d609d0d27362d1a21f2",
  signature: "60ce8a1889cc463d8808c18a4121ace71758d0659baa527630781b67c19bbbc3",
})

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

function expectedSignature(headers, body, pathWithQuery = VECTOR.path) {
  const normalized = new Headers(headers)
  const timestamp = normalized.get("X-SuperAgent-Timestamp")
  const nonce = normalized.get("X-SuperAgent-Nonce")
  const appVersion = normalized.get("X-App-Version")
  const key = derivedKey({ token: VECTOR.token, installId: VECTOR.installId, timestamp, nonce })
  const canonical = canonicalRequest({ method: "POST", pathWithQuery, body, timestamp, nonce, appVersion })
  return createHmac("sha256", key).update(canonical).digest("hex")
}

test("插件装配：config / 两个登录方式 / 五个 auth 钩子 / provider.models 齐备", async () => {
  const plugin = await TeleAgentPlugin({}, { phase2: false,})
  const cfg = {}
  await plugin.config(cfg)

  assert.equal(cfg.provider.teleagent.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider.teleagent.models["chat-pro"].limit, undefined)
  assert.equal(cfg.provider.teleagent.models["chat-pro"].tag, undefined)
  assert.equal(cfg.provider.teleagent.models["chat-pro"].rate, "x0.3")
  assert.equal(cfg.provider.teleagent.models["chat-pro"].capabilities.toolcall, true)
  assert.equal(cfg.provider.teleagent.models["chat-pro"].capabilities.input.image, false)
  assert.equal(cfg.provider.teleagent.models["chat-flagship"].capabilities.input.image, false)
  assert.equal(cfg.provider.teleagent.models["chat-flash"].capabilities.input.image, false)
  assert.equal(cfg.provider.teleagent.models["qwen4-max"].capabilities.input.image, true)

  assert.equal(plugin.auth.provider, "teleagent")
  assert.equal(plugin.auth.maxConcurrency, 3)
  assert.equal(plugin.auth.refreshLead, 24 * 3600_000)
  assert.equal(plugin.auth.methods.length, 2)
  assert.deepEqual(plugin.auth.methods.map((m) => m.label), ["浏览器登录（天翼账号）", "从本机 TeleAgent 客户端导入"])
  for (const hook of ["refresh", "loader", "usage"]) {
    assert.equal(typeof plugin.auth[hook], "function", hook)
  }
  assert.equal(plugin.provider.id, "teleagent")

  const models = await plugin.provider.models()
  assert.deepEqual(Object.keys(models).sort(), [
    "chat-flagship",
    "chat-flash",
    "chat-pro",
    "deepseek-v4.1-flash-1214-53zmyk",
    "kimi-k3.1-pro",
    "qwen4-max",
    "xing4.1-preview",
  ])
})

test("JWT：tenant 前缀不剥，第三段就是签名密钥；exp 可解", () => {
  assert.equal(jwtParts(VECTOR.token).length, 3)
  assert.equal(jwtPayload(VECTOR.token).accountId, "acct-123")
  assert.equal(tokenExpiresAt(VECTOR.token), 1793800000 * 1000)
  assert.equal(accountKey(VECTOR.token), "acct-123")
})

test("identityOf：确定性、12 位 hex 设备号、UUID 形态安装号", () => {
  const a = deviceIdentity("acct-123")
  const b = deviceIdentity("acct-123")
  const c = deviceIdentity("acct-456")
  assert.deepEqual(a, b)
  assert.notDeepEqual(a, c)
  assert.match(a.deviceId, /^[0-9a-f]{12}$/u)
  assert.match(a.installId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
})

test("identityOfAuth：metadata 优先，缺失时按账号锚点重算", () => {
  assert.deepEqual(
    identityOfAuth({ metadata: { deviceId: "aaaaaaaaaaaa", installId: "x" } }),
    { deviceId: "aaaaaaaaaaaa", installId: "x" },
  )
  assert.deepEqual(
    identityOfAuth({ metadata: { accountId: "acct-123" } }),
    deviceIdentity("acct-123"),
  )
  assert.throws(() => identityOfAuth({}), /账号标识/u)
})

test("签名：canonical string / derived key / 最终签名与固定向量逐字节一致", () => {
  assert.equal(
    derivedKey({
      token: VECTOR.token,
      installId: VECTOR.installId,
      timestamp: VECTOR.timestamp,
      nonce: VECTOR.nonce,
    }),
    VECTOR.derivedKey,
  )
  assert.equal(
    canonicalRequest({
      method: "POST",
      pathWithQuery: VECTOR.path,
      body: VECTOR.body,
      timestamp: VECTOR.timestamp,
      nonce: VECTOR.nonce,
      appVersion: VECTOR.appVersion,
    }).split("\n")[6],
    "f21eb92dd00b4378926051b748d496835e91e06a89f99cf120f9ab9fb5fb7729",
  )

  const headers = signedHeaders({
    token: VECTOR.token,
    deviceId: VECTOR.deviceId,
    installId: VECTOR.installId,
    method: "POST",
    pathWithQuery: VECTOR.path,
    body: VECTOR.body,
    nowMs: VECTOR.nowMs,
    nonce: VECTOR.nonce,
    appVersion: VECTOR.appVersion,
  })
  assert.equal(headers["X-SuperAgent-Signature"], VECTOR.signature)
  assert.equal(headers["X-SuperAgent-Timestamp"], VECTOR.timestamp) // 秒，不是毫秒
  assert.equal(headers["X-SuperAgent-Sign-Version"], "v1")
  assert.equal(headers["X-Token"], VECTOR.token)
  assert.equal(headers.Authorization, undefined)
})

test("UUIDv7：版本位为 7、变体位为 8/9/a/b，前 48 位是毫秒时间戳", () => {
  const nowMs = 1_793_000_000_123
  const id = uuidV7(nowMs, () => Buffer.alloc(16, 0xff))
  assert.match(id, UUID_V7)
  assert.equal(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16), nowMs)
  assert.notEqual(uuidV7(nowMs), id)
})

test("业务头不签名（业务端点实测不需要）", () => {
  const headers = businessHeaders({
    token: VECTOR.token,
    deviceId: VECTOR.deviceId,
    installId: VECTOR.installId,
    nowMs: VECTOR.nowMs,
    nonce: VECTOR.nonce,
    appVersion: VECTOR.appVersion,
  })
  assert.equal(headers["X-Token"], VECTOR.token)
  // 业务面两套头同时发：superagent 那套 + 渲染进程那套
  assert.equal(headers["X-SuperAgent-Timestamp"], VECTOR.timestamp)
  assert.equal(headers["X-Timestamp"], VECTOR.timestamp)
  assert.equal(headers["X-SuperAgent-Signature"], undefined)
})

test("3.3.0 对话头：UA、Bearer、UUIDv7、Forward-Control 与签名版本一致", async () => {
  assert.equal(CLIENT_VERSION, "3.3.0")
  // 归因头不进签名；签名里的 version 必须与 X-App-Version 逐字一致。
  const signed = signedHeaders({
    token: VECTOR.token,
    deviceId: VECTOR.deviceId,
    installId: VECTOR.installId,
    method: "POST",
    pathWithQuery: VECTOR.path,
    body: VECTOR.body,
    nowMs: VECTOR.nowMs,
    nonce: VECTOR.nonce,
    appVersion: "3.3.0",
  })
  assert.equal(signed["X-TeleAI-Client-Type"], undefined, "归因头只在 postChat 加，不进签名头")

  assert.equal(deviceOsOf("win32"), "windows")
  assert.equal(deviceOsOf("darwin"), "macos")
  assert.equal(deviceOsOf("linux", "6.8.0-generic"), "linux")
  assert.equal(deviceOsOf("linux", "6.18.58.1-microsoft-standard-WSL2"), "windows", "WSL 报宿主 Windows")

  let captured
  const fetchImpl = async (_url, init) => {
    captured = init
    return new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  await postChat({
    url: "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions",
    token: VECTOR.token,
    identity: { deviceId: VECTOR.deviceId, installId: VECTOR.installId },
    body: VECTOR.body,
    gatewayApiKey: "test-gateway-key",
    fetchImpl,
    nowMs: VECTOR.nowMs,
    nonce: VECTOR.nonce,
    appVersion: "3.3.0",
  })
  const headers = new Headers(captured.headers)
  assert.equal(headers.get("User-Agent"), "super-agent/1.0")
  assert.equal(headers.get("Authorization"), "Bearer test-gateway-key")
  assert.equal(headers.get("X-App-Version"), "3.3.0")
  assert.equal(headers.get("X-TeleAI-Client-Type"), "desktop")
  assert.ok(["Windows", "macOS", "Linux"].includes(headers.get("X-Device-OS")))
  assert.equal(headers.get("X-Device-OS-Version"), deviceOsVersionOf())
  assert.match(headers.get("X-TeleAI-Query-ID"), /^q_[0-9a-f-]{36}$/u)
  assert.match(headers.get("X-TeleAI-Query-ID").slice(2), UUID_V7)
  assert.match(headers.get("x-message-id"), /^msg_[0-9a-f-]{36}$/u)
  assert.match(headers.get("x-message-id").slice(4), UUID_V7)
  assert.match(headers.get("x-session-id"), /^ses_[0-9a-f-]{36}$/u)
  assert.match(headers.get("x-session-id").slice(4), UUID_V7)
  assert.match(headers.get("X-Request-ID"), UUID_V7)
  assert.notEqual(headers.get("X-TeleAI-Query-ID"), headers.get("x-message-id"))
  assert.equal(headers.get("X-TeleAI-Root-Session-ID"), headers.get("x-session-id"))
  assert.equal(headers.get("X-TeleAI-Run-Unit-Type"), "agent_loop")
  assert.equal(headers.get("X-TeleAI-Run-Unit-ID"), null)
  assert.ok(headers.get("X-TeleAI-Upstream-Request-ID"))
  assert.equal(headers.get("X-Timestamp"), headers.get("X-SuperAgent-Timestamp"))
  assert.equal(headers.get("X-Nonce"), headers.get("X-SuperAgent-Nonce"))
  assert.equal(headers.get("X-Superagent-Forward-Control-Client-Type"), "desktop")
  assert.equal(headers.get("X-Superagent-Forward-Control-Client-Version"), "3.3.0")
  assert.equal(headers.get("X-Superagent-Forward-Control-Device-Id"), VECTOR.deviceId)
  assert.equal(headers.get("X-Superagent-Forward-Control-Device-Os"), headers.get("X-Device-OS").toLowerCase())
  assert.equal(headers.get("X-Superagent-Forward-Control-Device-Os-Version"), headers.get("X-Device-OS-Version"))
  assert.equal(headers.get("X-Superagent-Forward-Experience-Improvement"), "true")
  assert.match(headers.get("X-Superagent-Forward-Task-Id"), UUID_V7)
  assert.equal(headers.get("Cache-Control"), "no-cache")
  assert.equal(headers.get("Connection"), "keep-alive")
  assert.equal(headers.get("X-SuperAgent-Signature"), expectedSignature(headers, captured.body))

  // 设备版本映射：WSL 报宿主 Windows，不报 Linux 内核串
  assert.equal(deviceOsVersionOf("win32", "10.0.22631"), "10.0.22631")
  assert.equal(deviceOsVersionOf("linux", "6.8.0-generic"), "6.8.0")
  assert.equal(deviceOsVersionOf("linux", "6.18.58.1-microsoft-standard-WSL2"), "10.0.19045")
  assert.match(deviceOsVersionOf("darwin", "Darwin Kernel Version 24.0.0"), /^macOS /)
})

test("浏览器发现：env 覆盖 / macOS 常见路径 / 找不到", () => {
  const override = findBrowser({
    env: { MAGPIE_TELEAGENT_BROWSER: "D:\\Chrome\\chrome.exe" },
    exists: (file) => file === "D:\\Chrome\\chrome.exe",
    whichFn: () => "",
  })
  assert.equal(override, "D:\\Chrome\\chrome.exe")

  const mac = findBrowser({
    platform: "darwin",
    env: {},
    exists: (file) => file === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    whichFn: () => "",
  })
  assert.equal(mac, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")

  assert.equal(findBrowser({ platform: "win32", env: {}, exists: () => false, whichFn: () => "" }), "")
})

test("浏览器 token：operationToken 优先、解码 URL 编码、只认 teleai 域名", () => {
  assert.equal(decodeTokenValue("Em9xR4%3Aabc"), "Em9xR4:abc")
  assert.equal(tokenFromCookies([
    { name: "x-token", value: "wrong", domain: ".teleai.com.cn" },
    { name: "operationToken", value: "Em9xR4%3Aabc", domain: ".teleai.com.cn" },
  ]), "Em9xR4:abc")
  assert.equal(tokenFromCookies([
    { name: "operationToken", value: "abc", domain: ".evil.com" },
  ]), "")
  assert.equal(tokenFromCookies([]), "")
})

test("sanitizeChatBody：白名单、字段改名、max_tokens 封顶", () => {
  const body = sanitizeChatBody(JSON.stringify({
    model: "chat-flash",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    metadata: { a: 1 },
    top_k: 5,
    thinking: { type: "enabled" },
    system: "x",
    reasoning_effort: "low",
    max_completion_tokens: 40_000,
  }))
  const parsed = JSON.parse(body)
  assert.equal(parsed.model, "chat-flash")
  assert.equal(parsed.max_tokens, 40_000) // 40k 未超过 65536，不截断
  assert.equal(parsed.stream, true)
  assert.equal(parsed.reasoning_effort, "low")
  assert.equal(parsed.tool_stream, true)
  assert.deepEqual(parsed.stream_options, { include_usage: true })

  const withTools = JSON.parse(sanitizeChatBody(JSON.stringify({
    model: "chat-flash",
    tools: [{ type: "function", function: { name: "lookup" } }],
  })))
  assert.equal(withTools.tool_choice, "auto")
  assert.equal(withTools.tool_stream, true)
  assert.deepEqual(withTools.stream_options, { include_usage: true })

  const explicitStreamOptions = JSON.parse(sanitizeChatBody(JSON.stringify({
    model: "chat-flash",
    tools: [{ type: "function", function: { name: "lookup" } }],
    tool_stream: false,
    tool_choice: "none",
    stream_options: { include_usage: false },
  })))
  assert.equal(explicitStreamOptions.tool_stream, false)
  assert.equal(explicitStreamOptions.tool_choice, "none")
  assert.deepEqual(explicitStreamOptions.stream_options, { include_usage: false })

  const capped = JSON.parse(sanitizeChatBody(JSON.stringify({ model: "chat-pro", max_tokens: 999_999 })))
  assert.equal(capped.max_tokens, 65_536)

  const defaulted = JSON.parse(sanitizeChatBody(JSON.stringify({ model: "chat-flash" }), { reasoningEffort: "max" }))
  assert.equal(defaulted.reasoning_effort, "max")
  const explicit = JSON.parse(sanitizeChatBody(JSON.stringify({ model: "chat-flash", reasoning_effort: "low" }), { reasoningEffort: "max" }))
  assert.equal(explicit.reasoning_effort, "low")

  assert.throws(() => sanitizeChatBody("{not json"), (error) => error.status === 400)
})

test("空响应判定：tool_calls 不算空", () => {
  assert.equal(isEmptyCompletion(JSON.stringify({ choices: [] })), true)
  assert.equal(isEmptyCompletion(JSON.stringify({ choices: [{ message: { content: "" } }] })), true)
  assert.equal(isEmptyCompletion(JSON.stringify({ choices: [{ message: { content: "ok" } }] })), false)
  assert.equal(isEmptyCompletion(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: "t" }] } }] })), false)
  assert.equal(isEmptyCompletion("<html>"), false)
})

test("40301 / 40104 判成签名问题，不是账号过期", () => {
  assert.equal(isSigningError({ code: 40301 }), true)
  assert.equal(isSigningError({ code: "40104" }), true)
  assert.equal(isSigningError({ code: 40001 }), false)
})

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

test("completeLogin：user_info 回填账号名/uid/设备身份/exp，业务端点不签名", async () => {
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /cowork\/user_info/u)
    const headers = new Headers(init.headers)
    assert.equal(headers.get("X-Token"), VECTOR.token)
    assert.equal(headers.get("X-SuperAgent-Signature"), null) // 业务端点不签名
    assert.equal(headers.get("User-Agent"), rendererUa())
    return jsonResponse({
      code: 200,
      data: { accountId: "acct-123", accountName: "张三", phone: "13800001111" },
    })
  }

  const result = await _internal.completeLogin(VECTOR.token, fetchImpl)
  assert.equal(result.type, "success")
  assert.equal(result.access, VECTOR.token)
  assert.equal(result.accountId, "张三")
  assert.equal(result.uid, "acct-123")
  assert.equal(result.expires, 1793800000 * 1000)
  assert.equal(result.metadata.email, "张三")
  assert.deepEqual(
    { deviceId: result.metadata.deviceId, installId: result.metadata.installId },
    deviceIdentity("acct-123"),
  )
})

test("completeLogin：账号中心 plan / plan_code 写入 metadata", async () => {
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes("cowork/user_info")) {
      return jsonResponse({ code: 200, data: { accountId: "acct-plan", accountName: "套餐用户" } })
    }
    if (target.includes("userCenter")) {
      return jsonResponse({
        code: 200,
        data: { current_points_balance: "100.00", plan_display_name: "专业版", plan_code: "pro", max_concurrent_tasks: 5 },
      })
    }
    throw new Error("unexpected request: " + target)
  }
  const result = await _internal.completeLogin(VECTOR.token, fetchImpl)
  assert.equal(result.metadata.plan, "专业版")
  assert.equal(result.metadata.planCode, "pro")
  assert.equal(result.metadata.maxConcurrentTasks, 5)
})

test("completeLogin：上游回登录页 HTML → 判成登录失效", async () => {
  const fetchImpl = async () => new Response("<html>login</html>", {
    status: 200,
    headers: { "content-type": "text/html" },
  })
  await assert.rejects(
    () => _internal.completeLogin(VECTOR.token, fetchImpl),
    (error) => error.code === "session_expired",
  )
})

test("completeLogin：Web 的非三段 token 也能走 user_info 校验", async () => {
  const fetchImpl = async () => jsonResponse({
    code: 200,
    data: { accountId: "acct-web", accountName: "Web 用户" },
  })
  const result = await _internal.completeLogin("opaque-web-token", fetchImpl)
  assert.equal(result.type, "success")
  assert.equal(result.access, "opaque-web-token")
  assert.equal(result.uid, "acct-web")
})

test("额度解析：余额是字符串、套餐名与 planCode 透传", async () => {
  const identity = deviceIdentity("acct-123")
  const fetchImpl = async () => jsonResponse({
    code: 200,
    data: { current_points_balance: "6100.00", plan_display_name: "免费版", plan_code: "free", welfare_club_enabled: true, max_concurrent_tasks: 3 },
  })

  const balance = await fetchPoints({ token: VECTOR.token, identity, fetchImpl })
  assert.equal(balance.balance, 6100)
  assert.equal(balance.plan, "免费版")
  assert.equal(balance.planCode, "free")
  assert.equal(balance.welfareEnabled, true)
  assert.equal(balance.maxConcurrentTasks, 3)

  const camel = await fetchPoints({
    token: VECTOR.token,
    identity,
    fetchImpl: async () => jsonResponse({
      code: 200,
      data: { current_points_balance: 0, plan_display_name: "专业版", planCode: "pro" },
    }),
  })
  assert.equal(camel.planCode, "pro")
})

test("usage：只返回一条积分窗口（已用/总量）", async () => {
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes("userCenter")) {
      return jsonResponse({
        code: 200,
        data: { current_points_balance: "3098.5", plan_display_name: "免费版", max_concurrent_tasks: 3 },
      })
    }
    if (target.includes("points/detail")) {
      return jsonResponse({
        code: 200,
        data: {
          pointsBalance: 3098.5,
          groups: [{ active: [{ subItems: [
            { name: "月度积分赠礼", totalQuota: 3000, usedQuota: 1.5, balance: 2998.5 },
            { name: "每日登录积分", totalQuota: 100, usedQuota: 0, balance: 100 },
          ] }] }],
        },
      })
    }
    throw new Error("unexpected request: " + target)
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = {
    access: VECTOR.token,
    uid: "acct-usage",
    accountId: "测试账号",
    metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" },
  }
  const result = await plugin.auth.usage(async () => auth)
  assert.equal(result.windows.length, 1)
  assert.equal(result.windows[0].name, "积分")
  assert.equal(result.windows[0].limit, 3100)
  assert.equal(result.windows[0].amount, 1.5)
  assert.equal(result.windows[0].display, "3,098.5 / 3,100 积分")
  assert.equal(result.balance, undefined)
})

test("积分到期：最早到期的有余额积分包 → runsOutAt / runsOut", async () => {
  const now = Date.parse("2026-12-24T12:00:00+08:00")
  const originalNow = Date.now
  Date.now = () => now
  try {
    const fetchImpl = async (url) => {
      const target = String(url)
      if (target.includes("userCenter")) {
        return jsonResponse({
          code: 200,
          data: { current_points_balance: "5893.53", plan_display_name: "免费版", max_concurrent_tasks: 3 },
        })
      }
      if (target.includes("points/detail")) {
        return jsonResponse({
          code: 200,
          data: {
            pointsBalance: 5893.53,
            groups: [{ active: [{ subItems: [
              { name: "月度积分赠礼", totalQuota: 3000, usedQuota: 406.47, balance: 2593.53, effectiveEnd: "2026-12-31 23:59:59" },
              { name: "每日登录积分", totalQuota: 100, usedQuota: 0, balance: 100, effectiveEnd: "2027-01-20 23:59:59" },
              { name: "首登即赠积分礼", totalQuota: 3000, usedQuota: 0, balance: 3000, effectiveEnd: "2027-03-22 22:40:54" },
              { name: "已过期包", totalQuota: 500, usedQuota: 0, balance: 500, isExpired: true, effectiveEnd: "2026-12-01 00:00:00" },
              { name: "空包", totalQuota: 200, usedQuota: 200, balance: 0, effectiveEnd: "2026-12-26 23:59:59" },
            ] }] }],
          },
        })
      }
      throw new Error("unexpected request: " + target)
    }
    const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
    const auth = {
      access: VECTOR.token,
      uid: "acct-expiry",
      accountId: "测试账号",
      metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" },
    }
    const result = await plugin.auth.usage(async () => auth)
    assert.equal(result.windows.length, 1)
    const w = result.windows[0]
    assert.equal(w.runsOutAt, "2026-12-31T15:59:59.000Z")
    assert.equal(w.runsOut, 2593.53)
    // 其余字段保持原样
    assert.equal(w.name, "积分")
    assert.equal(w.limit, 6300)
    assert.equal(w.amount, 606.47)
  } finally {
    Date.now = originalNow
  }
})

test("soonestExpiringPackage：已过期 / 余额 0 / 非法到期时间的包不算；全不命中返回 undefined", () => {
  const now = Date.parse("2026-12-24T12:00:00+08:00")
  const hit = soonestExpiringPackage([
    { name: "a", balance: 100, effectiveEnd: "2027-01-20 23:59:59" },
    { name: "b", balance: 50, effectiveEnd: "2026-12-31 23:59:59" },
    { name: "c", balance: 50, expired: true, effectiveEnd: "2026-12-26 23:59:59" },
    { name: "d", balance: 0, effectiveEnd: "2026-12-25 23:59:59" },
    { name: "e", balance: 10, effectiveEnd: "not-a-date" },
    { name: "f", balance: 10, effectiveEnd: "2026-12-01 00:00:00" },
  ], { now })
  assert.deepEqual(hit, { runsOutAt: "2026-12-31T15:59:59.000Z", runsOut: 50 })

  assert.equal(soonestExpiringPackage([{ name: "x", balance: 10, effectiveEnd: "" }], { now }), undefined)
  assert.equal(soonestExpiringPackage([], { now }), undefined)
  assert.equal(soonestExpiringPackage(undefined, { now }), undefined)
})

test("checkin：v3 活动未领 → GET jump_url → 重查 completed → claimed + credit", async () => {
  const calls = []
  let claimed = false
  const activity = () => ({
    visible: true,
    action_text: claimed ? "已领取" : "立即领取",
    action_status: claimed ? "completed" : "not_joined",
    activity_title: '每日可领<span style="color: #3C67FF">100</span>积分',
    action_type: "api",
    jump_url: "/superCowork/sapi/user/portal/companyStore/checkTask?type=daily_login",
    is_main_activity: false,
  })
  const fetchImpl = async (url) => {
    const target = String(url)
    calls.push(target)
    if (target.includes("checkTask?type=")) {
      claimed = true
      return jsonResponse({ code: 200, data: [] })
    }
    if (target.includes("/v3/checkDayTask")) {
      return jsonResponse({ code: 200, data: { brand_title: "积分福利社", activity_data: [activity()] } })
    }
    if (target.includes("/points/detail")) {
      return jsonResponse({ code: 200, data: { pointsBalance: claimed ? 3200 : 3100, groups: [] } })
    }
    return jsonResponse({ code: 200, data: {} })
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = {
    access: VECTOR.token,
    accountId: "测试账号",
    metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" },
  }
  const result = await plugin.auth.checkin(async () => auth)
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 100)
  assert.equal(calls.filter((u) => u.includes("checkTask?type=daily_login")).length, 1)
  assert.equal(calls.filter((u) => u.includes("/v3/checkDayTask")).length, 2)
})

test("checkin：今天已 completed 报 done，不重复领取", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return jsonResponse({
      code: 200,
      data: {
        brand_title: "积分福利社",
        activity_data: [{ visible: true, action_status: "completed", action_type: "api", jump_url: "/x" }],
      },
    })
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = { access: VECTOR.token, metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" } }
  const result = await plugin.auth.checkin(async () => auth)
  assert.equal(result.outcome, "done")
  assert.match(result.message, /已签到/u)
  assert.equal(calls, 1)
})

test("积分明细：三个积分包（含新人礼）→ 真实百分比与到期时间", async () => {
  const identity = deviceIdentity("acct-123")
  const fetchImpl = async () => jsonResponse({
    code: 200,
    data: {
      pointsBalance: 9000,
      groups: [{
        type: "campaign",
        typeName: "积分福利社",
        active: [{
          name: "积分福利社", totalQuota: 9000, usedQuota: 0, balance: 9000,
          effectiveEnd: "2026-11-30 23:59:59", isAggregated: true,
          subItems: [
            { name: "月度积分赠礼", totalQuota: 3000, usedQuota: 500, balance: 2500, effectiveEnd: "2026-11-30 23:59:59", planCode: "bp_sys_monthly_basic" },
            { name: "首登即赠积分礼", totalQuota: 3000, usedQuota: 0, balance: 3000, effectiveEnd: "2027-02-11 20:12:59", planCode: "bp_act_newuser" },
          ],
        }],
        invalid: [],
      }],
    },
  })

  const detail = await fetchPackages({ token: VECTOR.token, identity, fetchImpl })
  assert.equal(detail.balance, 9000)
  assert.equal(detail.packages.length, 2)
  assert.equal(detail.packages[0].name, "月度积分赠礼")
  assert.equal(detail.packages[0].usedQuota, 500)
  assert.equal(beijingIso(detail.packages[0].effectiveEnd), "2026-11-30T15:59:59.000Z")
})

test("模型目录：model-options 归一（倍率/默认档/仅上游真实上下文与输出）", async () => {
  const identity = deviceIdentity("acct-123")
  const fetchImpl = async () => jsonResponse({
    code: 0,
    data: {
      language: "zh-CN",
      version: "v-hash",
      models: [
        { model: "chat-pro", display_name: "智能", is_default: true, points_multiplier: "0.6", context_limit: 600_000, max_tokens: 32_000 },
        { model: "chat-flagship", display_name: "旗舰", points_multiplier: "1.0" },
        { model: "chat-flash", display_name: "极速", points_multiplier: "0.2", context_limit: null },
      ],
    },
  })
  const { models, version } = await fetchCatalog({ token: VECTOR.token, identity, fetchImpl, contextLength: 600_000 })
  assert.equal(version, "v-hash")
  assert.deepEqual(Object.keys(models).sort(), ["chat-flagship", "chat-flash", "chat-pro"])
  assert.equal(models["chat-pro"].limit.context, 600_000)
  assert.equal(models["chat-pro"].limit.output, 32_000)
  assert.equal(models["chat-pro"].tag, "600K")
  assert.equal(models["chat-pro"].rate, "x0.6")
  assert.equal(models["chat-flagship"].rate, "x1.0")
  assert.equal(models["chat-flagship"].limit, undefined)
  assert.equal(models["chat-flagship"].tag, undefined)
  assert.equal(models["chat-flash"].limit, undefined)
  assert.equal(models["chat-pro"].capabilities.input.image, false)
  assert.equal(models["chat-flagship"].capabilities.input.image, false)
})

test("模型目录：2026-12-24 实时形状（capabilities / 对象 context_limit / 新 deepseek id）", async () => {
  const identity = deviceIdentity("acct-123")
  const fetchImpl = async () => jsonResponse({
    code: 0,
    data: {
      language: "zh-CN",
      version: "a141eff1",
      models: [
        {
          model: "qwen4-max",
          display_name: "Qwen4-Max",
          points_multiplier: "1.7",
          context_limit: { output: 65_536, context: 1_000_000 },
          capabilities: { input: { text: true, image: true, pdf: false, audio: false, video: false }, output: { text: true }, attachment: true },
        },
        {
          model: "kimi-k3.1-pro-a",
          display_name: "Kimi K3.1 Pro",
          points_multiplier: "2.3",
          context_limit: { output: 65_536, context: 1_000_000 },
          capabilities: { input: { text: true, image: true }, output: { text: true }, attachment: true },
        },
        {
          model: "deepseek-v4.1-flash-1214-53zmyk",
          display_name: "DeepSeek V4.1 Flash 1214",
          points_multiplier: "0.4",
          context_limit: { output: 65_536, context: 1_000_000 },
          capabilities: { input: { text: true, image: true }, output: { text: true }, attachment: true },
        },
      ],
    },
  })
  const { models } = await fetchCatalog({ token: VECTOR.token, identity, fetchImpl })
  assert.deepEqual(Object.keys(models).sort(), ["deepseek-v4.1-flash-1214-53zmyk", "kimi-k3.1-pro", "qwen4-max"])
  assert.equal(models["kimi-k3.1-pro"].api.id, "kimi-k3.1-pro-a")
  assert.equal(models["deepseek-v4.1-flash-1214-53zmyk"].name, "DeepSeek V4.1 Flash 1214 · 53zmyk")
  for (const id of ["qwen4-max", "kimi-k3.1-pro", "deepseek-v4.1-flash-1214-53zmyk"]) {
    assert.equal(models[id].limit.context, 1_000_000, id)
    assert.equal(models[id].limit.output, 65_536, id)
    assert.equal(models[id].capabilities.input.image, true, id)
    assert.equal(models[id].tag, undefined, id)
  }
  assert.equal(models["qwen4-max"].rate, "x1.7")
  assert.equal(models["kimi-k3.1-pro"].rate, "x2.3")
  assert.equal(models["deepseek-v4.1-flash-1214-53zmyk"].rate, "x0.4")
})

test("provider.models：按账号过滤隐藏/无权限条目，回退剔除显式禁用，缓存区分账号", async () => {
  const calls = []
  const fetchImpl = async (_url, init) => {
    const token = new Headers(init.headers).get("X-Token")
    calls.push(token)
    if (token === VECTOR.token) {
      return jsonResponse({
        code: 0,
        data: {
          version: "v-a",
          models: [
            { model: "chat-pro", display_name: "智能", points_multiplier: "0.6" },
            { model: "chat-flash", display_name: "极速", visible: false },
          ],
        },
      })
    }
    return jsonResponse({
      code: 0,
      data: {
        version: "v-b",
        models: [
          { model: "chat-flagship", display_name: "旗舰", enabled: false },
          { model: "qwen4-max", display_name: "Qwen4 Max", points_multiplier: "2.1", visible: false },
        ],
      },
    })
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const authA = {
    access: VECTOR.token,
    uid: "acct-a",
    metadata: { ...deviceIdentity("acct-a"), accountId: "acct-a", plan: "free" },
  }
  const authB = {
    access: "other-token",
    uid: "acct-b",
    metadata: { ...deviceIdentity("acct-b"), accountId: "acct-b", plan: "free" },
  }
  const modelsA = await plugin.provider.models(undefined, { auth: authA })
  assert.deepEqual(Object.keys(modelsA), ["chat-pro"])
  const modelsB = await plugin.provider.models(undefined, { auth: authB })
  // 目录全部显式禁用时退回静态兜底，但明确禁用/不可用条目绝不列出
  assert.deepEqual(Object.keys(modelsB).sort(), ["chat-flash", "chat-pro", "deepseek-v4.1-flash-1214-53zmyk", "kimi-k3.1-pro", "xing4.1-preview"])
  assert.equal(modelsB["chat-flagship"], undefined)
  assert.equal(modelsB["qwen4-max"], undefined)
  await plugin.provider.models(undefined, { auth: authA })
  assert.equal(calls.length, 2)
})

test("loader.fetch：明确禁用/不可用模型本地 400 拒绝，不触发上游 chat fetch（chatHits=0）", async () => {
  const hits = { catalog: 0, chat: 0 }
  const fetchImpl = async (url, init) => {
    const target = String(url)
    if (target.includes("/api/v1/model-options")) {
      hits.catalog += 1
      return jsonResponse({
        code: 0,
        data: {
          version: "v-disabled",
          models: [
            { model: "chat-pro", display_name: "智能", visible: false },
            { model: "chat-flash", display_name: "极速", enabled: "FALSE" },
            { model: "kimi-k3.1-pro-a", display_name: "Kimi", status: "Disabled" },
          ],
        },
      })
    }
    hits.chat += 1
    return jsonResponse({ model: "chat-pro", choices: [{ message: { role: "assistant", content: "ok" } }] })
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = {
    access: VECTOR.token,
    uid: "acct-disabled",
    metadata: { ...deviceIdentity("acct-disabled"), accountId: "acct-disabled", plan: "free" },
  }
  const catalog = await plugin.provider.models(undefined, { auth })
  assert.equal(hits.catalog, 1)
  assert.equal(catalog["chat-pro"], undefined)
  assert.equal(catalog["chat-flash"], undefined)
  assert.equal(catalog["kimi-k3.1-pro"], undefined)
  assert.ok(catalog["chat-flagship"], "未禁用的兜底模型仍列出")

  const loaded = await plugin.auth.loader(async () => auth)
  for (const model of ["chat-pro", "chat-flash", "kimi-k3.1-pro", "kimi-k3.1-pro-a"]) {
    for (const stream of [false, true]) {
      const response = await loaded.fetch(
        "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions",
        {
          method: "POST",
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream }),
        },
      )
      assert.equal(response.status, 400, `${model} stream=${stream}`)
      const payload = await response.json()
      assert.equal(payload.error.code, "model_not_found")
      assert.match(payload.error.message, /禁用|不可用/u)
    }
  }
  assert.equal(hits.chat, 0, "禁用模型不能触发上游 chat fetch")

  const allowed = await loaded.fetch(
    "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions",
    {
      method: "POST",
      body: JSON.stringify({ model: "chat-flagship", messages: [{ role: "user", content: "hi" }], stream: false }),
    },
  )
  assert.equal(allowed.status, 200)
  assert.equal(hits.chat, 1)
})

test("签到文案：「每日可领 N 积分」能读出来，读不到不编", () => {
  assert.equal(dailyPoints({
    activity_title: '每日可领<span style="color: #3C67FF">100</span>积分',
  }), 100)
  assert.equal(dailyPoints({ activity_title: "每日可领 50 积分" }), 50)
  assert.equal(dailyPoints({}), undefined)
})



test("上下文长度：读桌面端 preset-context.json，非法值回退 400K", () => {
  const root = mkdtempSync(join(tmpdir(), "teleagent-ctx-"))
  try {
    mkdirSync(join(root, "users", "owner-1"), { recursive: true })
    writeFileSync(join(root, "current-owner.json"), JSON.stringify({ ownerDir: "owner-1" }))
    const file = join(root, "users", "owner-1", "preset-context.json")
    writeFileSync(file, JSON.stringify({ state: { contextLength: 1_000_000 }, version: 1 }))
    assert.equal(readDesktopContextLength({ root }), 1_000_000)

    writeFileSync(file, JSON.stringify({ state: { contextLength: 12345 }, version: 1 }))
    assert.equal(readDesktopContextLength({ root }), DEFAULT_CONTEXT_LENGTH)

    // 当前账号没有设置时，不能拿别的账号的值
    mkdirSync(join(root, "users", "owner-2"), { recursive: true })
    writeFileSync(
      join(root, "users", "owner-2", "preset-context.json"),
      JSON.stringify({ state: { contextLength: 1_000_000 }, version: 1 }),
    )
    rmSync(file, { force: true })
    assert.equal(readDesktopContextLength({ root }), DEFAULT_CONTEXT_LENGTH)
    assert.equal(readDesktopContextLength({ root: join(root, "missing") }), DEFAULT_CONTEXT_LENGTH)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("本机导入：旧客户端明文 token 不依赖 Local State", () => {
  const root = mkdtempSync(join(tmpdir(), "teleagent-plain-"))
  try {
    mkdirSync(join(root, "users", "owner-1", "app-auth"), { recursive: true })
    writeFileSync(join(root, "current-owner.json"), JSON.stringify({ ownerDir: "owner-1" }))
    writeFileSync(
      join(root, "users", "owner-1", "app-auth", "token.json"),
      JSON.stringify({ token: VECTOR.token }),
    )
    assert.equal(importLocalToken({ root }), VECTOR.token)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("本机导入：safeStorage v10 信封可解出 token", () => {
  const key = Buffer.alloc(32, 7)
  const nonce = Buffer.alloc(12, 1)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify({ token: VECTOR.token })),
    cipher.final(),
  ])
  const blob = Buffer.concat([Buffer.from("v10"), nonce, ciphertext, cipher.getAuthTag()])

  assert.equal(decryptSafeStorage(blob, key), JSON.stringify({ token: VECTOR.token }))
  assert.equal(
    tokenFromRecord({ encrypted: true, encryptedToken: blob.toString("base64") }, key),
    VECTOR.token,
  )
  assert.equal(tokenFromRecord({ token: VECTOR.token }, key), VECTOR.token)
  assert.throws(() => decryptSafeStorage(Buffer.from("v11x"), key))
  assert.throws(() => tokenFromRecord({}, key))
})

test("本机导入：macOS/Linux safeStorage v10/v11（AES-128-CBC）", () => {
  const password = "test-password"
  for (const [prefix, rounds] of [["v10", 1003], ["v11", 1]]) {
    const key = pbkdf2Sync(password, "saltysalt", rounds, 16, "sha1")
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    const blob = Buffer.concat([Buffer.from(prefix), cipher.update(VECTOR.token), cipher.final()])
    assert.equal(decryptSafeStorageCbc(blob, password), VECTOR.token)
  }
  assert.throws(() => decryptSafeStorageCbc(Buffer.from("v10x"), ""))
})

test("本机导入：Linux local-key（AES-256-GCM）", () => {
  const key = Buffer.alloc(32, 5)
  const iv = Buffer.alloc(12, 6)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const ciphertext = Buffer.concat([cipher.update(VECTOR.token), cipher.final()])
  const blob = Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
  assert.equal(decryptLocalValue(blob, key), VECTOR.token)
})

test("本机导入：macOS safeStorage 记录（platform/password 注入）", () => {
  const root = mkdtempSync(join(tmpdir(), "teleagent-mac-"))
  try {
    const password = "mac-password"
    const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1")
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    const blob = Buffer.concat([Buffer.from("v10"), cipher.update(VECTOR.token), cipher.final()])

    mkdirSync(join(root, "users", "owner-1", "app-auth"), { recursive: true })
    writeFileSync(join(root, "current-owner.json"), JSON.stringify({ ownerDir: "owner-1" }))
    writeFileSync(
      join(root, "users", "owner-1", "app-auth", "token.json"),
      JSON.stringify({ version: 1, scheme: "safe_storage", encrypted: true, encryptedToken: blob.toString("base64") }),
    )

    assert.equal(importLocalToken({ root, platform: "darwin", password }), VECTOR.token)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("本机导入：Linux local scheme 记录 + local-key", () => {
  const root = mkdtempSync(join(tmpdir(), "teleagent-local-"))
  try {
    const key = Buffer.alloc(32, 8)
    const iv = Buffer.alloc(12, 9)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    const ciphertext = Buffer.concat([cipher.update(VECTOR.token), cipher.final()])
    const blob = Buffer.concat([iv, cipher.getAuthTag(), ciphertext])

    mkdirSync(join(root, "users", "owner-1", "app-auth"), { recursive: true })
    writeFileSync(join(root, "current-owner.json"), JSON.stringify({ ownerDir: "owner-1" }))
    writeFileSync(
      join(root, "users", "owner-1", "app-auth", "token.json"),
      JSON.stringify({ version: 1, scheme: "local", encrypted: false, encryptedToken: blob.toString("base64") }),
    )
    writeFileSync(join(root, "users", "owner-1", "app-auth", "local-key"), key)

    assert.equal(importLocalToken({ root, platform: "linux" }), VECTOR.token)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("本机导入：Local State 主密钥 + token.json（临时目录，DPAPI 注入）", () => {
  const root = mkdtempSync(join(tmpdir(), "teleagent-import-"))
  try {
    const key = Buffer.alloc(32, 9)
    const wrapped = Buffer.concat([Buffer.from("DPAPI"), key])
    mkdirSync(join(root, "users", "owner-1", "app-auth"), { recursive: true })
    writeFileSync(
      join(root, "Local State"),
      JSON.stringify({ os_crypt: { encrypted_key: wrapped.toString("base64") } }),
    )
    writeFileSync(join(root, "current-owner.json"), JSON.stringify({ ownerDir: "owner-1" }))

    const nonce = Buffer.alloc(12, 2)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    const ciphertext = Buffer.concat([cipher.update(VECTOR.token), cipher.final()])
    const blob = Buffer.concat([Buffer.from("v10"), nonce, ciphertext, cipher.getAuthTag()])
    writeFileSync(
      join(root, "users", "owner-1", "app-auth", "token.json"),
      JSON.stringify({ encrypted: true, encryptedToken: blob.toString("base64") }),
    )

    const fakeDpapi = (input) => {
      assert.deepEqual(input, key) // 已经剥掉 "DPAPI" 前缀
      return key
    }

    assert.deepEqual(readMasterKey(root, { dpapi: fakeDpapi }), key)
    assert.equal(importLocalToken({ root, dpapi: fakeDpapi }), VECTOR.token)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("本机导入：WSL 直接读挂载盘上的 Windows 数据根（自动定位 + Windows 方式解 DPAPI）", () => {
  const usersDir = mkdtempSync(join(tmpdir(), "teleagent-wsl-users-"))
  const root = join(usersDir, "winuser", ".local", "share", "TeleAgent")
  try {
    const key = Buffer.alloc(32, 5)
    const wrapped = Buffer.concat([Buffer.from("DPAPI"), key])
    mkdirSync(join(root, "users", "owner-1", "app-auth"), { recursive: true })
    writeFileSync(join(root, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: wrapped.toString("base64") } }))
    writeFileSync(join(root, "current-owner.json"), JSON.stringify({ ownerDir: "owner-1" }))

    const nonce = Buffer.alloc(12, 3)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    const ciphertext = Buffer.concat([cipher.update(VECTOR.token), cipher.final()])
    const blob = Buffer.concat([Buffer.from("v10"), nonce, ciphertext, cipher.getAuthTag()])
    writeFileSync(
      join(root, "users", "owner-1", "app-auth", "token.json"),
      JSON.stringify({ encrypted: true, encryptedToken: blob.toString("base64") }),
    )
    mkdirSync(join(root, "app-auth"), { recursive: true })
    writeFileSync(join(root, "app-auth", "device-meta.json"), JSON.stringify({ deviceId: "dev-1", installId: "ins-1" }))

    const wslKernel = "5.15.153.1-microsoft-standard-WSL2"
    const env = { TELEAGENT_WIN_USERS: usersDir }

    // WSL：数据根自动指向 /mnt/c/Users/<user>/.local/share/TeleAgent 那种结构
    assert.equal(isWsl({ kernel: wslKernel }), true)
    assert.equal(isWsl({ kernel: "6.8.0-generic" }), false)
    const winRoot = windowsDataRootFromWsl({ env, kernel: wslKernel })
    assert.equal(winRoot, root)
    assert.equal(teleagentDataRoot(env, { kernel: wslKernel }), root)
    // 非 WSL：不碰挂载盘
    assert.equal(windowsDataRootFromWsl({ env, kernel: "6.8.0-generic" }), undefined)
    // 显式 TELEAI_DATA_ROOT / TELEAGENT_DATA_DIR 优先
    assert.equal(teleagentDataRoot({ ...env, TELEAGENT_DATA_DIR: "/custom" }, { kernel: wslKernel }), "/custom")

    // WSL 下平台是 linux，但密钥是 Windows DPAPI 保护的 → 应走 DPAPI 路径（注入假实现验证）
    const fakeDpapi = (input) => {
      assert.deepEqual(input, key)
      return key
    }
    assert.equal(importLocalToken({ root, platform: "linux", kernel: wslKernel, dpapi: fakeDpapi }), VECTOR.token)
    assert.deepEqual(readDesktopDeviceMeta({ root }), { deviceId: "dev-1", installId: "ins-1" })

    // 非 WSL 的 Linux 仍走 Linux 的 safeStorage 分支（没有 local-key 时会失败，不该误走 DPAPI）
    assert.throws(
      () => importLocalToken({ root, platform: "linux", kernel: "6.8.0-generic", dpapi: fakeDpapi }),
      /没有可导入的登录态/,
    )
  } finally {
    rmSync(usersDir, { recursive: true, force: true })
  }
})

test("续期端点：token-refresh 解析 accessToken/expiresIn", async () => {
  const fetchImpl = async () => jsonResponse({
    code: 0,
    data: { accessToken: "new-token", expiresIn: 3600, absoluteExpiresAt: 1_800_000_000 },
  })
  const result = await refreshAccessToken(VECTOR.token, deviceIdentity("acct-123"), { fetchImpl })
  assert.equal(result.access, "new-token")
  assert.ok(result.expires > Date.now())
})

test("续期端点：40114/401 判成登录失效，404 判成旧服务端", async () => {
  const expired = async () => new Response(JSON.stringify({ code: 40114, message: "expired" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  })
  await assert.rejects(
    () => refreshAccessToken(VECTOR.token, deviceIdentity("acct-123"), { fetchImpl: expired }),
    (error) => error.status === 401 && error.code === "session_expired",
  )

  const missing = async () => new Response("Not Found", { status: 404 })
  await assert.rejects(
    () => refreshAccessToken(VECTOR.token, deviceIdentity("acct-123"), { fetchImpl: missing }),
    (error) => error.status === 404,
  )
})

test("refresh：到期前调用 token-refresh 并返回新 access/expires", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("token-refresh")) {
      return jsonResponse({ code: 0, data: { accessToken: "new-token", expiresIn: 3600 } })
    }
    throw new Error("unexpected request: " + url)
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = {
    access: VECTOR.token,
    metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" },
  }
  const result = await plugin.auth.refresh(auth)
  assert.equal(result.access, "new-token")
  assert.ok(result.expires > Date.now())
  assert.equal(plugin.auth.refreshLead, 1_800_000) // 1h TTL 的一半
})

test("refresh：旧服务端 404 时退回 user_info 探测，不报错", async () => {
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes("token-refresh")) return new Response("Not Found", { status: 404 })
    if (target.includes("user_info")) {
      return jsonResponse({ code: 200, data: { accountId: "acct-123", accountName: "张三" } })
    }
    throw new Error("unexpected request: " + target)
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = {
    access: VECTOR.token,
    metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" },
  }
  assert.equal(await plugin.auth.refresh(auth), undefined)
})

test("并发上限：账号 metadata 里的 maxConcurrentTasks 更新 auth.maxConcurrency", async () => {
  const plugin = await TeleAgentPlugin({}, { phase2: false,})
  assert.equal(plugin.auth.maxConcurrency, 3)
  await plugin.auth.loader(async () => ({
    access: VECTOR.token,
    metadata: { deviceId: "aaaaaaaaaaaa", installId: "x", maxConcurrentTasks: 8, ttlMs: 3_600_000 },
  }))
  assert.equal(plugin.auth.maxConcurrency, 8)
  assert.equal(plugin.auth.refreshLead, 1_800_000)
})

test("loader.fetch：3.3.0 上游固定流式、默认字段与签名覆盖最终 body，非流式聚合 SSE", async () => {
  let captured
  const sse = [
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"chat-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"你"}}]}',
    "",
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"chat-flash","choices":[{"index":0,"delta":{"reasoning_content":"想"}}]}',
    "",
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"chat-flash","choices":[{"index":0,"delta":{"content":"好","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"look","arguments":"{\\"q\\":"}}]}}]}',
    "",
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"chat-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"up","arguments":"\\"x\\"}"}}]},"finish_reason":"tool_calls"}]}',
    "",
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"chat-flash","choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}',
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n")
  const fetchImpl = async (url, init) => {
    captured = { url: String(url), init }
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }

  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = {
    access: VECTOR.token,
    metadata: { deviceId: VECTOR.deviceId, installId: VECTOR.installId, accountId: "acct-123" },
  }
  const loaded = await plugin.auth.loader(async () => auth)

  const response = await loaded.fetch(
    "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chat-flash",
        messages: [{ role: "user", content: "hi" }],
        stream: false,
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
        metadata: { dropped: true },
      }),
    },
  )

  const headers = new Headers(captured.init.headers)
  const upstreamBody = JSON.parse(captured.init.body)
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /^application\/json/u)
  assert.equal(captured.url, "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions")
  assert.equal(upstreamBody.stream, true, "客户端 stream=false 也固定发给上游流式")
  assert.equal(upstreamBody.metadata, undefined)
  assert.equal(upstreamBody.tool_stream, true)
  assert.deepEqual(upstreamBody.stream_options, { include_usage: true })
  assert.equal(upstreamBody.tool_choice, "auto")
  assert.equal(headers.get("X-Token"), VECTOR.token)
  assert.equal(headers.get("Authorization"), "Bearer test-gateway-key")
  assert.equal(headers.get("X-Route-Target"), "ops-gateway")
  assert.equal(headers.get("X-SuperAgent-Signature"), expectedSignature(headers, captured.init.body))
  assert.match(headers.get("X-SuperAgent-Timestamp"), /^\d{10}$/u) // 秒级

  const payload = await response.json()
  assert.equal(payload.object, "chat.completion")
  assert.equal(payload.model, "chat-flash")
  assert.equal(payload.choices[0].message.content, "你好")
  assert.equal(payload.choices[0].message.reasoning_content, "想")
  assert.deepEqual(payload.choices[0].message.tool_calls, [{
    id: "call_1",
    type: "function",
    function: { name: "lookup", arguments: '{"q":"x"}' },
  }])
  assert.equal(payload.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(payload.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
})

test("aggregateSseCompletion：SSE error 事件转成 ApiError", () => {
  assert.throws(
    () => aggregateSseCompletion('event: error\ndata: {"message":"upstream busy"}\n\n'),
    (error) => error.name === "ApiError" && error.status === 502 && error.code === "upstream_error",
  )
  assert.throws(
    () => aggregateSseCompletion('data: {"error":{"message":"bad stream","status":429}}\n\n'),
    (error) => error.name === "ApiError" && error.status === 429,
  )
})

test("loader.fetch：缺少网关 key 本地报 configurationError，fetchHit=0", async () => {
  const previous = process.env.TELEAGENT_API_KEY
  delete process.env.TELEAGENT_API_KEY
  try {
    let fetchHit = 0
    const plugin = await TeleAgentPlugin({}, { phase2: false,
      fetch: async () => {
        fetchHit += 1
        throw new Error("must not fetch")
      },
    })
    const auth = { access: VECTOR.token, metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" } }
    const loaded = await plugin.auth.loader(async () => auth)
    const response = await loaded.fetch(
      "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions",
      { method: "POST", body: JSON.stringify({ model: "chat-flash", messages: [], stream: false }) },
    )
    assert.equal(response.status, 500)
    const payload = await response.json()
    assert.equal(payload.error.code, "configuration_error")
    assert.match(payload.error.message, /TELEAGENT_API_KEY|apiKey/u)
    assert.equal(fetchHit, 0)
  } finally {
    if (previous === undefined) delete process.env.TELEAGENT_API_KEY
    else process.env.TELEAGENT_API_KEY = previous
  }
})

test("非流式空响应：重试一次；两次都空报 503", async () => {
  const auth = { access: VECTOR.token, metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" } }
  const url = "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions"
  const requestBody = JSON.stringify({ model: "chat-flash", messages: [], stream: false })

  let calls = 0
  const flaky = async () => {
    calls += 1
    const payload = calls === 1
      ? { choices: [] }
      : { choices: [{ message: { role: "assistant", content: "ok" } }] }
    return jsonResponse(payload)
  }
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: flaky })
  const loaded = await plugin.auth.loader(async () => auth)
  const response = await loaded.fetch(url, { method: "POST", body: requestBody })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).choices[0].message.content, "ok")
  assert.equal(calls, 2)

  const empty = async () => jsonResponse({ choices: [] })
  const plugin2 = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: empty })
  const loaded2 = await plugin2.auth.loader(async () => auth)
  const response2 = await loaded2.fetch(url, { method: "POST", body: requestBody })
  assert.equal(response2.status, 503)
  assert.equal((await response2.json()).error.code, "upstream_unavailable")
})

test("loader.fetch：上游 40301 → 401 + signing_error + kept", async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ code: 40301, message: "检测到客户端版本过低，请检查新版本并升级以继续使用" }),
    { status: 403, headers: { "content-type": "application/json" } },
  )
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetchImpl })
  const auth = { access: VECTOR.token, metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" } }
  const loaded = await plugin.auth.loader(async () => auth)

  const response = await loaded.fetch(
    "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "chat-flash", messages: [], stream: false }) },
  )
  const payload = await response.json()

  assert.equal(response.status, 401)
  assert.equal(response.headers.get("X-Magpie-Sign-In"), "kept")
  assert.equal(payload.error.code, "signing_error")
})

test("上游报错带模型归属：x-magpie-error-model 用发往上游的 id，错误体带 model/error.model", async () => {
  const auth = { access: VECTOR.token, metadata: { ...deviceIdentity("acct-123"), accountId: "acct-123" } }
  const url = "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions"

  // 公开 id kimi-k3.1-pro → 上游 raw kimi-k3.1-pro-a；上游 429
  const fetch429 = async () => new Response(
    JSON.stringify({ message: "too many requests" }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "30" } },
  )
  const plugin = await TeleAgentPlugin({}, { phase2: false, apiKey: "test-gateway-key", fetch: fetch429 })
  const loaded = await plugin.auth.loader(async () => auth)
  const response = await loaded.fetch(url, {
    method: "POST",
    body: JSON.stringify({ model: "kimi-k3.1-pro", messages: [], stream: false }),
  })
  const payload = await response.json()
  assert.equal(response.status, 429)
  assert.equal(response.headers.get("x-magpie-error-model"), "kimi-k3.1-pro-a")
  assert.equal(payload.model, "kimi-k3.1-pro-a")
  assert.equal(payload.error.model, "kimi-k3.1-pro-a")
  assert.equal(payload.error.code, "rate_limited")

  // 未知模型 404：归属 id 原样
  const plugin404 = await TeleAgentPlugin({}, { phase2: false,
    apiKey: "test-gateway-key",
    fetch: async () => new Response(JSON.stringify({ message: "model not found" }), { status: 404, headers: { "content-type": "application/json" } }),
  })
  const loaded404 = await plugin404.auth.loader(async () => auth)
  const response404 = await loaded404.fetch(url, {
    method: "POST",
    body: JSON.stringify({ model: "chat-flash", messages: [], stream: false }),
  })
  const payload404 = await response404.json()
  assert.equal(response404.status, 404)
  assert.equal(response404.headers.get("x-magpie-error-model"), "chat-flash")
  assert.equal(payload404.error.model, "chat-flash")
  assert.equal(payload404.error.code, "model_not_found")
})
