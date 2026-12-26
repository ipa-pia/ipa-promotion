import { describe, expect, it } from "vitest"
import {
  checkPins,
  collectPins,
  parseExactDeps,
  parseLockfilePackages,
  parseNpmrc,
  parseOverrides,
  resolveRegistry,
  tarballUrl,
} from "./check-pinned-versions.mjs"

describe("parseNpmrc", () => {
  it("只取 registry 与按作用域的 registry，凭据类键一概不读", () => {
    const config = parseNpmrc([
      "# 注释",
      "; 另一种注释",
      "registry=https://registry.npmjs.org",
      "@ipa:registry=http://nexus.example.test/repository/npm-hosted/",
      "//registry.npmjs.org/:_authToken=should-not-be-captured",
    ].join("\n"))

    expect(config.registry).toBe("https://registry.npmjs.org")
    expect(config.scopes["@ipa"]).toBe("http://nexus.example.test/repository/npm-hosted/")
    expect(JSON.stringify(config)).not.toContain("should-not-be-captured")
  })

  it("空输入返回空配置", () => {
    expect(parseNpmrc("")).toEqual({ registry: "", scopes: {} })
  })
})

describe("parseOverrides", () => {
  it("只取精确版本，范围版本被跳过", () => {
    const yaml = [
      "packages:",
      "  - \".\"",
      "overrides:",
      "  \"@nuxt-tmpl/nuxt\": \"0.2.17\"",
      "  \"@ipa-vue/core\": \"^0.3.18\"",
      "allowBuilds:",
      "  esbuild: true",
    ].join("\n")

    expect(parseOverrides(yaml)).toEqual([
      { name: "@nuxt-tmpl/nuxt", version: "0.2.17", source: "pnpm-workspace.yaml overrides" },
    ])
  })

  it("嵌套键取最后一段包名", () => {
    const yaml = [
      "overrides:",
      "  \"@ipa-vue/element-plus>@ipa-schema/ai\": \"0.1.1\"",
    ].join("\n")

    expect(parseOverrides(yaml).map(entry => entry.name)).toEqual(["@ipa-schema/ai"])
  })

  it("没有 overrides 块时返回空数组", () => {
    expect(parseOverrides("packages:\n  - \".\"\n")).toEqual([])
  })
})

describe("parseExactDeps", () => {
  it("只收精确版本，范围与协议前缀都被跳过", () => {
    const pkg = {
      dependencies: {
        "@nuxt-tmpl/nuxt": "0.2.17",
        "@ipa-schema/api": "^1.1.5",
        "nuxt": "4.4.8",
      },
      devDependencies: {
        "@nuxt/test-utils": "^4.0.3",
        "some-local": "workspace:*",
      },
    }

    expect(parseExactDeps(pkg)).toEqual([
      { name: "@nuxt-tmpl/nuxt", version: "0.2.17", source: "package.json dependencies" },
      { name: "nuxt", version: "4.4.8", source: "package.json dependencies" },
    ])
  })
})

describe("parseLockfilePackages", () => {
  const lock = [
    "lockfileVersion: '9.0'",
    "",
    "packages:",
    "",
    "  '@ipa-schema/ai@0.1.1':",
    "    resolution: {integrity: sha512-xxx}",
    "    peerDependencies:",
    "      '@babel/core': ^7.29.19",
    "",
    "  '@nuxt-tmpl/nuxt@0.2.17':",
    "    resolution: {integrity: sha512-yyy}",
    "",
    "  vue@3.5.47:",
    "    resolution: {integrity: sha512-zzz}",
    "",
    "snapshots:",
    "",
    "  '@ipa-schema/ai@0.1.1(ai@6.0.347(zod@4.6.5))':",
    "    dependencies:",
    "      zod: 4.6.5",
  ].join("\n")

  it("只取 packages 段的条目，不吃 snapshots 段", () => {
    expect(parseLockfilePackages(lock).map(entry => entry.name)).toEqual([
      "@ipa-schema/ai",
      "@nuxt-tmpl/nuxt",
      "vue",
    ])
  })

  it("包名字段里的嵌套依赖不会被误当成包条目", () => {
    const names = parseLockfilePackages(lock).map(entry => entry.name)
    expect(names).not.toContain("@babel/core")
  })
})

describe("resolveRegistry", () => {
  it("作用域级配置优先于默认 registry", () => {
    const npmrc = {
      registry: "https://registry.npmjs.org",
      scopes: { "@ipa": "http://nexus.example.test/" },
    }

    // npm 的 @scope:registry 是**精确作用域**匹配，不是前缀匹配。
    expect(resolveRegistry("@ipa/foo", npmrc)).toBe("http://nexus.example.test/")
    expect(resolveRegistry("@ipa-schema/api", npmrc)).toBe("https://registry.npmjs.org")
    expect(resolveRegistry("@nuxt-tmpl/nuxt", npmrc)).toBe("https://registry.npmjs.org")
    expect(resolveRegistry("vue", npmrc)).toBe("https://registry.npmjs.org")
  })

  it("没有配置时兜底到 npm 官方源", () => {
    expect(resolveRegistry("vue", { registry: "", scopes: {} })).toBe("https://registry.npmjs.org")
  })
})

describe("collectPins", () => {
  it("合并手写 pin 与自有作用域的 lockfile 版本，并按 name@version 去重", () => {
    const pins = collectPins({
      packageJson: { dependencies: { "@nuxt-tmpl/nuxt": "0.2.17", "vue": "^3.5.0" } },
      workspaceYaml: [
        "overrides:",
        "  \"@nuxt-tmpl/nuxt\": \"0.2.17\"",
        "  \"@ipa-schema/auth\": \"1.1.7\"",
      ].join("\n"),
      lockfile: [
        "packages:",
        "  '@nuxt-tmpl/nuxt@0.2.17':",
        "    resolution: {integrity: sha512-a}",
        "  '@ipa-schema/http@0.1.3':",
        "    resolution: {integrity: sha512-b}",
        "  vue@3.5.47:",
        "    resolution: {integrity: sha512-c}",
      ].join("\n"),
    })

    const keys = pins.map(pin => `${pin.name}@${pin.version}`)
    expect(keys).toContain("@nuxt-tmpl/nuxt@0.2.17")
    expect(keys).toContain("@ipa-schema/auth@1.1.7")
    // 自有作用域的传递依赖也要被纳入，否则 fetch 阶段炸掉时门禁不报。
    expect(keys).toContain("@ipa-schema/http@0.1.3")
    // 第三方包不在自有作用域内，不纳入（其旧版本不会被我们的发布工具下架）。
    expect(keys).not.toContain("vue@3.5.47")
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("--all 把第三方传递依赖也纳入", () => {
    const pins = collectPins({
      packageJson: { dependencies: {} },
      workspaceYaml: "overrides:\n",
      lockfile: [
        "packages:",
        "  '@ipa-schema/http@0.1.3':",
        "    resolution: {integrity: sha512-b}",
        "  vue@3.5.47:",
        "    resolution: {integrity: sha512-c}",
      ].join("\n"),
      includeAllScopes: true,
    })
    const keys = pins.map(pin => `${pin.name}@${pin.version}`)
    expect(keys).toContain("vue@3.5.47")
    expect(keys).toContain("@ipa-schema/http@0.1.3")
  })
})

describe("向 registry 求证", () => {
  const npmrc = { registry: "https://registry.example", scopes: {} }

  // tarball 的 HEAD 问「这个版本还在不在」；packument 问「这个包有没有被标记废弃」。
  function fakeFetch({ exists = [], deprecated = [] } = {}) {
    const seen = []
    const impl = async (url) => {
      seen.push(url)
      const pathname = new URL(url).pathname
      if (pathname.endsWith(".tgz")) {
        const [pkgPart, file] = pathname.split("/-/")
        const name = decodeURIComponent(pkgPart.slice(1))
        const basename = name.split("/").pop()
        const version = file.slice(basename.length + 1, -4)
        if (!exists.includes(`${name}@${version}`))
          return { ok: false, status: 404 }
        return { ok: true, status: 200 }
      }
      const versions = {}
      for (const entry of deprecated) {
        const version = entry.split("@").pop()
        versions[version] = { deprecated: "已废弃" }
      }
      return { ok: true, status: 200, json: async () => ({ versions }) }
    }
    impl.seen = seen
    return impl
  }

  it("版本还在 → checked；被下架 → missing", async () => {
    const fetchImpl = fakeFetch({ exists: ["pkg@1.0.0"] })
    const result = await checkPins(
      [
        { name: "pkg", version: "1.0.0", source: "s", detailed: true },
        { name: "pkg", version: "0.9.0", source: "s", detailed: true },
      ],
      npmrc,
      { fetchImpl },
    )
    expect(result.checked.map(pin => pin.version)).toEqual(["1.0.0"])
    expect(result.missing.map(pin => pin.version)).toEqual(["0.9.0"])
    expect(result.missing[0].reason).toContain("下架")
    expect(result.ok).toBe(false)
  })

  it("被标记 deprecated → 只警告，不算失败", async () => {
    const fetchImpl = fakeFetch({ exists: ["pkg@1.0.0"], deprecated: ["pkg@1.0.0"] })
    const result = await checkPins(
      [{ name: "pkg", version: "1.0.0", source: "s", detailed: true }],
      npmrc,
      { fetchImpl },
    )
    expect(result.deprecated.map(pin => pin.version)).toEqual(["1.0.0"])
    expect(result.missing).toHaveLength(0)
    expect(result.ok).toBe(true)
  })

  it("registry 故障算「无法求证」，不算「版本被下架」", async () => {
    // 这一条是本轮修的关键：网络抖动不能报成「包不存在」，否则会让人去升一个没问题的版本。
    const fetchImpl = async () => {
      throw new Error("boom")
    }
    const result = await checkPins(
      [{ name: "pkg", version: "1.0.0", source: "s", detailed: true }],
      npmrc,
      { fetchImpl, retries: 1, retryDelayMs: 0 },
    )
    expect(result.errors).toHaveLength(1)
    expect(result.missing).toHaveLength(0)
    expect(result.ok).toBe(false)
  })

  it("404 是「版本已下架」，与网络故障分开", async () => {
    const fetchImpl = fakeFetch({ exists: [] })
    const result = await checkPins(
      [{ name: "gone", version: "1.0.0", source: "s", detailed: true }],
      npmrc,
      { fetchImpl },
    )
    expect(result.missing).toHaveLength(1)
    expect(result.errors).toHaveLength(0)
  })

  it("只问 tarball，不去下载整包", async () => {
    const fetchImpl = fakeFetch({ exists: ["pkg@1.0.0"] })
    await checkPins([{ name: "pkg", version: "1.0.0", source: "s", detailed: false }], npmrc, { fetchImpl })
    expect(fetchImpl.seen).toEqual(["https://registry.example/pkg/-/pkg-1.0.0.tgz"])
  })

  it("scoped 包的 tarball URL 要转义斜杠", () => {
    expect(tarballUrl("https://registry.example", "@scope/pkg", "1.0.0"))
      .toBe("https://registry.example/@scope%2Fpkg/-/pkg-1.0.0.tgz")
  })
})
