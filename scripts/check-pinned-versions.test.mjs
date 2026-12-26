import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  checkVersions,
  collectLockfileVersions,
  collectManifestPins,
  isExactVersion,
  parseOverrides,
  summarize,
  versionFromValue,
} from "./check-pinned-versions.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))

// 假的 registry：按 "name@version" 回答存在与否，deprecated 名单单独给。
function fakeFetch(published, deprecated = []) {
  const calls = []
  const impl = async (url) => {
    calls.push(url)
    const name = decodeURIComponent(url.split("/").slice(-1)[0]).replace("%2F", "/")
    const versions = {}
    for (const version of published[name] ?? []) {
      versions[version] = deprecated.includes(`${name}@${version}`) ? { deprecated: "已废弃" } : {}
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ name, versions }),
    }
  }
  impl.calls = calls
  return impl
}

describe("精确 pin 判定", () => {
  it("只认完整 semver", () => {
    expect(isExactVersion("1.2.3")).toBe(true)
    expect(isExactVersion("0.1.0")).toBe(true)
    expect(isExactVersion("1.0.0-beta.1")).toBe(true)
  })

  it("range、workspace 协议与残缺 semver 都不算精确 pin", () => {
    for (const spec of ["^1.2.3", "~1.2.3", "1.x", ">=1.0.0 <2.0.0", "workspace:*", "latest", "1.2", "*", ""]) {
      expect(isExactVersion(spec), spec).toBe(false)
    }
  })

  it("override 值里的包名前缀不影响版本提取", () => {
    expect(versionFromValue("1.2.3")).toBe("1.2.3")
    expect(versionFromValue("other@1.2.3")).toBe("1.2.3")
    expect(versionFromValue("@scope/other@1.2.3")).toBe("1.2.3")
  })
})

describe("package.json 里的手写 pin", () => {
  it("四个依赖组都收，只有精确版本算 pin", () => {
    const pins = collectManifestPins({
      dependencies: { a: "1.0.0", b: "^2.0.0" },
      devDependencies: { c: "3.0.0" },
      optionalDependencies: { d: "4.0.0" },
      peerDependencies: { e: "5.0.0" },
    })
    expect(pins.map((pin) => pin.name).sort()).toEqual(["a", "c", "d", "e"])
    expect(pins.find((pin) => pin.name === "a").source).toBe("package.json#dependencies")
  })

  it("仓库自己的 package.json 里的精确 pin 都会被门禁覆盖", () => {
    const pins = collectManifestPins(JSON.parse(readFileSync(`${root}package.json`, "utf8")))
    expect(pins.map((pin) => `${pin.name}@${pin.version}`)).toContain("@nuxt-tmpl/nuxt@0.2.17")
  })
})

describe("pnpm-workspace.yaml 的 overrides", () => {
  it("解析引号值、忽略注释与空行", () => {
    const pins = parseOverrides([
      "overrides:",
      "  # 这行是注释",
      '  "@scope/a": "1.0.0"',
      "",
      "  b: 2.0.0",
    ].join("\n"))
    expect(pins).toEqual([
      { name: "@scope/a", version: "1.0.0", source: expect.stringContaining("overrides") },
      { name: "b", version: "2.0.0", source: expect.stringContaining("overrides") },
    ])
  })

  it("parent>child 形态取 child 作为被覆盖的包", () => {
    const pins = parseOverrides('overrides:\n  "parent>child": "1.0.0"\n')
    expect(pins[0].name).toBe("child")
    expect(pins[0].version).toBe("1.0.0")
  })

  it("嵌套 map 形态按 parent>child 记", () => {
    const pins = parseOverrides('overrides:\n  "parent":\n    "child": "1.0.0"\n')
    expect(pins[0].name).toBe("child")
    expect(pins[0].version).toBe("1.0.0")
  })

  it("range 值不是精确 pin，不进检查集合", () => {
    expect(parseOverrides('overrides:\n  "a": "^1.0.0"\n')).toEqual([])
  })

  it("认不出来的形状直接报错，不静默放过", () => {
    expect(() => parseOverrides("overrides:\n  - a\n")).toThrow()
    expect(() => parseOverrides("overrides:\n    a: 1.0.0\n")).toThrow()
  })

  it("仓库自己的 overrides 全部是精确 pin", () => {
    const pins = parseOverrides(readFileSync(`${root}pnpm-workspace.yaml`, "utf8"))
    expect(pins.map((pin) => `${pin.name}@${pin.version}`)).toEqual([
      "@nuxt-tmpl/nuxt@0.2.17",
      "@nuxt-tmpl/core@0.2.17",
      "@ipa-vue/core@0.3.18",
      "@ipa-schema/ai@0.1.1",
      "@ipa-schema/crud@1.1.0",
      "@ipa-schema/api@1.1.6",
      "@ipa-schema/logging@1.0.0",
      "@ipa-schema/auth@1.1.7",
    ])
  })
})

describe("lockfile 已解析版本", () => {
  it("递归收集嵌套依赖树里的版本并按包去重", () => {
    const versions = collectLockfileVersions([
      {
        dependencies: {
          a: { version: "1.0.0", dependencies: { b: { version: "2.0.0" } } },
          c: { version: "3.0.0" },
        },
        devDependencies: { d: { version: "4.0.0" } },
      },
    ])
    expect([...versions.get("a")]).toEqual(["1.0.0"])
    expect([...versions.get("b")]).toEqual(["2.0.0"])
    expect([...versions.get("c")]).toEqual(["3.0.0"])
    expect([...versions.get("d")]).toEqual(["4.0.0"])
  })

  it("workspace 协议与 link 引用不是 registry 版本，不进检查集合", () => {
    const versions = collectLockfileVersions([
      { dependencies: { a: { version: "link:../a" }, b: { version: "workspace:*" } } },
    ])
    expect(versions.size).toBe(0)
  })
})

describe("向 registry 求证", () => {
  it("版本在 → ok；被下架 → missing；deprecated → deprecated", async () => {
    const fetchImpl = fakeFetch({ pkg: ["1.0.0", "1.1.0"] }, ["pkg@1.1.0"])
    const results = await checkVersions(
      [
        { name: "pkg", version: "1.0.0", source: "s" },
        { name: "pkg", version: "1.1.0", source: "s" },
        { name: "pkg", version: "0.9.0", source: "s" },
      ],
      { registry: "https://registry.example", fetchImpl },
    )
    expect(results.map((item) => item.status)).toEqual(["ok", "deprecated", "missing"])
    // 同一个包只查一次 registry
    expect(fetchImpl.calls).toHaveLength(1)
  })

  it("包整个不存在也判 missing", async () => {
    const fetchImpl = fakeFetch({})
    const results = await checkVersions([{ name: "gone", version: "1.0.0", source: "s" }], {
      registry: "https://registry.example",
      fetchImpl,
    })
    expect(results[0].status).toBe("missing")
  })

  it("registry 故障与「版本被下架」是两种不同的结论", async () => {
    const fetchImpl = async () => {
      throw new Error("boom")
    }
    const results = await checkVersions([{ name: "pkg", version: "1.0.0", source: "s" }], {
      registry: "https://registry.example",
      fetchImpl,
    })
    expect(results[0].status).toBe("error")
    const report = summarize(results)
    expect(report.missing).toHaveLength(0)
    expect(report.errors).toHaveLength(1)
  })

  it("registry 偶发失败会重试，重试成功就不算错", async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      if (calls < 3) throw new Error("boom")
      return { ok: true, status: 200, json: async () => ({ versions: { "1.0.0": {} } }) }
    }
    const results = await checkVersions([{ name: "pkg", version: "1.0.0", source: "s" }], {
      registry: "https://registry.example",
      fetchImpl,
      retryDelayMs: 0,
    })
    expect(results[0].status).toBe("ok")
    expect(calls).toBe(3)
  })

  it("重试耗尽仍失败才判为无法求证", async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      throw new Error("boom")
    }
    const results = await checkVersions([{ name: "pkg", version: "1.0.0", source: "s" }], {
      registry: "https://registry.example",
      fetchImpl,
      retryDelayMs: 0,
      retries: 2,
    })
    expect(results[0].status).toBe("error")
    expect(calls).toBe(3)
  })

  it("scoped 包的 registry URL 要转义斜杠", async () => {
    const fetchImpl = fakeFetch({ "@scope/pkg": ["1.0.0"] })
    await checkVersions([{ name: "@scope/pkg", version: "1.0.0", source: "s" }], {
      registry: "https://registry.example",
      fetchImpl,
    })
    expect(fetchImpl.calls[0]).toBe("https://registry.example/@scope%2Fpkg")
  })
})
