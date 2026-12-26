// Project-specific paths only. Locale variants are no longer listed here:
// @nuxt-tmpl/nuxt publishes the final page table as
// `runtimeConfig.public.nuxtTmpl.authPageRouting`, and both matchers normalize a
// registered localized page to its canonical path before deciding — the server
// re-runs `isSafeRoute` on `policyPath(path)`, the client runs `getAuthPageMode`.
// Unknown localized paths (and everything outside the page table, such as `/api`)
// keep matching raw, so they stay protected.
export const authGuestRoutes = [
  "/dashboard",
]

// "/oauth/consent" is deliberately absent. Its public attribute is bound to the
// supabase provider: the module only mounts the consent page when
// `NUXT_PUBLIC_AUTH_PROVIDER === "supabase"` (dist/module.mjs:553-561), and the page
// declares `definePageMeta({ auth: "public" })` itself. Server-side the path is covered
// by @nuxt-tmpl/core's built-in exemptions; the module's conditional push of
// "/oauth/consent" into this list (dist/module.mjs:562-564) does not survive into the
// build artifact, so do not "harden" consent by adding an "/en" alias here — that would
// grant public access to a route providers other than supabase never register.
//
// 豁免清单的**真源**是 @ipa-schema/auth 的 DEFAULT_PUBLIC_ROUTES（不是本文件）。
// @ipa-schema/auth@1.1.7 的实测值：
//   ["/__nuxt_error", "/oauth/consent", "/.well-known", "/authorize", "/token"]
// 早于 1.1.7 的已发布版本不含 "/oauth/consent" 与 "/.well-known"（那两项只存在于
// 上游未发布的工作区提交），所以「消费已发布版本」时这两条豁免是缺失的；1.1.7 起
// 才是真正可依赖的已发布事实。升级 @ipa-schema/auth 时请一并核对这份清单。
// 清单里的 "/authorize" 与 "/token" 对本应用**无暴露**：构建产物没有这两条路由
// （授权服务器在 Supabase origin），模板 PR #48 也据此把「公网资源路径」与
// 「应用挂载路径」拆开。不要因为看到这两条就以为它们是本应用的公开端点。
export const authPublicRoutes = [
  "/api/v1/mcp",
]
