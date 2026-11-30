import { useState, useEffect, useMemo, useRef } from "react";
import {
  loadCurrentSale,
  resetCurrentSale,
  discardCurrentDraft,
  getPendingSaleSnapshot,
} from "../lib/db/syncQueue";
import { getStoredStaff } from "../lib/api";
import { useCart } from "../contexts/CartContext";
import { useActiveLocation } from "../contexts/LocationContext";
import { setOfflineSalesEnabled } from "../lib/settings";
import ProductCatalog from "../components/ProductCatalog";
import { IconAlertTriangle, IconArrowLeft, IconBuildingStore, IconGasStation, IconShoppingCart } from "@tabler/icons-react";
import Cart from "../components/Cart";
import CustomerSelector from "../components/CustomerSelector";
import Payment from "../components/Payment";
import "../styles/till.css";

const DEFAULT_BUSINESSES = ["butchery", "gas"];
let cartClearedForPageLoad = false;

const formatKes = (amount) =>
  `KES ${parseFloat(amount || 0).toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

// isOnline comes from App's single backend reachability probe.
export default function Till({ staff, onNavigate, isOnline = true }) {
  const [showOfflineModal, setShowOfflineModal] = useState(false);
  const prevOnlineRef = useRef(true);

  useEffect(() => {
    if (prevOnlineRef.current && !isOnline) {
      setOfflineSalesEnabled(true);
      setShowOfflineModal(true);
    }
    prevOnlineRef.current = isOnline;
  }, [isOnline]);

  const { activeLocationId, locations } = useActiveLocation();

  // A supervisor/admin who has switched shops via the nav sees that shop's
  // catalog and stock here too — useful for admins checking stock or
  // covering a rush at another branch. Cashiers (and anyone without switch
  // rights) always see their own login location; undefined here means
  // "use my own location" server-side.
  const canSwitchLocation =
    staff?.role === "admin" || !!staff?.canSwitchLocation || (staff?.locationIds || []).some((id) => String(id) !== String(staff?.locationId));
  const catalogLocationId = canSwitchLocation ? activeLocationId : undefined;
  // Selling *as* another shop (the sale itself gets that shop's location_id)
  // follows the same switch rights as browsing -- sync.routes.js accepts a
  // snapshot for another location from admins and can_switch_location
  // staff. Ringing a supervisor's sale under their home shop while the STK
  // push used the browsed shop's till split money and stock across shops.
  const saleLocationOverride =
    canSwitchLocation ? activeLocationId : undefined;
  // Silent misattribution risk: an admin's sales are tagged with whichever
  // shop the switcher is set to, which can be leftover from browsing a
  // different branch earlier. Surface it loudly so a sale never lands on
  // the wrong branch's books without the admin noticing.
  const isSellingElsewhere =
    !!saleLocationOverride &&
    String(saleLocationOverride) !== String(staff?.locationId);
  const sellingLocationName = isSellingElsewhere
    ? locations.find((l) => String(l.id) === String(saleLocationOverride))?.name
    : null;
  const homeLocationName = isSellingElsewhere
    ? locations.find((l) => String(l.id) === String(staff?.locationId))?.name
    : null;
  // The shop actually being sold at/for -- same location the sale itself
  // will be booked to (see saleLocationOverride above). A shop with no
  // configured business_types is unrestricted (runs everything).
  const effectiveLocationId = saleLocationOverride || staff?.locationId;
  const effectiveLocation = useMemo(
    () => locations.find((l) => String(l.id) === String(effectiveLocationId)),
    [locations, effectiveLocationId],
  );
  const shopBusinessTypes = effectiveLocation?.business_types || [];
  // Lets a shop rename "butchery" to whatever it actually sells (e.g.
  // "Bakery") without touching the underlying business_type value used
  // everywhere else (products, stock, staff access).
  const businessLabels = effectiveLocation?.business_type_labels || {};

  const allowedBusinesses = useMemo(() => {
    const access = staff?.businessAccess || [];
    let ordered = DEFAULT_BUSINESSES.filter((b) => access.includes(b));
    if (ordered.length === 0) ordered = DEFAULT_BUSINESSES;
    if (shopBusinessTypes.length > 0) {
      ordered = ordered.filter((b) => shopBusinessTypes.includes(b));
    }
    return ordered;
  }, [staff?.businessAccess, shopBusinessTypes]);

  const [businessType, setBusinessType] = useState(allowedBusinesses[0]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [catalogRefreshKey, setCatalogRefreshKey] = useState(0);
  const [pendingConsentCustomer, setPendingConsentCustomer] = useState(null);
  const isInitializing = useRef(false);
  const hasInitialized = useRef(false);
  // On narrow screens the catalog and cart can't both fit on screen at
  // once without squashing the cart into an unusable sliver -- show one
  // full-height pane at a time instead (desktop/tablet still shows both
  // side by side; see till.css). Both panes stay mounted so switching
  // tabs never resets scroll position or in-progress input.
  const [mobileTab, setMobileTab] = useState("catalog");
  const {
    saleId,
    setSaleId,
    setSaleLocalId,
    setItems,
    setDiscountAmount,
    items,
    total,
    resetCart,
    paymentLocked,
  } = useCart();
  // `inert` blocks clicks and keyboard focus; React 18 needs the string form.
  const lockedProps = paymentLocked
    ? { inert: "", "aria-disabled": true, className: "till-lock-wrap till-locked" }
    : { className: "till-lock-wrap" };

  // Keep the active catalog inside the allowed set if permissions change.
  useEffect(() => {
    if (!allowedBusinesses.includes(businessType)) {
      setBusinessType(allowedBusinesses[0]);
    }
  }, [allowedBusinesses, businessType]);

  useEffect(() => {
    // Create a new sale when the till loads or the current sale is cleared.
    if (activeLocationId && !saleId && !isInitializing.current) {
      initializeNewSale();
    }
  }, [saleId, activeLocationId]);

  const initializeNewSale = async () => {
    if (isInitializing.current) return;
    isInitializing.current = true;
    setLoading(true);
    setError("");
    try {
      const currentStaff = staff || getStoredStaff();
      if (!hasInitialized.current) {
        hasInitialized.current = true;
        if (!cartClearedForPageLoad) {
          cartClearedForPageLoad = true;
          resetCart();
          await discardCurrentDraft();
        }
      }
      const sale = await loadCurrentSale(currentStaff, saleLocationOverride);
      setSaleId(sale.server_id || sale.local_id);
      setSaleLocalId(sale.local_id);
      setDiscountAmount(sale.discount_amount || 0);
      const snapshot = await getPendingSaleSnapshot(sale.local_id);
      if (snapshot && snapshot.items) {
        setItems(
          snapshot.items.map((i) => ({
            id: i.local_id,
            local_id: i.local_id,
            product_id: i.product_id,
            cylinder_brand_id: i.cylinder_brand_id,
            product_name: i.product_name || "Item",
            quantity: i.quantity,
            unit_price: i.unit_price,
            line_total: i.line_total,
            pricing_type: i.pricing_type,
            is_brand: i.cylinder_brand_id ? true : false,
          })),
        );
      }
    } catch (err) {
      setError(err.message);
    } finally {
      isInitializing.current = false;
      setLoading(false);
    }
  };

  const handleStartNewSale = async () => {
    if (isInitializing.current) return;
    isInitializing.current = true;
    const currentStaff = staff || getStoredStaff();
    resetCart();
    setMobileTab("catalog");
    setLoading(true);
    setError("");
    try {
      const sale = await resetCurrentSale(currentStaff, saleLocationOverride);
      setSaleId(sale.local_id);
      setSaleLocalId(sale.local_id);
      setItems([]);
      setDiscountAmount(0);
    } catch (err) {
      setError(err.message);
    } finally {
      isInitializing.current = false;
      setLoading(false);
    }
  };

  const handleRegisterPendingCustomer = () => {
    if (!pendingConsentCustomer) return;
    sessionStorage.setItem("tezipos-prefill-customer-phone", pendingConsentCustomer.phone);
    setPendingConsentCustomer(null);
    onNavigate?.("/customers");
  };

  if (!activeLocationId) {
    return (
      <main className="p-6 max-w-4xl mx-auto">
        <h1 className="text-textPrimary text-2xl font-bold">Till</h1>
        <p className="text-textSecondary text-sm mt-2">
          Select a specific shop above to make sales. The all-locations view is read-only.
        </p>
      </main>
    );
  }

  return (
    <div className="till-container">
      <div className="till-header">
        <h1>Sales Till</h1>
        {allowedBusinesses.length > 1 && (
          <div className="till-business-segments" role="tablist" aria-label="Business type">
            {allowedBusinesses.map((type) => {
              const active = type === businessType;
              const Icon = type === "gas" ? IconGasStation : IconBuildingStore;
              const label = businessLabels[type] || (type === "gas" ? "Gas" : "Retail");
              return (
                <button
                  key={type}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={paymentLocked}
                  onClick={() => setBusinessType(type)}
                  className={active ? "active" : ""}>
                  <Icon size={16} stroke={1.75} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className="till-status-pill" aria-label={isOnline ? "System online" : "Working offline"}>
          <span className={`till-status-dot ${isOnline ? "online" : "offline"}`} aria-hidden="true" />
          <span className="till-status-text">{isOnline ? "Online" : "Offline"}</span>
        </div>
      </div>

      {showOfflineModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
          <div className="bg-surface2 p-6 rounded-2xl border border-borderColor max-w-sm w-full text-center m-4">
            <h2 className="text-lg font-bold text-textPrimary">Working offline</h2>
            <p className="text-sm text-textSecondary mt-2">
              The connection to the server was lost. You can keep making cash sales; they will
              sync automatically once the connection is restored.
            </p>
            <button
              type="button"
              onClick={() => setShowOfflineModal(false)}
              className="mt-4 px-4 py-2 rounded-lg bg-primary text-onPrimary font-semibold text-sm">
              Continue
            </button>
          </div>
        </div>
      )}

      {isSellingElsewhere && (
        <div className="selling-elsewhere-banner" role="status">
          <IconAlertTriangle size={16} stroke={2} aria-hidden="true" className="inline align-[-3px] mr-1.5" />
          Selling as {sellingLocationName || `location ${saleLocationOverride}`}. Sales made now will be booked
          to that branch, not yours.
        </div>
      )}

      {error && <div className="error-banner">{error}</div>}

      {allowedBusinesses.length === 0 && (
        <div className="error-banner">
          This shop doesn't run any of the businesses you have access to
          ({(staff?.businessAccess || []).join(", ") || "none"}). Ask an admin to update
          your access or this shop's configured businesses.
        </div>
      )}

      {loading && <div className="loading">Initializing sale...</div>}

      {!loading && allowedBusinesses.length > 0 && (
        <>
          <div className={`till-content mobile-view-${mobileTab}`}>
            {/* Left pane: Product catalog */}
            <div className="left-pane">
              {paymentLocked && (
                <div className="till-lock-notice" role="status">
                  M-Pesa payment in progress. The sale is locked until the payment completes or is cancelled.
                </div>
              )}
              <div {...lockedProps}>
              <ProductCatalog
                businessType={businessType}
                allowedBusinesses={allowedBusinesses}
                onSelectBusiness={setBusinessType}
                staffRole={staff?.role}
                refreshSignal={catalogRefreshKey}
                locationId={catalogLocationId}
                businessLabels={businessLabels}
                hideCategoryPills
              />
              </div>
            </div>

            {/* Right pane: Cart, customer, payment */}
            <div className="right-pane">
              <div {...lockedProps}>
                <div className="right-section customer-section">
                  <CustomerSelector />
                </div>

                <div className="right-section cart-section">
                  <Cart canRedeemPoints={staff?.canRedeemPoints} />
                </div>
              </div>

              {items.length > 0 && (
                <>
                  <div className="right-section checkout-section">
                    <Payment
                      isOnline={isOnline}
                      onSaleCompleted={() => setCatalogRefreshKey((k) => k + 1)}
                      onNewMpesaCustomer={setPendingConsentCustomer}
                    />
                  </div>

                  <div className="till-actions">
                    <button onClick={handleStartNewSale} className="btn-new-sale" disabled={paymentLocked}>
                      New Sale
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Phone-sized screens only (see till.css) -- a compact floating
              pill (like an e-commerce mini-cart chip) instead of a top tab
              strip or a full-width bottom bar, so switching panes doesn't
              cost a whole row of chrome or read as a banner. */}
          <button
            type="button"
            className={`till-bottom-bar ${mobileTab === "catalog" ? "show-cart" : "show-catalog"}`}
            aria-label={mobileTab === "catalog" ? "Open cart" : "Back to catalog"}
            onClick={() => setMobileTab(mobileTab === "catalog" ? "cart" : "catalog")}>
            {mobileTab === "catalog" ? (
              <>
                <IconShoppingCart size={18} stroke={2} aria-hidden="true" />
                {items.length > 0 && (
                  <span className="till-bottom-bar-badge">{items.length}</span>
                )}
                {items.length > 0 && <span>{formatKes(total)}</span>}
              </>
            ) : (
              <>
                <IconArrowLeft size={18} stroke={2} aria-hidden="true" />
                <span>Back to catalog</span>
              </>
            )}
          </button>
        </>
      )}

      {pendingConsentCustomer && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-surface2 border border-borderColor rounded-2xl p-6 max-w-sm w-full space-y-4">
            <h2 className="text-lg font-bold text-textPrimary">New M-Pesa customer</h2>
            <p className="text-textSecondary text-sm">
              <span className="font-semibold">{pendingConsentCustomer.phone}</span> paid via
              M-Pesa but isn't registered. No consent is on file to retain their details, so
              this record will be auto-purged in 3 months unless registered.
            </p>
            <div className="flex gap-2">
              <button
                onClick={handleRegisterPendingCustomer}
                className="flex-1 py-2.5 px-4 rounded-xl bg-primary text-onPrimary font-semibold text-sm hover:bg-primaryDark transition-colors">
                Register now
              </button>
              <button
                onClick={() => setPendingConsentCustomer(null)}
                className="flex-1 py-2.5 px-4 rounded-xl border border-borderColor bg-surface1 text-textSecondary font-semibold text-sm hover:bg-surface3 hover:text-textPrimary transition-colors">
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
