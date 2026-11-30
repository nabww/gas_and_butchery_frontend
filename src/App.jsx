import { useEffect, useState } from "react";
import SignIn from "./pages/SignIn";
import RoleNav from "./layouts/RoleNav";
import Till from "./pages/Till";
import CatalogStockAdmin from "./pages/CatalogStockAdmin";
import Expenses from "./pages/Expenses";
import Settings from "./pages/Settings";
import RewardsAdmin from "./pages/RewardsAdmin";
import PromotionsAdmin from "./pages/PromotionsAdmin";
import CorporateAccountsAdmin from "./pages/CorporateAccountsAdmin";
import CustomersAdmin from "./pages/CustomersAdmin";
import StaffAdmin from "./pages/StaffAdmin";
import Reports from "./pages/Reports";
import Overrides from "./pages/Overrides";
import Dashboard from "./pages/Dashboard";
import Insights from "./pages/Insights";
import BrandFooter from "./components/BrandFooter";

import { getStoredStaff, logout, checkBackendReachable, linkM2pesaToSale } from "./lib/api";
import { syncPendingSales } from "./lib/db/syncQueue";
import { getById } from "./lib/db/indexedDb";
import { retryPendingMpesaLinks } from "./lib/mpesaLinks";
import { IconWifiOff } from "@tabler/icons-react";
import { registerServiceWorker } from "./lib/registerServiceWorker";
import { CartProvider } from "./contexts/CartContext";
import { LocationProvider } from "./contexts/LocationContext";
import { MODULE_BY_PATH, effectiveModules } from "./lib/modules";

// Landing path per role, per build plan Section 5b.
const LANDING_BY_ROLE = {
  cashier: "/till",
  supervisor: "/till",
  admin: "/dashboard",
};

function Placeholder({ name }) {
  return (
    <div style={{ padding: 32, color: "var(--text-secondary)" }}>
      <p style={{ fontSize: 15 }}>{name}</p>
      <p style={{ fontSize: 13 }}>
        Scaffolded — feature logic pending its build phase.
      </p>
    </div>
  );
}

export default function App() {
  const [staff, setStaff] = useState(() => getStoredStaff());
  const [path, setPath] = useState(null);
  const [isOnline, setIsOnline] = useState(true);
  const [heldSales, setHeldSales] = useState(0);

  // Re-evaluate the stored session when another tab signs out or when a 401
  // somewhere in the app calls logout(). This is what flips the app back to
  // the login screen on an expired/revoked token without the user having to
  // manually refresh the page.
  useEffect(() => {
    const handleLogout = () => setStaff(getStoredStaff());
    window.addEventListener("tezipos:logout", handleLogout);
    window.addEventListener("storage", handleLogout);
    return () => {
      window.removeEventListener("tezipos:logout", handleLogout);
      window.removeEventListener("storage", handleLogout);
    };
  }, []);

  useEffect(() => {
    registerServiceWorker();

    const syncIfOnline = () => {
      if (navigator.onLine && !document.hidden) {
        syncPendingSales()
          .then((result) => {
            // Synced offline sales only deduct stock on the server once sync
            // runs (see sync.service.js) — tell any open catalog to refetch
            // so filled/empty/qty_on_hand reflect the just-synced sales.
            if (result?.synced > 0) {
              window.dispatchEvent(
                new CustomEvent("tezipos:sales-synced", { detail: result }),
              );
            }
            // Sales the server held back (missing approval, failed split or
            // totals validation) stay pending and retry forever — surface a
            // banner so someone escalates instead of wondering why the sale
            // never synced.
            const held =
              Object.keys(result?.approvalErrors || {}).length +
              Object.keys(result?.saleErrors || {}).length;
            setHeldSales(held);
            return retryPendingMpesaLinks({
              getSale: (localId) => getById("sales", localId),
              link: linkM2pesaToSale,
            });
          })
          .catch((err) => {
            console.warn("Background sync failed:", err.message);
          });
      }
    };

    window.addEventListener("online", syncIfOnline);
    document.addEventListener("visibilitychange", syncIfOnline);
    // Also attempt once on app load in case local sales were left from a previous session.
    syncIfOnline();

    // Browser online events are unreliable when only the backend becomes reachable.
    // Poll every 10 seconds while the app is visible to pick up reconnections.
    const interval = setInterval(syncIfOnline, 10000);

    return () => {
      window.removeEventListener("online", syncIfOnline);
      document.removeEventListener("visibilitychange", syncIfOnline);
      clearInterval(interval);
    };
  }, []);

  // Backend reachability probe used for the global connection banner.
  useEffect(() => {
    let cancelled = false;
    let polling = false;
    const runCheck = async () => {
      // Skip while hidden (backgrounded tab/PWA) -- re-checked on return.
      if (polling || document.hidden) return;
      polling = true;
      const ok = await checkBackendReachable();
      if (!cancelled) setIsOnline(ok);
      polling = false;
    };
    runCheck();
    const id = setInterval(runCheck, 5000);
    window.addEventListener("online", runCheck);
    window.addEventListener("offline", runCheck);
    document.addEventListener("visibilitychange", runCheck);
    return () => {
      cancelled = true;
      clearInterval(id);
      window.removeEventListener("online", runCheck);
      window.removeEventListener("offline", runCheck);
      document.removeEventListener("visibilitychange", runCheck);
    };
  }, []);

  const handleSignedIn = ({ staff: signedInStaff }) => {
    setStaff(signedInStaff);
    setPath(LANDING_BY_ROLE[signedInStaff.role] || "/till");
  };

  const handleSignOut = () => {
    logout();
    setStaff(null);
    setPath(null);
  };

  if (!staff) {
    return <SignIn onSignedIn={handleSignedIn} />;
  }

  const requestedPath = path || LANDING_BY_ROLE[staff.role] || "/till";
  // Defense-in-depth against a stale/edited path landing on a module this
  // staff member no longer (or never did) have access to -- the nav
  // itself never links to it, but fall back to their landing page rather
  // than rendering the page underneath.
  const allowedModules = effectiveModules(staff);
  const requiredModule = MODULE_BY_PATH[requestedPath];
  const currentPath =
    !requiredModule || allowedModules.includes(requiredModule)
      ? requestedPath
      : LANDING_BY_ROLE[staff.role] || "/till";

  return (
    <CartProvider>
      <LocationProvider staff={staff}>
        <div style={{ minHeight: "100vh", background: "var(--surface-1)" }}>
        {!isOnline && (
          <div className="w-full p-3 bg-warning/15 border-b border-warning/30 text-center" role="status">
            <p className="text-warning text-sm font-semibold inline-flex items-center justify-center gap-2">
              <IconWifiOff size={16} stroke={2} aria-hidden="true" />
              You're offline. Cash sales still work and will sync when the connection is back; M-Pesa and admin pages need internet.
            </p>
          </div>
        )}
        {heldSales > 0 && (
          <div className="w-full p-3 bg-danger/15 border-b border-danger/30 text-center" role="alert">
            <p className="text-danger text-sm font-semibold">
              {heldSales} sale{heldSales === 1 ? "" : "s"} held by the server — it needs a supervisor review and will keep retrying. Check the Sync report.
            </p>
          </div>
        )}
        <RoleNav
          staff={staff}
          currentPath={currentPath}
          onNavigate={setPath}
          onSignOut={handleSignOut}
        />
        {currentPath === "/till" ? (
          <Till staff={staff} onNavigate={setPath} isOnline={isOnline} />
        ) : currentPath === "/customers" ? (
          <CustomersAdmin staffRole={staff.role} />
        ) : currentPath === "/stock" || currentPath?.startsWith("/catalog") ? (
          <CatalogStockAdmin staffRole={staff.role} initialTab={new URLSearchParams(currentPath.split("?")[1] || "").get("tab") || undefined} focusId={new URLSearchParams(currentPath.split("?")[1] || "").get("focus") || undefined} />
        ) : currentPath === "/expenses" ? (
          <Expenses />
        ) : currentPath === "/settings" ? (
          <Settings />
        ) : currentPath === "/rewards" ? (
          <RewardsAdmin />
        ) : currentPath === "/promotions" ? (
          <PromotionsAdmin />
        ) : currentPath === "/corporate" ? (
          <CorporateAccountsAdmin />
        ) : currentPath === "/staff" ? (
          <StaffAdmin staffRole={staff.role} />
        ) : currentPath === "/reports" ? (
          <Reports />
        ) : currentPath === "/overrides" ? (
          <Overrides />
        ) : currentPath === "/dashboard" ? (
          <Dashboard onNavigate={setPath} />
        ) : currentPath === "/insights" ? (
          <Insights onNavigate={setPath} />
        ) : (
          <Placeholder name={currentPath.replace("/", "") || "till"} />
        )}
        {currentPath !== "/till" && <BrandFooter />}
      </div>
      </LocationProvider>
    </CartProvider>
  );
}
