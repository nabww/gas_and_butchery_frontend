import { cacheCredential, verifyOfflinePin } from "./auth/credentialCache";




const API_BASE =
  import.meta.env.VITE_API_BASE ||
  (import.meta.env.DEV
    ? "/api"
    : `${window.location.protocol}//${window.location.hostname}:4000/api`);
const TOKEN_KEY = "tezipos-token";
const STAFF_KEY = "tezipos-staff";
const API_URL = new URL(API_BASE, window.location.origin);
const API_PATH = API_URL.pathname.replace(/\/$/, "");

export function resolveApiAssetUrl(url) {
  if (!url) return "";
  if (url.startsWith("/uploads/")) return `${API_BASE}${url}`;
  try {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith("/uploads/") && ["localhost", "127.0.0.1"].includes(parsed.hostname)) {
      return `${API_BASE}${parsed.pathname}`;
    }
  } catch {
    return url;
  }
  return url;
}

// Points the browser tab icon at the uploaded business logo so branding
// follows whatever is configured in Settings. index.html ships the Tezi
// favicon as the fallback, which stays in place until a logo is assigned --
// and returns if the logo is ever cleared. Called from every path that
// receives a business config (sign-in, nav, settings) since they all run
// through normalizeBusinessConfig below.
// The apple-touch-icon is deliberately left alone: iOS uses it as the
// home-screen icon, which must be the square Tezi icon -- swapping in a
// wide/transparent uploaded logo got squashed or shown on black.
function setFavicon(url) {
  if (typeof document === "undefined") return;
  const href = url || "/favicon-32.png";
  let icon = document.querySelector('link[rel="icon"]');
  if (!icon) {
    icon = document.createElement("link");
    icon.rel = "icon";
    document.head.appendChild(icon);
  }
  icon.href = href;
}

function normalizeBusinessConfig(config) {
  if (!config) return config;
  const normalized = { ...config, business_logo_url: resolveApiAssetUrl(config.business_logo_url) };
  setFavicon(normalized.business_logo_url);
  return normalized;
}

function logoUrlForStorage(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.origin === API_URL.origin && parsed.pathname.startsWith(`${API_PATH}/uploads/`)) {
      return parsed.pathname.slice(API_PATH.length);
    }
    if (parsed.origin === API_URL.origin && parsed.pathname.startsWith("/uploads/")) return parsed.pathname;
  } catch {
    return url;
  }
  return url;
}

export async function login(pin) {
  const tryOfflineFallback = async () => {
    const offline = await verifyOfflinePin(pin);
    if (offline) {
      localStorage.setItem(TOKEN_KEY, offline.token);
      localStorage.setItem(STAFF_KEY, JSON.stringify(offline.staff));
      return { staff: offline.staff, token: offline.token, offline: true };
    }
    return null;
  };

  let res;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    res = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
      signal: controller.signal,
    });
  } catch (networkErr) {
    const offline = await tryOfflineFallback();
    if (offline) return offline;
    if (networkErr.name === "AbortError") {
      throw new Error("Login timed out. Check that this device can reach the TeziPOS server.");
    }
    throw new Error(
      "Cannot reach server and no cached credentials found for this PIN. " +
      "Sign in online first to enable offline access."
    );
  } finally {
    clearTimeout(timeout);
  }

  let data = null;
  let parseFailed = false;
  try {
    data = await res.json();
  } catch (parseErr) {
    parseFailed = true;
  }

  if (parseFailed) {
    // Backend down or proxy error page — try offline credential cache
    const offline = await tryOfflineFallback();
    if (offline) return offline;
    throw new Error("Server returned an invalid response. Is the backend running?");
  }

  if (!res.ok) {
    throw new Error(data.error || "Login failed");
  }

  localStorage.setItem(TOKEN_KEY, data.token);
  localStorage.setItem(STAFF_KEY, JSON.stringify(data.staff));
  cacheCredential(pin, data.staff, data.token);
  return data;
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

// Extract the `exp` claim from a JWT without pulling in a jwt library.
// The payload is the second segment, base64url-encoded.
function getTokenExp(token) {
  try {
    const payload = token.split(".")[1];
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + (4 - (base64.length % 4)) % 4, "=");
    const json = atob(padded);
    const { exp } = JSON.parse(json);
    return exp ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export function isTokenExpired(token = getToken()) {
  if (!token) return true;
  const exp = getTokenExp(token);
  return !exp || Date.now() >= exp;
}

export function logout() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(STAFF_KEY);
  // Same-tab signal so any mounted App can re-render to the login screen
  // when a 401 or explicit sign-out happens, since localStorage changes
  // don't fire storage events in the same tab.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("tezipos:logout"));
  }
}

export function getStoredStaff() {
  const token = getToken();
  if (!token || isTokenExpired(token)) {
    logout();
    return null;
  }
  const raw = localStorage.getItem(STAFF_KEY);
  if (!raw) {
    logout();
    return null;
  }
  return JSON.parse(raw);
}

export async function apiFetch(path, options = {}) {
  const token = getToken();
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {}),
      },
    });
  } catch (networkErr) {
    throw new Error("This feature isn't available while offline.");
  }

  if (res.status === 401) {
    logout();
  }

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    const text = await res.text().catch(() => "");
    console.error("Non-JSON response", res.status, text.slice(0, 200));
    if (!res.ok) {
      // Our API always returns JSON errors, so a non-JSON error body means
      // the request never reached the backend (e.g. dev proxy error page
      // when the server is down/unreachable) — treat this as an offline
      // condition rather than surfacing a raw status code.
      throw new Error("This feature isn't available while offline.");
    }
    throw new Error("Unexpected response from server. Is the backend running?");
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Request failed");
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const PING_TIMEOUT_MS = 3000;

export async function checkBackendReachable() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}/config`, {
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

// ========== SALES API ==========
// Sales run offline-first through lib/db/syncQueue + lib/saleOperations.js;
// only the receipt fetch still calls the REST API directly.

export async function getSaleReceipt(saleId) {
  const token = getToken();
  const res = await fetch(`${API_BASE}/sales/${saleId}/receipt`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) throw new Error("Failed to fetch receipt");
  return res.text();
}

// ========== PAYMENTS API ==========

export async function initiateM2pesa(phone, amount, locationId) {
  return apiFetch("/payments/mpesa/initiate", {
    method: "POST",
    body: JSON.stringify({
      phone,
      amount: parseFloat(amount),
      location_id: locationId,
    }),
  });
}

/**
 * Poll for the result of a pending STK push. Returns { pending: true }
 * while still awaiting the customer, or { pending: false, resultCode,
 * resultDesc } once resolved ("0" = success per Daraja docs).
 */
export async function getM2pesaStatus(mpesaTransactionId) {
  return apiFetch(`/payments/mpesa/status/${mpesaTransactionId}`);
}

export async function authorizeAccountSale(corporateAccountId, saleLocalId, saleTotal, approvalPin, locationId, customerId) {
  return apiFetch(`/corporate/accounts/${corporateAccountId}/credit-check`, {
    method: "POST",
    body: JSON.stringify({
      sale_local_id: saleLocalId,
      sale_total: saleTotal,
      customer_id: customerId || undefined,
      approval_pin: approvalPin || undefined,
      location_id: locationId,
    }),
  });
}

export async function linkM2pesaToSale(mpesaTransactionId, saleId) {
  return apiFetch("/payments/mpesa/link", {
    method: "POST",
    body: JSON.stringify({
      mpesa_transaction_id: mpesaTransactionId,
      sale_id: saleId,
    }),
  });
}

/**
 * Confirm a PIN belongs to an active supervisor/admin, without switching
 * the logged-in cashier's session. Used for in-flow approvals (e.g.
 * credit-limit overrides). Returns { staff: { id, name, role } }.
 *
 * Pass `context.action` (discount | points_redemption | reward_redemption |
 * cross_brand_exchange) to also get back `approval_token`: a signed approval
 * bound to that action/sale/customer/amount which rides on the queued record
 * instead of the PIN (the server re-checks it at sync).
 */
export async function verifyApprovalPin(pin, context = {}) {
  const body = { pin };
  if (context.action) {
    body.action = context.action;
    if (context.saleLocalId) body.sale_local_id = context.saleLocalId;
    if (context.customerId) body.customer_id = context.customerId;
    if (context.amount !== undefined && context.amount !== null) body.amount = context.amount;
  }
  return apiFetch("/auth/verify-approval", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ========== CORPORATE ACCOUNTS API ==========

export async function listLocations() {
  return apiFetch("/staff/locations");
}

export async function createLocation(payload) {
  return apiFetch("/staff/locations", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateLocation(locationId, payload) {
  return apiFetch(`/staff/locations/${locationId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function getLocationMpesaConfig(locationId) {
  return apiFetch(`/staff/locations/${locationId}/mpesa-config`);
}

export async function saveLocationMpesaConfig(locationId, payload) {
  // The form state is camelCase; the API contract is snake_case.
  const { consumerKey, consumerSecret, transactionType, partyB, ...rest } = payload;
  return apiFetch(`/staff/locations/${locationId}/mpesa-config`, {
    method: "PUT",
    body: JSON.stringify({
      ...rest,
      consumer_key: consumerKey ?? payload.consumer_key,
      consumer_secret: consumerSecret ?? payload.consumer_secret,
      transaction_type: transactionType ?? payload.transaction_type,
      party_b: partyB ?? payload.party_b,
    }),
  });
}

export async function resetLocationMpesaConfig(locationId) {
  return apiFetch(`/staff/locations/${locationId}/mpesa-config`, {
    method: "DELETE",
  });
}

// ========== BULK SMS (ONFON) CONFIG ==========
// Business-wide, not per-location -- see build plan Section 8.

export async function getSmsConfig() {
  return apiFetch("/notifications/sms-config");
}

export async function saveSmsConfig(payload) {
  return apiFetch("/notifications/sms-config", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function listStaff() {
  return apiFetch("/staff");
}

export async function createStaff(payload) {
  return apiFetch("/staff", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateStaff(staffId, payload) {
  return apiFetch(`/staff/${staffId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function deactivateStaff(staffId) {
  return apiFetch(`/staff/${staffId}/deactivate`, {
    method: "PATCH",
  });
}

export async function listCorporateAccounts() {
  return apiFetch("/corporate/accounts");
}

export async function createCorporateAccount(customerId, creditLimit) {
  return apiFetch("/corporate/accounts", {
    method: "POST",
    body: JSON.stringify({ customer_id: customerId, credit_limit: parseFloat(creditLimit) }),
  });
}

export async function updateCorporateCreditLimit(corporateAccountId, creditLimit) {
  return apiFetch(`/corporate/accounts/${corporateAccountId}/credit-limit`, {
    method: "PATCH",
    body: JSON.stringify({ credit_limit: parseFloat(creditLimit) }),
  });
}

export async function getCorporatePricing(corporateAccountId) {
  return apiFetch(`/corporate/accounts/${corporateAccountId}/pricing`);
}

export async function setCorporatePricing(corporateAccountId, productId, customPrice) {
  return apiFetch(`/corporate/accounts/${corporateAccountId}/pricing`, {
    method: "PUT",
    body: JSON.stringify({ product_id: productId, custom_price: parseFloat(customPrice) }),
  });
}

export async function removeCorporatePricing(corporateAccountId, productId) {
  return apiFetch(`/corporate/accounts/${corporateAccountId}/pricing/${productId}`, {
    method: "DELETE",
  });
}

export async function listCorporateInvoices(corporateAccountId) {
  return apiFetch(`/corporate/accounts/${corporateAccountId}/invoices`);
}

export async function getInvoiceDetails(invoiceId) {
  return apiFetch(`/corporate/invoices/${invoiceId}/details`);
}

export async function generateConsolidatedInvoice(corporateAccountId, coversUpTo) {
  return apiFetch(`/corporate/accounts/${corporateAccountId}/invoices/consolidated`, {
    method: "POST",
    body: JSON.stringify({ covers_up_to: coversUpTo }),
  });
}

export async function recordInvoicePayment(invoiceId, amount, method = "cash", clientReference) {
  return apiFetch(`/corporate/invoices/${invoiceId}/payments`, {
    method: "POST",
    body: JSON.stringify({ amount: parseFloat(amount), method, client_reference: clientReference }),
  });
}

// ========== PRODUCTS API ==========

export async function getProducts(businessType = null, includeInactive = false, locationId) {
  const params = new URLSearchParams();
  if (businessType) params.set("business_type", businessType);
  if (includeInactive) params.set("include_inactive", "true");
  if (locationId) params.set("location_id", locationId);
  const query = params.toString();
  return apiFetch(`/products${query ? `?${query}` : ""}`);
}

export async function createProduct(product, locationId) {
  return apiFetch("/products", {
    method: "POST",
    body: JSON.stringify(locationId ? { ...product, location_id: locationId } : product),
  });
}

export async function updateProduct(productId, product, locationId) {
  return apiFetch(`/products/${productId}`, {
    method: "PATCH",
    body: JSON.stringify(locationId ? { ...product, location_id: locationId } : product),
  });
}

export async function getCylinderBrands(includeInactive = false, locationId) {
  const params = new URLSearchParams();
  if (includeInactive) params.set("include_inactive", "true");
  if (locationId) params.set("location_id", locationId);
  const query = params.toString();
  return apiFetch(`/products/cylinder-brands${query ? `?${query}` : ""}`);
}

export async function createCylinderBrand(brandData, locationId) {
  return apiFetch("/stock-admin/cylinders", {
    method: "POST",
    body: JSON.stringify(locationId ? { ...brandData, location_id: locationId } : brandData),
  });
}

export async function updateCylinderBrand(brandId, brandData, locationId) {
  return apiFetch(`/stock-admin/cylinders/${brandId}`, {
    method: "PUT",
    body: JSON.stringify(locationId ? { ...brandData, location_id: locationId } : brandData),
  });
}

// ========== CUSTOMERS API ==========

export async function searchCustomers(query) {
  return apiFetch(`/customers/search?q=${encodeURIComponent(query)}`);
}

export async function getCustomerByPhone(phone) {
  return apiFetch(`/customers/phone/${phone}`);
}

export async function createCustomer(phone, name = "", { consentGiven, smsOptIn = true } = {}) {
  return apiFetch("/customers", {
    method: "POST",
    body: JSON.stringify({ phone, name, consent_given: consentGiven, sms_opt_in: smsOptIn }),
  });
}

export async function updateCustomer(customerId, updates) {
  return apiFetch(`/customers/${customerId}`, {
    method: "PATCH",
    body: JSON.stringify(updates),
  });
}

/**
 * Grant/revoke a customer's data-retention consent and/or toggle their
 * promotional SMS opt-in. Granting consent on a voided record reactivates
 * it (see backend customers.service.js).
 */
export async function updateCustomerConsent(customerId, { consentGiven, smsOptIn } = {}) {
  return apiFetch(`/customers/${customerId}/consent`, {
    method: "PATCH",
    body: JSON.stringify({ consent_given: consentGiven, sms_opt_in: smsOptIn }),
  });
}

export async function runDpaRetentionCycle() {
  return apiFetch("/customers/dpa/run-retention-cycle", { method: "POST" });
}

// ========== LOYALTY API ==========

export async function getCustomerPoints(customerId) {
  return apiFetch(`/loyalty/customer/${customerId}/balance`);
}

export async function getLoyaltyConfig() {
  return apiFetch("/loyalty/config");
}

export async function updateLoyaltyConfig(config) {
  return apiFetch("/loyalty/config", {
    method: "PUT",
    body: JSON.stringify(config),
  });
}

// ========== REWARDS & PROMOTIONS API ==========
export async function getRewards(includeInactive = false) {
  return apiFetch(`/rewards${includeInactive ? "?include_inactive=true" : ""}`);
}
export async function createReward(reward) {
  return apiFetch("/rewards", { method: "POST", body: JSON.stringify(reward) });
}
export async function updateReward(rewardId, reward) {
  return apiFetch(`/rewards/${rewardId}`, { method: "PUT", body: JSON.stringify(reward) });
}
// approvalToken: from verifyApprovalPin(..., { action: "reward_redemption" })
// for staff without standing redeem permission.
export async function redeemReward(rewardId, customerId, approvalToken = null) {
  const body = { customer_id: customerId };
  if (approvalToken) body.approval_token = approvalToken;
  return apiFetch(`/rewards/${rewardId}/redeem`, { method: "POST", body: JSON.stringify(body) });
}
export async function getPromoRules(includeInactive = false) {
  return apiFetch(`/promotions/rules${includeInactive ? "?include_inactive=true" : ""}`);
}
export async function createPromoRule(rule) {
  return apiFetch("/promotions/rules", { method: "POST", body: JSON.stringify(rule) });
}
export async function updatePromoRule(ruleId, rule) {
  return apiFetch(`/promotions/rules/${ruleId}`, { method: "PUT", body: JSON.stringify(rule) });
}
export async function getPromoPayouts(includePaid = false, locationId) {
  const params = new URLSearchParams();
  if (includePaid) params.set("include_paid", "true");
  if (locationId) params.set("location_id", locationId);
  const query = params.toString();
  return apiFetch(`/promotions/payouts${query ? `?${query}` : ""}`);
}
export async function markPromoPayoutPaid(payoutId) {
  return apiFetch(`/promotions/payouts/${payoutId}/paid`, { method: "PUT" });
}

export async function markPromoPayoutUnfulfilled(payoutId) {
  return apiFetch(`/promotions/payouts/${payoutId}/unfulfilled`, { method: "PUT" });
}

export async function approvePromoPayout(payoutId, pin) {
  return apiFetch(`/promotions/payouts/${payoutId}/approve`, {
    method: "POST",
    body: JSON.stringify({ pin }),
  });
}

// ========== STOCK ADMIN API ==========

export async function getCylinderStockAdmin(locationId) {
  const query = locationId ? `?location_id=${locationId}` : "";
  return apiFetch(`/stock-admin/cylinders${query}`);
}

export async function getLowStockAlerts(locationId) {
  const query = locationId ? `?location_id=${locationId}` : "";
  return apiFetch(`/stock-admin/cylinders/alerts${query}`);
}

export async function recordStockLoss(payload) {
  return apiFetch("/expenses/stock-loss", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function getOversellFlags(includeResolved = false, locationId) {
  const params = new URLSearchParams();
  if (includeResolved) params.set("include_resolved", "true");
  if (locationId) params.set("location_id", locationId);
  const query = params.toString() ? `?${params.toString()}` : "";
  return apiFetch(`/stock-admin/oversells${query}`);
}

export async function listStockTransfers(locationId, limit = 100) {
  const query = new URLSearchParams();
  if (locationId) query.set("location_id", locationId);
  query.set("limit", limit);
  return apiFetch(`/stock-admin/transfers?${query.toString()}`);
}

export async function createStockTransfer(payload) {
  return apiFetch("/stock-admin/transfers", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function resolveOversellFlag(flagId) {
  return apiFetch(`/stock-admin/oversells/${flagId}/resolve`, {
    method: "PUT",
  });
}

export async function listRefillRequests(locationId, status = null) {
  const query = new URLSearchParams();
  if (locationId) query.set("location_id", locationId);
  if (status) query.set("status", status);
  const suffix = query.toString();
  return apiFetch(`/stock-admin/refill-requests${suffix ? `?${suffix}` : ""}`);
}

export async function getRefillRequest(requestId) {
  return apiFetch(`/stock-admin/refill-requests/${requestId}`);
}

export async function createRefillRequest(payload) {
  return apiFetch("/stock-admin/refill-requests", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function fulfillRefillRequest(requestId, payload) {
  return apiFetch(`/stock-admin/refill-requests/${requestId}/fulfill`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function cancelRefillRequest(requestId, reason) {
  return apiFetch(`/stock-admin/refill-requests/${requestId}/cancel`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export async function listAnimalPurchases(locationId, status = null) {
  const query = new URLSearchParams();
  if (locationId) query.set("location_id", locationId);
  if (status) query.set("status", status);
  const suffix = query.toString();
  return apiFetch(`/expenses/animal-purchases${suffix ? `?${suffix}` : ""}`);
}

export async function getAnimalPurchase(purchaseId, locationId = null) {
  const query = new URLSearchParams();
  if (locationId) query.set("location_id", locationId);
  const suffix = query.toString();
  return apiFetch(`/expenses/animal-purchases/${purchaseId}${suffix ? `?${suffix}` : ""}`);
}

export async function createAnimalPurchase(payload) {
  return apiFetch("/expenses/animal-purchases", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function slaughterAnimal(purchaseId, payload) {
  return apiFetch(`/expenses/animal-purchases/${purchaseId}/slaughter`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function getOverridesReport() {
  return apiFetch("/reports/overrides");
}

// ========== REPORTS API ==========

export async function getSalesReport(startDate, endDate, locationId) {
  const params = new URLSearchParams();
  if (startDate) params.set("start_date", startDate);
  if (endDate) params.set("end_date", endDate);
  if (locationId) params.set("location_id", locationId);
  return apiFetch(`/reports/sales?${params.toString()}`);
}

export async function getLoyaltyReport(startDate, endDate) {
  const params = new URLSearchParams();
  if (startDate) params.set("start_date", startDate);
  if (endDate) params.set("end_date", endDate);
  const query = params.toString();
  return apiFetch(`/reports/loyalty${query ? `?${query}` : ""}`);
}

export async function getCustomersReport() {
  return apiFetch("/reports/customers");
}

export async function getSyncReport(locationId) {
  const query = locationId ? `?location_id=${locationId}` : "";
  return apiFetch(`/reports/sync${query}`);
}

export async function getLedgerReport(startDate, endDate, locationId) {
  const params = new URLSearchParams();
  if (startDate) params.set("start_date", startDate);
  if (endDate) params.set("end_date", endDate);
  if (locationId) params.set("location_id", locationId);
  return apiFetch(`/reports/ledger?${params.toString()}`);
}

export async function getTopCustomersReport(startDate, endDate, locationId) {
  const params = new URLSearchParams();
  if (startDate) params.set("start_date", startDate);
  if (endDate) params.set("end_date", endDate);
  if (locationId) params.set("location_id", locationId);
  return apiFetch(`/reports/top-customers?${params.toString()}`);
}

export async function getArAgingReport() {
  return apiFetch("/reports/ar-aging");
}

export async function getDailyTrend(days = 14, locationId) {
  const params = new URLSearchParams();
  params.set("days", String(days));
  if (locationId) params.set("location_id", locationId);
  return apiFetch(`/reports/daily-trend?${params.toString()}`);
}

export async function getInsights(locationId) {
  const params = new URLSearchParams();
  if (locationId) params.set("location_id", locationId);
  return apiFetch(`/reports/insights?${params.toString()}`);
}

export async function getInventoryValue(locationId) {
  const params = new URLSearchParams();
  if (locationId) params.set("location_id", locationId);
  return apiFetch(`/reports/inventory-value?${params.toString()}`);
}

export async function getFastMovingProducts(startDate, endDate, locationId, sortBy = "revenue", limit = 20) {
  const params = new URLSearchParams();
  if (startDate) params.set("start_date", startDate);
  if (endDate) params.set("end_date", endDate);
  if (locationId) params.set("location_id", locationId);
  if (sortBy) params.set("sort_by", sortBy);
  if (limit) params.set("limit", limit);
  return apiFetch(`/reports/fast-movers?${params.toString()}`);
}

// ========== SYNC API ==========

export async function uploadSyncSnapshot(snapshot) {
  return apiFetch("/sync/upload", {
    method: "POST",
    body: JSON.stringify(snapshot),
  });
}

export async function getBusinessConfig() {
  return normalizeBusinessConfig(await apiFetch("/config"));
}

export async function updateBusinessConfig(updates) {
  const payload = { ...updates };
  if (Object.hasOwn(payload, "business_logo_url")) {
    payload.business_logo_url = logoUrlForStorage(payload.business_logo_url);
  }
  return normalizeBusinessConfig(await apiFetch("/config", {
    method: "PATCH",
    body: JSON.stringify(payload),
  }));
}

export async function uploadBusinessLogo(file) {
  const token = getToken();
  const formData = new FormData();
  formData.append("logo", file);

  const res = await fetch(`${API_BASE}/config/logo`, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: formData,
  });

  const contentType = res.headers.get("content-type") || "";
  const data = contentType.includes("application/json")
    ? await res.json()
    : await res.text();

  if (!res.ok) {
    const err = new Error(data?.error || "Logo upload failed");
    err.status = res.status;
    err.data = data;
    throw err;
  }

  return normalizeBusinessConfig(data);
}

// ========== EXPENSES API ==========

export async function getExpenses({ startDate, endDate, businessType, category, locationId }) {
  const params = new URLSearchParams();
  if (startDate) params.set("start_date", startDate);
  if (endDate) params.set("end_date", endDate);
  if (businessType) params.set("business_type", businessType);
  if (category) params.set("category", category);
  if (locationId) params.set("location_id", locationId);
  const query = params.toString();
  return apiFetch(`/expenses${query ? `?${query}` : ""}`);
}

export async function createExpense(payload) {
  return apiFetch("/expenses", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function createGasRestock(payload) {
  return apiFetch("/expenses/gas-restock", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function createProductRestock(payload) {
  return apiFetch("/expenses/product-restock", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function recordStockTake(payload) {
  return apiFetch("/expenses/stock-take", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function voidExpense(expenseId, locationId) {
  return apiFetch(`/expenses/${expenseId}/void`, {
    method: "POST",
    body: JSON.stringify(locationId ? { location_id: locationId } : {}),
  });
}
