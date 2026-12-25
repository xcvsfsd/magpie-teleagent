# CHANGELOG

## 0.9.4 — 2026-12-24

- 模型能力位改读实时目录：目录条目现在带 `capabilities.input.image`（布尔或字符串布尔），优先用它决定 `vision` / `attachment`；缺该字段时才回退静态 `VISION_MODELS`。静态兜底同步为目录值（`qwen4-max` / `kimi-k3.1-pro-a` / `deepseek-v4.1-flash-1214-53zmyk` 为 true；`chat-pro` / `chat-flagship` / `chat-flash` / `xing4.1-preview` 为 false，覆盖 2026-11-11 旧探测）。
- 上下文与输出支持对象形态 `context_limit`：`{ input, output, context }` 取 `context` / `output`（缺 `context` 时 `input + output`）；`xing4.1-preview` 1,024,000 归一 1,000,000、输出 128,000，`qwen4-max` / `kimi-k3.1-pro` / `deepseek-v4.1-flash-1214-53zmyk` 上下文 1,000,000、输出 65,536。
- 兜底表同步到 7 个模型与实时目录倍率（`chat-pro` x0.3、`chat-flash` x0.1、`qwen4-max` x1.7、`kimi-k3.1-pro` x2.3、新增 `deepseek-v4.1-flash-1214-53zmyk` x0.4，显示名 `DeepSeek V4.1 Flash 1214 · 53zmyk`）。
- 上游报错归属：上游非 2xx（含 429 / 404 / 400 / 403）、HTML 错误页与连续空响应 503 带 `x-magpie-error-model` 头（实际发往上游的模型 id，公开 id 会映射回 raw）及 JSON 顶层 / `error.model`。
- 文档：去掉「目录只暴露 chat-* 别名」「不支持指定 DeepSeek V4.1 Flash 1214」过时结论；说明目录新字段与错误归属。
- 验证：`node --test` 82 项通过；`npm run check` 通过；实时目录 GET 200。经 3426 实发 chat 被上游 `401 current user is banned` 挡住（账号状态，非模型 id 问题），chat / vision 实发未验证。

## Unreleased

- 积分到期：`auth.usage` 的「积分」窗口带 `runsOutAt` / `runsOut`，取最早到期且有余额的积分包（来自 points/detail 的 `effectiveEnd`）；已过期/余额 0/非法时间的包不算。`magpie quota` 与 Usage Board 的临期提示、`routing=expiring` 排序用得上。
- usage 归因：对话 POST 按 Windows 桌面端身份带 `X-TeleAI-Client-Type: desktop`、`X-Device-OS`（WSL 报宿主 `win32`）、`X-Device-OS-Version`，以及 `X-TeleAI-Query-ID` / `X-TeleAI-Root-Session-ID` / `X-TeleAI-Run-Unit-Type`+`-ID` / `X-TeleAI-Upstream-Request-ID` / `X-Request-ID`。平台侧按它们分 `scene` 与 `controlDeviceOs`，不再落进 `scene: "-"`。
- 上游繁忙（503）原地重试：最多 5 次（退避 300/700/1500/3000/5000ms），覆盖流式/非流式，复用消息/会话 id 并重新签名；5 次用尽才把上游 503 原文交给 agent。401/403/429/500 不在此重试。可用 `busyRetry: { count, delaysMs }` 覆盖。
- WSL 直接读宿主 Windows 客户端数据：自动定位 `/mnt/c/Users/<用户>/.local/share/TeleAgent`，DPAPI 主密钥经 `powershell.exe` 解出（与 Windows 客户端同一 CurrentUser 作用域），无需后台复制镜像；可用 `TELEAGENT_WIN_USERS` / `TELEAGENT_WIN_ROOT` / `TELEAGENT_POWERSHELL` 覆盖。
- 验证：`node --test` 89 项通过；`npm run check` 通过。


## 0.9.3 — 2026-12-23

- 请求限速：按账号限制并发 2、每分钟 20 次，超限本地返回 429（`rate_limited`，带 `Retry-After`），不打上游；流式请求的并发名额在响应体读完或取消后才释放，非流式与错误响应在拿到响应或异常时释放。
- 鉴权熔断：同一账号连续 3 次真实鉴权失败（401 且不带 `X-Magpie-Sign-In: kept`，不含签名错误）熔断 10 分钟，熔断期内本地返回 429 + `Retry-After`；其他响应清零失败计数，403 套餐/额度与签名错误不计入。阈值与时长可通过 `options.rateLimit` 覆盖。
- 验证：`node --test` 79 项通过；`npm run check` 通过。

## 0.9.2 — 2026-12-18

- 上下文规则：真实上下文 >= 1,000,000 统一写 `limit.context = 1,000,000`（上游 1,048,576 也归一，前端显示 1M），不写上下文 tag；不满 1M 保留真实值并写 K 值 tag（`400K` / `259K` / `116K` / `40K`），已有同值 K tag 不重复拼接，已有其他 tag 合并为先试 `400K · 原tag`、超 16 字再试紧凑形式并截断原 tag（不拆代理对）。
- 上下文与输出只写真实值：目录正数 `context_limit`（兼容 `context_length` / `max_input_tokens` 等）才写 `limit.context`；目录正数 `max_output_tokens` / `max_tokens` 等才写 `limit.output`。无上游值时不写 `limit`，去掉未证实的 400K 预置窗口与 65,536 固定输出兜底。
- 账号可用性过滤：目录条目显式 `visible/enabled/enable/available/access/hidden/disabled/unavailable/status` 或套餐白名单字段时按账号过滤（字段名大小写 / 下划线 / 字符串布尔兼容）；过滤为空只放宽账号/套餐门槛，显式禁用/不可用仍不列出也不被回退放回；loader 对明确禁用/不可用模型本地 400 拒绝（不发上游 `chat fetch`）；目录缓存键含账号标识与套餐元数据（`plan` / `planCode` / `plan_code`）。账号侧 `plan_code` / `planCode` / `plan` 写入与匹配有测试；真实上游无权限字段样本的限制写入 README。
- 嗅探：仅把含 JSON `data` 事件或 `data: [DONE]` 的 body 当 SSE；纯文本 `id: 42` / `: note` / `event: ping` / `retry: 3` 原样透传，不追加换行或 `[DONE]`。
- 回显：JSON 与 SSE 的响应 `model` 无条件改写为请求的公开 id（未知 raw id 与真实换模型也改写，`usage` 不改动）；流式请求收到非 SSE JSON（`content-type` 缺失或 `text/plain`）时嗅探首块按 JSON 改写；多行 `data:` 合并改写后不多出空行；改写时清理旧 `content-length` / `content-encoding`。
- 移除模型条目无条件添加的 `reasoning` 与 `variants`（宿主未传 `x-magpie-effort`，档位不生效）。
- 验证：`node --test` 72 项通过；`npm run check` 通过。

## 0.9.1 — 2026-12-17

- 公开模型 id `kimi-k3.1-pro` 对应上游 raw `kimi-k3.1-pro-a`，显示名 `Kimi K3.1 Pro`，不再显露 A 后缀；请求发出前映射回 raw，响应回显归一为公开 id。
- 模型条目 `api.id` 保留上游 raw id；目录与兜底表键统一为公开 id。
- 验证：`node --test` 52 项通过；`npm run check` 通过。

## 0.9.0 — 2026-12-17

- 模型目录扩到 6 条：新增 `xing4.1-preview`、`qwen4-max`、`kimi-k3.1-pro-a`，显示名统一为公开名称，不再露 raw 标签。
- 请求体公开 id 映射回上游 raw id；JSON / SSE 响应 `model` 回显只归一等价别名（含 `teleagent/` 前缀），真实换模型与未知标签透传；SSE 无改写时逐字节透传。
- 429 冷却：解析 `Retry-After` / `retry-after-ms` / HTTP 日期，冷却期内本地返回 429，不继续打上游；2xx/3xx 清除。
- 稳定性：业务 429、502 HTML 登录页不再误判登录失效；用量两个接口都失败才报错且不缓存；签到按账号合并并发，已完成返回 `done`；device-meta 兼容用户目录与旧路径。
- 明确不支持指定 DeepSeek V4.1 Flash 1214（上游只暴露档位别名，无底层模型映射）。
- 验证：`node --test` 52 项通过；`npm run check` 通过。

## 0.8.1 — 2026-12-01

- 浏览器登录收尾在 Windows 上用 `taskkill /T /F` 结束整棵浏览器进程树，渲染进程不再占住临时 profile。
- 续期不再每次探测本机桌面端：只在 token 临近到期或续期确实需要新 token 时探测，结果短时复用，Windows 不再每次起 PowerShell/DPAPI。
- 「从本机 TeleAgent 客户端导入」改为点开后才读取，打开即放弃不再起 PowerShell。
- 用量「积分」窗口的 `used` 限定在 0-100。
- 非流式空响应重试复用同一条消息/会话 id 与签名 nonce。

## 0.8.1 — 本地补丁（Magpie 侧）

- 模型显示名改为实测底模名，`id` / `api.id` / `api.url` 保持不变：
  - `chat-pro`：智能 → 智能（聚合路由）
  - `chat-flagship`：旗舰 → GLM-4.6 · 旗舰
  - `chat-flash`：极速 → GLM（版本未确认） · 极速
- `provider.mjs` 新增 `DISPLAY_NAMES`，`fallbackModels()` 与 `catalog.normalizeModel()` 统一取用；未知模型仍沿用上游 `display_name`。
- 新增 `tests/model-names.mjs`，锁住三个模型 ID 与显示名行为。
- `browser.mjs`：child 进程退出不再直接判「窗口已关闭」——Chromium 会先起一个 13ms 退出的 launcher，真正的浏览器还端着同一个 `--user-data-dir` 在跑。改为「CDP 不应答 + 按 profile 扫进程为 0」才判死。
- `browser.mjs`：cookie 只认 `operationToken` 等旧键名会在上游改名时干等；补「同域按名字像 token / 值像 JWT」兜底，`readToken` 同时扫 localStorage。
- 上游的 `killBrowserTree`（`taskkill /T /F`）保留，并与按 profile 精确清理叠加使用。

命名依据：本地网关实测（自述 + 无系统提示 + token 指纹 + 响应 id 形态），详见测试注释与本次取证报告。
