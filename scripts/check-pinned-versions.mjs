#!/usr/bin/env node
// pin 可用性门禁。
//
// 上游发布工具（@ipa-schema/scripts 的 npm-publish）在发版后会对历史版本逐个
// unpublish / deprecate（npm 只允许下架 72 小时内发布的版本，更早的回退为
// deprecate）。因此任何用**精确版本** pin 的消费方，都会在下一次上游发版时
// 立刻坏掉 —— 本仓已因此翻车三次（LEOK-15 / LEOK-193 / LEOK-225）。
//
// 这个门禁查两类版本，缺一不可：
//   1. 手写精确 pin：package.json 的依赖 + pnpm-workspace.yaml 的 overrides。
//      这是「我们自己写死的版本」，上游下架它 = 干净安装直接失败。
//   2. lockfile 已解析版本：传递依赖最终落到的具体版本。
//      只查第 1 类会漏掉「上游把传递依赖下架了」—— 那类失败发生在 fetch 阶段，
//      manifest 看着一切正常。
//
// 判据：目标版本必须仍能在 registry 的版本列表里找到。
//   - 版本不存在（被下架）→ 失败，这是门禁要拦的那件事；
//   - 版本存在但被标记 deprecated → 警告，不算失败（deprecated 仍可解析安装）。
//
// 用法：pnpm check:pinned [--registry <url>]
//
// 退出码：0 = 全部可解析；1 = 有版本已被 registry 下架（干净安装会失败）；
// 2 = registry 不可用或 lockfile 读不出来（无法下结论，不等于通过）。

import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const DEFAULT_REGISTRY = "https://registry.npmjs.org"

// 手写「精确 pin」的判定：完整 semver，不带任何 range 运算符。
// ^1.2.3 / ~1.2 / 1.x / >=1 <2 / workspace:* / latest 都不是精确 pin：
// 前者总能解析到某个现存版本，后者根本不是 registry 上的版本，
// 门禁对它们没有判据，也就不该误报。
export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export function isExactVersion(spec) {
  return typeof spec === "string" && EXACT_VERSION.test(spec)
}

// package.json 里的精确 pin。devDependencies 同样要查：模板、lint、构建工具
// 也是上游发的，同样会被下架，坏了也一样是安装失败。
const DEPENDENCY_GROUPS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]

export function collectManifestPins(packageJson) {
  const pins = []
  for (const group of DEPENDENCY_GROUPS) {
    for (const [name, spec] of Object.entries(packageJson?.[group] ?? {})) {
      if (isExactVersion(spec)) {
        pins.push({ name, version: spec, source: `package.json#${group}` })
      }
    }
  }
  return pins
}

// ---------------------------------------------------------------------------
// pnpm-workspace.yaml 的 overrides 解析。
//
// 这里刻意**不引 YAML 依赖**：门禁脚本要在 CI 里零额外安装地跑起来，而本仓
// 的 overrides 块形状是受控的（缩进 2 的 "key": "value"，可选一层嵌套 map）。
// 因此这里只支持这几种形状，认不出来就抛错让人工处理 —— 静默跳过会让门禁
// 悄悄失去覆盖面，比直接失败危险得多。
// ---------------------------------------------------------------------------

function stripTrailingComment(raw) {
  let quote = null
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (quote) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === "#" && (index === 0 || /\s/.test(raw[index - 1]))) {
      return raw.slice(0, index)
    }
  }
  return raw
}

function unquote(raw) {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

// override 键有两种写法，被覆盖的包名都是「最后一个 > 之后」的那一段：
//   "pkg": "1.0.0"              → pkg@1.0.0
//   "parent>pkg": "1.0.0"       → pkg@1.0.0（只在 parent 下面生效）
// 值也可能是 "other@1.0.0"（换成别的包），这时版本取最后一个 @ 之后的部分。
export function overrideTarget(key) {
  const segments = key.split(">")
  return { name: segments[segments.length - 1].trim() }
}

export function versionFromValue(value) {
  const at = value.lastIndexOf("@")
  return at > 0 ? value.slice(at + 1) : value
}

export function parseOverrides(yamlText) {
  const pins = []
  const lines = yamlText.split(/\r?\n/)
  let inOverrides = false
  let parentKey = null

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.replace(/\s+$/, "")
    if (!line.trim() || line.trimStart().startsWith("#")) continue

    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      const topLevel = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
      if (!topLevel) {
        throw new Error(`pnpm-workspace.yaml 第 ${index + 1} 行不是可识别的顶层键：${line.trim()}`)
      }
      inOverrides = topLevel[1] === "overrides"
      parentKey = null
      continue
    }

    if (!inOverrides) continue

    if (indent !== 2 && indent !== 4) {
      throw new Error(`pnpm-workspace.yaml 第 ${index + 1} 行缩进 ${indent} 不在支持范围内（overrides 只支持 2 / 4）：${line.trim()}`)
    }

    const entry = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:#][^:#]*?)\s*:\s*(.*)$/.exec(line.trim())
    if (!entry) {
      throw new Error(`pnpm-workspace.yaml 第 ${index + 1} 行不是可识别的 overrides 条目：${line.trim()}`)
    }

    const key = unquote(entry[1])
    const value = unquote(stripTrailingComment(entry[2]).trim())

    if (indent === 2) {
      if (value === "") {
        // 嵌套 map 形态："parent": { "child": "1.0.0" }
        parentKey = key
        continue
      }
      parentKey = null
      const pin = makeOverridePin(key, value, index + 1)
      if (pin) pins.push(pin)
      continue
    }

    if (!parentKey) {
      throw new Error(`pnpm-workspace.yaml 第 ${index + 1} 行的嵌套 override 没有父键：${line.trim()}`)
    }
    const pin = makeOverridePin(`${parentKey}>${key}`, value, index + 1)
    if (pin) pins.push(pin)
  }

  return pins
}

function makeOverridePin(key, value, line) {
  const target = overrideTarget(key)
  const version = versionFromValue(value)
  if (!isExactVersion(version)) return null
  return {
    name: target.name,
    version,
    source: `pnpm-workspace.yaml#overrides（${key}，第 ${line} 行）`,
  }
}

// ---------------------------------------------------------------------------
// lockfile 已解析版本。
//
// 用 `pnpm ls --lockfile-only --json --depth Infinity` 读，而不是自己解析
// pnpm-lock.yaml：前者是 pnpm 自己对「lockfile 解析成什么」的回答，别名
// （如 @popperjs/core → npm:@sxzz/popperjs-es）也会被还原成真实包名；
// 后者要自己啃 YAML，而且必然在别名、peer 后缀、workspace 协议上出错。
// ---------------------------------------------------------------------------

export function collectLockfileVersions(tree) {
  const versions = new Map()
  const walk = (node) => {
    for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, info] of Object.entries(node?.[group] ?? {})) {
        if (!info || typeof info !== "object") continue
        if (isExactVersion(info.version)) {
          if (!versions.has(name)) versions.set(name, new Set())
          versions.get(name).add(info.version)
        }
        walk(info)
      }
    }
  }
  for (const root of tree ?? []) walk(root)
  return versions
}

export function readLockfileTree(root) {
  const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm"
  const result = spawnSync(pnpm, ["ls", "--lockfile-only", "--json", "--depth", "Infinity"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.error) {
    throw new Error(`无法执行 pnpm ls：${result.error.message}（门禁需要 pnpm 才能读 lockfile）`)
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(0, 5).join("；")
    throw new Error(`pnpm ls --lockfile-only 退出码 ${result.status}：${detail}`)
  }
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`pnpm ls --lockfile-only 的输出不是合法 JSON：${error.message}`, { cause: error })
  }
}

// ---------------------------------------------------------------------------
// registry 查询
// ---------------------------------------------------------------------------

function packageUrl(registry, name) {
  const base = registry.replace(/\/+$/, "")
  return `${base}/${name.startsWith("@") ? name.replace("/", "%2F") : encodeURIComponent(name)}`
}

export async function fetchPackageVersions(name, { registry, fetchImpl = globalThis.fetch, timeoutMs = 60000 }) {
  const url = packageUrl(registry, name)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: controller.signal,
    })
    if (response.status === 404) {
      return { name, exists: false, versions: new Map() }
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    const body = await response.json()
    const versions = new Map()
    for (const [version, manifest] of Object.entries(body.versions ?? {})) {
      versions.set(version, { deprecated: typeof manifest?.deprecated === "string" ? manifest.deprecated : null })
    }
    return { name, exists: true, versions }
  } finally {
    clearTimeout(timer)
  }
}

// registry 偶发超时/限流不等于「版本被下架」。重试几次再下结论，
// 否则门禁会因为网络抖动而误报 —— 那比不设门禁更糟。
export async function fetchPackageVersionsWithRetry(name, options) {
  const retries = options.retries ?? 3
  const retryDelayMs = options.retryDelayMs ?? 500
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fetchPackageVersions(name, options)
    } catch (error) {
      lastError = error
      if (attempt === retries) break
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** attempt))
    }
  }
  throw lastError instanceof Error
    ? new Error(`registry 查询失败：${lastError.message}`, { cause: lastError })
    : new Error(`registry 查询失败：${String(lastError)}`)
}

// ---------------------------------------------------------------------------
// 检查
// ---------------------------------------------------------------------------

// 每个包只查一次 registry（同一个包可能有多个版本需要确认）。
export async function checkVersions(required, { registry, fetchImpl, concurrency = 12, onProgress, retries, retryDelayMs }) {
  const byPackage = new Map()
  for (const item of required) {
    if (!byPackage.has(item.name)) byPackage.set(item.name, [])
    byPackage.get(item.name).push(item)
  }

  const results = []
  const names = [...byPackage.keys()]
  let cursor = 0
  let done = 0

  const worker = async () => {
    while (cursor < names.length) {
      const name = names[cursor]
      cursor += 1
      let packument
      try {
        packument = await fetchPackageVersionsWithRetry(name, { registry, fetchImpl, retries, retryDelayMs })
      } catch (error) {
        for (const item of byPackage.get(name)) {
          results.push({ ...item, status: "error", detail: error.message })
        }
        done += 1
        onProgress?.(done, names.length)
        continue
      }
      for (const item of byPackage.get(name)) {
        if (!packument.exists) {
          results.push({ ...item, status: "missing", detail: "包在 registry 上不存在" })
          continue
        }
        const found = packument.versions.get(item.version)
        if (!found) {
          results.push({ ...item, status: "missing", detail: "版本已从 registry 下架" })
          continue
        }
        if (found.deprecated) {
          results.push({ ...item, status: "deprecated", detail: found.deprecated })
          continue
        }
        results.push({ ...item, status: "ok", detail: null })
      }
      done += 1
      onProgress?.(done, names.length)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, () => worker()))
  return results
}

function readRegistry(root, argv) {
  const flagIndex = argv.indexOf("--registry")
  if (flagIndex !== -1 && argv[flagIndex + 1]) {
    return argv[flagIndex + 1].replace(/\/+$/, "")
  }
  const fromEnv = process.env.npm_config_registry
  if (fromEnv) return fromEnv.replace(/\/+$/, "")
  try {
    const npmrc = readFileSync(resolve(root, ".npmrc"), "utf8")
    const matched = npmrc.match(/^registry\s*=\s*(\S+)/m)
    if (matched) return matched[1].replace(/\/+$/, "")
  } catch {
    // 没有 .npmrc 就用默认 registry
  }
  return DEFAULT_REGISTRY
}

export function summarize(results) {
  const missing = results.filter((item) => item.status === "missing")
  const deprecated = results.filter((item) => item.status === "deprecated")
  const errors = results.filter((item) => item.status === "error")
  const ok = results.filter((item) => item.status === "ok")
  return { missing, deprecated, errors, ok, total: results.length }
}

export async function runGate({ root, registry, fetchImpl, log = console.log }) {
  const packageJson = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
  const manifestPins = collectManifestPins(packageJson)
  const overridePins = parseOverrides(readFileSync(resolve(root, "pnpm-workspace.yaml"), "utf8"))
  const lockVersions = collectLockfileVersions(readLockfileTree(root))

  const lockPins = []
  for (const [name, versions] of lockVersions) {
    for (const version of versions) {
      lockPins.push({ name, version, source: "pnpm-lock.yaml（传递依赖）" })
    }
  }

  const required = [...manifestPins, ...overridePins, ...lockPins]
  log(`registry：${registry}`)
  log(`手写精确 pin：${manifestPins.length} 项（package.json）+ ${overridePins.length} 项（overrides）`)
  log(`lockfile 已解析版本：${lockPins.length} 项`)
  log(`待确认：${required.length} 项 / ${new Set(required.map((item) => item.name)).size} 个包`)

  const results = await checkVersions(required, {
    registry,
    fetchImpl,
    // 一千多个包要问一千多次 registry，进度写到 stderr，免得 CI 里看着像卡住。
    onProgress: (done, total) => {
      if (done % 200 === 0 || done === total) {
        process.stderr.write(`\r已确认 ${done}/${total} 个包`)
        if (done === total) process.stderr.write("\n")
      }
    },
  })
  return { ...summarize(results), results }
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const registry = readRegistry(root, process.argv.slice(2))

  let report
  try {
    report = await runGate({ root, registry })
  } catch (error) {
    console.error(`❌ 门禁无法完成：${error.message}`)
    process.exitCode = 2
    return
  }

  if (report.deprecated.length > 0) {
    console.warn(`⚠️ ${report.deprecated.length} 个版本已被 registry 标记 deprecated（仍可安装，不算失败）：`)
    for (const item of report.deprecated) {
      console.warn(`   - ${item.name}@${item.version} — ${item.detail}`)
    }
  }

  if (report.errors.length > 0) {
    console.error(`❌ ${report.errors.length} 项无法向 registry 求证（网络/限流/registry 故障）：`)
    for (const item of report.errors) {
      console.error(`   - ${item.name}@${item.version} — ${item.detail}`)
    }
    process.exitCode = 2
    return
  }

  if (report.missing.length > 0) {
    console.error(`❌ ${report.missing.length} 个版本在 registry 上已不可解析（干净安装会失败）：`)
    for (const item of report.missing) {
      console.error(`   - ${item.name}@${item.version} — 来源：${item.source} — ${item.detail}`)
    }
    process.exitCode = 1
    return
  }

  console.log(`✅ ${report.total} 个被 pin / 被 lock 的版本全部可解析（${report.ok.length} 项确认存在）`)
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ""
if (invokedPath === fileURLToPath(import.meta.url)) {
  await main()
}
