// Offline contract prototype for P0a. No network, credentials, or production routes.
const CLAIM_STATUSES = new Set(["unknown", "unclaimed", "claimed"])

function validTime(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
}

export function isHandoffUrl(value, policy) {
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return false
  try {
    const url = new URL(value)
    if (url.username || url.password || url.hash) return false
    if (url.protocol === "https:") return policy.httpsHosts.includes(url.hostname)
    return value.startsWith(`${url.protocol}//`) && Boolean(url.hostname) && policy.appSchemes.includes(url.protocol.slice(0, -1))
  }
  catch {
    return false
  }
}

export function assertCanonicalOffer(offer, linkPolicy) {
  if (!offer || !offer.item || !offer.price || !offer.coupon || !offer.source) throw new Error("canonical fields missing")
  if (!validTime(offer.price.price_collected_at)) throw new Error("price_collected_at required")
  if (offer.price.price_valid_until !== null && !validTime(offer.price.price_valid_until)) throw new Error("price_valid_until invalid")
  if (!validTime(offer.coupon.coupon_valid_until)) throw new Error("coupon_valid_until required")
  if (!CLAIM_STATUSES.has(offer.coupon.claim_status)) throw new Error("coupon claim_status required")
  for (const field of ["face_value_fen", "threshold_fen"]) {
    if (!Number.isSafeInteger(offer.coupon[field]) || offer.coupon[field] < 0) throw new Error(`coupon ${field} invalid`)
  }
  if (!isHandoffUrl(offer.handoff_url, linkPolicy)) throw new Error("handoff_url rejected")
  if (offer.source.platform !== offer.item.platform || !validTime(offer.source.collected_at)) throw new Error("source invalid")
  for (const field of ["list_price_fen", "platform_discount_fen", "merchant_discount_fen", "applied_coupon_discount_fen", "payable_price_fen"]) {
    if (!Number.isSafeInteger(offer.price[field]) || offer.price[field] < 0) throw new Error(`${field} invalid`)
  }
  if (!Number.isSafeInteger(offer.fulfillment.delivery_fee_fen) || offer.fulfillment.delivery_fee_fen < 0) throw new Error("delivery_fee_fen invalid")
  const expected = offer.price.list_price_fen - offer.price.platform_discount_fen - offer.price.merchant_discount_fen
    - offer.price.applied_coupon_discount_fen + offer.fulfillment.delivery_fee_fen
  if (expected !== offer.price.payable_price_fen) throw new Error("payable_price_fen inconsistent")
  return offer
}

export function compareOffers(left, right, asOf = new Date().toISOString()) {
  if (!validTime(asOf)) throw new Error("asOf invalid")
  const reasons = []
  for (const field of ["merchant_match_key", "item_match_key", "spec_fingerprint"]) {
    if (!left.item[field] || !right.item[field] || left.item[field] !== right.item[field]) reasons.push(field)
  }
  for (const field of ["cart_match_key", "delivery_area", "delivery_slot", "delivery_fee_basis", "min_order_fen"]) {
    if (left.fulfillment[field] == null || right.fulfillment[field] == null || left.fulfillment[field] !== right.fulfillment[field]) reasons.push(field)
  }
  if (!left.price.currency || left.price.currency !== right.price.currency) reasons.push("currency")
  if (!validTime(left.price.price_collected_at) || !validTime(right.price.price_collected_at)) reasons.push("price_collected_at")
  if (!validTime(left.coupon.coupon_valid_until) || !validTime(right.coupon.coupon_valid_until)) reasons.push("coupon_valid_until")
  if (!CLAIM_STATUSES.has(left.coupon.claim_status) || !CLAIM_STATUSES.has(right.coupon.claim_status)) reasons.push("claim_status")
  if (!validTime(left.price.price_valid_until) || !validTime(right.price.price_valid_until)) reasons.push("price_valid_until")
  else if (Date.parse(left.price.price_valid_until) <= Date.parse(asOf) || Date.parse(right.price.price_valid_until) <= Date.parse(asOf)) reasons.push("price_expired")
  if (reasons.length) return { comparable: false, reasons, label: "不可比" }
  return {
    comparable: true,
    cheaper_platform: left.price.payable_price_fen <= right.price.payable_price_fen ? left.item.platform : right.item.platform,
  }
}

// Synthetic adapter: its raw shape is deliberately platform-specific.
export function mapFakeMaterial(raw) {
  const offer = {
    item: {
      platform: raw.vendor,
      shop_id: raw.storeCode,
      sku_id: raw.productCode,
      merchant_match_key: raw.match.merchant,
      item_match_key: raw.match.item,
      spec_fingerprint: raw.match.spec,
    },
    price: {
      list_price_fen: raw.pricing.list,
      platform_discount_fen: raw.pricing.platformOff,
      merchant_discount_fen: raw.pricing.merchantOff,
      applied_coupon_discount_fen: 0, // P0a cannot verify user-level eligibility.
      payable_price_fen: raw.pricing.list - raw.pricing.platformOff - raw.pricing.merchantOff + raw.delivery.fee,
      currency: "CNY",
      price_collected_at: raw.observedAt,
      price_valid_until: raw.pricing.expiresAt,
    },
    fulfillment: {
      platform_cart_id: raw.delivery.cart,
      cart_match_key: raw.match.cart,
      delivery_area: raw.delivery.area,
      delivery_slot: raw.delivery.slot,
      delivery_fee_basis: raw.delivery.feeBasis,
      min_order_fen: raw.delivery.minimum,
      delivery_fee_fen: raw.delivery.fee,
    },
    coupon: {
      coupon_id: raw.voucher.code,
      face_value_fen: raw.voucher.face,
      threshold_fen: raw.voucher.threshold,
      scope: raw.voucher.scope,
      stackable: raw.voucher.stackable,
      coupon_valid_until: raw.voucher.expiresAt,
      claim_status: "unknown",
    },
    handoff_url: raw.jump,
    source: { platform: raw.vendor, material_id: raw.materialId, collected_at: raw.observedAt, untrusted_fields: ["title", "voucher.copy"] },
  }
  return offer
}
