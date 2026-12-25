import assert from "node:assert/strict"
import test from "node:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CLIENT_VERSION } from "../src/provider.mjs"
import { findAppResources, installedAppVersion, readAsarFile, resolveGatewayKey } from "../src/installation.mjs"

function asarArchive(files) {
  const header = { files: {} }
  const chunks = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    header.files[name] = { size: data.length, offset: String(offset) }
    chunks.push(data)
    offset += data.length
  }
  const json = Buffer.from(JSON.stringify(header))
  const headerSize = json.length + 8
  const prefix = Buffer.alloc(16)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(headerSize, 4)
  prefix.writeUInt32LE(headerSize - 4, 8)
  prefix.writeUInt32LE(json.length, 12)
  return Buffer.concat([prefix, json, ...chunks])
}

test("installation：只读 app.asar 根 package.json，不读 main.jsc", () => {
  const root = mkdtempSync(join(tmpdir(), "teleagent-asar-"))
  try {
    const resources = join(root, "resources")
    mkdirSync(resources)
    const archive = asarArchive({
      "package.json": JSON.stringify({ name: "TeleAgent", version: "3.3.0" }),
      "main.jsc": JSON.stringify({ version: "9.9.9" }),
    })
    writeFileSync(join(resources, "app.asar"), archive)

    assert.equal(JSON.parse(readAsarFile(join(resources, "app.asar"), "package.json").toString("utf8")).version, "3.3.0")
    assert.equal(installedAppVersion({ resources }), "3.3.0")
    assert.equal(findAppResources({
      env: { TELEAGENT_APP_PATH: resources },
      platform: "linux",
      exists: existsSync,
    }), resources)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("installation：缺失或非法 package.json 版本回落 3.3.0", () => {
  assert.equal(CLIENT_VERSION, "3.3.0")
  assert.equal(installedAppVersion({ resources: "/definitely/missing/teleagent/resources" }), CLIENT_VERSION)

  const root = mkdtempSync(join(tmpdir(), "teleagent-asar-invalid-"))
  try {
    writeFileSync(join(root, "app.asar"), asarArchive({ "package.json": JSON.stringify({ version: "dev" }) }))
    assert.equal(installedAppVersion({ resources: root }), CLIENT_VERSION)
    writeFileSync(join(root, "app.asar"), asarArchive({ "main.jsc": JSON.stringify({ version: "9.9.9" }) }))
    assert.equal(installedAppVersion({ resources: root }), CLIENT_VERSION)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("gateway key：只认插件选项或 TELEAGENT_API_KEY，显式选项优先", () => {
  assert.deepEqual(
    resolveGatewayKey({ explicit: "  option-key  ", env: { TELEAGENT_API_KEY: "env-key" } }),
    { key: "option-key", source: "配置" },
  )
  assert.deepEqual(
    resolveGatewayKey({ explicit: "   ", env: { TELEAGENT_API_KEY: " env-key " } }),
    { key: "env-key", source: "环境变量" },
  )
  assert.deepEqual(resolveGatewayKey({ env: {} }), { key: "", source: "未找到" })
})
