import { test } from "node:test"
import assert from "node:assert/strict"
import { assertCanonicalOffer, compareOffers, isHandoffUrl, mapFakeMaterial } from "./canonical.mjs"

const policy = { httpsHosts: ["offers.example.test"], appSchemes: ["meituan"] }
const material = {
  vendor: "meituan",
  materialId: "sample-1",
  storeCode: "mt-001",
  productCode: "mt-sku-1",
  match: { merchant: "entity-001/store-001", item: "meal-001", spec: "1 serving/500g", cart: "basket-001" },
  pricing: { list: 3000, platformOff: 200, merchantOff: 100, expiresAt: "2027-01-01T00:00:00Z" },
  delivery: { cart: "cart-1", area: "area-1", slot: "lunch", feeBasis: "per-order", minimum: 1500, fee: 300 },
  voucher: { code: "coupon-1", face: 500, threshold: 2000, scope: "meal", stackable: false, expiresAt: "2027-01-02T00:00:00Z", copy: "synthetic" },
  jump: "meituan://coupon/123",
  observedAt: "2026-12-12T00:00:00Z",
}

test("fake adapter maps raw material to canonical item, price, coupon and provenance", () => {
  const offer = assertCanonicalOffer(mapFakeMaterial(material), policy)
  assert.equal(offer.price.payable_price_fen, 3000)
  assert.equal(offer.price.applied_coupon_discount_fen, 0)
  assert.equal(offer.coupon.claim_status, "unknown")
  assert.equal(offer.source.material_id, "sample-1")
  assert.equal(offer.price.price_collected_at, material.observedAt)
})

test("payable price without collection time fails the invariant", () => {
  const offer = mapFakeMaterial(material)
  delete offer.price.price_collected_at
  assert.throws(() => assertCanonicalOffer(offer, policy), /price_collected_at required/)
})

test("cross-platform offers without verified match are explicitly incomparable", () => {
  const left = mapFakeMaterial(material)
  const right = mapFakeMaterial({ ...material, vendor: "eleme", storeCode: "elm-888", productCode: "elm-9", match: { ...material.match, merchant: null } })
  const result = compareOffers(left, right, "2026-12-12T00:00:00Z")
  assert.equal(result.comparable, false)
  assert.equal(result.label, "不可比")
  assert.ok(result.reasons.includes("merchant_match_key"))
  assert.equal("cheaper_platform" in result, false)
})

test("verified cross-platform match may compare even when source ids differ", () => {
  const left = mapFakeMaterial(material)
  const right = mapFakeMaterial({ ...material, vendor: "eleme", storeCode: "elm-888", productCode: "elm-9", pricing: { ...material.pricing, list: 3200 }, delivery: { ...material.delivery, cart: "elm-cart-9" } })
  assert.deepEqual(compareOffers(left, right, "2026-12-12T00:00:00Z"), { comparable: true, cheaper_platform: "meituan" })
})

test("missing cross-platform basket relationship blocks ranking", () => {
  const left = mapFakeMaterial(material)
  const right = mapFakeMaterial({ ...material, vendor: "eleme", match: { ...material.match, cart: null } })
  const result = compareOffers(left, right, "2026-12-12T00:00:00Z")
  assert.equal(result.comparable, false)
  assert.ok(result.reasons.includes("cart_match_key"))
  assert.equal("cheaper_platform" in result, false)
})

test("coupon requires validity and claim state, including unknown for P0a", () => {
  const missingExpiry = mapFakeMaterial(material)
  delete missingExpiry.coupon.coupon_valid_until
  assert.throws(() => assertCanonicalOffer(missingExpiry, policy), /coupon_valid_until required/)
  const missingState = mapFakeMaterial(material)
  delete missingState.coupon.claim_status
  assert.throws(() => assertCanonicalOffer(missingState, policy), /coupon claim_status required/)
})

test("handoff link accepts approved app scheme or HTTPS host only", () => {
  assert.equal(isHandoffUrl("meituan://coupon/123", policy), true)
  assert.equal(isHandoffUrl("https://offers.example.test/coupon/123", policy), true)
  assert.equal(isHandoffUrl("javascript:alert(1)", policy), false)
  assert.equal(isHandoffUrl("meituan:coupon/123", policy), false)
  assert.equal(isHandoffUrl("https://offers.example.test/\nmalicious", policy), false)
  assert.equal(isHandoffUrl("https://other.example.test/coupon/123", policy), false)
  assert.equal(isHandoffUrl("https://user:pass@offers.example.test/coupon", policy), false)
})

test("expired quote is explicitly incomparable", () => {
  const left = mapFakeMaterial(material)
  const right = mapFakeMaterial({ ...material, vendor: "eleme" })
  const result = compareOffers(left, right, "2027-01-03T00:00:00Z")
  assert.equal(result.comparable, false)
  assert.ok(result.reasons.includes("price_expired"))
  assert.equal("cheaper_platform" in result, false)
})
