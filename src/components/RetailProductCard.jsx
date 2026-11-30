import { useState, useEffect, memo } from "react";
import { useCart } from "../contexts/CartContext";
import { addSaleItem, updateSaleItem } from "../lib/saleOperations";
import QuantityStepper from "./QuantityStepper";

const formatKes = (amount) =>
  `KES ${parseFloat(amount).toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

function stockCue(product) {
  const qty = Number(product.qty_on_hand ?? 0);
  if (qty <= 0) return "empty";
  // Exact quantities are tracked — flag genuinely low stock. Pools use the
  // product's threshold; without one, <1kg (or <1 piece) is the warning line.
  const threshold = Number(product.low_stock_threshold ?? 0);
  const unit = product.pool_unit === "piece" ? "piece" : "kg";
  const lowAt = threshold > 0 ? threshold : unit === "kg" ? 1 : 1;
  return qty <= lowAt ? "low" : "ok";
}

function StockBalance({ product }) {
  const qty = Number(product.qty_on_hand ?? 0);
  const unit = product.pool_key
    ? product.pool_unit === "piece"
      ? "pcs"
      : "kg"
    : "";
  const cue = stockCue(product);
  const tone =
    cue === "empty"
      ? "text-danger"
      : cue === "low"
        ? "text-warning"
        : "text-textSecondary";
  return (
    <p className={`text-xs font-semibold mt-1 ${tone}`}>
      {cue === "empty" ? "Out of stock" : cue === "low" ? `Low: ${Number(qty.toFixed(3))}${unit ? ` ${unit}` : ""} left` : `In stock: ${Number(qty.toFixed(3))}${unit ? ` ${unit}` : ""}`}
    </p>
  );
}

function RetailProductCard({ product, onToast }) {
  const { saleId, saleLocalId, items, addItem, updateItem, corporatePricing } = useCart();
  // Corporate clients get their own negotiated price per product, set by
  // admin and editable at any time — falls back to standard pricing when
  // no override exists (walk-in/individual customers, or no override set).
  const unitPrice = corporatePricing[product.id] ?? product.unit_price;
  const hasCustomPrice = corporatePricing[product.id] !== undefined;
  const isWeighted = product.pricing_type === "weighted";
  const initialQuantity = isWeighted ? 0.5 : 1;
  const [quantity, setQuantity] = useState(initialQuantity);
  const [amount, setAmount] = useState(
    isWeighted ? (initialQuantity * unitPrice).toFixed(2) : "",
  );
  // Cashiers think in shillings ("KES 500 of beef"), not decimal kg — amount
  // entry is the default for weighted items; kg stays as the fallback mode.
  const [entryMode, setEntryMode] = useState("amount");
  const [isAdding, setIsAdding] = useState(false);

  const isTracked = Boolean(product.pool_key || product.track_stock);
  const isOutOfStock = isTracked && Number(product.qty_on_hand ?? 0) <= 0;
  // Pool products are intentionally oversellable (butchery weighs/sells past
  // recorded stock — the sale flags an oversell). Hard-tracked items like
  // accessories cannot be sold at zero.
  const canSellWhenEmpty = Boolean(product.pool_key);

  const step = isWeighted ? 0.1 : 1;
  const min = isWeighted ? 0.1 : 1;
  // Below 0.1 kg the sale isn't sellable — gate the Add button on it so an
  // empty/NaN/tiny amount can't slip a zero line into the cart.
  const isQuantityValid = Number.isFinite(quantity) && quantity >= min;

  // Re-sync the displayed amount only when the unit price changes (e.g. a
  // corporate override loads) — not on every keystroke, or typing "500"
  // would be overwritten by the rounded kg back-conversion after each digit.
  useEffect(() => {
    if (isWeighted) {
      setAmount((quantity * unitPrice).toFixed(2));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unitPrice, isWeighted]);

  // kg-mode edits go through this so the hidden amount value stays in sync.
  const handleKgChange = (qty) => {
    setQuantity(qty);
    if (isWeighted && Number.isFinite(qty)) {
      setAmount((qty * unitPrice).toFixed(2));
    }
  };

  const handleAdd = async () => {
    if (!isQuantityValid) {
      onToast(
        isWeighted
          ? `Enter an amount of at least ${formatKes(min * unitPrice)} (min ${min} kg) before adding.`
          : "Enter a quantity greater than zero before adding an item.",
      );
      return;
    }
    if (!saleLocalId) {
      onToast("No active sale. Please wait for the till to initialize.");
      return;
    }

    setIsAdding(true);
    try {
      const matchingItem = items.find(
        (i) =>
          i.product_id === product.id &&
          i.product_name === product.name &&
          Number(i.unit_price) === Number(unitPrice),
      );

      if (matchingItem) {
        const newQuantity = parseFloat(
          (matchingItem.quantity + quantity).toFixed(5),
        );
        await updateSaleItem(
          matchingItem.local_id || matchingItem.id,
          newQuantity,
          unitPrice,
          saleId,
        );
        updateItem(matchingItem.id, newQuantity);
      } else {
        const lineTotal = parseFloat(
          (quantity * unitPrice).toFixed(2),
        );
        const newItem = await addSaleItem(saleId, saleLocalId, {
          product_id: product.id,
          cylinder_brand_id: null,
          product_name: product.name,
          quantity,
          unit_price: unitPrice,
          line_total: lineTotal,
          pricing_type: product.pricing_type,
        });
        addItem({
          id: newItem.local_id,
          local_id: newItem.local_id,
          product_id: product.id,
          cylinder_brand_id: null,
          product_name: product.name,
          quantity,
          unit_price: unitPrice,
          line_total: lineTotal,
          pricing_type: product.pricing_type,
          is_brand: false,
        });
      }
      const resetQty = product.pricing_type === "weighted" ? 0.5 : 1;
      setQuantity(resetQty);
      if (isWeighted) {
        setAmount((resetQty * unitPrice).toFixed(2));
      }
    } catch (err) {
      onToast(err.message || "Failed to add item");
    } finally {
      setIsAdding(false);
    }
  };

  // Hard-tracked items at zero get a compact info tile — not the full
  // interactive card (no steppers, no add button, nothing to mis-tap).
  if (isOutOfStock && !canSellWhenEmpty) {
    return (
      <div className="flex flex-col min-w-0 rounded-2xl bg-surface1 border border-dashed border-borderColor p-3 sm:p-4 opacity-60">
        <h3 className="text-textMuted font-bold text-lg truncate">{product.name}</h3>
        <p className="text-textMuted text-sm font-semibold mt-1">{formatKes(unitPrice)}</p>
        <p className="text-danger text-xs font-bold mt-2 uppercase tracking-wide">Out of stock</p>
      </div>
    );
  }

  return (
    <div className={`group flex flex-col min-w-0 rounded-2xl bg-surface2 border border-borderColor p-3 sm:p-4 shadow-card transition-all duration-200 ${isOutOfStock ? "opacity-60" : "hover:shadow-card-hover hover:-translate-y-1 hover:border-borderStrong"}`}>
      <div className="mb-2 sm:mb-3 min-w-0">
        <h3 className="text-textPrimary font-bold text-lg truncate">
          {product.name}
        </h3>
        <p className="text-textPrimary text-lg font-bold mt-1">
          {formatKes(unitPrice)}
          {hasCustomPrice && (
            <span className="ml-2 text-xs font-semibold text-primary align-middle">
              corporate rate
            </span>
          )}
        </p>
        <p className="text-textMuted text-sm mt-0.5">
          {product.pricing_type === "weighted" ? "Per kg" : "Fixed"}
        </p>
        {(product.pool_key || product.track_stock) && (
          <StockBalance product={product} />
        )}
      </div>

      <div className="mt-auto mb-3 sm:mb-4">
        {isOutOfStock ? (
          <div className="flex items-center justify-between">
            <span className="text-textSecondary text-sm font-medium">Qty</span>
            <span className="text-textMuted text-xs italic">—</span>
          </div>
        ) : isWeighted ? (
          entryMode === "amount" ? (
            <div>
              <div className="flex items-center rounded-xl border border-borderColor bg-surface1 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 transition-all overflow-hidden">
                <span className="pl-3 pr-2 text-textMuted text-sm font-semibold select-none">KES</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={10}
                  value={amount}
                  onChange={(e) => {
                    const value = e.target.value;
                    setAmount(value);
                    const num = parseFloat(value);
                    // Keep the 2dp kg convention; invalid/empty input zeroes the
                    // quantity so the Add button gates instead of using a stale kg.
                    // 5dp kg keeps the charged amount exact: 100/950 =
                    // 0.10526 kg → KES 100.00, not 0.11 kg → KES 104.50.
                    setQuantity(
                      Number.isFinite(num) && num > 0
                        ? parseFloat((num / unitPrice).toFixed(5))
                        : 0,
                    );
                  }}
                  placeholder="0.00"
                  aria-label={`Amount in KES for ${product.name}`}
                  className="flex-1 min-w-0 bg-transparent py-2.5 pr-3 text-right text-textPrimary text-lg font-bold placeholder:text-textMuted focus:outline-none appearance-none m-0"
                />
              </div>
              <div className="flex items-center justify-between mt-1.5 gap-2">
                <p className="text-textSecondary text-xs">
                  ≈ {Number(quantity || 0).toFixed(3)} kg at KES {Number(unitPrice)}/kg
                </p>
                <button
                  type="button"
                  onClick={() => setEntryMode("kg")}
                  className="shrink-0 px-2.5 py-1 rounded-lg border border-borderColor bg-surface2 text-primary text-xs font-semibold hover:border-primary/50 hover:bg-primary/10 transition-colors">
                  Enter kg instead
                </button>
              </div>
            </div>
          ) : (
            <div>
              <div className="flex items-center justify-between">
                <span className="text-textSecondary text-sm font-medium">Qty (kg)</span>
                <QuantityStepper
                  value={quantity}
                  onChange={handleKgChange}
                  min={min}
                  step={step}
                  size="md"
                />
              </div>
              <div className="flex items-center justify-between mt-1.5 gap-2">
                <p className="text-textSecondary text-xs">
                  ≈ {formatKes(Number(quantity || 0) * unitPrice)}
                </p>
                <button
                  type="button"
                  onClick={() => setEntryMode("amount")}
                  className="shrink-0 px-2.5 py-1 rounded-lg border border-borderColor bg-surface2 text-primary text-xs font-semibold hover:border-primary/50 hover:bg-primary/10 transition-colors">
                  Enter amount instead
                </button>
              </div>
            </div>
          )
        ) : (
          <div className="flex items-center justify-between">
            <span className="text-textSecondary text-sm font-medium">Qty</span>
            <QuantityStepper
              value={quantity}
              onChange={setQuantity}
              min={min}
              step={step}
              size="md"
            />
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={handleAdd}
        disabled={isAdding || !saleId || !isQuantityValid}
        className={`w-full rounded-xl font-semibold py-3 px-4 transition-all duration-150 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed ${
          isOutOfStock
            ? "bg-warning/15 text-warning border border-warning/40 hover:bg-warning/25"
            : "bg-primary text-onPrimary hover:bg-primaryDark"
        }`}>
        {isAdding ? "Adding..." : isOutOfStock ? "Sell anyway (records oversell)" : "Add to Cart"}
      </button>
    </div>
  );
}

export default memo(RetailProductCard);
