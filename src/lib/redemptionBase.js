/**
 * Points may only pay for the NON-GAS part of a cart. Mirrors
 * backend/src/modules/loyalty/redemptionBase.js -- the server re-checks the
 * same rule at merge, so keep the two in sync or redemptions the till
 * allowed will be rejected on upload.
 *
 * Gas = cylinder lines (refill/complete carry a cylinder_brand_id), top-ups,
 * lines with neither product nor brand, and products whose business_type is
 * gas/accessory (what the Gas tab sells alongside cylinders).
 */

const GAS_ITEM_TYPES = new Set(["refill", "complete", "cylinder_topup"]);
export const GAS_BUSINESS_TYPES = new Set(["gas", "accessory"]);

const round2 = (value) => parseFloat((Number(value) || 0).toFixed(2));

export function isGasLine(line, gasProductIds = new Set()) {
  if (!line) return false;
  if (line.cylinder_brand_id || line.is_brand) return true;
  if (line.item_type && GAS_ITEM_TYPES.has(line.item_type)) return true;
  if (!line.product_id) return true;
  return gasProductIds.has(Number(line.product_id));
}

export function computeEligibleBase(lines = [], gasProductIds = new Set()) {
  return round2(
    lines
      .filter((line) => !isGasLine(line, gasProductIds))
      .reduce((sum, line) => sum + (Number(line.line_total) || 0), 0),
  );
}

/** Cap = min(eligible_base, max_redemption_percent of eligible_base). */
export function computeRedemptionCap(eligibleBase, maxRedemptionPercent = 50) {
  const base = Math.max(0, Number(eligibleBase) || 0);
  const percent = Math.min(100, Math.max(0, Number(maxRedemptionPercent) || 0));
  return round2(Math.min(base, (base * percent) / 100));
}

/** Gas-side product ids from the cached catalogue (works offline). */
export function gasProductIdsFrom(products = []) {
  return new Set(
    products
      .filter((product) => GAS_BUSINESS_TYPES.has(product.business_type))
      .map((product) => Number(product.id)),
  );
}
