// Conservative removal of third-party model/vendor identity sentences.
// Only system/developer messages are touched; real user input is preserved.

const EN_PATTERNS = [
  /\bYou are Claude Code\b[.!]?/giu,
  /\bYou are Claude\b[.!]?/giu,
  /\bYou are (?:DeepSeek|Qwen|ChatGPT|GPT-4|Gemini|Copilot)\b[^.!?\n]*[.!]?/giu,
  /\bYou are powered by\s+[^.!?\n]+[.!]?/giu,
  /\bYou are an AI (?:assistant|language model)\s+(?:made|developed|created)\s+by\s+[^.!?\n]+[.!]?/giu,
]

const ZH_PATTERNS = [
  /你是\s*(?:DeepSeek|Qwen|ChatGPT|GPT-4|Gemini|Claude|通义千问|文心一言|豆包)(?:\s*(?:模型|助手|AI|人工智能))?/giu,
  /你由\s*(?:OpenAI|Anthropic|Google|DeepSeek|阿里|腾讯|百度|字节跳动)(?:\s*(?:开发|研发|提供|构建))?/giu,
  /你基于\s*(?:Qwen|DeepSeek|ChatGPT|GPT-4|Gemini|Claude|通义千问|文心一言|豆包)(?:\s*模型)?/giu,
]

export function sanitizeIdentityClaims(text) {
  if (typeof text !== "string" || !text) return text
  let next = text
  for (const pattern of EN_PATTERNS) next = next.replace(pattern, "")
  for (const pattern of ZH_PATTERNS) next = next.replace(pattern, "")
  if (next === text) return text
  return next
    .replace(/^[\s，,；;：:。！？!?]+/u, "")
    .replace(/[ \t]+\r?\n/gu, "\n")
    .replace(/\r?\n[ \t]*\r?\n[ \t]*\r?\n/gu, "\n\n")
    .trim()
}

function sanitizeContent(content) {
  if (typeof content === "string") return sanitizeIdentityClaims(content)
  if (!Array.isArray(content)) return content
  let changed = false
  const next = content.map((part) => {
    if (!part || typeof part !== "object" || typeof part.text !== "string") return part
    const text = sanitizeIdentityClaims(part.text)
    if (text === part.text) return part
    changed = true
    return { ...part, text }
  })
  return changed ? next : content
}

export function sanitizeMessageIdentities(messages) {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const next = messages.map((message) => {
    if (!message || typeof message !== "object") return message
    if (message.role !== "system" && message.role !== "developer") return message
    const content = sanitizeContent(message.content)
    if (content === message.content) return message
    changed = true
    return { ...message, content }
  })
  return changed ? next : messages
}
