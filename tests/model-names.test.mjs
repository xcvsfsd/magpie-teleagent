// Display-name regression: UI text only; model IDs / api.id / api.url stay unchanged.
import assert from "node:assert/strict"
import test from "node:test"

import { API, CONTEXT_CAP, DISPLAY_NAMES, contextLimitFor, contextTagFor, fallbackModels } from "../src/provider.mjs"
import { accountPlanKeys, modelMap, normalizeModel } from "../src/catalog.mjs"

const IDS = [
  "chat-pro",
  "chat-flagship",
  "chat-flash",
  "xing4.1-preview",
  "qwen4-max",
  "kimi-k3.1-pro",
  "deepseek-v4.1-flash-1214-53zmyk",
]

const API_IDS = {
  "kimi-k3.1-pro": "kimi-k3.1-pro-a",
}

const alnum = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/gu, "")

test("7 个公开模型 ID / api.id / api.url", () => {
  const models = fallbackModels()
  for (const id of IDS) {
    const entry = models[id]
    assert.ok(entry, `缺少模型 ${id}`)
    assert.equal(entry.id, id)
    assert.equal(entry.api.id, API_IDS[id] ?? id)
    assert.equal(entry.api.url, API)
  }
  assert.equal(models["kimi-k3.1-pro"].api.id, "kimi-k3.1-pro-a")
  assert.equal(models["chat-flagship"].api.url, "https://agent.teleai.com.cn/superCowork/sapi/api/v1")
})

test("DISPLAY_NAMES 覆盖 7 个模型且不含未证实版本", () => {
  assert.deepEqual(Object.keys(DISPLAY_NAMES).sort(), [...IDS].sort())
  assert.equal(DISPLAY_NAMES["chat-pro"], "Chat Pro · 智能")
  assert.equal(DISPLAY_NAMES["chat-flagship"], "Chat Flagship · 旗舰")
  assert.equal(DISPLAY_NAMES["chat-flash"], "Chat Flash · 极速")
  assert.equal(DISPLAY_NAMES["xing4.1-preview"], "Xing 4.1 Preview")
  assert.equal(DISPLAY_NAMES["qwen4-max"], "Qwen4 Max")
  assert.equal(DISPLAY_NAMES["kimi-k3.1-pro"], "Kimi K3.1 Pro")
  assert.equal(DISPLAY_NAMES["deepseek-v4.1-flash-1214-53zmyk"], "DeepSeek V4.1 Flash 1214 · 53zmyk")
  for (const name of Object.values(DISPLAY_NAMES)) {
    assert.doesNotMatch(name, /GLM-4\.6|GLM（版本未确认）/u)
  }
})

test("前端 raw id 规则：显示名字母数字包含模型 id 字母数字", () => {
  for (const id of IDS) {
    assert.ok(alnum(DISPLAY_NAMES[id]).includes(alnum(id)), `${id} 显示名应包含 id 字母数字`)
  }
})

test("fallbackModels 使用本地显示名", () => {
  const models = fallbackModels()
  for (const id of IDS) assert.equal(models[id].name, DISPLAY_NAMES[id])
  assert.equal(models["chat-flagship"].name, "Chat Flagship · 旗舰")
})

test("normalizeModel 对已知别名优先用本地显示名", () => {
  const entry = normalizeModel({ model: "chat-flagship", display_name: "旗舰" })
  assert.equal(entry.id, "chat-flagship")
  assert.equal(entry.name, "Chat Flagship · 旗舰")
  assert.equal(entry.api.id, "chat-flagship")
  assert.equal(entry.api.url, API)
})

test("normalizeModel 不误改未知模型", () => {
  assert.equal(normalizeModel({ model: "foo", display_name: "Foo" }).name, "Foo")
  assert.equal(normalizeModel({ model: "foo" }).name, "foo")
  assert.equal(normalizeModel({ model: "xing4.1-preview", display_name: "旧名" }).name, "Xing 4.1 Preview")
})

test("rate / vision 与 2026-12-24 实时目录对齐；兜底表写入目录真实上下文", () => {
  const models = fallbackModels()
  assert.equal(models["chat-pro"].rate, "x0.3")
  assert.equal(models["chat-flagship"].rate, "x1.0")
  assert.equal(models["chat-flash"].rate, "x0.1")
  assert.equal(models["qwen4-max"].rate, "x1.7")
  assert.equal(models["kimi-k3.1-pro"].rate, "x2.3")
  assert.equal(models["deepseek-v4.1-flash-1214-53zmyk"].rate, "x0.4")
  assert.equal(models["chat-pro"].limit, undefined)
  assert.equal(models["chat-pro"].tag, undefined)
  assert.equal(models["chat-pro"].capabilities.input.image, false)
  assert.equal(models["chat-flagship"].capabilities.input.image, false)
  assert.equal(models["chat-flash"].capabilities.input.image, false)
  assert.equal(models["xing4.1-preview"].capabilities.input.image, false)
  assert.equal(models["qwen4-max"].capabilities.input.image, true)
  assert.equal(models["kimi-k3.1-pro"].capabilities.input.image, true)
  assert.equal(models["deepseek-v4.1-flash-1214-53zmyk"].capabilities.input.image, true)
  assert.equal(models["xing4.1-preview"].limit.context, 1_000_000)
  assert.equal(models["xing4.1-preview"].limit.output, 128_000)
  assert.equal(models["qwen4-max"].limit.context, 1_000_000)
  assert.equal(models["qwen4-max"].limit.output, 65_536)
  assert.equal(models["kimi-k3.1-pro"].limit.context, 1_000_000)
  assert.equal(models["kimi-k3.1-pro"].limit.output, 65_536)
  assert.equal(models["deepseek-v4.1-flash-1214-53zmyk"].limit.context, 1_000_000)
  assert.equal(models["deepseek-v4.1-flash-1214-53zmyk"].limit.output, 65_536)
})

test("上下文规则：有真实值才写 limit.context 与 K tag；满 1M 归一 1,000,000 且不写 tag", () => {
  assert.equal(CONTEXT_CAP, 1_000_000)
  assert.equal(contextLimitFor(1_048_576), 1_000_000)
  assert.equal(contextLimitFor(1_000_000), 1_000_000)
  assert.equal(contextLimitFor(600_000), 600_000)
  assert.equal(contextLimitFor(0), undefined)
  assert.equal(contextLimitFor(undefined), undefined)

  assert.equal(contextTagFor(400_000), "400K")
  assert.equal(contextTagFor(259_000), "259K")
  assert.equal(contextTagFor(116_000), "116K")
  assert.equal(contextTagFor(40_000), "40K")
  assert.equal(contextTagFor(1_000_000), undefined)
  assert.equal(contextTagFor(0), undefined)

  for (const context of [200_000, 400_000, 600_000, 800_000]) {
    const entry = normalizeModel({ model: "chat-pro", context_limit: context })
    assert.equal(entry.limit.context, context)
    assert.equal(entry.tag, `${Math.round(context / 1000)}K`)
  }
  for (const context of [1_000_000, 1_048_576]) {
    const entry = normalizeModel({ model: "chat-pro", context_limit: context })
    assert.equal(entry.limit.context, 1_000_000)
    assert.equal("tag" in entry, false)
  }
})

test("normalizeModel：无上游 context_limit 时不回退 400K preset，也不写 limit", () => {
  const missing = normalizeModel({ model: "chat-pro", context_limit: null })
  assert.equal(missing.limit, undefined)
  assert.equal("tag" in missing, false)
  assert.equal(normalizeModel({ model: "chat-pro" }, 600_000).limit, undefined)
  assert.equal(modelMap([{ model: "chat-pro", context_limit: null }], 600_000)["chat-pro"].limit, undefined)
})

test("normalizeModel 上下文：上游 1,048,576 归 1,000,000；262144/116000/40000 保留并带 K tag", () => {
  const big = normalizeModel({ model: "chat-pro", context_limit: 1_048_576 })
  assert.equal(big.limit.context, 1_000_000)
  assert.equal(big.tag, undefined)

  for (const [context, tag] of [[262_144, "262K"], [116_000, "116K"], [40_000, "40K"]]) {
    const entry = normalizeModel({ model: "chat-pro", context_limit: context })
    assert.equal(entry.limit.context, context)
    assert.equal(entry.tag, tag)
  }
})

test("tag 合并：不重复拼已有同值 K tag、先试紧凑形式、≤16 字且不拆代理对", () => {
  const merged = normalizeModel({ model: "chat-pro", context_limit: 400_000, tag: "推理" })
  assert.equal(merged.tag, "400K · 推理")

  const already = normalizeModel({ model: "chat-pro", context_limit: 400_000, tag: "400K · 推理" })
  assert.equal(already.tag, "400K · 推理")
  assert.equal(contextTagFor(400_000, "400K"), "400K")
  assert.equal(contextTagFor(400_000, "推理 · 400K"), "推理 · 400K")
  assert.equal(contextTagFor(400_000, "400k · 推理"), "400k · 推理")

  const compact = normalizeModel({ model: "chat-pro", context_limit: 400_000, tag: "一二三四五六七八九十" })
  assert.equal(compact.tag, "400K·一二三四五六七八九十")
  assert.ok(Array.from(compact.tag).length <= 16)

  const long = normalizeModel({ model: "chat-pro", context_limit: 400_000, tag: "超长自定义标签一二三四五六七八" })
  assert.ok(Array.from(long.tag).length <= 16)
  assert.ok(long.tag.startsWith("400K"))
  assert.ok(long.tag.isWellFormed())

  const emoji = "😀".repeat(14)
  const mergedEmoji = normalizeModel({ model: "chat-pro", context_limit: 400_000, tag: emoji })
  assert.ok(Array.from(mergedEmoji.tag).length <= 16)
  assert.ok(mergedEmoji.tag.length <= 16)
  assert.ok(mergedEmoji.tag.startsWith("400K"))
  assert.ok(mergedEmoji.tag.isWellFormed())
  assert.equal(mergedEmoji.tag.includes("😀"), true)

  const million = normalizeModel({ model: "chat-pro", context_limit: 1_048_576, tag: "推理" })
  assert.equal(million.limit.context, 1_000_000)
  assert.equal(million.tag, "推理")
})

test("输出上限：仅上游正数 max_tokens/max_output_tokens 才写 limit.output，不固定写 65,536", () => {
  assert.equal(normalizeModel({ model: "chat-pro", max_tokens: 32_768 }).limit.output, 32_768)
  assert.equal(normalizeModel({ model: "chat-pro", max_output_tokens: 16_000 }).limit.output, 16_000)
  assert.equal(normalizeModel({ model: "chat-pro" }).limit, undefined)
  assert.equal(fallbackModels()["chat-pro"].limit, undefined)
})

test("目录新形状：capabilities.input.image 优先于旧静态表，context_limit 对象取 context/output", () => {
  // 实时目录：chat-pro 标 image=false（旧静态表曾写 true）
  const fromCatalogFalse = normalizeModel({
    model: "chat-pro",
    capabilities: { input: { text: true, image: false }, output: { text: true }, attachment: true },
  })
  assert.equal(fromCatalogFalse.capabilities.input.image, false)
  assert.equal(fromCatalogFalse.attachment, false)

  // 实时目录：qwen4-max / kimi / deepseek 标 image=true（旧静态表曾缺）
  for (const [rawId, publicId] of [
    ["qwen4-max", "qwen4-max"],
    ["kimi-k3.1-pro-a", "kimi-k3.1-pro"],
    ["deepseek-v4.1-flash-1214-53zmyk", "deepseek-v4.1-flash-1214-53zmyk"],
  ]) {
    const entry = normalizeModel({
      model: rawId,
      display_name: "上游名",
      capabilities: { input: { text: true, image: true }, output: { text: true }, attachment: true },
      context_limit: { output: 65_536, context: 1_000_000 },
      points_multiplier: "0.4",
    })
    assert.equal(entry.id, publicId)
    assert.equal(entry.api.id, rawId)
    assert.equal(entry.capabilities.input.image, true, rawId)
    assert.equal(entry.limit.context, 1_000_000, rawId)
    assert.equal(entry.limit.output, 65_536, rawId)
    assert.equal(entry.rate, "x0.4", rawId)
  }

  // 字符串布尔也认；未知模型缺字段时保守 false
  assert.equal(normalizeModel({ model: "foo", capabilities: { input: { image: "true" } } }).capabilities.input.image, true)
  assert.equal(normalizeModel({ model: "chat-flagship", capabilities: { input: { image: "false" } } }).capabilities.input.image, false)
  assert.equal(normalizeModel({ model: "foo" }).capabilities.input.image, false)

  // 对象形态：有 context 直接取；没有 context 时 input + output 兜底；xing 的 output 128000
  const xing = normalizeModel({
    model: "xing4.1-preview",
    display_name: "Xing4.1-Preview",
    capabilities: { input: { text: true, image: false } },
    context_limit: { input: 896_000, output: 128_000, context: 1_024_000 },
  })
  assert.equal(xing.id, "xing4.1-preview")
  assert.equal(xing.limit.context, 1_000_000)
  assert.equal(xing.limit.output, 128_000)
  assert.equal("tag" in xing, false)
  assert.equal(xing.name, "Xing 4.1 Preview")
  assert.equal(xing.capabilities.input.image, false)

  const summed = normalizeModel({ model: "foo", context_limit: { input: 400_000, output: 100_000 } })
  assert.equal(summed.limit.context, 500_000)
  assert.equal(summed.limit.output, 100_000)
  assert.equal(summed.tag, "500K")
})

test("不无条件添加 reasoning / variants", () => {
  for (const id of IDS) {
    const entry = fallbackModels()[id]
    assert.equal("reasoning" in entry, false)
    assert.equal("variants" in entry, false)
    assert.equal(entry.capabilities.reasoning, false)
  }
})

test("账号过滤：显式隐藏/禁用/无权限条目被排除，过滤为空回退只放宽账号/套餐门槛", () => {
  const raws = [
    { model: "chat-pro", display_name: "智能", is_default: true, points_multiplier: "0.6" },
    { model: "chat-flagship", visible: false },
    { model: "chat-flash", enabled: false },
    { model: "qwen4-max", access: false },
    { model: "kimi-k3.1-pro-a", presentation: { visible: false } },
  ]
  const models = modelMap(raws)
  assert.deepEqual(Object.keys(models), ["chat-pro"])
  assert.equal(models["chat-pro"].limit, undefined)
  assert.equal(normalizeModel({ model: "chat-flash", visible: false }), undefined)
  assert.equal(normalizeModel({ model: "qwen4-max", status: "disabled" }), undefined)

  // 大小写 / 下划线 / 字符串布尔稳健
  assert.equal(normalizeModel({ model: "chat-flash", VISIBLE: false }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", is_visible: "FALSE" }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", hidden: "true" }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", STATUS: "Disabled" }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", enable: "FALSE" }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", disabled: "TRUE" }), undefined)
  assert.ok(normalizeModel({ model: "chat-flash", visible: "true" }))

  // presentation 嵌套对象同样归一 isVisible / is_visible / isEnabled / status 等别名
  assert.equal(normalizeModel({ model: "chat-flash", presentation: { isVisible: false } }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", presentation: { is_visible: "FALSE" } }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", presentation: { isEnabled: false } }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", presentation: { is_enabled: "false" } }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", presentation: { status: "disabled" } }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", presentation: { STATUS: "Disabled" } }), undefined)
  assert.ok(normalizeModel({ model: "chat-flash", presentation: { isVisible: true, isEnabled: "true", status: "active" } }))

  const withPresentation = modelMap([
    { model: "chat-pro" },
    { model: "chat-flash", presentation: { isVisible: false } },
    { model: "qwen4-max", presentation: { status: "disabled" } },
  ])
  assert.deepEqual(Object.keys(withPresentation), ["chat-pro"])

  // 复现：全部显式隐藏/禁用时不回退列出；skipAvailability 只放宽套餐门槛，不能放回显式不可用条目
  const allHidden = modelMap([
    { model: "chat-pro", visible: false },
    { model: "chat-flash", enabled: false },
  ])
  assert.deepEqual(Object.keys(allHidden), [])
  assert.equal(normalizeModel({ model: "chat-pro", visible: false }, { skipAvailability: true }), undefined)
  assert.equal(normalizeModel({ model: "chat-flash", disabled: "TRUE" }, { skipAvailability: true }), undefined)
  assert.equal(normalizeModel({ model: "qwen4-max", status: "DISABLED" }, { skipAvailability: true }), undefined)

  const relaxedPlanOnly = modelMap([
    { model: "chat-pro", visible: false },
    { model: "chat-flash", plans: ["pro"] },
    { model: "qwen4-max", status: "DISABLED" },
    { model: "kimi-k3.1-pro-a", required_plan: "pro" },
  ], { metadata: { plan: "free" } })
  assert.deepEqual(Object.keys(relaxedPlanOnly).sort(), ["chat-flash", "kimi-k3.1-pro"])
})

test("账号过滤：套餐白名单字段按账号匹配；plan_code/planCode/plan 元数据都能读", () => {
  const raws = [
    { model: "chat-pro", plans: ["free"] },
    { model: "qwen4-max", allowed_plans: ["pro", "max"] },
    { model: "kimi-k3.1-pro-a", required_plan: "pro" },
  ]
  const free = modelMap(raws, { metadata: { plan: "free" } })
  assert.deepEqual(Object.keys(free), ["chat-pro"])
  const pro = modelMap(raws, { planCode: "Pro" })
  assert.deepEqual(Object.keys(pro).sort(), ["kimi-k3.1-pro", "qwen4-max"])
  const unknown = modelMap(raws)
  assert.equal(Object.keys(unknown).length, 3)

  // 三种元数据字段来源都要认（含 README 列出的 planName / plan_display_name / tier）
  for (const account of [
    { metadata: { plan: "pro" } },
    { metadata: { planCode: "pro" } },
    { metadata: { plan_code: "pro" } },
    { metadata: { PLAN_CODE: "pro" } },
    { metadata: { planName: "pro" } },
    { metadata: { plan_name: "pro" } },
    { metadata: { planDisplayName: "pro" } },
    { metadata: { plan_display_name: "pro" } },
    { metadata: { tier: "pro" } },
    { planCode: "pro" },
    { plan_code: "pro" },
  ]) {
    assert.ok(accountPlanKeys(account).includes("pro"), JSON.stringify(account))
    assert.deepEqual(Object.keys(modelMap(raws, account)).sort(), ["kimi-k3.1-pro", "qwen4-max"])
  }

  // 条目大小写/下划线字段也稳健
  const camel = modelMap([
    { model: "chat-pro", allowedPlans: ["Free"] },
    { model: "qwen4-max", plan_code: ["pro"] },
  ], { metadata: { planCode: "free" } })
  assert.deepEqual(Object.keys(camel), ["chat-pro"])

  // 账号套餐未知时不猜测过滤
  assert.equal(Object.keys(modelMap(raws, { metadata: {} })).length, 3)
})
