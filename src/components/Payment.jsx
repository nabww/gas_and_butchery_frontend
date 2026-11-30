import { useEffect, useRef, useState } from "react";
import {
  initiateM2pesa,
  getM2pesaStatus,
  linkM2pesaToSale,
  getSaleReceipt,
  authorizeAccountSale,
  approvePromoPayout,
} from "../lib/api";
import { recordCashSale, recordMpesaSale, recordSplitSale } from "../lib/saleOperations";
import { syncPendingSales, syncAuthorizedAccountSale, getPendingSaleSnapshot, saveConfirmedMpesa, saveMpesaAttempt, clearMpesaAttempt } from "../lib/db/syncQueue";
import { isOfflineSalesEnabled } from "../lib/settings";
import { printReceipt } from "../lib/receipt";
import { useCart } from "../contexts/CartContext";
import { useActiveLocation } from "../contexts/LocationContext";
import { addPendingMpesaLink, removePendingMpesaLink } from "../lib/mpesaLinks";
import Checkmark from "./Checkmark";
import { IconCash, IconDeviceMobile, IconFileInvoice } from "@tabler/icons-react";
import PromoWinModal from "./PromoWinModal";

const formatKes = (amount) =>
  `KES ${parseFloat(amount).toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

export default function PaymentUI({ onSaleCompleted, onNewMpesaCustomer, isOnline }) {
  const { activeLocationId } = useActiveLocation();
  const {
    items,
    total,
    saleId,
    saleLocalId,
    customer,
    paymentMethod,
    discountAmount,
    setPaymentMethod,
    resetCart,
    setPaymentLocked,
  } = useCart();
  const [paymentPhone, setPaymentPhone] = useState(customer?.phone || "");
  const [phoneManuallyEdited, setPhoneManuallyEdited] = useState(false);
  const [cashReceived, setCashReceived] = useState("");
  // null = untouched (show the computed default); "" = user cleared the
  // field — must stay empty instead of snapping back to the default.
  const [partialAmount, setPartialAmount] = useState(null);
  const [confirmedMpesa, setConfirmedMpesa] = useState(null);
  const completionRef = useRef(false);
  const cashDue = Math.max(0, Number(total) - Number(confirmedMpesa?.amount || 0));
  // Cash-first split: typing a partial cash amount then choosing M-Pesa
  // defaults the STK request to the remainder, not the full invoice.
  const cashEntered = parseFloat(cashReceived);
  const mpesaDefaultAmount =
    Number.isFinite(cashEntered) && cashEntered > 0 && cashEntered < Number(total)
      ? Math.round((Number(total) - cashEntered) * 100) / 100
      : Number(total);
  const mpesaAmount = partialAmount === null ? mpesaDefaultAmount : Number(partialAmount);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const [showReceipt, setShowReceipt] = useState(false);
  const [promoMessage, setPromoMessage] = useState("");
  const [showPromoModal, setShowPromoModal] = useState(false);
  const [pendingPromoWins, setPendingPromoWins] = useState([]);
  const [receiptSaleId, setReceiptSaleId] = useState(null);
  const [pendingReceiptLocalId, setPendingReceiptLocalId] = useState(null);
  const [pendingAccountCharge, setPendingAccountCharge] = useState(null);
  const [approvalPin, setApprovalPin] = useState("");
  const [approvalError, setApprovalError] = useState("");
  const [approvalLoading, setApprovalLoading] = useState(false);
  const [mpesaTransaction, setMpesaTransaction] = useState(null);
  const [mpesaStatus, setMpesaStatus] = useState(null); // null | "pending" | "timeout" | "failed"
  const [mpesaSuccess, setMpesaSuccess] = useState(false);
  const mpesaSuccessTimeoutRef = useRef(null);
  const mpesaPollRef = useRef(null);
  const resetTimerRef = useRef(null);

  const stopMpesaPolling = () => {
    if (mpesaPollRef.current) {
      clearInterval(mpesaPollRef.current);
      mpesaPollRef.current = null;
    }
  };

  // Single tracked timer for the post-sale "show receipt, then clear the
  // till" step, so repeated sales never stack timers.
  const scheduleReset = (delay = 3000) => {
    clearTimeout(resetTimerRef.current);
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      resetCart();
      setShowReceipt(false);
      setReceipt("");
      setPromoMessage("");
      setMpesaSuccess(false);
      onSaleCompleted?.();
    }, delay);
  };

  // On unmount: stop polling and clear timers. A pending reset still clears
  // the shared cart so a completed sale isn't left in it after navigating away.
  useEffect(() => () => {
    stopMpesaPolling();
    clearTimeout(mpesaSuccessTimeoutRef.current);
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetCart();
    }
  }, []);



  useEffect(() => {
    setPaymentLocked(!!mpesaTransaction || !!confirmedMpesa);
  }, [mpesaTransaction, confirmedMpesa, setPaymentLocked]);

  useEffect(() => {
    let active = true;
    setConfirmedMpesa(null);
    setPartialAmount(null);
    completionRef.current = false;
    if (!saleLocalId) return () => { active = false; };
    getPendingSaleSnapshot(saleLocalId).then((draft) => {
      if (active && draft?.status !== "completed" && draft?.confirmed_mpesa) {
        setConfirmedMpesa(draft.confirmed_mpesa);
        setPaymentMethod("cash");
      }
    }).catch((err) => { if (active) setError(err.message || "Could not restore payment state"); });
    return () => { active = false; };
  }, [saleLocalId]);

  useEffect(() => () => setPaymentLocked(false), [setPaymentLocked]);

  useEffect(() => {
    if (!isOnline && paymentMethod === "mpesa") {
      setPaymentMethod("cash");
    }
  }, [isOnline, paymentMethod, setPaymentMethod]);

  useEffect(() => {
    if (
      paymentMethod === "account" &&
      (!isOnline || !customer?.corporate_account_id)
    ) {
      setPaymentMethod("cash");
    }
  }, [isOnline, paymentMethod, customer?.corporate_account_id, setPaymentMethod]);

  useEffect(() => {
    if (paymentMethod === "mpesa" && !phoneManuallyEdited) {
      setPaymentPhone(customer?.phone || "");
    }
  }, [paymentMethod, customer?.phone, phoneManuallyEdited]);

  // Clear stale promo/receipt state when the sale or customer changes.
  useEffect(() => {
    setShowPromoModal(false);
    setPendingPromoWins([]);
    setReceiptSaleId(null);
    setPromoMessage("");
    setShowReceipt(false);
    setReceipt("");
    setMpesaSuccess(false);
    setError("");
    setPendingAccountCharge(null);
    setApprovalPin("");
    setApprovalError("");
  }, [saleLocalId, customer?.id]);

  // When the background sync later uploads a sale we completed while offline,
  // fetch and display its receipt so the till does not get stuck.
  useEffect(() => {
    const onSynced = (e) => {
      const saleServerIds = e.detail?.saleServerIds;
      if (
        pendingReceiptLocalId &&
        saleServerIds?.[pendingReceiptLocalId]
      ) {
        const serverSaleId = saleServerIds[pendingReceiptLocalId];
        setPendingReceiptLocalId(null);
        getSaleReceipt(serverSaleId)
          .then((receiptText) => {
            setReceipt(receiptText);
            setShowReceipt(true);
            setTimeout(() => {
              setShowReceipt(false);
              setReceipt("");
            }, 3000);
          })
          .catch(() => {
            // Receipt will remain available in the sales report.
          });
      }
    };
    window.addEventListener("tezipos:sales-synced", onSynced);
    return () => window.removeEventListener("tezipos:sales-synced", onSynced);
  }, [pendingReceiptLocalId]);

  if (items.length === 0) {
    return null;
  }

  const requestAccountAuthorization = async (pin) => {
    const draft = await getPendingSaleSnapshot(saleLocalId);
    if (!draft) throw new Error("No active sale");
    return authorizeAccountSale(customer.corporate_account_id, saleLocalId, total, pin, draft.location_id, customer.id);
  };

  const finalizeAuthorizedAccountSale = async (authorization) => {
    const result = await syncAuthorizedAccountSale(saleLocalId, authorization);
    const realSaleId = result.serverSaleId;
    setPendingAccountCharge(null);
    setApprovalPin("");
    const promo = result.promoWins?.find((entry) => entry.saleId === realSaleId);
    if (promo?.wins?.length) {
      setReceiptSaleId(realSaleId);
      setPendingPromoWins(promo.wins);
      setShowPromoModal(true);
    } else {
      const receiptText = await getSaleReceipt(realSaleId).catch(
        () => "Sale completed and synced, but the receipt could not be loaded. Check the Sales report.",
      );
      setReceipt(receiptText);
      setShowReceipt(true);
      scheduleReset();
    }
    return realSaleId;
  };

  const handleProcessPayment = async () => {
    if (!saleId || !saleLocalId) {
      setError("No active sale");
      return;
    }

    setLoading(true);
    setError("");

    try {
      if (!isOnline && !isOfflineSalesEnabled()) {
        setError("Offline sales are disabled. Please connect to the network.");
        setLoading(false);
        return;
      }

      if (paymentMethod === "cash") {
        const amount = parseFloat(cashReceived);
        if (isNaN(amount) || amount < cashDue) {
          setError(`Insufficient payment. Required: ${formatKes(cashDue)}`);
          setLoading(false);
          return;
        }
        if (confirmedMpesa) {
          if (!isOnline) throw new Error("Reconnect to complete the split payment");
          const status = await getM2pesaStatus(confirmedMpesa.mpesa_transaction_id);
          if (status.pending || status.resultCode !== "0") throw new Error("M-Pesa payment is not confirmed");
          await finalizeMpesaSale(confirmedMpesa.mpesa_transaction_id, status.amount ?? confirmedMpesa.amount, amount);
          return;
        }
        // Always record locally first; helper also tries server when online.
        await recordCashSale(saleId, saleLocalId, amount);
      } else if (paymentMethod === "mpesa") {
        if (!isOnline) {
          setError("M-Pesa requires an internet connection");
          setLoading(false);
          return;
        }
        if (!paymentPhone) {
          setError("Phone number required for M-Pesa");
          setLoading(false);
          return;
        }
        const draft = await getPendingSaleSnapshot(saleLocalId);
        if (!draft?.location_id || String(draft.location_id) !== String(activeLocationId)) {
          throw new Error("The sale's shop does not match the selected shop. Reopen the till before sending payment.");
        }
        const requested = partialAmount === null ? mpesaDefaultAmount : Number(partialAmount);
        if (!Number.isFinite(requested) || requested <= 0 || requested > Number(total)) {
          throw new Error("M-Pesa amount must be greater than zero and no more than the total");
        }
        // A cancelled STK may still confirm on the customer's phone. Resolve
        // any earlier unresolved request for this draft before starting a new
        // one, or the same sale could be charged twice.
        const priorAttempt = draft.pending_mpesa_attempt;
        if (priorAttempt?.mpesa_transaction_id) {
          const prior = await getM2pesaStatus(priorAttempt.mpesa_transaction_id);
          if (prior.pending) {
            setMpesaTransaction({ mpesa_transaction_id: priorAttempt.mpesa_transaction_id, amount: priorAttempt.amount });
            setMpesaStatus("pending");
            setLoading(false);
            startMpesaPolling(priorAttempt.mpesa_transaction_id);
            return;
          }
          if (prior.resultCode === "0") {
            await clearMpesaAttempt(saleLocalId);
            setMpesaTransaction({ mpesa_transaction_id: priorAttempt.mpesa_transaction_id, amount: priorAttempt.amount });
            await finalizeMpesaSale(priorAttempt.mpesa_transaction_id, prior.amount ?? priorAttempt.amount);
            return;
          }
          await clearMpesaAttempt(saleLocalId);
        }
        const transaction = await initiateM2pesa(paymentPhone, requested, draft.location_id);
        await saveMpesaAttempt(saleLocalId, { mpesa_transaction_id: transaction.mpesa_transaction_id, amount: requested });
        setMpesaTransaction(transaction);
        setMpesaStatus("pending");
        setLoading(false);
        startMpesaPolling(transaction.mpesa_transaction_id);
        return;
      } else if (paymentMethod === "account") {
        if (!isOnline) {
          setError("Account sales require an internet connection");
          setLoading(false);
          return;
        }
        if (!customer?.corporate_account_id) {
          setError("Select a corporate customer to charge this sale to their account");
          setLoading(false);
          return;
        }

        const creditCheck = await requestAccountAuthorization();
        if (creditCheck.wouldExceed && !creditCheck.authorization) {
          setPendingAccountCharge({
            saleId,
            corporateAccountId: customer.corporate_account_id,
            creditCheck,
          });
          return;
        }

        // Recording locally marks the sale completed (like cash/mpesa) so
        // the normal offline-sync path picks it up, assigns a real server
        // id, and runs stock/loyalty/promo side effects exactly once.
        await finalizeAuthorizedAccountSale(creditCheck.authorization);
        return;
      }

      if (isOnline) {
        // Only a failure to sync the sale itself means it's still pending
        // locally. Fetching the receipt afterwards is just for display --
        // if that hiccups (slow response, brief network blip) the sale has
        // already completed and synced, so it must not be treated the same
        // as a real sync failure (that used to skip resetCart() entirely
        // and leave the till stuck showing a completed sale/cart).
        let syncResult;
        try {
          syncResult = await syncPendingSales();
        } catch (syncErr) {
          syncResult = null;
        }

        if (!syncResult) {
          setPendingReceiptLocalId(saleLocalId);
        }

        const serverSaleId =
          syncResult?.saleServerIds?.[saleLocalId] || saleLocalId;
        const promo = syncResult?.promoWins?.find(
          (entry) => entry.saleId === serverSaleId,
        );
        if (promo?.wins?.length && serverSaleId && serverSaleId !== saleLocalId) {
          setReceiptSaleId(serverSaleId);
          setPendingPromoWins(promo.wins);
          setShowPromoModal(true);
        } else {
          let receiptText = "Receipt will print after sync.";
          if (serverSaleId && serverSaleId !== saleLocalId) {
            try {
              receiptText = await getSaleReceipt(serverSaleId);
            } catch (receiptErr) {
              receiptText =
                "Sale completed and synced, but the receipt could not be loaded. Check the Sales report.";
            }
          }
          setReceipt(receiptText);
          setShowReceipt(true);
          scheduleReset(syncResult ? 3000 : 1000);
        }
      } else {
        setPendingReceiptLocalId(saleLocalId);
        setReceipt("Receipt will print after sync.");
        setShowReceipt(true);
        scheduleReset(1000);
      }

    } catch (err) {
      if (paymentMethod === "account" && err.data?.requiresApproval && err.data.creditCheck) {
        setPendingAccountCharge({
          saleId,
          corporateAccountId: customer.corporate_account_id,
          creditCheck: err.data.creditCheck,
        });
      } else {
        setError(err.message || "Failed to process payment");
      }
    } finally {
      setLoading(false);
    }
  };

  const MPESA_POLL_INTERVAL_MS = 3000;
  const MPESA_MAX_POLLS = 20; // ~60s, then show a "still waiting" state

  const startMpesaPolling = (mpesaTransactionId) => {
    stopMpesaPolling();
    let pollCount = 0;
    mpesaPollRef.current = setInterval(async () => {
      pollCount += 1;
      try {
        const status = await getM2pesaStatus(mpesaTransactionId);
        if (status.pending) {
          if (pollCount >= MPESA_MAX_POLLS) {
            stopMpesaPolling();
            setMpesaStatus("timeout");
          }
          return;
        }
        stopMpesaPolling();
        if (status.resultCode === "0") {
          await finalizeMpesaSale(mpesaTransactionId, status.amount);
        } else {
          await clearMpesaAttempt(saleLocalId).catch(() => {});
          setMpesaTransaction(null);
          setMpesaStatus(null);
          setError(status.resultDesc || "Payment was not completed.");
        }
      } catch (err) {
        stopMpesaPolling();
        setMpesaStatus("timeout");
        setError(err.message || "Unable to confirm payment status. Check again before sending another request.");
      }
    }, MPESA_POLL_INTERVAL_MS);
  };

  const finalizeMpesaSale = async (mpesaTransactionId, collectedAmount, cashAmount) => {
    if (completionRef.current) return;
    completionRef.current = true;
    setLoading(true);
    setError("");
    try {
      // Only recorded/completed locally now that STK success is confirmed
      // — marks the sale completed (like cash), so the normal offline-sync
      // path picks it up and runs stock/loyalty/promo side effects exactly
      // once.
      const chargedAmount = Number(collectedAmount ?? mpesaTransaction?.amount);
      if (!Number.isFinite(chargedAmount) || chargedAmount <= 0 || chargedAmount > Number(total) + 0.004) {
        // Money is confirmed collected but can't be matched to this sale —
        // queue the link so the retry/reconciliation path knows about it.
        addPendingMpesaLink({ mpesaTransactionId, saleLocalId });
        await clearMpesaAttempt(saleLocalId).catch(() => {});
        setError(
          `The customer paid ${formatKes(chargedAmount)} but the sale total is now ${formatKes(total)}. ` +
            "Do not resend. Ask a supervisor to reconcile this payment.",
        );
        return;
      }

      if (chargedAmount < Number(total) - 0.004) {
        const confirmed = { mpesa_transaction_id: mpesaTransactionId, amount: chargedAmount };
        await saveConfirmedMpesa(saleLocalId, confirmed);
        setConfirmedMpesa(confirmed);
        setPaymentMethod("cash");
        setMpesaTransaction(null);
        setMpesaStatus(null);
        if (cashAmount === undefined) return;
        if (!isOnline || Number(cashAmount) < Number(total) - chargedAmount) {
          throw new Error("Cash must cover the remaining balance while online");
        }
        await recordSplitSale(saleId, saleLocalId, chargedAmount, cashAmount, isOnline);
      } else {
        await recordMpesaSale(saleId, saleLocalId, chargedAmount);
      }
      await clearMpesaAttempt(saleLocalId).catch(() => {});
      addPendingMpesaLink({ mpesaTransactionId, saleLocalId });

      const syncResult = await syncPendingSales().catch(() => null);
      const realSaleId = syncResult?.saleServerIds?.[saleLocalId] || saleId;
      if (typeof realSaleId !== "number") {
        setMpesaTransaction(null);
        setMpesaStatus(null);
        setReceipt("Payment received. The sale is saved on this device and will sync automatically; the receipt will be in the Sales report.");
        setShowReceipt(true);
        scheduleReset();
        return;
      }

      let linkResult;
      try {
        linkResult = await linkM2pesaToSale(mpesaTransactionId, realSaleId);
        removePendingMpesaLink(mpesaTransactionId);
      } catch (linkErr) {
        // The customer has paid and the sale is synced -- never leave the
        // till stuck or invite a second push. Transient failures stay queued
        // for the background retry; a rejection needs a supervisor.
        const rejected = [400, 404, 409].includes(linkErr.status);
        if (rejected) removePendingMpesaLink(mpesaTransactionId);
        setMpesaTransaction(null);
        setMpesaStatus(null);
        setReceipt(
          rejected
            ? `Payment received and sale saved, but the payment could not be matched to it: ${linkErr.message} Tell a supervisor.`
            : "Payment received and sale saved. The payment will be matched to the sale automatically; the receipt is in the Sales report.",
        );
        setShowReceipt(true);
        scheduleReset(rejected ? 8000 : 3000);
        return;
      }
      const { payer, pointsEarned, promoWins } = linkResult;
      if (payer && payer.registered_via === "mpesa_auto" && !payer.consent_given_at) {
        onNewMpesaCustomer?.(payer);
      }

      if (promoWins?.length) {
        setReceiptSaleId(realSaleId);
        setPendingPromoWins(promoWins);
        setShowPromoModal(true);
      } else {
        const receiptText = await getSaleReceipt(realSaleId).catch(
          () => "Sale completed and synced, but the receipt could not be loaded. Check the Sales report.",
        );
        setMpesaSuccess(true);
        setReceipt(receiptText);
        setShowReceipt(true);
        if (mpesaSuccessTimeoutRef.current) {
          clearTimeout(mpesaSuccessTimeoutRef.current);
        }
        mpesaSuccessTimeoutRef.current = setTimeout(() => {
          setMpesaSuccess(false);
        }, 1500);
      }
      setMpesaTransaction(null);
      setMpesaStatus(null);
      if (!promoWins?.length) scheduleReset();
    } catch (err) {
      setError(err.message || "Failed to finalize M-Pesa payment");
    } finally {
      completionRef.current = false;
      setLoading(false);
    }
  };

  const handleCheckMpesaAgain = async () => {
    if (!mpesaTransaction) return;
    setLoading(true);
    setError("");
    try {
      const status = await getM2pesaStatus(mpesaTransaction.mpesa_transaction_id);
      if (status.pending) {
        setLoading(false);
        return;
      }
      if (status.resultCode === "0") {
        await finalizeMpesaSale(mpesaTransaction.mpesa_transaction_id, status.amount);
      } else {
        await clearMpesaAttempt(saleLocalId).catch(() => {});
        setMpesaTransaction(null);
        setMpesaStatus(null);
        setError(status.resultDesc || "Payment was not completed.");
      }
    } catch (err) {
      setError(err.message || "Failed to check M-Pesa payment status");
    } finally {
      setLoading(false);
    }
  };

  const handleCancelMpesa = async () => {
    stopMpesaPolling();
    // The request may still be sitting on the customer's phone — keep it on
    // the draft so the next checkout resolves it instead of pushing again.
    if (mpesaTransaction?.mpesa_transaction_id) {
      await saveMpesaAttempt(saleLocalId, {
        mpesa_transaction_id: mpesaTransaction.mpesa_transaction_id,
        amount: mpesaTransaction.amount,
      }).catch(() => {});
      setError("The request may still arrive on the customer's phone. Starting a new payment checks its status first.");
    } else {
      setError("");
    }
    setMpesaTransaction(null);
    setMpesaStatus(null);
  };

  const handleApproveCreditOverride = async () => {
    if (!pendingAccountCharge) return;
    setApprovalLoading(true);
    setApprovalError("");
    try {
      const creditCheck = await requestAccountAuthorization(approvalPin);
      await finalizeAuthorizedAccountSale(creditCheck.authorization);
    } catch (err) {
      setApprovalError(err.message || "Approval failed");
      setApprovalLoading(false);
      return;
    }

    // The account has already been charged at this point -- a receipt-fetch
    // hiccup below must not be reported as an approval failure, nor should
    // it stop the cart from resetting for a sale that already went through.
    setApprovalLoading(false);
  };

  const handlePromoClose = () => {
    setShowPromoModal(false);
    setPendingPromoWins([]);
    setReceiptSaleId(null);
    if (!receiptSaleId) return;
    // The sale is already synced by the time the promo modal can appear --
    // a receipt-fetch failure here is just a display hiccup, not a reason
    // to leave the till stuck on a completed sale/cart.
    getSaleReceipt(receiptSaleId)
      .catch(() => "Sale completed and synced, but the receipt could not be loaded. Check the Sales report.")
      .then((receiptText) => {
        setReceipt(receiptText);
        setMpesaSuccess(paymentMethod === "mpesa");
        setShowReceipt(true);
        scheduleReset();
      });
  };

  const handlePromoConfirm = async (decisions, pin) => {
    const issuedIds = Object.entries(decisions)
      .filter(([, decision]) => decision === "issued")
      .map(([id]) => Number(id));

    if (issuedIds.length > 0 && !pin) {
      throw new Error("PIN required to issue promo wins");
    }

    if (issuedIds.length > 0) {
      await Promise.all(
        issuedIds.map((id) => approvePromoPayout(id, pin)),
      );
    }

    setShowPromoModal(false);
    setPendingPromoWins([]);
    if (!receiptSaleId) {
      setReceiptSaleId(null);
      return;
    }
    // Same reasoning as handlePromoClose: the sale (and the promo payout
    // decision above) already succeeded -- don't let a receipt-fetch
    // hiccup stop the cart from resetting.
    let receiptText;
    try {
      receiptText = await getSaleReceipt(receiptSaleId);
    } catch (err) {
      receiptText =
        "Sale completed and synced, but the receipt could not be loaded. Check the Sales report.";
    }
    setReceipt(receiptText);
    setMpesaSuccess(paymentMethod === "mpesa");
    setShowReceipt(true);
    setReceiptSaleId(null);
    scheduleReset();
  };

  const handlePrintReceipt = () => printReceipt(receipt);

  const canCheckout =
    !loading &&
    (paymentMethod === "mpesa" ||
      paymentMethod === "account" ||
      (paymentMethod === "cash" &&
        cashReceived &&
        !isNaN(parseFloat(cashReceived)) &&
        parseFloat(cashReceived) >= cashDue && (!confirmedMpesa || isOnline)));

  return (
    <div className="flex flex-col">
      {showPromoModal && (
        <PromoWinModal
          wins={pendingPromoWins}
          customerName={customer?.name}
          onClose={handlePromoClose}
          onConfirm={handlePromoConfirm}
        />
      )}

      <h2 className="text-textSecondary text-xs font-semibold uppercase tracking-wide mb-4">
        Checkout
      </h2>

      {mpesaStatus ? (
        <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-3 text-center">
          <IconDeviceMobile size={40} stroke={1.5} className="mx-auto text-primary" aria-hidden="true" />
          {mpesaStatus === "pending" ? (
            <>
              <p className="text-textPrimary font-semibold text-sm">
                Awaiting customer PIN entry on {paymentPhone}...
              </p>
              <p className="text-textMuted text-xs">
                STK push sent for {formatKes(mpesaTransaction?.amount || total)}. This will update automatically.
              </p>
            </>
          ) : (
            <p className="text-warning font-semibold text-sm">
              Still waiting for a response. The customer may need more time, or the
              request may have expired.
            </p>
          )}
          {error && (
            <p className="text-danger text-xs font-semibold">{error}</p>
          )}
          <div className="flex gap-2">
            {mpesaStatus === "timeout" && (
              <button
                onClick={handleCheckMpesaAgain}
                disabled={loading}
                className="flex-1 py-2.5 rounded-xl bg-primary text-onPrimary text-sm font-semibold hover:bg-primaryDark transition-colors disabled:opacity-50">
                {loading ? "Checking..." : "Check again"}
              </button>
            )}
            <button
              onClick={handleCancelMpesa}
              className="flex-1 py-2.5 rounded-xl border border-borderColor bg-surface2 text-textSecondary text-sm font-semibold hover:bg-surface3">
              Cancel
            </button>
          </div>
        </div>
      ) : pendingAccountCharge ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!approvalLoading && approvalPin.length === 6) handleApproveCreditOverride();
          }}
          className="p-4 rounded-2xl bg-warning/10 border border-warning/30 space-y-3">
          <p className="text-warning font-semibold text-sm">
            This sale (KES {total.toFixed(2)}) would exceed the account's available credit
            (KES {pendingAccountCharge.creditCheck.availableCredit.toFixed(2)} left). A
            supervisor or admin must approve to continue.
          </p>
          <input
            type="password"
            inputMode="numeric"
            maxLength={6}
            autoFocus
            value={approvalPin}
            onChange={(e) => setApprovalPin(e.target.value)}
            placeholder="Supervisor/admin PIN"
            className="w-full px-3 py-2.5 rounded-xl bg-surface2 border border-borderColor text-textPrimary placeholder:text-textMuted focus:outline-none focus:border-primary text-sm"
          />
          {approvalError && (
            <p className="text-danger text-xs font-semibold">{approvalError}</p>
          )}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={approvalLoading || approvalPin.length !== 6}
              className="flex-1 py-2.5 rounded-xl bg-primary text-onPrimary text-sm font-semibold hover:bg-primaryDark transition-colors disabled:opacity-50">
              {approvalLoading ? "Verifying..." : "Approve & Charge"}
            </button>
            <button
              type="button"
              onClick={() => {
                setPendingAccountCharge(null);
                setApprovalPin("");
                setApprovalError("");
              }}
              disabled={approvalLoading}
              className="flex-1 py-2.5 rounded-xl border border-borderColor bg-surface2 text-textSecondary text-sm font-semibold hover:bg-surface3 disabled:opacity-50">
              Cancel
            </button>
          </div>
        </form>
      ) : showReceipt ? (
        <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-3">
          {mpesaSuccess && (
            <div className="flex flex-col items-center justify-center gap-2 py-4 text-success">
              <span className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-success/20">
                <Checkmark className="w-7 h-7" />
              </span>
              <p className="font-semibold text-sm">Payment received</p>
            </div>
          )}
          <pre className="text-textPrimary text-xs whitespace-pre-wrap font-mono">
            {receipt}
          </pre>
          {promoMessage && <p className="p-3 rounded-xl bg-success/10 text-success text-sm font-semibold">{promoMessage}</p>}
          <button
            onClick={handlePrintReceipt}
            className="w-full py-2.5 rounded-xl bg-surface2 border border-borderColor text-textPrimary font-semibold hover:bg-surface3 transition-colors active:scale-[0.98]">
            Print Receipt
          </button>
          <p className="text-textSecondary text-sm text-center">
            Sale completed. New transaction starting...
          </p>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canCheckout) handleProcessPayment();
          }}
          className="space-y-4">
          <div className="flex justify-between items-center p-4 rounded-2xl bg-surface1 border border-borderColor">
            <span className="text-textSecondary font-medium">Total due</span>
            <span className="text-textPrimary text-xl font-bold">{formatKes(total)}</span>
          </div>

          <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-3">
            <p className="text-textSecondary text-xs font-semibold uppercase tracking-wide">
              Payment method
            </p>
            <div className="grid grid-cols-2 gap-3">
              <label
                className={`flex items-center justify-center gap-2 py-3 rounded-xl border cursor-pointer transition-all ${
                  paymentMethod === "cash"
                    ? "bg-primary/15 border-primary text-textPrimary"
                    : "bg-surface2 border-borderColor text-textSecondary hover:border-borderStrong"
                }`}>
                <input
                  type="radio"
                  value="cash"
                  checked={paymentMethod === "cash"}
                  onChange={(e) => { if (!confirmedMpesa) setPaymentMethod(e.target.value); }}
                  className="sr-only"
                />
                <IconCash size={20} stroke={1.75} aria-hidden="true" />
                <span className="font-semibold text-sm">{confirmedMpesa ? "Cash (split)" : "Cash"}</span>
              </label>

              <label
                className={`flex items-center justify-center gap-2 py-3 rounded-xl border cursor-pointer transition-all ${
                  !isOnline
                    ? "opacity-40 cursor-not-allowed bg-surface2 border-borderColor text-textMuted"
                    : paymentMethod === "mpesa"
                      ? "bg-primary/15 border-primary text-textPrimary"
                      : "bg-surface2 border-borderColor text-textSecondary hover:border-borderStrong"
                }`}>
                <input
                  type="radio"
                  value="mpesa"
                  checked={paymentMethod === "mpesa"}
                  onChange={(e) => { if (!confirmedMpesa) setPaymentMethod(e.target.value); }}
                  disabled={!isOnline || !!confirmedMpesa}
                  className="sr-only"
                />
                <IconDeviceMobile size={20} stroke={1.75} aria-hidden="true" />
                <span className="font-semibold text-sm">{confirmedMpesa || (mpesaAmount > 0 && mpesaAmount < total) ? "M-Pesa (split)" : "M-Pesa"}</span>
              </label>

              {customer?.corporate_account_id && (
                <label
                  className={`col-span-2 flex items-center justify-center gap-2 py-3 rounded-xl border cursor-pointer transition-all ${
                    !isOnline
                      ? "opacity-40 cursor-not-allowed bg-surface2 border-borderColor text-textMuted"
                      : paymentMethod === "account"
                        ? "bg-primary/15 border-primary text-textPrimary"
                        : "bg-surface2 border-borderColor text-textSecondary hover:border-borderStrong"
                  }`}>
                  <input
                    type="radio"
                    value="account"
                    checked={paymentMethod === "account"}
                    onChange={(e) => { if (!confirmedMpesa) setPaymentMethod(e.target.value); }}
                    disabled={!isOnline || !!confirmedMpesa}
                    className="sr-only"
                  />
                  <IconFileInvoice size={20} stroke={1.75} aria-hidden="true" />
                  <span className="font-semibold text-sm">Charge to Account</span>
                </label>
              )}
            </div>
            {!isOnline && (
              <p className="text-textMuted text-xs">M-Pesa and Account sales require an internet connection.</p>
            )}
          </div>

          {confirmedMpesa && (
            <p className="p-3 rounded-xl bg-success/10 text-success text-sm">
              Split payment: M-Pesa received {formatKes(confirmedMpesa.amount)}.
              Cash remainder: {formatKes(cashDue)}. Do not send another STK push.
            </p>
          )}
          {paymentMethod === "cash" && (
            <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-2">
              <label className="text-textSecondary text-xs font-semibold uppercase tracking-wide">
                Amount received (KES)
              </label>
              <input
                type="number"
                min={cashDue}
                step="any"
                value={cashReceived}
                onChange={(e) => setCashReceived(e.target.value)}
                placeholder="Enter amount received"
                className="w-full px-3 py-2.5 rounded-xl bg-surface2 border border-borderColor text-textPrimary placeholder:text-textMuted focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all text-sm"
              />
              {cashReceived &&
                !isNaN(parseFloat(cashReceived)) &&
                parseFloat(cashReceived) >= cashDue && (
                  <div className="text-success text-sm font-semibold">
                    Change: {formatKes(parseFloat(cashReceived) - cashDue)}
                  </div>
                )}
            </div>
          )}

          {paymentMethod === "mpesa" && (
            <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-2">
              <label className="text-textSecondary text-xs font-semibold uppercase tracking-wide">
                Phone number
              </label>
              <input
                type="tel"
                value={paymentPhone}
                onChange={(e) => {
                  setPhoneManuallyEdited(true);
                  setPaymentPhone(e.target.value);
                }}
                placeholder="+254712345678"
                className="w-full px-3 py-2.5 rounded-xl bg-surface2 border border-borderColor text-textPrimary placeholder:text-textMuted focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all text-sm"
              />
              <p className="text-textMuted text-xs">STK push will be sent to this number.</p>
              <label className="block text-textSecondary text-xs font-semibold">Amount to collect (KES)</label>
              <input
                type="number" min="1" max={total} step="0.01"
                value={partialAmount === null ? mpesaDefaultAmount : partialAmount}
                onChange={(e) => setPartialAmount(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl bg-surface2 border border-borderColor text-textPrimary"
              />
              <p className="text-textMuted text-xs">
                {mpesaAmount > 0 && mpesaAmount < total
                  ? `Split: collect ${formatKes(total - mpesaAmount)} cash after M-Pesa confirms.`
                  : "Leave the full total for M-Pesa only."}
              </p>
            </div>
          )}

          {paymentMethod === "account" && customer?.corporate_account_id && (
            <div className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-1">
              <p className="text-textSecondary text-xs font-semibold uppercase tracking-wide">
                Corporate account
              </p>
              <p className="text-textPrimary text-sm">
                Available credit: KES{" "}
                {(parseFloat(customer.credit_limit) - parseFloat(customer.current_balance)).toFixed(2)}
              </p>
              <p className="text-textMuted text-xs">
                Sales exceeding the limit require supervisor/admin approval.
              </p>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-xl bg-danger/15 border border-danger/30 text-danger text-sm font-semibold">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={!canCheckout}
            className="w-full rounded-xl bg-primary text-onPrimary font-bold py-4 px-4 text-base shadow-card transition-all duration-150 hover:bg-primaryDark hover:shadow-card-hover active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed">
            {loading ? "Processing..." : "Checkout"}
          </button>
        </form>
      )}
    </div>
  );
}
