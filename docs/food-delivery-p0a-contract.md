## P0a 离线契约与降级行为规格

本文件约束 P0a 只读物料、跨平台可比性与平台跳转。对应原方案 `docs/food-delivery-mcp-design.md` §3、§6；离线原型在 `scripts/food-delivery/canonical.mjs`，执行 `node --test scripts/food-delivery/canonical.test.mjs`。合成数据不代表任何真实平台字段或授权能力。

### 适配器边界

每个平台适配器负责 `raw material -> canonical offer`，不调用其他平台、不开启用户级领券。输入保留平台原始字段及物料 ID；输出必须包含：

接口形状：`mapMaterial(raw, context) -> CanonicalOffer | MappingError`。`context` 包含平台标识、采集时间、获许可字段清单与链接白名单；`MappingError` 至少标明缺字段、无许可、时间失效或链接不合法。调用方须先 `assertCanonicalOffer` 再缓存/展示，不能因字段缺失填入猜测值。`mapFakeMaterial` 只是离线样例。

| 组 | 必填字段与约束 |
|---|---|
| `item` | `platform`、平台内 `shop_id`/`sku_id`、经可信映射核定的 `merchant_match_key`/`item_match_key`、`spec_fingerprint`。缺匹配键可展示，但不可横向排序 |
| `price` | CNY 整数分、标价、平台/商家折扣、已证实可用券减免、到手价、`price_collected_at`、`price_valid_until`。未知有效期保留 `null`，不伪造实时价 |
| `fulfillment` | 跨平台 `cart_match_key`、仅溯源用的 `platform_cart_id`、配送区域与时段、起送价、配送费口径与金额；比较前要求口径一致 |
| `coupon` | 券 ID、面额、门槛、适用范围、叠加规则、`coupon_valid_until`、`claim_status`。P0a 无回查时状态固定为 `unknown`，不能推断已领取 |
| `source` | 平台、原始物料 ID、采集时间、哪些文本来自不可信上游；不得存用户平台凭据 |
| `handoff_url` | 平台官方绝对 HTTPS URL 或明确允许的私有 app scheme。按平台域名/scheme 白名单校验，拒绝用户信息、任意 scheme 与控制字符；跳转前显示目标平台 |

原型假适配器 `mapFakeMaterial` 展示字段映射，不暗示真实平台可提供全部字段。真实适配器应另附每个字段的官方来源、权限与使用条款。券可展示不代表用户已领取；候选券不得直接计入到手价。`applied_coupon_discount_fen` 只用于已证实适用的券，含券口径待 owner 确认。

### 可比性与不变量

1. 每条到手价必带有效 `price_collected_at`。价格过期或 `price_valid_until` 未知时，不能进入跨平台最低价排序。
2. 跨平台比较必须有核定的门店主体、商品、规格与购物车匹配关系，且区域、时段、起送价、配送费口径和币种一致。否则返回 `{comparable:false, label:"不可比", reasons:[...]}`，**不返回最低价平台**。平台内 ID 只供追溯。
3. 券必带 `coupon_valid_until` 与 `claim_status`；`unknown` 是合法的 P0a 状态，不等于未领取。过期券不展示为可领取。
4. 到手价采用整数分，计算结果必须与分项一致；无已证实券时减免为 0，不能把券面金额直接减掉。

### 降级链

逐级尝试，只有经授权且来源可追溯的数据才可显示。上一层不可用时记录原因，下一层不继承其「实时/已领取」声称。

| 顺序 | 可用性判定 | 展示与用户文案 |
|---|---|---|
| 1. 平台官方接口 | 已获账号/API 权限与数据展示许可；响应成功，字段和采集时间齐全，价格未过期 | 可比时显示「来自平台的报价，采集于…，有效至…」；缺匹配关系显示「暂无法确认同店同品，不能直接比价」 |
| 2. 授权聚合服务商 | 合同允许展示/跳转；来源平台、采集时间、价与券字段齐全，未过期 | 显示「来自合作服务商，价格以平台结算页为准」及采集时间；来源或时效不足则继续降级 |
| 3. 官方 deep link | 链接出自获许可来源；HTTPS 域名或 app scheme 在白名单，且经离线格式校验及线上可用性监测 | 按钮「前往〈平台〉查看并领取/下单」；说明「将在平台内确认价格与券，本站无法确认是否领取成功」；系统打不开 app scheme 时使用该平台核准的 HTTPS 备选链接，均不可用则继续降级 |
| 4. 只读列表 | 有获许可、可追溯且未过期的基础物料；无可用交接链接时不显示行动按钮 | 显示「仅供浏览，暂无可用跳转；价格和券以平台为准」；若连基础物料也无，显示空状态「暂无可展示的优惠」 |

deep link 只完成用户交接；回到本站不推断领取、订单或支付结果。任何写工具需要审计与限流先行，再补独立授权和用户确认。P0a 不新增外部 MCP 工具、数据库迁移或对已上线 `promotion` 契约的扩展。
