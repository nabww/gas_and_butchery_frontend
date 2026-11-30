import { queueLocal, putRecord, getById, getByIndex, deleteRecord } from "./indexedDb";
import { uploadSyncSnapshot, getSaleReceipt } from "../api";
import { addPendingMpesaLink } from "../mpesaLinks";

function generateId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function getOrCreateLocalSale(staff) {
  return getById("sales", localStorage.getItem("tezipos-current-sale-id"));
}

// locationOverride lets an admin (or a supervisor granted can_switch_location)
// ring up a sale for whichever shop they currently have active in the nav,
// from their single login, instead of always their own home location. It's
// only ever passed in by Till.jsx when that permission applies -- everyone
// else keeps using their real staff.locationId.
export async function createLocalSale(staff, locationOverride) {
  const localId = generateId();
  const sale = {
    local_id: localId,
    server_id: null,
    location_id: locationOverride || staff?.locationId || 1,
    staff_id: staff?.id || 1,
    customer_id: null,
    subtotal: 0,
    discount_amount: 0,
    total: 0,
    payment_method: "cash",
    status: "pending",
    sync_status: "pending",
    created_at: nowIso(),
  };
  await queueLocal("sales", sale);
  localStorage.setItem("tezipos-current-sale-id", localId);
  return sale;
}

// Wipes an unfinished local draft sale and its line items. Safe to call on
// any non-completed sale: only status === 'completed' sales are ever queued
// for sync (see getAllPendingSnapshots), so a draft still sitting in
// "pending" status was never uploaded and has nothing server-side to
// reconcile.
async function discardLocalSale(localSaleId) {
  const sale = await getById("sales", localSaleId);
  // A draft carrying a confirmed M-Pesa portion or an unresolved STK request
  // is real money in flight — deleting it strands the payment with no sale
  // to link to.
  if (sale?.confirmed_mpesa || sale?.pending_mpesa_attempt) {
    console.warn(`Refusing to discard sale ${localSaleId}: it has a confirmed or unresolved M-Pesa payment.`);
    return false;
  }
  const items = await getByIndex("sale_items", "sale_local_id", localSaleId);
  await Promise.all(items.map((item) => deleteRecord("sale_items", item.local_id)));
  await deleteRecord("sales", localSaleId);
  localStorage.removeItem("tezipos-current-sale-id");
  return true;
}

export async function loadCurrentSale(staff, locationOverride) {
  const intendedLocationId = locationOverride || staff?.locationId || 1;
  const currentId = localStorage.getItem("tezipos-current-sale-id");
  if (currentId) {
    const sale = await getById("sales", currentId);
    if (sale && sale.status !== "completed") {
      if (sale.location_id === intendedLocationId) {
        return sale;
      }
      // Stale draft from a different shop -- e.g. an admin switched branches
      // mid-cart, or the switcher's cached location changed since this cart
      // was started. Continuing to add items to it would silently book the
      // sale to the wrong branch even though the UI now shows the new one.
      console.warn(
        `Discarding stale local sale ${currentId} (location ${sale.location_id}) after switching to location ${intendedLocationId}`,
      );
      await discardLocalSale(currentId);
    }
  }
  return createLocalSale(staff, locationOverride);
}

export async function discardCurrentDraft() {
  const currentId = localStorage.getItem("tezipos-current-sale-id");
  if (!currentId) return;
  const sale = await getById("sales", currentId);
  if (sale && sale.status !== "completed") {
    await discardLocalSale(currentId);
    return;
  }
  localStorage.removeItem("tezipos-current-sale-id");
}

export async function resetCurrentSale(staff, locationOverride) {
  const currentId = localStorage.getItem("tezipos-current-sale-id");
  if (currentId) {
    const sale = await getById("sales", currentId);
    if (sale && sale.status !== "completed") await discardLocalSale(currentId);
    else localStorage.removeItem("tezipos-current-sale-id");
  }
  return createLocalSale(staff, locationOverride);
}

export async function setCurrentSaleCustomer(localSaleId, customerId) {
  const sale = await getById("sales", localSaleId);
  if (!sale) return null;
  sale.customer_id = customerId;
  await putRecord("sales", sale);
  return sale;
}

export async function addLocalSaleItem(localSaleId, item) {
  const localId = generateId();
  const record = {
    local_id: localId,
    sale_local_id: localSaleId,
    product_id: item.product_id || null,
    cylinder_brand_id: item.cylinder_brand_id || null,
    product_name: item.product_name || "Item",
    item_type: item.item_type || null,
    pricing_type: item.pricing_type || "fixed",
    quantity: item.quantity,
    unit_price: item.unit_price,
    line_total: item.line_total,
    sync_status: "pending",
    created_at: nowIso(),
  };
  await queueLocal("sale_items", record);

  const sale = await getById("sales", localSaleId);
  if (sale) {
    sale.subtotal = parseFloat((sale.subtotal + item.line_total).toFixed(2));
    sale.total = Math.max(0, sale.subtotal - sale.discount_amount);
    await putRecord("sales", sale);
  }
  return { record, sale };
}

export async function updateLocalSaleItem(localItemId, quantity, unitPrice) {
  const item = await getById("sale_items", localItemId);
  if (!item) return null;

  const oldLineTotal = item.line_total;
  item.quantity = quantity;
  item.line_total = parseFloat((quantity * unitPrice).toFixed(2));
  await putRecord("sale_items", item);

  const sale = await getById("sales", item.sale_local_id);
  if (sale) {
    sale.subtotal = parseFloat((sale.subtotal - oldLineTotal + item.line_total).toFixed(2));
    sale.total = Math.max(0, sale.subtotal - sale.discount_amount);
    await putRecord("sales", sale);
  }
  return { item, sale };
}

export async function removeLocalSaleItem(localItemId) {
  const item = await getById("sale_items", localItemId);
  if (!item) return null;
  await deleteRecord("sale_items", localItemId);

  const sale = await getById("sales", item.sale_local_id);
  if (sale) {
    sale.subtotal = parseFloat((sale.subtotal - item.line_total).toFixed(2));
    sale.total = Math.max(0, sale.subtotal - sale.discount_amount);
    await putRecord("sales", sale);
  }
  return sale;
}

// discount_amount = manual discount + points redeemed. They are tracked
// separately because the server only accepts a manual discount from a
// cashier with a supervisor approval, and works out the manual part as
// discount_amount minus the redemptions (sync.service authorizeSaleAdjustments).
// Applying a manual discount used to overwrite the whole discount, silently
// wiping any points already redeemed on the sale.
function redeemedKesOf(sale) {
  return parseFloat(sale.redeemed_kes || 0);
}

function manualDiscountOf(sale) {
  if (sale.manual_discount_amount !== undefined && sale.manual_discount_amount !== null) {
    return parseFloat(sale.manual_discount_amount);
  }
  return Math.max(0, parseFloat(sale.discount_amount || 0) - redeemedKesOf(sale));
}

function recomputeDiscount(sale) {
  const combined = parseFloat((manualDiscountOf(sale) + redeemedKesOf(sale)).toFixed(2));
  sale.discount_amount = Math.min(combined, sale.subtotal);
  sale.total = Math.max(0, sale.subtotal - sale.discount_amount);
}

/**
 * Set the manual discount (replaces any previous manual discount; points
 * redemptions are kept). approval = { approvalToken, approvedByStaffId }
 * from SupervisorPinModal when a cashier needed one.
 */
export async function applyLocalDiscount(localSaleId, discountAmount, approval = {}) {
  const sale = await getById("sales", localSaleId);
  if (!sale) return null;
  sale.redeemed_kes = redeemedKesOf(sale);
  sale.manual_discount_amount = parseFloat((Number(discountAmount) || 0).toFixed(2));
  sale.discount_approval_token = sale.manual_discount_amount > 0 ? approval.approvalToken || null : null;
  sale.discount_approved_by_staff_id = sale.manual_discount_amount > 0 ? approval.approvedByStaffId || null : null;
  recomputeDiscount(sale);
  sale.sync_status = "pending";
  await putRecord("sales", sale);
  return sale;
}

/**
 * approval = { approvalToken, approvedByStaffId } -- required by the server
 * for staff without standing redeem permission (online-only approval).
 */
export async function redeemLocalPoints(localSaleId, customerId, points, kesValue, approval = {}) {
  const sale = await getById("sales", localSaleId);
  if (!sale) return null;

  sale.manual_discount_amount = manualDiscountOf(sale);
  sale.redeemed_kes = parseFloat((redeemedKesOf(sale) + kesValue).toFixed(2));
  recomputeDiscount(sale);
  sale.sync_status = "pending";
  await putRecord("sales", sale);

  const localId = generateId();
  const ledgerEntry = {
    local_id: localId,
    customer_id: customerId,
    sale_local_id: localSaleId,
    type: "redeem",
    points,
    kes_value: kesValue,
    balance_after: null,
    approval_token: approval.approvalToken || null,
    approved_by_staff_id: approval.approvedByStaffId || null,
    sync_status: "pending",
    created_at: nowIso(),
  };
  await queueLocal("points_ledger", ledgerEntry);

  return { sale, ledgerEntry };
}

export async function recordLocalCylinderExchange(localSaleId, exchange) {
  const localId = generateId();
  const record = {
    local_id: localId,
    sale_local_id: localSaleId,
    empty_brand_id: exchange.empty_brand_id,
    issued_brand_id: exchange.issued_brand_id,
    quantity: exchange.quantity || 1,
    price_adjustment: exchange.price_adjustment || 0,
    // Cross-brand by a cashier: supervisor approval obtained online before
    // queueing; the server re-validates the token's approver at merge.
    approval_token: exchange.approval_token || null,
    approved_by_staff_id: exchange.approved_by_staff_id || null,
    sync_status: "pending",
    created_at: nowIso(),
  };
  await queueLocal("cylinder_exchanges", record);
  return record;
}

// Persist the confirmed portion while cash is still owed. Drafts are never
// uploaded, so a partially paid sale cannot accidentally complete in sync.
export async function saveConfirmedMpesa(localSaleId, transaction) {
  const sale = await getById("sales", localSaleId);
  if (!sale || sale.status === "completed") return;
  await putRecord("sales", { ...sale, confirmed_mpesa: transaction, pending_mpesa_attempt: null });
  // Queue the link now, not at cash completion — if the draft is abandoned
  // or the app dies before the remainder is collected, the retry queue
  // still knows the transaction needs reconciling once a server id exists.
  addPendingMpesaLink({ mpesaTransactionId: transaction.mpesa_transaction_id, saleLocalId });
}

// Records that an STK request was initiated (or cancelled while still
// pending) for this draft. The customer may still enter their PIN after
// we stop watching, so the next checkout must resolve this transaction
// before starting a new one — otherwise the same sale can be charged twice.
export async function saveMpesaAttempt(localSaleId, attempt) {
  const sale = await getById("sales", localSaleId);
  if (!sale || sale.status === "completed") return;
  await putRecord("sales", { ...sale, pending_mpesa_attempt: attempt });
}

export async function clearMpesaAttempt(localSaleId) {
  const sale = await getById("sales", localSaleId);
  if (!sale) return;
  const { pending_mpesa_attempt, ...rest } = sale;
  await putRecord("sales", rest);
}

export async function recordLocalSplitPayment(localSaleId, mpesaAmount, cashAmount, isOnline = navigator.onLine) {
  if (!isOnline) throw new Error("Split payment requires an internet connection");
  const sale = await getById("sales", localSaleId);
  if (!sale) throw new Error("No active sale");
  if (sale.status === "completed") return { sale };
  const mpesa = Number(mpesaAmount);
  const cash = Number(cashAmount);
  if (!Number.isFinite(mpesa) || !Number.isFinite(cash) || mpesa <= 0 || mpesa >= Number(sale.total) ||
      Math.round((mpesa + cash) * 100) < Math.round(Number(sale.total) * 100)) {
    throw new Error("Cash must cover the remaining balance");
  }
  for (const [method, amount] of [["mpesa", mpesa], ["cash", cash]]) {
    await putRecord("payments", {
      local_id: `${localSaleId}:${method}`, sale_local_id: localSaleId,
      method, amount, status: "completed", sync_status: "pending", created_at: nowIso(),
    });
  }
  // Mark complete last, only after both idempotent payment rows exist.
  sale.payment_method = "split";
  sale.status = "completed";
  sale.sync_status = "pending";
  await putRecord("sales", sale);
  return { sale };
}

export async function recordLocalPayment(localSaleId, payment) {
  const sale = await getById("sales", localSaleId);
  if (!sale) return null;
  if (sale.status === "completed") return { sale };

  const localId = `${localSaleId}:${payment.method}`;
  const paymentRecord = {
    local_id: localId,
    sale_local_id: localSaleId,
    method: payment.method,
    amount: payment.amount,
    status: "completed",
    sync_status: "pending",
    created_at: nowIso(),
  };
  await queueLocal("payments", paymentRecord);

  sale.payment_method = payment.method;
  sale.status = "completed";
  sale.sync_status = "pending";
  await putRecord("sales", sale);
  return { sale, paymentRecord };
}

export async function getPendingSaleSnapshot(localSaleId) {
  const sale = await getById("sales", localSaleId);
  if (!sale) return null;
  const items = await getByIndex("sale_items", "sale_local_id", localSaleId);
  const payments = await getByIndex("payments", "sale_local_id", localSaleId);
  const exchanges = await getByIndex("cylinder_exchanges", "sale_local_id", localSaleId);
  let pointsLedger = [];
  try {
    pointsLedger = await getByIndex("points_ledger", "sale_local_id", localSaleId);
  } catch (e) {
    // Index may not exist on older DB versions
  }
  return {
    ...sale,
    items,
    payments,
    exchanges,
    pointsLedger,
  };
}

export async function getAllPendingSnapshots() {
  const sales = await getByIndex("sales", "sync_status", "pending");
  const completed = sales.filter((s) => s.status === "completed");
  return Promise.all(completed.map((s) => getPendingSaleSnapshot(s.local_id)));
}

let syncInProgress = false;

export async function syncPendingSales() {
  if (syncInProgress) {
    return { syncComplete: true, synced: 0, errors: 0, conflicts: 0, skipped: true };
  }
  syncInProgress = true;
  try {
    return await doSyncPendingSales();
  } finally {
    syncInProgress = false;
  }
}

function buildSnapshotForGroup(locationId, salesInGroup) {
  return {
    locationId,
    records: {
      sales: salesInGroup.map((s) => ({
        local_id: s.local_id,
        staff_id: s.staff_id,
        customer_id: s.customer_id,
        subtotal: s.subtotal,
        discount_amount: s.discount_amount,
        discount_approval_token: s.discount_approval_token || undefined,
        discount_approved_by_staff_id: s.discount_approved_by_staff_id || undefined,
        total: s.total,
        payment_method: s.payment_method,
        status: s.status,
      })),
      saleItems: salesInGroup.flatMap((s) =>
        s.items.map((i) => ({
          local_id: i.local_id,
          sale_local_id: s.local_id,
          product_id: i.product_id,
          cylinder_brand_id: i.cylinder_brand_id,
          product_name: i.product_name,
          item_type: i.item_type,
          quantity: i.quantity,
          unit_price: i.unit_price,
          line_total: i.line_total,
        })),
      ),
      cylinderExchanges: salesInGroup.flatMap((s) =>
        s.exchanges.map((e) => ({
          local_id: e.local_id,
          sale_local_id: s.local_id,
          empty_brand_id: e.empty_brand_id,
          issued_brand_id: e.issued_brand_id,
          quantity: e.quantity,
          price_adjustment: e.price_adjustment,
          approval_token: e.approval_token || undefined,
          approved_by_staff_id: e.approved_by_staff_id || undefined,
        })),
      ),
      payments: salesInGroup.flatMap((s) =>
        s.payments.map((p) => ({
          local_id: p.local_id,
          sale_local_id: s.local_id,
          method: p.method,
          amount: p.amount,
          status: p.status,
        })),
      ),
      pointsLedger: salesInGroup.flatMap((s) =>
        (s.pointsLedger || []).map((pl) => ({
          local_id: pl.local_id,
          customer_id: pl.customer_id,
          sale_local_id: s.local_id,
          type: pl.type,
          points: pl.points,
          kes_value: pl.kes_value,
          balance_after: pl.balance_after,
          approval_token: pl.approval_token || undefined,
          approved_by_staff_id: pl.approved_by_staff_id || undefined,
        })),
      ),
      rewardRedemptions: [],
      promoWins: [],
    },
  };
}

export async function syncAuthorizedAccountSale(localSaleId, authorization) {
  if (!authorization) throw new Error("Account sale was not authorized. Check that the backend is up to date and retry.");
  const sale = await getPendingSaleSnapshot(localSaleId);
  if (!sale) throw new Error("No active sale");
  const payment = {
    local_id: `${localSaleId}:account`,
    sale_local_id: localSaleId,
    method: "account",
    amount: sale.total,
    status: "completed",
    sync_status: "synced",
    created_at: nowIso(),
  };
  const snapshot = buildSnapshotForGroup(sale.location_id, [{
    ...sale,
    status: "completed",
    payment_method: "account",
    payments: [payment],
  }]);
  snapshot.records.sales[0].account_authorization = authorization;
  const result = await uploadSyncSnapshot(snapshot);
  const rejection = result?.accountErrors?.[localSaleId];
  if (rejection) {
    const error = new Error(rejection.error || "Account sale requires approval");
    error.data = rejection;
    throw error;
  }
  const serverId = result?.saleServerIds?.[localSaleId];
  if (!serverId) {
    throw new Error("Could not confirm the account sale. Retry this checkout before starting another sale.");
  }
  // The sale + account charge commit atomically BEFORE items/payments/etc.
  // merge, so errors/conflicts on those child records must NOT be reported
  // as a failed checkout -- that used to tell the cashier "could not
  // confirm" for a sale that had already gone through (e.g. when a too-long
  // payment local_id made the child insert fail), inviting a duplicate
  // re-ring.
  if (result.errors || result.conflicts) {
    console.warn(
      `Account sale ${localSaleId} charged (server id ${serverId}) but ` +
        `${result.errors || 0} child record(s) failed and ${result.conflicts || 0} conflicted`,
      result,
    );
  }
  const { items, payments, exchanges, pointsLedger, ...saleRecord } = sale;
  await putRecord("sales", {
    ...saleRecord,
    status: "completed",
    payment_method: "account",
    sync_status: "synced",
    server_id: serverId,
  });
  await putRecord("payments", payment);
  for (const [table, rows] of [
    ["sale_items", items],
    ["cylinder_exchanges", exchanges],
    ["points_ledger", pointsLedger],
  ]) {
    for (const row of rows || []) await putRecord(table, { ...row, sync_status: "synced" });
  }
  window.dispatchEvent(new CustomEvent("tezipos:sales-synced", {
    detail: { saleServerIds: { [localSaleId]: serverId } },
  }));
  return { ...result, serverSaleId: serverId };
}

async function doSyncPendingSales() {
  const pending = await getAllPendingSnapshots();
  const pendingSaleIds = new Set(pending.map((sale) => sale.local_id));
  const pendingPoints = await getByIndex("points_ledger", "sync_status", "pending");
  for (const entry of pendingPoints) {
    if (!entry.sale_local_id || pendingSaleIds.has(entry.sale_local_id)) continue;
    const snapshot = await getPendingSaleSnapshot(entry.sale_local_id);
    if (snapshot?.status === "completed") {
      pending.push(snapshot);
      pendingSaleIds.add(entry.sale_local_id);
    }
  }
  if (pending.length === 0) {
    return { syncComplete: true, synced: 0, errors: 0, conflicts: 0 };
  }

  // A single sync batch can span multiple shops -- e.g. an admin who
  // switched shops between sales on the same login. The server attributes
  // an entire upload to one location_id, so each shop's sales must go up
  // in their own snapshot rather than being lumped under whichever sale
  // happened to be pending[0] (that used to silently mis-attribute sales
  // made at shop B to shop A).
  const groups = new Map();
  for (const sale of pending) {
    const locationId = sale.location_id || 1;
    if (!groups.has(locationId)) groups.set(locationId, []);
    groups.get(locationId).push(sale);
  }

  const saleLocalIdToServerId = {};
  const combined = {
    synced: 0,
    conflicts: 0,
    errors: 0,
    conflictRecords: [],
    promoWins: [],
  };

  for (const [locationId, salesInGroup] of groups) {
    const snapshot = buildSnapshotForGroup(locationId, salesInGroup);
    let result;
    try {
      result = await uploadSyncSnapshot(snapshot);
    } catch (err) {
      combined.errors += salesInGroup.length;
      console.error(`Sync failed for location ${locationId}:`, err.message);
      continue;
    }

    combined.synced += result?.synced || 0;
    combined.conflicts += result?.conflicts || 0;
    combined.errors += result?.errors || 0;
    if (result?.conflictRecords?.length) {
      combined.conflictRecords.push(...result.conflictRecords);
    }
    if (result?.promoWins?.length) {
      combined.promoWins.push(...result.promoWins);
    }
    if (result?.saleServerIds) {
      Object.assign(saleLocalIdToServerId, result.saleServerIds);
    }
    // Sales the server refused because a discount/redemption/cross-brand
    // exchange lacked a valid supervisor approval stay pending here.
    if (result?.approvalErrors && Object.keys(result.approvalErrors).length) {
      combined.approvalErrors = { ...(combined.approvalErrors || {}), ...result.approvalErrors };
      console.warn("Sales held back for missing supervisor approval", result.approvalErrors);
    }
    if (result?.saleErrors && Object.keys(result.saleErrors).length) {
      combined.saleErrors = { ...(combined.saleErrors || {}), ...result.saleErrors };
      console.warn("Sales rejected by the server", result.saleErrors);
    }

    for (const sale of salesInGroup) {
      const serverId = result?.saleServerIds?.[sale.local_id];
      if (serverId || (result && !result.errors)) {
        sale.server_id = serverId || sale.server_id;
        sale.sync_status = serverId ? "synced" : "pending";
        await putRecord("sales", sale);
        for (const item of sale.items) {
          item.sync_status = serverId ? "synced" : "pending";
          await putRecord("sale_items", item);
        }
        for (const pmt of sale.payments) {
          pmt.sync_status = serverId ? "synced" : "pending";
          await putRecord("payments", pmt);
        }
        // Points ledger entries (earn/redeem) used to never get marked
        // here at all, which combined with a since-fixed backend bug
        // (balance_after NOT NULL violation on offline redemptions) meant
        // a failed entry stayed "pending" forever -- resync sweeps only
        // look at *sales* still marked pending (see getAllPendingSnapshots
        // above), so once its parent sale synced, an orphaned pending
        // ledger entry was never retried again. Marking it synced here
        // alongside the sale is the same trust model as items/payments
        // above; a genuinely failed merge is now rare since the backend
        // no longer rejects the insert outright.
        for (const pl of sale.pointsLedger || []) {
          pl.sync_status = serverId ? "synced" : "pending";
          await putRecord("points_ledger", pl);
        }
      }
    }
  }

  return { ...combined, saleServerIds: saleLocalIdToServerId };
}

export async function fetchReceiptForLocalSale(localSaleId) {
  const sale = await getById("sales", localSaleId);
  if (!sale || !sale.server_id) {
    throw new Error("Sale has not been synced to the server yet");
  }
  return getSaleReceipt(sale.server_id);
}

export function watchOnline(callback) {
  const handler = () => callback(navigator.onLine);
  window.addEventListener("online", handler);
  window.addEventListener("offline", handler);
  return () => {
    window.removeEventListener("online", handler);
    window.removeEventListener("offline", handler);
  };
}
