// @ts-check

/**
 * Aloha Discounts — Shopify Functions migration from Shopify Scripts.
 *
 * DISCOUNT PRIORITY (mirrors the original campaign order):
 *   1. Staff / Executive  (aloha-staff tag or permitted executive email)
 *   2. Partner            (matching email domain or aloha-partner tag)
 *   3. HOA                (hoa-accepted tag, subject to order-count / spend / unit limits)
 *   4. One-time           (one-time-discount-{pct} customer tag)
 *
 * NOT MIGRATED HERE — requires a separate Function type:
 *   • CouponBlocker       → cart.checkout.validation.run  (cannot reject codes in Discount Functions)
 *   • Bundle pricing      → cart.transform.run            (requires line splitting)
 *   • Line item properties → not supported in Discount Functions
 *
 * CONFIGURATION:
 *   All tunable values live in a JSON metafield at namespace "$app", key "config"
 *   on the discount.  The two top-level array keys productTagsToCheck and
 *   customerTagsToCheck are injected as GraphQL variables (via
 *   [extensions.input.variables] in shopify.extension.toml) so a single hasTags
 *   call per object can cover every tag we need — keeping query complexity low.
 *
 *   IMPORTANT: productTagsToCheck must include every value referenced in
 *   blockTagPrefixes, staffFreeBagTags, staffDiscountOverrideTags,
 *   partnerDiscountOverrideTags, and the literal blocking tags.
 *   customerTagsToCheck must include role tags, hoa-order-count-* tags, and
 *   one-time-discount-* tags.
 *
 * See test/cart_lines_discounts_generate_run.json for a full sample config.
 */

import { ProductDiscountSelectionStrategy } from '../generated/api';

// ─── Constants ───────────────────────────────────────────────────────────────

const ALOHA_VENDOR = "ALOHA Collection";
const HOA_ORDER_COUNT_PREFIX = "hoa-order-count-";
const ONE_TIME_DISCOUNT_PREFIX = "one-time-discount-";
const STAFF_OVERRIDE_PREFIX = "staff-discount-";
const PARTNER_OVERRIDE_PREFIX = "partner-discount-";

/** @type {import("../generated/api").CartLinesDiscountsGenerateRunResult} */
const EMPTY_RESULT = { operations: [] };

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * @param {import("../generated/api").CartLinesDiscountsGenerateRunInput} input
 * @returns {import("../generated/api").CartLinesDiscountsGenerateRunResult}
 */
export function cartLinesDiscountsGenerateRun(input) {
  const config = input.discount?.metafield?.jsonValue;
  if (!config) return EMPTY_RESULT;

  const { cart } = input;
  const buyer = cart.buyerIdentity;
  const customer = buyer?.customer;
  const customerEmail = (buyer?.email ?? "").toLowerCase();

  // ── Customer identification via tag map ───────────────────────────────────

  const customerTagMap = buildTagMap(customer?.customerTags);

  const isStaff         = !!customerTagMap["aloha-staff"];
  const isNewStaff      = !!customerTagMap["aloha-staff-new"];
  const hasFreeBagsTag  = !!customerTagMap["staff-free-bags"];
  const isHoa           = !!customerTagMap["hoa-accepted"];
  const isDefaultPartner = !!customerTagMap["aloha-partner"];

  const permittedExecEmails = config.staff?.permittedExecutiveEmails ?? [];
  const isExecutive = customerEmail.length > 0 && permittedExecEmails.includes(customerEmail);

  const partner = findPartner(
    customerEmail,
    isDefaultPartner,
    config.partners ?? [],
    config.defaultPartner ?? null
  );

  // HOA order count: find the matched hoa-order-count-N tag in the map
  const hoaOrderCount = extractPrefixCount(customerTagMap, HOA_ORDER_COUNT_PREFIX);

  // One-time discount amount: find the matched one-time-discount-N tag
  const oneTimeAmount = extractPrefixCount(customerTagMap, ONE_TIME_DISCOUNT_PREFIX);

  // ── HOA eligibility ───────────────────────────────────────────────────────

  const hoaCfg = config.hoa ?? {};
  const cartSubtotal = parseFloat(cart.cost.subtotalAmount.amount);
  const totalUnits = cart.lines.reduce((n, l) => n + l.quantity, 0);
  const isHoaEligible =
    isHoa &&
    hoaOrderCount < (hoaCfg.orderLimitCount ?? 10) &&
    totalUnits <= (hoaCfg.orderLimitUnits ?? 15) &&
    cartSubtotal <= (hoaCfg.orderLimitAmount ?? 500);

  // ── Determine discount mode ───────────────────────────────────────────────

  const mode = resolveMode(isStaff, isExecutive, partner, isHoaEligible, oneTimeAmount);
  if (!mode) return EMPTY_RESULT;

  // ── Free-bag pre-pass (staff / executive only) ────────────────────────────

  const staffCfg = config.staff ?? {};
  let freeBagsRemaining = 0;

  if (mode === "staff" || mode === "executive") {
    if (isNewStaff) {
      freeBagsRemaining = staffCfg.newStaffFreeBagQty ?? 5;
    } else if (hasFreeBagsTag) {
      freeBagsRemaining = staffCfg.freeBagQty ?? 2;
    }
  }

  // Sort lines descending by unit price for optimal free-bag allocation
  const sortedByPrice = [...cart.lines].sort(
    (a, b) =>
      parseFloat(b.cost.amountPerQuantity.amount) -
      parseFloat(a.cost.amountPerQuantity.amount)
  );

  /** @type {Map<string, number>} lineId → qty allocated as free bags */
  const freeBagClaims = new Map();

  if (freeBagsRemaining > 0) {
    for (const line of sortedByPrice) {
      if (freeBagsRemaining <= 0) break;
      if (line.merchandise.__typename !== "ProductVariant") continue;

      const productTagMap = buildTagMap(line.merchandise.product.productTags);

      // Must have a free-bag-eligible product tag and not be a capsule product
      if (!checkFreeBagEligible(productTagMap, config)) continue;
      if (checkCapsuleTag(productTagMap, config)) continue;

      const qty = Math.min(line.quantity, freeBagsRemaining);
      freeBagClaims.set(line.id, qty);
      freeBagsRemaining -= qty;
    }
  }

  // ── Build discount candidates ─────────────────────────────────────────────

  const candidates = [];

  // Emit a 100% candidate for each free-bag allocation
  for (const [lineId, qty] of freeBagClaims) {
    candidates.push({
      message: "Mahalo! Free bag.",
      targets: [{ cartLine: { id: lineId, quantity: qty } }],
      value: { percentage: { value: 100 } },
    });
  }

  // Emit the mode-specific discount for each eligible line
  for (const line of cart.lines) {
    if (line.merchandise.__typename !== "ProductVariant") continue;

    const product = line.merchandise.product;

    // Vendor and gift card gate
    if (product.vendor !== ALOHA_VENDOR) continue;
    if (product.isGiftCard) continue;

    const productTagMap = buildTagMap(product.productTags);

    // Global "no discounts" literal tag
    if (productTagMap["no-discounts"]) continue;

    // How many units of this line are NOT already covered by free bags?
    const freeBagQty = freeBagClaims.get(line.id) ?? 0;
    const remainingQty = line.quantity - freeBagQty;
    if (remainingQty <= 0) continue;

    const candidate = buildCandidate(line, productTagMap, remainingQty, mode, {
      staffCfg,
      hoaCfg,
      partner,
      oneTimeAmount,
      isExecutive,
      config,
    });

    if (candidate) candidates.push(candidate);
  }

  if (candidates.length === 0) return EMPTY_RESULT;

  return {
    operations: [
      {
        productDiscountsAdd: {
          candidates,
          // ALL applies every candidate; since each targets a unique line
          // (or a specific quantity slice), there is no conflict.
          selectionStrategy: ProductDiscountSelectionStrategy.All,
        },
      },
    ],
  };
}

// ─── Discount candidate builder ───────────────────────────────────────────────

/**
 * @param {object} line
 * @param {Record<string,boolean>} productTagMap
 * @param {number} qty
 * @param {string} mode
 * @param {object} ctx
 * @returns {object|null}
 */
function buildCandidate(line, productTagMap, qty, mode, ctx) {
  const { staffCfg, hoaCfg, partner, oneTimeAmount, isExecutive, config } = ctx;

  switch (mode) {
    case "executive":
    case "staff": {
      if (productTagMap["no-staff-discount"] && !isExecutive) return null;
      // For staff, capsule:: blocking does NOT apply (mirrors original script)

      const baseDiscount = isExecutive ? 100 : (staffCfg.discount ?? 60);
      const override = extractTagPrefixValue(
        productTagMap, STAFF_OVERRIDE_PREFIX, config.staffDiscountOverrideTags ?? []
      );
      const effective  = override > 0 ? override : baseDiscount;
      const percentage = isExecutive ? 100 : calculateBestDiscount(line, effective);
      if (percentage <= 0) return null;

      const label = isExecutive ? "Executive discount -" : "Staff Discount -";
      const note  = !isExecutive && percentage !== baseDiscount ? " (adjusted sale item)" : "";
      return {
        message: `${label} ${percentage.toFixed(1)}%${note}`,
        targets: [{ cartLine: { id: line.id, quantity: qty } }],
        value: { percentage: { value: percentage } },
      };
    }

    case "partner": {
      if (productTagMap["no-partner-discount"]) return null;
      if (checkCapsuleTag(productTagMap, config)) return null;

      const baseDiscount = partner.discount ?? 20;
      const override = extractTagPrefixValue(
        productTagMap, PARTNER_OVERRIDE_PREFIX, config.partnerDiscountOverrideTags ?? []
      );
      const effective  = override > 0 ? override : baseDiscount;
      const percentage = calculateBestDiscount(line, effective);
      if (percentage <= 0) return null;

      const note = percentage !== baseDiscount ? " (adjusted sale item)" : "";
      return {
        message: `Partner Discount - ${percentage.toFixed(1)}%${note}`,
        targets: [{ cartLine: { id: line.id, quantity: qty } }],
        value: { percentage: { value: percentage } },
      };
    }

    case "hoa": {
      if (productTagMap["no-hoa-discount"]) return null;
      if (productTagMap["promo::lucky11"] || productTagMap["on-sale"]) return null;

      const hoaDiscount = hoaCfg.discount ?? 40;
      const percentage  = calculateBestDiscount(line, hoaDiscount);
      if (percentage <= 0) return null;

      const note = percentage !== hoaDiscount ? " (adjusted sale item)" : "";
      return {
        message: `HOA Member Discount - ${hoaDiscount}%${note}`,
        targets: [{ cartLine: { id: line.id, quantity: qty } }],
        value: { percentage: { value: percentage } },
      };
    }

    case "oneTime": {
      // Only apply to full-price items (no compare-at price)
      const compareAt = line.cost.compareAtAmountPerQuantity?.amount;
      if (compareAt && parseFloat(compareAt) > 0) return null;

      return {
        message: `One-time discount of ${oneTimeAmount}%`,
        targets: [{ cartLine: { id: line.id, quantity: qty } }],
        value: { percentage: { value: oneTimeAmount } },
      };
    }

    default:
      return null;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Convert a hasTags result into a plain object for O(1) tag lookups.
 * Only matched tags (hasTag === true) are present as keys.
 *
 * @param {Array<{tag: string, hasTag: boolean}>|null|undefined} tagInfo
 * @returns {Record<string, boolean>}
 */
function buildTagMap(tagInfo) {
  const map = /** @type {Record<string,boolean>} */ ({});
  for (const entry of tagInfo ?? []) {
    if (entry.hasTag) map[entry.tag] = true;
  }
  return map;
}

/**
 * Find the first key in tagMap that starts with `prefix` and parse its numeric suffix.
 * Used for hoa-order-count-N and one-time-discount-N customer tags.
 *
 * @param {Record<string, boolean>} tagMap
 * @param {string} prefix
 * @returns {number}  0 if not found
 */
function extractPrefixCount(tagMap, prefix) {
  const key = Object.keys(tagMap).find((t) => t.startsWith(prefix));
  if (!key) return 0;
  return parseInt(key.slice(prefix.length), 10) || 0;
}

/**
 * Find the first override tag (from the known list) that is present in the
 * product tag map, and parse its numeric discount percentage.
 *
 * @param {Record<string, boolean>} productTagMap
 * @param {string} prefix
 * @param {string[]} overrideTags
 * @returns {number}  0 if no override
 */
function extractTagPrefixValue(productTagMap, prefix, overrideTags) {
  const matched = overrideTags.find((t) => t.startsWith(prefix) && !!productTagMap[t]);
  if (!matched) return 0;
  return parseInt(matched.slice(prefix.length), 10) || 0;
}

/** @param {Record<string,boolean>} productTagMap @param {object} config */
function checkCapsuleTag(productTagMap, config) {
  return (config.blockTagPrefixes ?? []).some((p) => !!productTagMap[p]);
}

/** @param {Record<string,boolean>} productTagMap @param {object} config */
function checkFreeBagEligible(productTagMap, config) {
  return (config.staffFreeBagTags ?? []).some((t) => !!productTagMap[t]);
}

/**
 * Determine which discount mode applies to this customer.
 * Priority mirrors the Ruby campaign order: staff → partner → HOA → one-time.
 *
 * @param {boolean} isStaff
 * @param {boolean} isExecutive
 * @param {object|null} partner
 * @param {boolean} isHoaEligible
 * @param {number} oneTimeAmount
 * @returns {string|null}
 */
function resolveMode(isStaff, isExecutive, partner, isHoaEligible, oneTimeAmount) {
  if (isExecutive)        return "executive";
  if (isStaff)            return "staff";
  if (partner)            return "partner";
  if (isHoaEligible)      return "hoa";
  if (oneTimeAmount > 0)  return "oneTime";
  return null;
}

/**
 * Find a matching partner config by email domain, then fall back to the
 * default partner tag.
 *
 * @param {string} email
 * @param {boolean} isDefaultPartner
 * @param {Array<{emailDomain: string, discount: number, active?: boolean}>} partners
 * @param {{discount: number, active?: boolean}|null} defaultPartner
 * @returns {object|null}
 */
function findPartner(email, isDefaultPartner, partners, defaultPartner) {
  const match = partners.find(
    (p) => p.active !== false && email.includes(p.emailDomain.toLowerCase())
  );
  if (match) return match;
  if (isDefaultPartner && defaultPartner?.active !== false) return defaultPartner;
  return null;
}

/**
 * Mirrors CalculateBestDiscount from the original Ruby script.
 *
 * When an item is already on sale (compare-at > current price), we recalculate
 * the effective percentage against the current price so the final price is the
 * same as applying the discount to the compare-at price.
 *
 * Returns 0 when the sale price is already at or below the discounted
 * compare-at price (the sale beats the manual discount — don't apply).
 *
 * @param {object} line
 * @param {number} appliedDiscount  percentage (0–100)
 * @returns {number}
 */
function calculateBestDiscount(line, appliedDiscount) {
  const compareAtStr = line.cost.compareAtAmountPerQuantity?.amount;
  const currentPrice = parseFloat(line.cost.amountPerQuantity.amount);

  if (!compareAtStr || currentPrice === 0) return appliedDiscount;

  const compareAtPrice = parseFloat(compareAtStr);
  if (compareAtPrice === 0 || compareAtPrice <= currentPrice) return appliedDiscount;

  const targetPrice = compareAtPrice * (1 - appliedDiscount / 100);

  if (targetPrice >= currentPrice) return 0;

  return Math.round((100 - (targetPrice / currentPrice) * 100) * 10) / 10;
}
