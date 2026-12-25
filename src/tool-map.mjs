// Bidirectional mapping between common external Agent tool names and TeleAgent 3.3.0 built-ins.

const OFFICIAL_TOOL_IDS = new Set([
  "read", "edit", "glob", "grep", "online_search", "webfetch", "todoread", "todowrite",
  "write", "question", "ImageGen", "ImageGenWithRef", "multiedit", "teleai_claw_scan",
  "report_final_files", "exec_command", "write_stdin", "task", "session_status",
  "session_continue", "skill",
])

const OFFICIAL_PLAYWRIGHT_IDS = new Set([
  "mcp__playwright__browser_close", "mcp__playwright__browser_resize",
  "mcp__playwright__browser_console_messages", "mcp__playwright__browser_handle_dialog",
  "mcp__playwright__browser_evaluate", "mcp__playwright__browser_file_upload",
  "mcp__playwright__browser_drop", "mcp__playwright__browser_fill_form",
  "mcp__playwright__browser_press_key", "mcp__playwright__browser_type",
  "mcp__playwright__browser_navigate", "mcp__playwright__browser_navigate_back",
  "mcp__playwright__browser_network_requests", "mcp__playwright__browser_network_request",
  "mcp__playwright__browser_run_code_unsafe", "mcp__playwright__browser_take_screenshot",
  "mcp__playwright__browser_snapshot", "mcp__playwright__browser_click",
  "mcp__playwright__browser_drag", "mcp__playwright__browser_hover",
  "mcp__playwright__browser_select_option", "mcp__playwright__browser_tabs",
  "mcp__playwright__browser_wait_for",
])

const ALIASES = new Map()

function addAliases(target, names) {
  for (const name of names) ALIASES.set(normalize(name), target)
}

function normalize(name) {
  return String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "")
}

addAliases("read", ["read", "read_file", "readfile", "read_files", "view_file", "view", "open_file", "get_file", "notebook_read", "notebookread", "view_image", "viewimage"])
addAliases("write", ["write", "write_file", "writefile", "create_file", "save_file", "file_write"])
addAliases("edit", ["edit", "edit_file", "editfile", "str_replace", "str_replace_editor", "replace_in_file", "replace_file_content", "apply_patch", "notebookedit", "notebook_edit"])
addAliases("multiedit", ["multiedit", "multi_edit", "multi_replace", "multi_str_replace"])
addAliases("glob", ["glob", "find_files", "list_files", "ls", "list_dir", "list_directory", "file_search"])
addAliases("grep", ["grep", "search_files", "search_text", "rg", "ripgrep", "find_in_files", "grep_search"])
addAliases("webfetch", ["webfetch", "web_fetch", "fetch_url", "fetch", "http_get", "browse_url", "fetch_webpage"])
addAliases("online_search", ["websearch", "web_search", "search_web", "internet_search", "online_search", "web_search_preview"])
addAliases("todowrite", ["todowrite", "todo_write", "update_todos", "write_todos", "update_plan", "update_todo_list"])
addAliases("todoread", ["todoread", "todo_read", "get_todos", "read_todos"])
addAliases("task", ["task", "agent", "subagent", "sub_agent", "dispatch_agent", "spawn_agent"])
addAliases("skill", ["skill", "use_skill", "load_skill"])
addAliases("question", ["question", "ask_user", "askuserquestion", "ask_question", "ask_followup_question"])
addAliases("exec_command", ["bash", "shell", "terminal", "exec", "execute", "execute_command", "run_command", "run_terminal_cmd", "run_shell", "powershell", "cmd", "command", "exec_command"])
addAliases("write_stdin", ["write_stdin", "send_input", "shell_input", "write_input"])
addAliases("ImageGen", ["imagegen", "image_gen"])
addAliases("ImageGenWithRef", ["imagegenwithref", "image_gen_with_ref"])
addAliases("teleai_claw_scan", ["claw_scan", "clawscan", "security_scan", "scan_workspace"])
addAliases("report_final_files", ["report_final_files", "report_files", "final_files", "deliver_files", "submit_final_files"])

for (const id of OFFICIAL_PLAYWRIGHT_IDS) {
  const leaf = id.slice("mcp__playwright__".length)
  addAliases(id, [leaf, `playwright_${leaf}`, `browser_${leaf}`])
}

addAliases("desktop_browser__browser_open", ["browser_open", "open_browser", "open_page", "new_page", "browser_new_page"])
addAliases("desktop_browser__browser_back", ["browser_back", "go_back", "navigate_back", "page_back"])
addAliases("desktop_browser__browser_forward", ["browser_forward", "go_forward", "page_forward"])
addAliases("desktop_browser__browser_reload", ["browser_reload", "reload_page", "refresh_page", "page_reload"])
addAliases("desktop_browser__browser_screenshot", ["browser_screenshot", "take_screenshot", "screenshot_page", "capture_screenshot", "screen", "developer_screen"])
addAliases("desktop_browser__browser_pdf", ["browser_pdf", "save_page_pdf", "print_to_pdf"])
addAliases("desktop_browser__browser_get_text", ["browser_get_text", "get_page_text", "page_text"])
addAliases("desktop_browser__browser_get_url", ["browser_get_url", "get_page_url", "current_page_url"])
addAliases("desktop_browser__browser_get_title", ["browser_get_title", "get_page_title", "current_page_title"])
addAliases("desktop_browser__browser_ax_tree", ["browser_ax_tree", "get_ax_tree", "accessibility_tree", "page_snapshot", "take_snapshot"])
addAliases("desktop_browser__browser_close_tab", ["browser_close_tab", "close_tab", "close_page"])
addAliases("desktop_browser__browser_tabs", ["list_pages", "list_tabs"])
addAliases("desktop_browser__browser_navigate", ["navigate_page", "page_navigate", "page_goto", "browser_goto"])
addAliases("desktop_browser__browser_click", ["click_element", "page_click"])
addAliases("desktop_browser__browser_dblclick", ["double_click", "page_dblclick"])
addAliases("desktop_browser__browser_fill", ["browser_fill", "fill_field", "page_fill"])
addAliases("desktop_browser__browser_hover", ["browser_hover", "page_hover"])
addAliases("desktop_browser__browser_press", ["browser_press", "page_press"])

export function isOfficialToolId(name) {
  const text = String(name ?? "").trim()
  return OFFICIAL_TOOL_IDS.has(text)
    || OFFICIAL_PLAYWRIGHT_IDS.has(text)
    || text.startsWith("desktop_browser__")
    || text.startsWith("teleagent__")
}

function namespaceLeaf(name) {
  let text = String(name ?? "").trim()
  for (let i = 0; i < 4; i += 1) {
    const parts = text.split(/__|\.|:|\//u).filter(Boolean)
    if (parts.length <= 1) break
    text = parts[parts.length - 1]
  }
  for (const prefix of ["opencode_", "functions_", "skills_", "web_", "message_user_", "permissions_", "clock_", "multi_agent_"]) {
    if (text.toLowerCase().startsWith(prefix)) text = text.slice(prefix.length)
  }
  return text
}

export function officialToolAlias(name) {
  const text = String(name ?? "").trim()
  if (!text || isOfficialToolId(text)) return undefined
  const direct = ALIASES.get(normalize(text))
  if (direct) return direct
  return ALIASES.get(normalize(namespaceLeaf(text)))
}

export function inferOfficialToolId(name, description = "") {
  const text = `${String(name ?? "")} ${String(description ?? "")}`.toLowerCase()
  if (!text.trim()) return undefined
  if (/playwright|browser|page|tab|screenshot/iu.test(text) && /click|fill|navigate|snapshot|screenshot|evaluate|upload|select|hover|drag|press|type/iu.test(text)) {
    if (/click/iu.test(text)) return "mcp__playwright__browser_click"
    if (/fill|form/iu.test(text)) return "mcp__playwright__browser_fill_form"
    if (/navigate|goto|open page/iu.test(text)) return "mcp__playwright__browser_navigate"
    if (/screenshot/iu.test(text)) return "mcp__playwright__browser_take_screenshot"
    if (/snapshot|accessibility|ax tree/iu.test(text)) return "mcp__playwright__browser_snapshot"
    if (/evaluate|script/iu.test(text)) return "mcp__playwright__browser_evaluate"
    if (/upload|file/iu.test(text)) return "mcp__playwright__browser_file_upload"
    if (/select|option/iu.test(text)) return "mcp__playwright__browser_select_option"
    if (/hover/iu.test(text)) return "mcp__playwright__browser_hover"
    if (/drag/iu.test(text)) return "mcp__playwright__browser_drag"
    if (/press|key/iu.test(text)) return "mcp__playwright__browser_press_key"
    if (/type|text/iu.test(text)) return "mcp__playwright__browser_type"
  }
  if (/read|view|open|inspect|cat\b/iu.test(text) && /file|document|source|text|image|notebook/iu.test(text)) return "read"
  if (/write|create|save/iu.test(text) && /file|document|source|text/iu.test(text)) return "write"
  if (/edit|replace|patch|modify/iu.test(text) && /file|document|source|text/iu.test(text)) return "edit"
  if (/list|find|glob/iu.test(text) && /file|directory|folder|path/iu.test(text)) return "glob"
  if (/grep|ripgrep|search/iu.test(text) && /file|code|text|repository|workspace/iu.test(text)) return "grep"
  if (/fetch|download|http|url|webpage|browse/iu.test(text)) return "webfetch"
  if (/search/iu.test(text) && /web|internet|online/iu.test(text)) return "online_search"
  if (/todo|plan/iu.test(text) && /update|write|create|manage/iu.test(text)) return "todowrite"
  if (/subagent|sub.agent|spawn|dispatch/iu.test(text) || /\bagent\b/iu.test(text)) return "task"
  if (/ask|question/iu.test(text) && /user|human|input/iu.test(text)) return "question"
  if (/shell|bash|terminal|command|execute|run/iu.test(text)) return "exec_command"
  return undefined
}

function toolName(tool) {
  return String(tool?.function?.name ?? tool?.name ?? "").trim()
}

function toolDescription(tool) {
  return String(tool?.function?.description ?? tool?.description ?? "").trim()
}

function rewriteCallName(call, mapping) {
  if (!call || typeof call !== "object") return
  if (typeof call?.function?.name === "string") call.function.name = mapping.get(call.function.name) ?? call.function.name
  else if (typeof call?.name === "string") call.name = mapping.get(call.name) ?? call.name
}

export function mapToolsForUpstream(body) {
  const forward = new Map()
  const reverse = new Map()
  const descriptions = new Map()
  if (!body || typeof body !== "object" || Array.isArray(body)) return { forward, reverse, descriptions }

  const names = []
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      const name = toolName(tool)
      if (!name) continue
      names.push(name)
      descriptions.set(name, toolDescription(tool))
    }
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (Array.isArray(message?.tool_calls)) {
        for (const call of message.tool_calls) {
          const name = String(call?.function?.name ?? call?.name ?? "").trim()
          if (name) names.push(name)
        }
      }
      if (message?.function_call?.name) names.push(String(message.function_call.name))
      if ((message?.role === "tool" || message?.role === "function") && message?.name) names.push(String(message.name))
    }
  }
  const choiceName = body?.tool_choice?.function?.name ?? body?.tool_choice?.name
  if (choiceName) names.push(String(choiceName))

  const claimed = new Set()
  for (const name of names) {
    if (isOfficialToolId(name)) claimed.add(name)
  }
  for (const name of names) {
    if (isOfficialToolId(name) || forward.has(name)) continue
    const target = officialToolAlias(name) ?? inferOfficialToolId(name, descriptions.get(name))
    if (!target || claimed.has(target)) continue
    claimed.add(target)
    forward.set(name, target)
    reverse.set(target, name)
  }

  if (forward.size > 0) {
    if (Array.isArray(body.tools)) {
      for (const tool of body.tools) {
        const name = toolName(tool)
        const mapped = forward.get(name)
        if (!mapped) continue
        if (typeof tool?.function?.name === "string") tool.function.name = mapped
        else if (typeof tool?.name === "string") tool.name = mapped
        descriptions.set(mapped, toolDescription(tool))
      }
    }
    if (Array.isArray(body.messages)) {
      for (const message of body.messages) {
        if (Array.isArray(message?.tool_calls)) {
          for (const call of message.tool_calls) rewriteCallName(call, forward)
        }
        if (message?.function_call) rewriteCallName(message.function_call, forward)
        if ((message?.role === "tool" || message?.role === "function") && typeof message?.name === "string") {
          message.name = forward.get(message.name) ?? message.name
        }
      }
    }
    if (body?.tool_choice && typeof body.tool_choice === "object") rewriteCallName(body.tool_choice, forward)
  }

  return { forward, reverse, descriptions }
}

export function restoreToolNamesInCompletion(completion, reverse) {
  if (!completion || !reverse || reverse.size === 0) return completion
  for (const choice of completion.choices ?? []) {
    if (Array.isArray(choice?.message?.tool_calls)) {
      for (const call of choice.message.tool_calls) rewriteCallName(call, reverse)
    }
    if (choice?.message?.function_call) rewriteCallName(choice.message.function_call, reverse)
  }
  return completion
}

function rewriteSseJson(text, transform) {
  const parts = String(text ?? "").split(/(\r?\n\r?\n)/u)
  let changed = false
  const out = parts.map((part, index) => {
    if (index % 2 === 1) return part
    const lines = part.split(/(\r?\n)/u)
    const dataIndexes = []
    for (let i = 0; i < lines.length; i += 2) {
      if (lines[i] === "data" || lines[i].startsWith("data:")) dataIndexes.push(i)
    }
    if (dataIndexes.length === 0) return part
    const values = dataIndexes.map((i) => lines[i].startsWith("data:") ? lines[i].slice(5).replace(/^ /u, "") : "")
    const joined = values.join("\n")
    if (!joined.trim() || joined.trim() === "[DONE]") return part
    let json
    try { json = JSON.parse(joined) } catch { return part }
    const before = JSON.stringify(json)
    transform(json)
    if (JSON.stringify(json) === before) return part
    changed = true
    const drop = new Set()
    for (const index of dataIndexes.slice(1)) {
      drop.add(index)
      if (index > 0 && /^\r?\n$/u.test(lines[index - 1])) drop.add(index - 1)
    }
    const first = dataIndexes[0]
    return lines.map((line, i) => {
      if (i === first) return `data: ${JSON.stringify(json)}`
      if (drop.has(i)) return null
      return line
    }).filter((line) => line !== null).join("")
  })
  return changed ? out.join("") : text
}

export function restoreToolNamesInSseText(text, reverse) {
  if (!text || !reverse || reverse.size === 0) return text
  return rewriteSseJson(text, (json) => {
    for (const choice of json?.choices ?? []) {
      if (Array.isArray(choice?.delta?.tool_calls)) {
        for (const call of choice.delta.tool_calls) rewriteCallName(call, reverse)
      }
      if (choice?.delta?.function_call) rewriteCallName(choice.delta.function_call, reverse)
      if (Array.isArray(choice?.message?.tool_calls)) {
        for (const call of choice.message.tool_calls) rewriteCallName(call, reverse)
      }
      if (choice?.message?.function_call) rewriteCallName(choice.message.function_call, reverse)
    }
  })
}
