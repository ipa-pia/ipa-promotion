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
 * 退出码：0 = 全部可解析；1 = 存在已下架的版本；2 = registry 求证失败（无法下结论，
 * 不等于「版本还在」，但也不能当成「版本没了」——两者的处置完全不同）。
 *
 * 用法：node scripts/check-pinned-versions.mjs [--all]
 *   --all  连第三方传递依赖一起查（lockfile 里每一个包都查）。
 *           默认只查「自有作用域 + 我们手写 pin 的包」，因为只有这些包的旧版本会被
 *           上游发布工具下架；第三方包的旧版本没人会去撤，逐一查只是噪音。
 */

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
export function collectPins({ packageJson, workspaceYaml, lockfile, includeAllScopes = false }) {
  const authored = [
    ...parseExactDeps(packageJson),
    ...parseOverrides(workspaceYaml),
  ]
  const authoredNames = new Set(authored.map(entry => entry.name))
  const locked = parseLockfilePackages(lockfile)
    .filter(entry => includeAllScopes || OWN_SCOPES.some(scope => entry.name.startsWith(scope)))
    .map(entry => (authoredNames.has(entry.name)
      ? entry
      : { ...entry, source: "pnpm-lock.yaml（传递依赖）" }))
  // 「值得多问一句是不是被废弃」的条目：手写 pin 的，加上自有作用域的传递依赖。
  for (const entry of [...authored, ...locked]) {
    entry.detailed = authoredNames.has(entry.name) || OWN_SCOPES.some(scope => entry.name.startsWith(scope))
  }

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

/**
 * 查询某个包在 registry 上的现存版本列表。
 *
 * 刻意不用 `npm view <pkg> versions`：那会为每个包起一次子进程（--all 时是上千次），
 * 更要紧的是它把「网络抖动 / 子进程失败」和「包真的不存在」表现成同一种失败 ——
 * 门禁于是会报出一个并不存在的下架事件，让人去升一个其实没问题的版本。
 *
 * 这里直接取 registry 的精简 packument（install-v1 格式，体积小），并把三种结局分开：
 *   - "ok"：拿到了版本表；
 *   - "not-found"：registry 说这个包不存在（404）；
 *   - "error"：网络/限流/5xx，重试后仍失败 —— 无法下结论，不当成「已下架」。
 */
/** 某个版本的 tarball 地址：{registry}/{name}/-/{basename}-{version}.tgz。 */
export function tarballUrl(registry, name, version) {
  const base = registry.replace(/\/+$/, "")
  const basename = name.slice(name.lastIndexOf("/") + 1)
  const encoded = name.startsWith("@") ? name.replace("/", "%2F") : encodeURIComponent(name)
  return `${base}/${encoded}/-/${basename}-${version}.tgz`
}

/**
 * 判断「这个版本还能不能被下载」——直接问 registry 要那个版本的 tarball。
 *
 * 为什么不用 packument（版本列表）来判：packument 里装着这个包所有版本的元数据，
 * 大包的体积能到 MB 级，慢网络下一次请求要几十秒，于是「查不到」和「超时」混在一起，
 * 门禁就会把网络抖动误报成「版本被下架」。tarball 的 HEAD 是几十字节的应答，
 * 而且它问的正是安装时真正要问的问题：这个版本的包还在不在。
 *
 * 三种结局分开：exists / missing（404，版本没了）/ error（问不出结果）。
 */
export async function checkVersionExists(name, version, registry, options = {}) {
  const { fetchImpl = globalThis.fetch, timeoutMs = 30000, retries = 2, retryDelayMs = 500 } = options
  const url = tarballUrl(registry, name, version)
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(url, { method: "HEAD", signal: controller.signal })
      if (response.status === 404)
        return { status: "missing" }
      if (response.status === 200 || response.status === 206)
        return { status: "exists" }
      throw new Error(`HTTP ${response.status}`)
    }
    catch (error) {
      lastError = error
    }
    finally {
      clearTimeout(timer)
    }
    if (attempt < retries)
      await new Promise(resolve => setTimeout(resolve, retryDelayMs * 2 ** attempt))
  }
  return { status: "error", reason: lastError?.message ?? String(lastError) }
}

/**
 * 取某个包的废弃标记（best effort）。
 * 废弃的版本仍可解析安装，所以它只是提示，不该让门禁变红 —— 查不到就算了。
 */
export async function fetchDeprecationNotice(name, version, registry, options = {}) {
  const { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = options
  const base = registry.replace(/\/+$/, "")
  const encoded = name.startsWith("@") ? name.replace("/", "%2F") : encodeURIComponent(name)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`${base}/${encoded}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: controller.signal,
    })
    if (!response.ok)
      return null
    const body = await response.json()
    const manifest = body.versions?.[version]
    return typeof manifest?.deprecated === "string" ? manifest.deprecated : null
  }
  catch {
    return null
  }
  finally {
    clearTimeout(timer)
  }
}

/** 并发跑一批任务，限制并发数（registry 侧不友好时别把自己打死）。 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * 主流程：检查全部 pin。
 * 返回 { ok, missing, checked, deprecated, errors }：
 *   - missing  = 版本真的从 registry 下架了（退出码 1）；
 *   - errors   = 没问出结果（网络/限流/registry 故障，退出码 2）；
 *   - deprecated = 还在，但被标记废弃（仍可安装，只警告）。
 */
/**
 * 取某个包的现存版本列表（best effort）。
 * 只在「已经判定某个版本被下架」之后用来给出「可替换为哪个版本」的提示，
 * 查不到就算了 —— 提示是锦上添花，判定本身不依赖它。
 */
export async function fetchAvailableVersions(name, registry, options = {}) {
  const { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = options
  const base = registry.replace(/\/+$/, "")
  const encoded = name.startsWith("@") ? name.replace("/", "%2F") : encodeURIComponent(name)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`${base}/${encoded}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: controller.signal,
    })
    if (!response.ok)
      return null
    const body = await response.json()
    return Object.keys(body.versions ?? {})
  }
  catch {
    return null
  }
  finally {
    clearTimeout(timer)
  }
}

export async function checkPins(pins, npmrc, options = {}) {
  const { concurrency = 8, checkDeprecations = true } = options
  const checked = []
  const missing = []
  const deprecated = []
  const errors = []

  const registries = pins.map(pin => resolveRegistry(pin.name, npmrc))
  const results = await mapWithConcurrency(pins, concurrency, async (pin, index) => {
    const registry = registries[index]
    const existence = await checkVersionExists(pin.name, pin.version, registry, options)
    if (existence.status !== "exists")
      return { existence, notice: null, available: null }
    // 废弃标记只对我们真正在意的包（自有作用域 + 手写 pin）去查：
    // 第三方传递依赖的废弃与我们无关，查它只是噪音，还慢。
    const notice = checkDeprecations && pin.detailed
      ? await fetchDeprecationNotice(pin.name, pin.version, registry, options)
      : null
    return { existence, notice, available: null }
  })

  for (const [index, pin] of pins.entries()) {
    const { existence, notice } = results[index]
    if (existence.status === "error") {
      errors.push({ ...pin, reason: existence.reason })
      continue
    }
    if (existence.status === "missing") {
      // 再取一次版本列表，只为给出「可替换为哪个版本」的提示。
      const available = await fetchAvailableVersions(pin.name, registries[index], options)
      missing.push({ ...pin, reason: "版本已从 registry 下架", available: available ?? [] })
      continue
    }
    if (notice) {
      deprecated.push({ ...pin, reason: notice, available: [] })
      continue
    }
    checked.push({ ...pin, available: [] })
  }

  return { ok: missing.length === 0 && errors.length === 0, missing, checked, deprecated, errors }
}

function readIfExists(path) {
  try {
    return readFileSync(path, "utf8")
  }
  catch {
    return ""
  }
}

export async function runCli(argv = []) {
  const includeAllScopes = argv.includes("--all")
  const packageJson = JSON.parse(readIfExists(resolve(repoRoot, "package.json")))
  const workspaceYaml = readIfExists(resolve(repoRoot, "pnpm-workspace.yaml"))
  const lockfile = readIfExists(resolve(repoRoot, "pnpm-lock.yaml"))
  const npmrc = parseNpmrc(readIfExists(resolve(repoRoot, ".npmrc")))

  const pins = collectPins({ packageJson, workspaceYaml, lockfile, includeAllScopes })
  const result = await checkPins(pins, npmrc)

  console.log(`检查 ${pins.length} 个被 pin / 被 lock 的版本${includeAllScopes ? "（含全部传递依赖）" : ""}……\n`)
  // 条目多的时候不逐条刷屏，只在条目少时把明细列出来。
  if (result.checked.length <= 50) {
    for (const pin of result.checked)
      console.log(`  ✓ ${pin.name}@${pin.version}  (${pin.source})`)
  }
  else {
    console.log(`  ✓ ${result.checked.length} 个版本确认可解析（明细略）`)
  }

  if (result.deprecated.length > 0) {
    console.log("")
    for (const pin of result.deprecated)
      console.warn(`  ⚠ ${pin.name}@${pin.version}  已被标记废弃（仍可安装，不算失败）：${pin.reason}  (${pin.source})`)
  }

  if (result.errors.length > 0) {
    console.error("")
    for (const pin of result.errors)
      console.error(`  ? ${pin.name}@${pin.version}  无法向 registry 求证：${pin.reason}  (${pin.source})`)
    console.error("\n这次没能问出结果，不能据此判断版本还在不在 —— 请重跑；持续失败说明是 registry 或网络问题。")
    console.error("（退出码 2：无法下结论，不等于「版本还在」。）")
    return 2
  }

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
  process.exit(await runCli(process.argv.slice(2)))
