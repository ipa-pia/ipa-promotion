import { describe, expect, it } from "vitest"
import {
  collectPins,
  parseExactDeps,
  parseLockfilePackages,
  parseNpmrc,
  parseOverrides,
  resolveRegistry,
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
})
