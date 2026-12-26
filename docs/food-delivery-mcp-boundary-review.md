# 外卖聚合方案 × ipa-promotion 已上线 MCP 能力边界核对

> 核对对象：LEOK-44 附件《2026-11-03-外卖比价领券结算-互联互通与MCP方案.md》
> 核对基准：本仓库 `main` 的已上线实现（`server/utils/mcp.ts`、`server/api/v1/mcp.*`、`server/utils/auth-identity.ts`、`shared/contracts/promotion.ts`、`supabase/migrations/`、`scripts/rls-policy-spec.mjs`、`docs/mcp-design.md`、`docs/mcp-acceptance.md`、`README.md`）
> 规范基准：MCP 授权规范 revision `2026-07-28`（核对时仍为 latest）
> 性质：评审记录。不含任何代码改动；不声称外卖聚合能力已实现。

---

## 0. 结论速览

| # | 核对问题 | 结论 |
|---|---|---|
| 1 | 方案与已上线 MCP 能力边界是否自洽？ | **部分自洽**。分层架构、canonical schema、deep link 交接、风险登记，以及「读的能力自动化、写的能力交接」的总原则，与已上线边界不冲突。但方案**内部**有 3 处自相矛盾/缺前置，其中 §3.1 的可比性硬规则会**直接否掉 P1 跨平台比价的目标**。 |
| 2 | 有无与既有 MCP 工具面冲突？ | **无命名冲突，有 5 处实质冲突**：授权模型无 scope 轴（C1）、token 未按 MCP 资源绑定 audience（C2）、`promotion` 表对匿名公开可读不适合放平台许可数据（C3）、契约与 RLS 漂移门已冻结且**既有 `url` 契约直接拒收平台 deep link**（C4）、发现元数据无法按资源定制 scope（C5）。另有 2 处能力缺口（C6 审计/配额、C7 工具结果不可信标注）。 |
| 3 | 待拍板项 | **9 条**，分三类（口径红线 / 技术落点 / 资质商务）。其中 **D3（要不要新增 MCP 工具面）** 决定后面 8 条的紧急度，建议先答。 |

**一句话**：方案的**架构判断是对的**，问题全部出在「复用现有 MCP server」这个默认假设上——已上线的 MCP server 是一个**单一资源、单一 audience、二元 admin 门、公开读单表**的窄实现，它能复用的是**传输与发现机制**，不能复用的是**工具面、数据表、契约、权限模型**。按现状直接复用，会同时踩到 MCP 2026-07-28 的 audience MUST 与本仓库已冻结的契约/RLS 门禁。

---

## 1. 已上线 MCP 能力边界（事实基线）

| 维度 | 已上线事实 | 证据 |
|---|---|---|
| 端点 / 传输 | `POST /api/v1/mcp`，Streamable HTTP 无状态（`sessionIdGenerator: undefined` + `enableJsonResponse: true`）；`GET`/`DELETE` → 405 | `server/api/v1/mcp.post.ts`、`mcp.get.ts`、`mcp.delete.ts` |
| 工具面 | 恰好 6 个：`list_promotions` / `get_promotion` / `create_promotion` / `update_promotion` / `delete_promotion` / `set_promotion_active` | `server/utils/mcp.ts:55-96` |
| 权限模型 | **只有一维**：`app_metadata.role === "admin"`。读=任意已认证用户，写=admin。无 scope、无 per-tool 授权、无自定义 claim | `server/utils/auth-identity.ts:11-13`、`server/utils/mcp.ts:52` |
| 读工具的细粒度 | 唯一一处参数级 admin 闸：`includeInactive=true` 对非 admin → 403；`get_promotion` 读下架行对非 admin 返回 **404**（不是 403）。工具清单对所有身份一致（有意决策） | `server/utils/mcp-data-access.ts:25,48`；`docs/mcp-design.md:98` |
| 错误映射 | admin 不足 → 工具结果 `isError` + 文本「错误 403：…」，**不是 HTTP 403** | `server/utils/mcp.ts:25-30` |
| 401 challenge | `WWW-Authenticate: Bearer realm="ipa-promotion", resource_metadata="…/.well-known/oauth-protected-resource/api/v1/mcp"`，**不含 `scope=`** | `server/api/v1/mcp.post.ts:6-11` |
| audience 校验 | `claims.aud === "authenticated"`（Supabase API 的通用 audience），**不是** MCP 资源的 canonical URI；且 `aud` 必须是**字面字符串**，数组形式 `["authenticated"]` 会被拒 | `server/utils/auth-identity.ts:56`；`server/utils/auth-identity.test.ts:31-34` |
| 发现元数据 | 由 `@nuxt-tmpl/nuxt` 提供，仓库**刻意不自建**；`resource` 按请求路径后缀推导；`scopes_supported` = `openid,email,profile,phone` | `docs/mcp-design.md` D6；`nuxt.config.ts` `nuxtTmpl.mcp.enabled`；`README.md` |
| 同意页 | 模板内置 `/oauth/consent`，仓库不自建 | `docs/mcp-design.md` D6 |
| 契约 | `shared/contracts/promotion.ts` 是入参唯一真源，HTTP API 与 MCP 同源 | `shared/contracts/promotion.ts` |
| 分类枚举 | `PROMOTION_CATEGORIES = ["llm", "vpn", "other"]`，`list_promotions.category` 即该枚举 | `shared/contracts/promotion.ts:4-6,49` |
| 存储 / RLS | 单表 `public.promotion`；三条策略（`promotion_select_active` / `promotion_select_admin` / `promotion_write_admin`），真源 `scripts/rls-policy-spec.mjs`（`RLS_TARGET` 单表），工件 `supabase/migrations/20261026000000_promotion_rls.sql`，漂移由 `scripts/rls-policy-spec.test.mjs` 拦 | `scripts/rls-policy-spec.mjs:7-11` |
| 读可见性 | `promotion_select_active` 是 `for select using (is_active = true)`，**无 `to` 子句** → 落在 `public` 角色 → **匿名可读** | `supabase/migrations/20261026000000_promotion_rls.sql` |
| 审计 / 配额 | **无** tool call 审计日志，无速率限制，无 elicitation | 全仓 grep 无 audit/限流实现 |
| 验收 | 离线门禁已过（`pnpm test` 115 项 / `pnpm lint` 0 error）；真实 OAuth/RLS 端到端**仍未通过**（缺运行时凭据） | `docs/mcp-acceptance.md` |

**仓库现状**：**没有任何**外卖/比价/领券/联盟适配相关代码、表、迁移或依赖。方案完全处于「未实施」状态，本次核对不涉及任何回归风险。

---

## 2. 与既有 MCP 工具面的冲突

### C1（实质）授权模型：已上线是「二元 admin 门」，方案需要「领域 scope 轴」

方案 §4.2 要求 `catalog:read` / `coupon:read` / `coupon:claim` / `order:create` / `order:read` / `settlement:read` 分离，写操作要求 step-up 授权；§3.3.5 与 §5.1.3 要求写操作强制用户在场确认（elicitation / human-in-the-loop）。

已上线实现里这三样**一个都没有**：

- 无 scope 轴：401 challenge 不带 `scope=`（`mcp.post.ts:8`），PRM 的 `scopes_supported` 是 Supabase OIDC 集合（`openid,email,profile,phone`），不是领域 scope。
- 无 HTTP 403 `insufficient_scope` 通道：规范要求该状态下回 403 + `error="insufficient_scope"` + `scope=` + `resource_metadata=`；已上线把 admin 不足表达为工具结果 `isError`。
- 无 elicitation handler。

补充一条容易被误判的事实：**Supabase 的 OAuth scope 只管 OIDC 用户信息（openid/email/profile/phone），不管数据库/API 访问**。已上线项目的领域权限实际由 RLS 判据 `auth.jwt() -> 'app_metadata' ->> 'role'` 兜住。方案 §4.2 若照字面理解成「申请 OAuth scope 即拿到数据权限」，会与实际机制错位。

**结论**：P2「对外 MCP + OAuth scope」不是复用现有 server 能顺带得到的，是**新增一条授权维度**，且要同时改契约层、认证中间层与错误映射。

### C2（实质，规范 MUST 级）token 未按 MCP 资源绑定 audience

MCP 授权规范 `2026-07-28`「Access Token Usage / Token Handling」原文：

> MCP servers **MUST** validate that access tokens were issued specifically for them as the intended audience, according to RFC 8707 Section 2.
> MCP servers **MUST** only accept tokens that are valid for use with their own resources. MCP servers **MUST NOT** accept or transit any other tokens.

已上线校验是 `claims.aud === "authenticated"`（`auth-identity.ts:56`）——Supabase API 的通用 audience，不是本 MCP 资源的 canonical URI `https://www.leoking.xyz/api/v1/mcp`。

今天**只有一个**资源服务器，这个偏差被「只有一个面」掩盖住了；一旦在同一 origin 上再挂一个 MCP 资源服务器（无论同端点加工具，还是新路径），**同一个 Supabase token 会同时通过两个面的校验**，正撞上上面那条 MUST。规范给出的 canonical URI 形态也支持按路径区分独立服务器（`https://mcp.example.com/server/mcp`，"when path component is necessary to identify individual MCP server"）。

**这不是新发现的风险**：本仓库已把它记为风险 R2 / R3（`docs/mcp-design.md:573-574`）。在单资源前提下它不触发；外卖面一旦引入就立刻变成现实。

**可行修法（都不是今天就有的能力）**：

| 方案 | 做法 | 代价 |
|---|---|---|
| (a) Custom Access Token Hook | 按 OAuth `client_id` 定制 `aud`，不同 MCP 资源用不同 client；RS 端校验 `aud` 含本资源 canonical URI | AS 侧加 hook；每个资源一个 OAuth client；需验证 hook 对 OAuth 流生效 |
| (b) 迁 Supabase OAuth 2.1 server 模式 | 官方 MCP 路径，支持 RFC 8707 `resource` | 换 AS；模板 `/oauth/consent` 复用面要重做；`scripts/verify-mcp.mjs:104` 断言 `aud === "authenticated"` 这条门禁要改 |
| (c) 独立 origin | 外卖面放独立服务/独立域 | audience 天然隔离；运维成本另计 |

补充：MCP 客户端**无论 AS 支不支持都 MUST** 在授权与 token 请求里带 `resource` 参数；且 RFC 8414 元数据里**没有** `resource_parameter_supported` 字段，客户端无法机器探测 AS 是否支持——只能靠 AS 侧配置或 RS 侧放宽判定。

### C3（实质）`promotion` 表对匿名公开可读，不适合放平台许可数据

`promotion_select_active` 是 `for select using (is_active = true)`，工件不写 `to`/`as` → Postgres 默认落在 `public`（角色全集）→ **匿名可读已上架行**（README 亦记「站内读公开」）。

美团联盟 / 淘宝联盟 / 京东联盟的券、价格、归因数据通常附带展示与再分发限制（媒体备案 ID 绑定、渠道参数透传、attribution 展示义务、账号级数据使用条款）。把这类数据放进一张匿名可读的表，是**数据许可层面的红线**，不是技术偏好。

**结论**：外卖的券/价格/归因数据**必须新表 + 新策略**。且 `scripts/rls-policy-spec.mjs` 的 `RLS_TARGET` 是单表（`public.promotion`），新表需要另立真源与工件（该脚本需扩成多目标），并同步 `docs/mcp-design.md` §3.5 的 SQL 块——否则新表的策略漂移**没有门禁**。

### C4（实质）契约与漂移门已冻结，外卖不是「给 promotion 加一个 category」

`PROMOTION_CATEGORIES = ["llm","vpn","other"]`（`shared/contracts/promotion.ts:4`，`shared/types/promotion.ts:1-9` 与 `data/links.ts:1` 同步镜像）。

**先纠正一个容易走偏的判断**：加 `food`/`delivery` **不是**对已上线 MCP **入参**契约的破坏性变更——`z.enum` 扩值是**加性**的，客户端原有的 `llm|vpn|other` 请求仍然校验通过。真正的破坏在另外两处：

- **输出侧**：`mapPromotionRow` 做的是**无校验强转** `row.category as PromotionCategory`（`shared/types/promotion.ts:81`）。一条 `food` 行会被原样吐给客户端，而客户端若按闭合三元组反序列化就会**静默**出错——这类问题不在我们的测试里报错，出现在用户的客户端里。
- **门禁侧**：`scripts/verify-mcp-helpers.mjs:1` 把 `enum: ["llm","vpn","other"]` **写死**，扩枚举会让 `pnpm test`（`mcp.test.ts:48`）与 `scripts/verify-mcp.mjs:271-272` 一起转红，必须同步改 helper 才能过。

**还有一处更硬的形状冲突**：`promotionCreateSchema` 是 `.strict()`，字段是 name / url / category / description / rebate(≤200 字自由文本) / inviteCode / coverUrl / sort / is_active。`url` 经 `toAbsoluteUrl` 校验为**绝对 http(s) URL**——平台 deep link（`meituan://…`、`eleme://…`）会被**直接拒绝**。而方案 §3.4 把 deep link 交接称作「默认体验」和「今天唯一能稳定上线的闭环」。**换句话说，方案的核心落地机制，恰好是既有契约会拒收的东西。** 另外表里没有 platform / shop / sku / price / 有效期窗口任何一列，`is_active` 只是一个单开关。

**DDL 现状**：`prisma/schema.prisma` **只有 datasource、没有 model**——表结构不在仓库里（`docs/mcp-design.md:584,587`）。新表需要从零写迁移，不是改改枚举。

且 `promotion` 行的形状与方案的 canonical commerce schema（item / price / fulfillment / coupon / attribution）**不是同一个模型**——`rebate` 是自由文本，不是结构化的佣金与结算口径。

**结论**：外卖是**新产品面**，不是既有枚举的扩项；也不是靠加一个 category 就能塞进去的。

### C5（缺口）发现元数据无法按资源自定义 scope

PRM handler 与 consent 页都由 `@nuxt-tmpl/nuxt` 提供，仓库刻意不自建（`docs/mcp-design.md` D6、`:528`）。好处是**发现层面**天然支持第二个资源服务器：模板按请求路径后缀推导 `resource`，`/.well-known/oauth-protected-resource/api/v1/<新路径>` → `resource=<origin>/api/v1/<新路径>`。

但**按资源定制 `scopes_supported` 在当前模板下不可配置**，这一点已直接核对 `@nuxt-tmpl/nuxt` 的发布产物（`node_modules/` 缺席，从 pnpm store 取出与 `pnpm-lock.yaml` 一致的同版本产物核对；核对当时的 pin 为 `0.2.12`，LEOK-193 已把本仓库 pin 升到 `0.2.14` —— 已复核 `0.2.14` 产物，以下三条结论逐条不变）：

- `nuxtTmpl.mcp` 的**全部**配置面只有 `{ enabled, authorizationServer, authEntries }`（`module.mjs:142,225-227`）——**没有 scopes 旋钮**；`createOAuthProtectedResourceMetadata` 把 OIDC 四个 scope **写死**（`dist/runtime/server/utils/oauth.js:5`）。
- `mcpAuthEntries` 按 **host/header** 匹配、**不按 path**，且**拒绝重复的 `resourceOrigin`**（`mcpAuthEntries.js:101-122`）——**无法在同一 origin 上区分两条路径**。
- 第二个端点还需要自己的 route 文件**和**自己的 `publicRoutes` 条目（`shared/utils/auth-routes.ts:20-22`）。

结论：要按资源给 `catalog:read` 这类领域 scope，只能**自定义 PRM handler** —— 与 D6「不自建发现元数据路由」直接冲突，需要单独决策（给模板加配置项 / 破例自建 handler / 放弃领域 scope 改走 RLS）。

### C6（缺口）无审计、无配额

方案 §3.3.5 要求「每次 tool call 记录主体、scope、参数摘要、结果摘要」，§7 要求归因成功率监控，§2.3 要求防「越权调用与配额失控」。已上线实现**没有任何 tool call 日志**，也没有速率限制。

对 P0（只读券）不阻塞；但 P2/P3 之前必须先补，否则方案 §5.1.3「权限边界显式化」只是协议层说法、运行期不可观测。

### C7（缺口）工具结果未按不可信数据处理

方案 §2.3/§7 把「AI 客户端读取抓来的券文案/商品名」列为提示注入风险，要求工具结果按不可信输入处理。已上线 `success()` 只是 `JSON.stringify` 后原样返回（`mcp.ts:21-23`），**没有来源标注、没有不可信标记、没有输出过滤**。对外卖（商品标题、券文案、活动描述全部来自平台页）这是实质风险，不是理论风险。

---

## 3. 方案内部的自洽性问题

### S1（实质）§3.1 的可比性硬规则会直接否掉 P1 的核心目标

§3.1 写死：

> **硬规则**：只有同 `shop_id + sku_id + spec_fingerprint + 同一配送费口径` 的条目才可比。

但 `shop_id` / `sku_id` 是**平台内标识**：同一家连锁店在美团与饿了么的 `shop_id` 不可能相同，同一商品跨平台的 `sku_id` 也不同。按这条规则严格执行，**永远只能在单平台内比较**——而 P1 的目标（§1.1「同店、同品、同规格的到手价横向比较」、§6「比价引擎」）是**跨平台**比价。规则与目标直接矛盾。

`platform` 字段和 `spec_fingerprint` 都不解决这个矛盾：`spec_fingerprint` 只对齐规格，不对齐**门店主体**；「同店」跨平台本身也是未定义口径（同名店≠同主体店；连锁/加盟/多档口如何归一）。

**建议改法**：可比性判定改用我们维护的**跨平台匹配关系**（如 `merchant_match_key` + `item_match_key`），平台内 id 只做**溯源**不做比较键；并明确「同店」= 同一经营主体（含连锁归一规则），而不是店名相同。

### S2 §3.1 `valid_until` 自相矛盾

schema 写 `valid_until: datetime?  # 券类价有效期，必填`——同时标注「可空」与「必填」。且「价有效期」与「券有效期」语义不同：前者是采集口径的时效，后者是券面过期。建议拆成 `price_collected_at` / `price_valid_until` 与 `coupon_valid_until` 两个字段，并明确「到手价」是否含券（§1.1 写 `payable_price = 标价 − 平台补贴 − 商家让利`，**没提券**，但 §3.3.3 又要求「按到手价选券」——券到底进不进到手价，方案里没有唯一定义，比价结论会因此翻面）。

### S3 §5.1.2「把平台的粗粒度权限切成细粒度 scope」措辞过强

「在我们这一层」是限定语，勉强自洽，但与 §5.2.2「不解决平台侧权限粒度」并排读，容易被读成「MCP 让我们拿到了用户级/动作级的平台权限」。规范上，scope 只约束**我们的**工具调用，**不能缩小上游平台授予我们的权限**——scope 切得再细，上游 appkey 的权限包还是那个包。建议改写为「scope 只能约束我们自己这层的工具调用，不能收窄上游平台授予的权限包」，并与 §5.2.2 口径对齐。

### S4 §6 阶段表 P0 缺数据来源前置

P0 写「券列表 + 领券 deep link（复用现有 CPS 资产）」，出口标准是「领券成功率、券字段完整率、去重有效」。但 §2.1 已确认联盟给的是「推广位物料 + 归因 + 佣金」，**没有用户级券列表、没有领券结果回查**；§2.2 也确认拿不到用户级授权。所以：

- 「券列表」从哪来（平台券物料接口 / 自建券池 / 聚合服务商）没有写；
- 「领券成功率」依赖 §1.1 定义的「领券结果可回查」，而这依赖平台侧用户级权限，目前**拿不到**。

**建议改法**：P0 拆为 P0a（只读券物料 + 官方 deep link，**不承诺「自动领券」**，出口标准改为「券字段完整率 + 链接可用率 + 去重有效」）与 P0b（拿到用户级授权与回查接口后再做领券闭环），并把「券数据来源」写成 P0a 的前置。

### S5 §3.3.5 / §5.1.3 与已上线能力无对应

「每次 tool call 记录主体、scope、参数摘要、结果摘要」与「写操作强制用户在场确认（MCP elicitation / human-in-the-loop）」在已上线实现里没有落点（见 C6）。这两条在方案里被当作已有能力使用，实际是**新增工程项**，不应出现在「复用现有 MCP server」的隐含成本里。

### S6 规范引用清单

§5.1.2 与文末附注列了 OAuth 2.1 / RFC 9728 / RFC 8707 / RFC 8414 / RFC 9207 / RFC 7591，**漏 RFC 6750**——`WWW-Authenticate` 的 scope 提示与 403 `insufficient_scope` 的直接出处即在 RFC 6750 §3.1，规范本身两处都引用它。另，「最新版本 2026-07-28」经核实**属实**（核对时仍为 latest）。

---

## 4. 对方案的最小修订建议

1. **§3.1**：可比性判定键改为跨平台匹配关系；平台内 id 降级为溯源字段；补「同店」口径定义。
2. **§3.1 / §1.1**：拆 `price_collected_at` / `price_valid_until` / `coupon_valid_until`；明确到手价**是否含券**的唯一定义。
3. **§5.1.2**：scope 表述改为「只约束我们这层，不收窄上游权限包」；补 RFC 6750。
4. **§6**：P0 拆 P0a/P0b，写明券数据来源与「不承诺自动领券」。
5. **§3.3.5 / §5.1.3**：把审计与 elicitation 从「已有能力」改列为**新增工程项**，并给出前置顺序（审计与限流先于任何写工具）。
6. **§5.1.3**：补「工具结果按不可信数据处理」的**具体处置**（来源标注 + 不可信标记 + 输出过滤），对应 C7。
7. **§3.2 通道 D / §3.4**：写明 deep link 的 scheme 形态。既有 `promotionUrlSchema` 只收**绝对 http(s) URL**，平台 deep link（`meituan://…`）会被拒——新契约必须显式允许非 http(s) scheme，否则「默认体验」在数据层立不住（对应 C4）。
8. **§8**：把「复用现有 MCP server 还是新建独立服务」细化为三个可分别拍板的问题——数据表、授权维度、部署形态（见 D4/D5/D6）。

---

## 5. 待拍板项（交给 owner）

> 下列 9 条需要 leoking 拍板。**D3 决定其余各条的紧急度**，建议先答。

### A 类 · 口径与红线（不定则工程无法开工）

| # | 问题 | 选项 | 影响 | 建议 |
|---|---|---|---|---|
| **D1** | 「自助结算」是哪一种口径？ | (A) 我们与平台/用户之间的 CPS 佣金与返利结算；(B) 用户在应用内付款、我们代其下单 | A 可做；B 属无牌代收（二清）红线，资金与退款链路需持牌机构承接 | **A**。B 除非引入持牌机构，否则不排期 |
| **D2** | 我们的定位？ | (a) C 端聚合工具；(b) B 端商家工具；(c) 两者兼有 | 决定走联盟通道还是商家服务商通道，两者的资质与接口完全不同 | 先定一个；建议 P0–P2 只做 (a)，(b) 另开 |
| **D3** | **P0/P1 是否需要新增对外 MCP 工具面？** | (a) 不需要，先做站内能力（券/比价走我们自己的 Web/HTTP API）；(b) 需要，第一天就对外暴露 MCP tools | (a) ⇒ C1–C7 全部推迟，落地速度差一个数量级，且不动已上线契约与 RLS 门禁；(b) ⇒ C1–C7 全部变成 P2 的前置工程 | **(a)**。先证明数据口径与不可比判定站得住，再谈 MCP 工具化 |

### B 类 · 技术落点（与已上线边界强相关）

| # | 问题 | 选项 | 影响 | 建议 |
|---|---|---|---|---|
| **D4** | 复用现有 MCP server 到什么程度？ | (a) 全复用（同一端点、同一 token、同一数据表）；(b) 复用传输/模板/同意页**机制**，但独立工具面 + 独立数据表 + 独立 RLS + 独立 audience；(c) 完全独立服务 | (a) 会同时踩 C1–C4 与规范 audience MUST，且把外卖数据放进匿名可读的 `promotion` 表 | **(b)**。可复用的是传输与发现机制，不是工具面、数据表、契约、权限模型 |
| **D5** | 领域权限怎么表达？ | (a) 引入 OAuth scope（`catalog:read` 等）：需**自定义 PRM handler**（模板无 scopes 配置面，见 C5）+ 403 insufficient_scope 通道 + 403 错误映射，**破 D6「不自建发现元数据」**；(b) 沿用 `app_metadata` 角色 + RLS 判据，不引入 scope | (a) 规范更完整，但工作量与破例成本都高；(b) 与已上线机制一致，最省 | **P0/P1 先 (b)**，P2 再评估 (a) |
| **D6** | audience 绑定路线？ | (a) Supabase Custom Access Token Hook 按 client 定制 `aud`；(b) 迁 Supabase OAuth 2.1 server 模式；(c) 外卖面独立 origin | (a) 最小改动，但需验证 hook 对 OAuth 流生效；(b) 最规范但要改 AS、同意页与 `scripts/verify-mcp.mjs:104` 的断言；(c) 运维成本另计 | 若选 D4(b)，先做 (a) 的可行性验证 |
| **D7** | 外卖数据落在哪？ | (a) 新表 + 新 RLS 真源（`scripts/rls-policy-spec.mjs` 需扩成多目标、`docs/mcp-design.md` §3.5 需同步）；(b) 先不入库，只做只读代理 + 缓存 | (a) 有门禁、可审计；(b) 快，但无历史数据、无法回放比对 | **P0 选 (b)**，P1 之前落 (a) |

### C 类 · 资质与商务（阻塞真实接口验收）

| # | 问题 | 选项 | 影响 | 建议 |
|---|---|---|---|---|
| **D8** | 现有平台资质与数据许可？ | 逐项确认：美团联盟账号与 API 开通状态；淘宝联盟媒体备案 ID 与对应 appkey、权限包；京东联盟账号与 PID；是否已有持牌聚合服务商合作；**各平台数据展示与跳转条款** | 缺任何一项，§2.1 的能力表都只是公开文档推演，不是已验证事实 | 需 owner 给现状清单；**未确认前不承诺「自动领券」「实时到手价」** |
| **D9** | 首个平台、试点城市与商品范围？ | (a) 选一家（美团/饿了么/京东）先做只读适配验证；(b) 暂不选 | 决定 P0a 的适配器对象与样本集 | **先选一家**，按官方文档 + 脱敏样本产出「可查字段/不可查字段/调用权限/数据使用及跳转条款」清单 |

---

## 6. 独立于上述拍板、现在就能推进的事

以下工作**不依赖** D1–D9，且不触碰已上线的契约、RLS 与工具面：

1. **canonical schema v1 修订**：按 S1/S2 改完比较键与时间字段，用**本地样本**（合成脱敏数据）验证「不可比判定」与链接格式。
2. **降级链与 deep link 交接的行为规格**：把「平台 → 聚合 → deep link → 只读列表」的降级顺序、每级的可用性判定与用户可见文案写成规格，可离线验证。
3. **不变量测试**：为「到手价必带采集时间」「不可比必须显式标注而非给错价」「券必须带有效期与领取态」写断言，作为后续任何实现的验收口径。
4. **P0a 的适配器接口定义**：定义 adapter 接口（输入=平台原始物料，输出=canonical item/price/coupon + 来源 + 采集时间），用假适配器跑通，先不接任何真实平台账号。

**边界**：以上均不调用用户账号、不创建真实订单、不发起支付。

---

## 7. 核对方法与证据来源

**仓库内取证**（本文件所有「已上线事实」的直接来源）：

- `server/utils/mcp.ts:21-30`（错误映射）、`:52`（instructions）、`:55-96`（六工具）
- `server/utils/auth-identity.ts:11-13`（admin 判定）、`:47-57`（`aud === "authenticated"`）
- `server/utils/mcp-data-access.ts`（RLS 走调用者 token，无 HTTP 自调用）
- `server/api/v1/mcp.post.ts:6-11`（401 challenge，无 `scope=`）、`mcp.get.ts` / `mcp.delete.ts`（405）
- `shared/contracts/promotion.ts:4-6,49`（分类枚举与入参枚举）
- `supabase/migrations/20261026000000_promotion_rls.sql`（三条策略，`promotion_select_active` 无 `to` → `public`）
- `scripts/rls-policy-spec.mjs:7-11`（`RLS_TARGET` 单表）、`scripts/rls-policy-spec.test.mjs`（漂移门禁）
- `docs/mcp-design.md`（D1–D9 定稿、D6 不自建发现元数据、§3.5 策略块）
- `docs/mcp-acceptance.md`（离线门禁已过；真实 OAuth/RLS 端到端未通过）
- `README.md`（稳定接入地址 `https://www.leoking.xyz/api/v1/mcp`、`scopes_supported` 实测值、六工具权限表）

**规范来源**：

- MCP 授权规范 revision `2026-07-28`（核对时为 latest）：<https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization> —— 引用了「Access Token Usage / Token Handling」的 audience MUST、「Scope Challenge Handling」的 403 `insufficient_scope` 形状、「Scope Selection Strategy」的 401 `scope=` 建议、「Canonical Server URI」对按路径区分独立 MCP 服务器的示例。
- RFC 9728（Protected Resource Metadata）、RFC 8707（Resource Indicators）、RFC 9207（AS Issuer Identification）、RFC 8414、RFC 6750 §3.1（scope 提示与 insufficient_scope）。

**平台与授权事实**：沿用 LEOK-44 线程中架构师 2026-11-06 的核实结果（美团联盟商品券查询/推广链接 deeplink/订单查询接口；饿了么开放平台需商家或服务商资质；京东秒送旧开放平台计划 2026 Q4 下线、以新平台确认接入）。**本轮未新增平台侧核实**——本轮核对范围是「方案 × 已上线 MCP 边界」的一致性，不重复生成同一份方案的平台事实。

**AS 能力参考**：Supabase 官方文档确认 OAuth scope（`openid/email/profile/phone`）只管 OIDC 用户信息、**不控制数据库/API 访问**；领域权限需靠 RLS 或 Custom Access Token Hook（可按 OAuth `client_id` 定制 `aud`）。<https://supabase.com/docs/guides/auth/oauth-server/token-security>

**未核实项**（如实标注）：

- 模板侧结论的取证方式：`node_modules/` 在本工作区缺席，已改从 pnpm store 取出**与 `pnpm-lock.yaml` 一致的 `@nuxt-tmpl/nuxt@0.2.12` 产物**逐行核对（PRM handler、`oauth.js` 的 scope 常量、`module.mjs` 的配置面、`mcpAuthEntries.js` 的匹配逻辑）。这**不是**对运行中服务的观测；若模板在别处被 patch 过，C5 的结论需重核。LEOK-193 把本仓库 pin 升到 `0.2.14` 后，已对 `0.2.14` 发布产物复核 C5 的三条断言（配置面仍只有 `{enabled, authorizationServer, authEntries}`；`oauth.js` 的 `scopes_supported` 仍写死为 `["openid","email","profile","phone"]`；`mcpAuthEntries.js` 仍按 host/header 匹配、仍拒绝重复 `resourceOrigin`），**C5 结论不变**。
- Supabase Custom Access Token Hook 对 OAuth 流生效、且能稳定产出资源绑定 `aud` 的**实测结果**未验证；D6(a) 标为「需先做可行性验证」。
- 本轮**未**验证任何平台的真实接口行为，也**未**取得真实 OAuth 凭据做端到端复核。**本文件写入时的状态**：`docs/mcp-acceptance.md` 当时记载真实 OAuth/RLS 端到端验收未通过。此后 LEOK-193（2026-12-12）已在补齐凭据后于本仓库实测 `pnpm test:mcp` **39/39 全绿**，该验收已通过——本条仅说明**本轮（外卖方案核对）未新增任何端到端复核**，不改变已通过的结论。
- `prisma/schema.prisma` 无 model，表 DDL 不在仓库——新表的迁移成本**未**估算。

**核对方式**：本文件的结论经一次**独立复核**（另一执行体对每条断言给 CONFIRMED / PARTIALLY CONFIRMED / REFUTED 并附 file:line 证据）。复核结果：除 C4 中「入参破坏性变更」这一轴判断需更正（已按上文改为输出侧与门禁侧）外，其余断言全部成立，并补入本轮新证据（`promotionUrlSchema` 拒绝平台 deep link、`prisma` 无 model、`mcpAuthEntries` 不按 path 匹配、`aud` 必须是字面字符串、`includeInactive` 的参数级闸与 `get_promotion` 的 404 语义）。
