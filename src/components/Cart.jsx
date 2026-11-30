import { useState, memo, useEffect, useMemo } from "react";
import {
  updateSaleItem,
  removeSaleItem,
  applySaleDiscount,
} from "../lib/saleOperations";
import { useCart } from "../contexts/CartContext";
import { getCustomerPoints, getLoyaltyConfig, getRewards, redeemReward, getStoredStaff } from "../lib/api";
import { redeemLocalPoints } from "../lib/db/syncQueue";
import { getByIndex } from "../lib/db/indexedDb";
import { getCachedProducts } from "../lib/cache/catalogCache";
import { computeEligibleBase, computeRedemptionCap, gasProductIdsFrom } from "../lib/redemptionBase";
import QuantityStepper from "./QuantityStepper";
import SupervisorPinModal from "./SupervisorPinModal";
import { IconShoppingCart, IconX } from "@tabler/icons-react";

const formatKes = (amount) =>
  `KES ${parseFloat(amount).toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const CartItem = memo(function CartItem({ item, saleId, onUpdate, onRemove }) {
  const [isUpdating, setIsUpdating] = useState(false);
  const [itemError, setItemError] = useState("");
  const isWeighted = item.pricing_type === "weighted";
  // Weighted lines are edited as a KES amount (kg is derived); the input is
  // committed on blur/Enter so we don't hit IDB on every keystroke.
  const [amountInput, setAmountInput] = useState(
    isWeighted ? Number(item.line_total).toFixed(2) : "",
  );

  // Re-sync when the line changes from elsewhere (e.g. same product re-added
  // from the catalog bumps quantity and line_total).
  useEffect(() => {
    if (isWeighted) setAmountInput(Number(item.line_total).toFixed(2));
  }, [isWeighted, item.line_total]);

  const commitAmount = () => {
    const num = parseFloat(amountInput);
    if (!Number.isFinite(num) || num <= 0 || !item.unit_price) {
      setAmountInput(Number(item.line_total).toFixed(2));
      return;
    }
    // Same 5dp kg convention as the product card — keeps the typed amount
    // exact; enforce the 0.1 kg minimum.
    const qty = parseFloat((num / item.unit_price).toFixed(5));
    if (qty < 0.1) {
      setItemError("Minimum sellable quantity is 0.1 kg");
      setAmountInput(Number(item.line_total).toFixed(2));
      return;
    }
    if (qty !== item.quantity) {
      handleQtyChange(qty);
    } else {
      setAmountInput(num.toFixed(2));
    }
  };

  const handleQtyChange = async (qty) => {
    if (!Number.isFinite(qty) || qty <= 0) return;
    setIsUpdating(true);
    setItemError("");
    try {
      await updateSaleItem(
        item.local_id || item.id,
        qty,
        item.unit_price,
        saleId,
      );
      onUpdate(item.id, qty);
    } catch (err) {
      setItemError(err.message || "Failed to update quantity");
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRemove = async () => {
    setItemError("");
    try {
      await removeSaleItem(item.local_id || item.id, saleId);
      onRemove(item.id);
    } catch (err) {
      setItemError(err.message || "Failed to remove item");
    }
  };

  return (
    <div className="flex flex-col gap-2 p-3 min-w-0 rounded-xl bg-surface1 border border-borderColor">
      <div className="min-w-0 w-full">
        <p className="text-textPrimary font-semibold text-sm truncate" title={item.product_name}>
          {item.product_name}
        </p>
        <p className="text-textMuted text-xs mt-0.5">
          {formatKes(item.unit_price)} each
        </p>
      </div>

      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 w-full min-w-0">
        {isWeighted ? (
          <div className="flex flex-col gap-1 min-w-0">
            <div className="inline-flex items-center rounded-lg border border-borderColor bg-surface2 focus-within:border-primary overflow-hidden">
              <span className="pl-2 pr-1 text-textMuted text-xs font-semibold select-none">KES</span>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step={10}
                value={amountInput}
                disabled={isUpdating}
                onChange={(e) => setAmountInput(e.target.value)}
                onBlur={commitAmount}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                aria-label={`Amount in KES for ${item.product_name}`}
                className="w-24 bg-transparent py-1.5 pr-2 text-right text-textPrimary font-semibold text-sm focus:outline-none appearance-none m-0 disabled:opacity-50"
              />
            </div>
            <p className="text-textMuted text-xs whitespace-nowrap">
              {Number(item.quantity).toFixed(3)} kg × {Number(item.unit_price)}/kg
            </p>
          </div>
        ) : (
          <QuantityStepper
            value={item.quantity}
            onChange={handleQtyChange}
            min={0.1}
            step={1}
            size="sm"
          />
        )}
        <div className="flex flex-col items-end gap-1 min-w-0">
          <p className="text-textPrimary font-bold text-sm text-right whitespace-nowrap">
            {formatKes(item.line_total)}
          </p>
          <button
            type="button"
            onClick={handleRemove}
            title="Remove item"
            aria-label={`Remove ${item.product_name}`}
            className="w-10 h-10 flex items-center justify-center rounded-lg text-textMuted hover:text-danger hover:bg-danger/10 transition-colors shrink-0">
            <IconX size={18} stroke={2} aria-hidden="true" />
          </button>
        </div>
      </div>
      {itemError && (
        <p className="text-danger text-xs font-semibold" role="alert">{itemError}</p>
      )}
    </div>
  );
});

export default function Cart({ canRedeemPoints }) {
  const {
    saleId,
    saleLocalId,
    items,
    subtotal,
    discountAmount,
    total,
    customer,
    removeItem,
    updateItem,
    setDiscountAmount,
  } = useCart();
  // Supervisors/admins are the approvers: they discount/redeem/exchange
  // directly. Everyone else needs a supervisor PIN (online only) unless they
  // hold the standing can_redeem_points permission for redemptions.
  const staff = useMemo(() => getStoredStaff(), []);
  const isApprover = staff?.role === "admin" || staff?.role === "supervisor";
  const hasStandingRedeem = isApprover || Boolean(canRedeemPoints);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [pinRequest, setPinRequest] = useState(null);
  const [gasProductIds, setGasProductIds] = useState(() => new Set());
  const [redeemedKes, setRedeemedKes] = useState(0);
  const [showDiscountUI, setShowDiscountUI] = useState(false);
  const [discountInput, setDiscountInput] = useState("");
  const [discountType, setDiscountType] = useState("fixed");
  const [discountError, setDiscountError] = useState("");
  const [showRedeemUI, setShowRedeemUI] = useState(false);
  const [redeemInput, setRedeemInput] = useState("");
  const [pointsBalance, setPointsBalance] = useState(null);
  const [redemptionRate, setRedemptionRate] = useState(5);
  const [maxRedemptionPercent, setMaxRedemptionPercent] = useState(50);
  const [redeemLoading, setRedeemLoading] = useState(false);
  const [redeemError, setRedeemError] = useState("");
  const [showRewardUI, setShowRewardUI] = useState(false);
  const [rewards, setRewards] = useState([]);
  const [rewardLoading, setRewardLoading] = useState(false);
  const [rewardError, setRewardError] = useState("");

  // Reset per-sale UI state when a new sale starts or customer is removed.
  useEffect(() => {
    setShowDiscountUI(false);
    setDiscountInput("");
    setDiscountError("");
    setShowRedeemUI(false);
    setRedeemInput("");
    setRedeemError("");
    setShowRewardUI(false);
    setRewardError("");
    setPinRequest(null);
  }, [saleLocalId, customer?.id]);

  // Points already redeemed on this sale count against its cap — reload the
  // queued ledger entries (not just this session's) so a remounted till can't
  // locally exceed the cap.
  useEffect(() => {
    let cancelled = false;
    getByIndex("points_ledger", "sale_local_id", saleLocalId)
      .then((entries) => {
        if (cancelled) return;
        const redeemed = (entries || [])
          .filter((e) => e.type === "redeem")
          .reduce((sum, e) => sum + Number(e.kes_value || 0), 0);
        setRedeemedKes(redeemed);
      })
      .catch(() => { if (!cancelled) setRedeemedKes(0); });
    return () => { cancelled = true; };
  }, [saleLocalId]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // Gas-tab products (accessories) are excluded from the redemption base;
  // their business_type lives in the cached catalogue, not on the cart line.
  useEffect(() => {
    let cancelled = false;
    getCachedProducts()
      .then((products) => { if (!cancelled) setGasProductIds(gasProductIdsFrom(products)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [items.length]);

  // Visible to every staff member when a customer is attached; who needs a
  // supervisor PIN is decided at redeem time.
  useEffect(() => {
    if (customer?.id && online) {
      getCustomerPoints(customer.id)
        .then((data) => setPointsBalance(data.balance))
        .catch(() => setPointsBalance(null));
    } else if (!customer?.id) {
      setPointsBalance(null);
    }
  }, [customer?.id, online]);

  useEffect(() => {
    if (online) {
      getLoyaltyConfig()
        .then((config) => {
          setRedemptionRate(parseFloat(config.redemption_rate_kes));
          setMaxRedemptionPercent(parseFloat(config.max_redemption_percent ?? 50));
        })
        .catch(() => {});
    }
  }, [online]);

  useEffect(() => {
    if (online) getRewards().then(setRewards).catch(() => setRewards([]));
  }, [online]);

  // Points only cover the non-gas part of the cart (lib/redemptionBase.js,
  // mirrored and re-checked on the server).
  const eligibleBase = computeEligibleBase(items, gasProductIds);
  const redemptionCap = computeRedemptionCap(eligibleBase, maxRedemptionPercent);
  const maxRedeemableKes = Math.max(0, parseFloat((redemptionCap - redeemedKes).toFixed(2)));

  const requestApproval = (request) => {
    if (!navigator.onLine) return false;
    setPinRequest(request);
    return true;
  };

  const doRedeem = async (points, kesValue, approval = {}) => {
    setRedeemLoading(true);
    setRedeemError("");
    try {
      const result = await redeemLocalPoints(saleLocalId, customer.id, points, kesValue, approval);
      if (result && result.sale) {
        setDiscountAmount(parseFloat(result.sale.discount_amount));
        setPointsBalance((balance) => (balance === null ? balance : balance - points));
        setRedeemedKes((value) => parseFloat((value + kesValue).toFixed(2)));
        setShowRedeemUI(false);
        setRedeemInput("");
      }
    } catch (err) {
      setRedeemError(err.message || "Failed to redeem points");
    } finally {
      setRedeemLoading(false);
    }
  };

  const handleRedeem = async () => {
    const points = parseInt(redeemInput);
    if (isNaN(points) || points <= 0) {
      setRedeemError("Enter a valid number of points");
      return;
    }
    if (pointsBalance !== null && points > pointsBalance) {
      setRedeemError(`Insufficient points. Balance: ${pointsBalance}`);
      return;
    }
    if (eligibleBase <= 0) {
      setRedeemError("Points can't be redeemed on gas -- add non-gas items to redeem.");
      return;
    }
    const kesValue = parseFloat((points * redemptionRate).toFixed(2));
    if (kesValue > maxRedeemableKes) {
      setRedeemError(
        `Redemption value KES ${kesValue.toFixed(2)} exceeds the ${maxRedemptionPercent}% cap (max KES ${maxRedeemableKes.toFixed(2)} on a KES ${eligibleBase.toFixed(2)} non-gas base)`,
      );
      return;
    }

    if (hasStandingRedeem) {
      await doRedeem(points, kesValue);
      return;
    }
    const opened = requestApproval({
      title: "Approve points redemption",
      description: `${points} pts (${formatKes(kesValue)}) for ${customer?.name || "this customer"}.`,
      context: { action: "points_redemption", saleLocalId, customerId: customer.id, amount: kesValue },
      onApprove: ({ approver, approvalToken }) =>
        doRedeem(points, kesValue, { approvalToken, approvedByStaffId: approver?.id }),
    });
    if (!opened) setRedeemError("Redeeming points needs a supervisor approval, which needs a connection.");
  };

  const doApplyDiscount = async (finalDiscount, approval = {}) => {
    try {
      const sale = await applySaleDiscount(saleId, saleLocalId, finalDiscount, approval);
      if (sale) setDiscountAmount(parseFloat(sale.discount_amount));
      setShowDiscountUI(false);
      setDiscountInput("");
      setDiscountError("");
    } catch (err) {
      setDiscountError(err.message || "Failed to apply discount");
    }
  };

  const handleApplyDiscount = async () => {
    const amount = parseFloat(discountInput);
    if (isNaN(amount) || amount < 0) {
      setDiscountError("Enter a valid discount amount");
      return;
    }

    let finalDiscount = amount;
    if (discountType === "percentage") {
      if (amount > 100) {
        setDiscountError("Percentage must be between 0 and 100");
        return;
      }
      finalDiscount = (subtotal * amount) / 100;
    }
    finalDiscount = parseFloat(finalDiscount.toFixed(2));

    if (finalDiscount > subtotal) {
      setDiscountError("Discount can't be more than the subtotal");
      return;
    }

    setDiscountError("");
    if (isApprover || finalDiscount === 0) {
      await doApplyDiscount(finalDiscount);
      return;
    }
    const opened = requestApproval({
      title: "Approve manual discount",
      description: `${formatKes(finalDiscount)} off a ${formatKes(subtotal)} sale.`,
      context: { action: "discount", saleLocalId, amount: finalDiscount },
      onApprove: ({ approver, approvalToken }) =>
        doApplyDiscount(finalDiscount, { approvalToken, approvedByStaffId: approver?.id }),
    });
    if (!opened) setDiscountError("Discounts need a supervisor approval, which needs a connection.");
  };

  const doRewardRedeem = async (reward, approvalToken = null) => {
    setRewardLoading(true); setRewardError("");
    try {
      const result = await redeemReward(reward.id, customer.id, approvalToken);
      setPointsBalance(result.balanceAfter);
      setRewards((current) => current.map((item) => item.id === reward.id ? { ...item, stock_qty: item.stock_qty - 1 } : item));
      setRewardError(`${reward.name} redeemed and handed to the customer.`);
    } catch (err) { setRewardError(err.message || "Could not redeem reward."); }
    finally { setRewardLoading(false); }
  };

  const handleRewardRedeem = async (reward) => {
    if (hasStandingRedeem) {
      await doRewardRedeem(reward);
      return;
    }
    const opened = requestApproval({
      title: "Approve reward redemption",
      description: `${reward.name} (${reward.points_cost} pts) for ${customer?.name || "this customer"}.`,
      context: { action: "reward_redemption", customerId: customer.id },
      onApprove: ({ approvalToken }) => doRewardRedeem(reward, approvalToken),
    });
    if (!opened) setRewardError("Rewards need a connection.");
  };

  const discountBlockedOffline = !isApprover && !online;
  const redeemBlockedOffline = !hasStandingRedeem && !online;

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <h2 className="text-textSecondary text-xs font-semibold uppercase tracking-wide mb-4">
        Cart
      </h2>

      {items.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-textMuted py-8">
          <IconShoppingCart size={40} stroke={1.5} className="mb-3" aria-hidden="true" />
          <p className="text-sm font-medium">Cart is empty</p>
          <p className="text-xs mt-1">Add products to get started</p>
        </div>
      ) : (
        <>
          <div className="space-y-2 pr-1 mb-4">
            {items.map((item) => (
              <CartItem
                key={item.id}
                item={item}
                saleId={saleId}
                onUpdate={updateItem}
                onRemove={removeItem}
              />
            ))}
          </div>

          <div className="space-y-3">
            <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-textSecondary">Subtotal</span>
                <span className="text-textPrimary font-medium">{formatKes(subtotal)}</span>
              </div>

              {discountAmount > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-warning">Discount</span>
                  <span className="text-warning font-medium">
                    -{formatKes(discountAmount)}
                  </span>
                </div>
              )}

              <div className="flex justify-between text-base pt-2 border-t border-borderColor">
                <span className="text-textPrimary font-bold">Total</span>
                <span className="text-textPrimary font-bold text-lg">{formatKes(total)}</span>
              </div>
            </div>

            {showDiscountUI ? (
              <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-2">
                <div className="flex gap-2">
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    value={discountInput}
                    onChange={(e) => setDiscountInput(e.target.value)}
                    placeholder="Amount"
                    className="flex-1 px-3 py-2 rounded-xl bg-surface2 border border-borderColor text-textPrimary placeholder:text-textMuted focus:outline-none focus:border-primary text-sm"
                  />
                  <select
                    value={discountType}
                    onChange={(e) => setDiscountType(e.target.value)}
                    className="px-3 py-2 rounded-xl bg-surface2 border border-borderColor text-textPrimary text-sm focus:outline-none focus:border-primary">
                    <option value="fixed">KES</option>
                    <option value="percentage">%</option>
                  </select>
                </div>
                {discountError && (
                  <p className="text-danger text-xs font-semibold" role="alert">{discountError}</p>
                )}
                <div className="flex gap-2">
                  <button
                    onClick={handleApplyDiscount}
                    className="flex-1 py-2 rounded-xl bg-primary text-onPrimary text-sm font-semibold hover:bg-primaryDark transition-colors active:scale-[0.98]">
                    Apply
                  </button>
                  <button
                    onClick={() => { setShowDiscountUI(false); setDiscountError(""); }}
                    className="flex-1 py-2 rounded-xl border border-borderColor bg-surface2 text-textSecondary text-sm font-semibold hover:bg-surface3 hover:text-textPrimary transition-colors active:scale-[0.98]">
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                <button
                  onClick={() => setShowDiscountUI(true)}
                  disabled={discountBlockedOffline}
                  title={discountBlockedOffline ? "Discounts need a supervisor approval, which needs a connection" : undefined}
                  className="w-full py-2.5 rounded-xl border border-borderColor bg-surface1 text-textSecondary text-sm font-semibold hover:bg-surface3 hover:text-textPrimary transition-colors active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed">
                  Apply Discount{!isApprover && !discountBlockedOffline ? " (needs supervisor)" : ""}
                </button>
                {discountBlockedOffline && (
                  <p className="text-textMuted text-xs">
                    Offline -- discounts need a supervisor PIN, which needs a connection.
                  </p>
                )}
              </div>
            )}

            {customer?.id && pointsBalance !== null && pointsBalance > 0 && (
              showRedeemUI ? (
                <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-2">
                  <div className="flex justify-between text-xs text-textMuted">
                    <span>Available: {pointsBalance} pts</span>
                    <span>Rate: 1 pt = KES {redemptionRate}</span>
                  </div>
                  <p className="text-textMuted text-xs">
                    Non-gas items (eligible base): {formatKes(eligibleBase)}
                  </p>
                  <p className="text-textMuted text-xs">
                    {eligibleBase > 0
                      ? `Max redeemable on this sale: KES ${maxRedeemableKes.toFixed(2)} (${maxRedemptionPercent}% of the eligible base)`
                      : "Points can't be redeemed on gas -- add non-gas items to redeem."}
                  </p>
                  {!hasStandingRedeem && (
                    <p className="text-warning text-xs font-semibold">Needs a supervisor PIN to redeem.</p>
                  )}
                  <input
                    type="number"
                    min="1"
                    max={pointsBalance}
                    value={redeemInput}
                    onChange={(e) => setRedeemInput(e.target.value)}
                    placeholder="Points to redeem"
                    className="w-full px-3 py-2 rounded-xl bg-surface2 border border-borderColor text-textPrimary placeholder:text-textMuted focus:outline-none focus:border-primary text-sm"
                  />
                  {redeemInput && !isNaN(parseInt(redeemInput)) && (
                    <p className="text-textSecondary text-xs">
                      = KES {(parseInt(redeemInput) * redemptionRate).toFixed(2)} discount
                    </p>
                  )}
                  {redeemError && (
                    <p className="text-danger text-xs font-semibold">{redeemError}</p>
                  )}
                  <div className="flex gap-2">
                    <button
                      onClick={handleRedeem}
                      disabled={redeemLoading || eligibleBase <= 0 || redeemBlockedOffline}
                      className="flex-1 py-2 rounded-xl bg-primary text-onPrimary text-sm font-semibold hover:bg-primaryDark transition-colors disabled:opacity-50 active:scale-[0.98]">
                      {redeemLoading ? "Redeeming..." : "Redeem"}
                    </button>
                    <button
                      onClick={() => { setShowRedeemUI(false); setRedeemInput(""); setRedeemError(""); }}
                      className="flex-1 py-2 rounded-xl border border-borderColor bg-surface2 text-textSecondary text-sm font-semibold hover:bg-surface3 hover:text-textPrimary transition-colors active:scale-[0.98]">
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <button
                    onClick={() => setShowRedeemUI(true)}
                    disabled={redeemBlockedOffline}
                    className="w-full py-2.5 rounded-xl border border-borderColor bg-surface1 text-textSecondary text-sm font-semibold hover:bg-surface3 hover:text-textPrimary transition-colors active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed">
                    Redeem Points ({pointsBalance} pts){!hasStandingRedeem && !redeemBlockedOffline ? " (needs supervisor)" : ""}
                  </button>
                  {redeemBlockedOffline && (
                    <p className="text-textMuted text-xs">
                      Offline -- redeeming needs a supervisor PIN, which needs a connection.
                    </p>
                  )}
                </div>
              )
            )}

            {customer?.id && pointsBalance !== null && (
              showRewardUI ? (
                <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-2">
                  <div className="flex justify-between text-xs text-textMuted"><span>Rewards catalogue</span><span>{pointsBalance} pts available</span></div>
                  {rewards.filter((reward) => reward.stock_qty > 0).map((reward) => (
                    <button key={reward.id} onClick={() => handleRewardRedeem(reward)} disabled={rewardLoading || !online || pointsBalance < reward.points_cost} className="w-full text-left p-2 rounded-lg bg-surface2 border border-borderColor text-sm disabled:opacity-50">
                      <span className="text-textPrimary font-semibold">{reward.name}</span><span className="text-textMuted"> · {reward.points_cost} pts · {reward.stock_qty} left</span>
                    </button>
                  ))}
                  {rewardError && <p className={rewardError.includes("redeemed") ? "text-success text-xs" : "text-danger text-xs"}>{rewardError}</p>}
                  <button onClick={() => { setShowRewardUI(false); setRewardError(""); }} className="w-full py-2 rounded-xl border border-borderColor text-textSecondary text-sm">Close</button>
                </div>
              ) : (
                <button onClick={() => setShowRewardUI(true)} disabled={!online} title={!online ? "Rewards need a connection" : undefined} className="w-full py-2.5 rounded-xl border border-borderColor bg-surface1 text-textSecondary text-sm font-semibold hover:bg-surface3 disabled:opacity-50 disabled:cursor-not-allowed">Redeem a Reward{!hasStandingRedeem ? " (needs supervisor)" : ""}</button>
              )
            )}
          </div>
        </>
      )}

      {pinRequest && (
        <SupervisorPinModal
          title={pinRequest.title}
          description={pinRequest.description}
          context={pinRequest.context}
          onCancel={() => setPinRequest(null)}
          onApprove={async (approval) => {
            const request = pinRequest;
            setPinRequest(null);
            await request.onApprove(approval);
          }}
        />
      )}
    </div>
  );
}
