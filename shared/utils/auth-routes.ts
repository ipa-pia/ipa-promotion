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
// The built-in exemption list itself is NOT re-declared in this file: it ships inside
// the pinned @ipa-schema/auth@1.1.7 (see the overrides in pnpm-workspace.yaml).
// Measured from the published artifact — `npm pack @ipa-schema/auth@1.1.7`,
// dist/esm/index.js (bundled from src/routes.ts):
//
//   DEFAULT_PUBLIC_ROUTES = ["/__nuxt_error", "/oauth/consent", "/.well-known",
//                            "/authorize", "/token"]
//
// 1.1.7 is the only version of @ipa-schema/auth still resolvable on the registry — the
// previously pinned 1.1.5 has been unpublished by the upstream release tool — so this
// list is the released fact we depend on, and a future bump must re-measure it (the
// assertion lives in server/utils/auth-routes.test.ts).
// The server-side half comes from @nuxt-tmpl/core@0.2.17, whose published bundle
// inlines the very same list (its src/route.ts re-exports isSafeRoute from
// @ipa-schema/auth, and core@0.2.17 depends on exactly @ipa-schema/auth@1.1.7).
// "/authorize" and "/token" are part of that built-in list but this application
// registers no such routes — the build artifact exposes neither — so listing them
// widens nothing here.
export const authPublicRoutes = [
  "/api/v1/mcp",
]
