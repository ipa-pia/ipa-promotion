#!/usr/bin/env node
/**
 * 门禁：检查仓库里所有「会被真实下载的版本」在 registry 上仍然存在。
 *
 * 为什么需要这个门禁（LEOK-15 → LEOK-193 → 第三次复发，同一个坑）：
 *   上游发布工具 @ipa-schema/scripts 的 `npm-publish` 在 `--yes` 模式下会逐个
 *   下架该包的全部历史版本（该工具 src/npm-publish.ts 的 Unpublish/Deprecate 段），
 *   而 npm 只允许下架「发布 72 小时内」的版本。于是「上游发新版」会让消费方的
 *   精确 pin 变成 registry 上不存在的版本，干净安装在**解析阶段**就失败：
 *
 *     ERR_PNPM_NO_MATCHING_VERSION
 *     Override "@ipa-schema/ai": "0.1.0" targets a version of @ipa-schema/ai
 *     that does not exist on the registry.
 *
 *   这个失败以前只在「部署/构建时」才暴露，且往往是在没人预期的时候
 *   （上游一发版，所有精确 pin 的消费方同时坏掉）。本脚本把它提前到 CI：
 *   一旦某个被 pin 的版本从 registry 消失，CI 立刻失败并给出可替换的现存版本。
 *
 * 检查两类版本，缺一不可：
 *   1. 手写精确 pin —— package.json 的精确依赖 + pnpm-workspace.yaml 的 overrides。
 *      解析阶段就会炸（ERR_PNPM_NO_MATCHING_VERSION）。
 *   2. lockfile 已解析版本 —— 传递依赖即使 manifest 没写死，只要 lockfile 钉住了
 *      一个被下架的版本，fetch 阶段同样会炸。只查第 1 类会漏掉这类。
 *
 * 退出码：0 = 全部可解析；1 = 存在已下架的版本。
 */

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** 精确版本（不带 ^ ~ >= 等范围修饰符）。 */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][\S]*)?$/

/** 本仓自有的作用域：这些包的旧版本会被上游发布工具下架。 */
const OWN_SCOPES = ["@nuxt-tmpl/", "@ipa-schema/", "@ipa-vue/"]

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * 解析 .npmrc：默认 registry 与按作用域的 registry。
 * 只取 registry / @scope:registry 两类键，凭据类键一概不读、不输出。
 */
export function parseNpmrc(text) {
  const config = { registry: "", scopes: {} }
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#") || line.startsWith(";"))
      continue
    const sep = line.indexOf("=")
    if (sep < 0)
      continue
    const key = line.slice(0, sep).trim()
    const value = line.slice(sep + 1).trim()
    if (key === "registry")
      config.registry = value
    else if (key.startsWith("@") && key.endsWith(":registry"))
      config.scopes[key.slice(0, -":registry".length)] = value
  }
  return config
}

/**
 * 解析 pnpm-workspace.yaml 的 overrides 块。
 * 只取「顶层 overrides 下、值为精确版本」的条目；嵌套键（`a>b`）取最后一段包名。
 */
export function parseOverrides(yamlText) {
  const lines = String(yamlText ?? "").split(/\r?\n/)
  const start = lines.findIndex(line => /^overrides:\s*$/.test(line))
  if (start < 0)
    return []
  const entries = []
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]
    if (!line.trim())
      continue
    if (!/^\s/.test(line))
      break // 下一个顶层键，overrides 块结束
    // 只认 2 空格缩进的条目行；更深的缩进属于嵌套映射（本仓未使用）。
    const match = line.match(/^ {2}"?([^"':]+(?:>[^"':]+)*)"?\s*:\s*"([^"]+)"\s*$/)
    if (!match)
      continue
    const rawName = match[1].trim()
    const version = match[2].trim()
    if (!EXACT_VERSION.test(version))
      continue
    const name = rawName.split(">").pop().trim()
    entries.push({ name, version, source: "pnpm-workspace.yaml overrides" })
  }
  return entries
}

/** 解析 package.json 里的精确版本依赖（dependencies / devDependencies）。 */
export function parseExactDeps(packageJson) {
  const entries = []
  for (const section of ["dependencies", "devDependencies"]) {
    for (const [name, version] of Object.entries(packageJson?.[section] ?? {})) {
      if (typeof version === "string" && EXACT_VERSION.test(version))
        entries.push({ name, version, source: `package.json ${section}` })
    }
  }
  return entries
}

/**
 * 解析 pnpm-lock.yaml 的 `packages:` 块，取出「实际会被下载」的 name@version。
 * 该块是 lockfile 的真源：`snapshots:` 里的键带 peer 后缀，不是下载单位。
 */
export function parseLockfilePackages(lockText) {
  const lines = String(lockText ?? "").split(/\r?\n/)
  const start = lines.findIndex(line => /^packages:\s*$/.test(line))
  if (start < 0)
    return []
  const entries = []
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]
    if (!line.trim())
      continue
    if (!/^\s/.test(line))
      break // 下一个顶层键，packages 块结束
    // 只认 2 空格缩进的条目行；更深的缩进是条目自己的字段（resolution / peerDependencies 等）。
    if (!/^ {2}\S/.test(line))
      continue
    const trimmed = line.trim()
    if (!trimmed.endsWith(":"))
      continue
    const key = trimmed.slice(0, -1).trim().replace(/^['"]|['"]$/g, "")
    const at = key.lastIndexOf("@")
    if (at <= 0)
      continue
    const name = key.slice(0, at).trim()
    const version = key.slice(at + 1).trim()
    // 带 peer 后缀的键不是下载单位（那属于 snapshots 段）。
    if (!EXACT_VERSION.test(version))
      continue
    entries.push({ name, version, source: "pnpm-lock.yaml" })
  }
  return entries
}

/** 取某个包名适用的 registry：优先作用域级配置，其次默认 registry。 */
export function resolveRegistry(name, npmrc) {
  const scope = name.startsWith("@") ? name.split("/")[0] : ""
  return npmrc.scopes?.[scope] || npmrc.registry || "https://registry.npmjs.org"
}

/**
 * 汇总需要检查的版本。
 * - 手写 pin：manifest 与 overrides 全部纳入。
 * - lockfile 版本：只纳入自有作用域（第三方包的旧版本不会被我们的发布工具下架），
 *   但凡是 manifest 里写死的包，无论作用域都纳入。
 */
export function collectPins({ packageJson, workspaceYaml, lockfile }) {
  const authored = [
    ...parseExactDeps(packageJson),
    ...parseOverrides(workspaceYaml),
  ]
  const authoredNames = new Set(authored.map(entry => entry.name))
  const locked = parseLockfilePackages(lockfile)
    .filter(entry => OWN_SCOPES.some(scope => entry.name.startsWith(scope)))
    .map(entry => (authoredNames.has(entry.name)
      ? entry
      : { ...entry, source: "pnpm-lock.yaml（传递依赖）" }))

  const merged = new Map()
  for (const entry of [...authored, ...locked]) {
    const key = `${entry.name}@${entry.version}`
    const existing = merged.get(key)
    // 同一个版本既被手写 pin 又被 lockfile 钉住时，保留手写来源（信息更全）。
    if (existing && existing.source !== "pnpm-lock.yaml")
      continue
    merged.set(key, entry)
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

/** 查询某个包在 registry 上的现存版本列表；包不存在时返回 null。 */
export function fetchAvailableVersions(name, registry) {
  try {
    const stdout = execFileSync(
      "npm",
      ["view", name, "versions", "--json", `--registry=${registry}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
    const parsed = JSON.parse(stdout)
    return Array.isArray(parsed) ? parsed : [parsed]
  }
  catch {
    return null
  }
}

/** 主流程：检查全部 pin，返回 { ok, missing, checked }。 */
export function checkPins(pins, npmrc) {
  const checked = []
  const missing = []
  const cache = new Map()

  for (const pin of pins) {
    const registry = resolveRegistry(pin.name, npmrc)
    const cacheKey = `${pin.name}@${registry}`
    if (!cache.has(cacheKey))
      cache.set(cacheKey, fetchAvailableVersions(pin.name, registry))
    const available = cache.get(cacheKey)

    if (available === null)
      missing.push({ ...pin, reason: "包在 registry 上不存在", available: [] })
    else if (!available.includes(pin.version))
      missing.push({ ...pin, reason: "版本已从 registry 下架", available: available })
    else
      checked.push({ ...pin, available })
  }

  return { ok: missing.length === 0, missing, checked }
}

function readIfExists(path) {
  try {
    return readFileSync(path, "utf8")
  }
  catch {
    return ""
  }
}

export function runCli() {
  const packageJson = JSON.parse(readIfExists(resolve(repoRoot, "package.json")))
  const workspaceYaml = readIfExists(resolve(repoRoot, "pnpm-workspace.yaml"))
  const lockfile = readIfExists(resolve(repoRoot, "pnpm-lock.yaml"))
  const npmrc = parseNpmrc(readIfExists(resolve(repoRoot, ".npmrc")))

  const pins = collectPins({ packageJson, workspaceYaml, lockfile })
  const result = checkPins(pins, npmrc)

  console.log(`检查 ${pins.length} 个被 pin / 被 lock 的版本……\n`)
  for (const pin of result.checked)
    console.log(`  ✓ ${pin.name}@${pin.version}  (${pin.source})`)

  if (!result.ok) {
    console.log("")
    for (const pin of result.missing) {
      const latest = pin.available.length ? pin.available[pin.available.length - 1] : "（无）"
      console.error(`  ✗ ${pin.name}@${pin.version}  ${pin.reason}  (${pin.source})`)
      console.error(`      现存版本：${pin.available.join(", ") || "（无）"}`)
      console.error(`      可替换为：${latest}`)
    }
    console.error("\n这些版本已无法从 registry 解析，干净安装会在解析/fetch 阶段失败。")
    console.error("处理方式：把对应 pin 升到现存版本后重装并重新生成 lockfile。")
    return 1
  }

  console.log("\n全部被 pin 的版本在 registry 上都仍可解析。")
  return 0
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href)
  process.exit(runCli())
