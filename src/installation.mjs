// Read-only desktop installation metadata. No extraction, execution or network access.

import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs"
import { join } from "node:path"

import { CLIENT_VERSION } from "./provider.mjs"

const MAX_ASAR_BYTES = 1024 * 1024
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u

/** ASAR entry reader; based on the archive layout used by anbulang/opencode-teleagent-auth (MIT). */
export function readAsarFile(asar, selectFile, { maxBytes = MAX_ASAR_BYTES } = {}) {
  let fd
  try {
    fd = openSync(asar, "r")
    const archiveSize = fstatSync(fd).size
    const read = (length, position) => {
      if (!Number.isSafeInteger(length) || length < 0 || position + length > archiveSize) return undefined
      const buffer = Buffer.alloc(length)
      let total = 0
      while (total < length) {
        const count = readSync(fd, buffer, total, length - total, position + total)
        if (count === 0) return undefined
        total += count
      }
      return buffer
    }

    const pickle = read(16, 0)
    if (!pickle || pickle.readUInt32LE(0) !== 4) return undefined
    const headerSize = pickle.readUInt32LE(4)
    const jsonLength = pickle.readUInt32LE(12)
    if (
      jsonLength === 0
      || jsonLength > MAX_ASAR_BYTES
      || headerSize < jsonLength + 8
      || headerSize > jsonLength + 11
      || pickle.readUInt32LE(8) !== headerSize - 4
    ) return undefined

    const header = JSON.parse(read(jsonLength, 16).toString("utf8"))
    const matches = typeof selectFile === "string" ? (name) => name === selectFile : selectFile
    const find = (node, prefix = "", depth = 0) => {
      if (depth > 32) return undefined
      for (const [name, meta] of Object.entries(node?.files ?? {})) {
        const full = prefix ? `${prefix}/${name}` : name
        if (meta?.files) {
          const found = find(meta, full, depth + 1)
          if (found) return found
        } else if (matches(full)) return meta
      }
      return undefined
    }

    const entry = find(header)
    if (!entry || entry.unpacked || entry.link) return undefined
    const size = entry.size
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) return undefined
    if (typeof entry.offset !== "string" || !/^\d+$/u.test(entry.offset)) return undefined
    const offset = Number(entry.offset)
    const base = 8 + headerSize
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > archiveSize - base - size) return undefined
    return read(size, base + offset)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

export function findAppResources({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const explicit = String(env.TELEAGENT_APP_PATH ?? "").trim()
  const candidates = []
  if (explicit) candidates.push(explicit, join(explicit, "resources"))
  if (platform === "win32") candidates.push(join(env.ProgramFiles ?? "C:\\Program Files", "TeleAgent", "resources"))
  if (platform === "linux") candidates.push("/mnt/c/Program Files/TeleAgent/resources")
  return candidates.find((candidate) => exists(join(candidate, "app.asar")))
}

export function installedAppVersion(options = {}) {
  const resources = options.resources ?? findAppResources(options)
  if (!resources) return CLIENT_VERSION
  const raw = readAsarFile(join(resources, "app.asar"), "package.json")
  if (!raw) return CLIENT_VERSION
  try {
    const version = JSON.parse(raw.toString("utf8"))?.version
    return typeof version === "string" && VERSION_PATTERN.test(version) ? version : CLIENT_VERSION
  } catch {
    return CLIENT_VERSION
  }
}

/** 3.3.0 no longer exposes the old main-runtime JS key location: require explicit configuration. */
export function resolveGatewayKey({ explicit, env = process.env } = {}) {
  const configured = typeof explicit === "string" ? explicit.trim() : ""
  const key = configured || String(env.TELEAGENT_API_KEY ?? "").trim()
  return { key, source: key ? (configured ? "配置" : "环境变量") : "未找到" }
}
