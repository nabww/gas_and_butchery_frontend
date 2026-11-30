import { useEffect, useRef, useState } from "react";
import { IconLock, IconShieldCheck } from "@tabler/icons-react";
import { verifyApprovalPin } from "../lib/api";

/**
 * Supervisor/admin PIN approval for a cashier action (manual discount,
 * points/reward redemption, cross-brand exchange).
 *
 * Online only: the PIN is checked by POST /api/auth/verify-approval and is
 * never stored. On success onApprove receives
 *   { approver: { id, name, role }, approvalToken }
 * where approvalToken is a signed approval bound to `context` (action, sale,
 * customer, amount) that rides on the queued record so the server can
 * re-validate the approver at sync.
 *
 * Props:
 *   title, description  -- what is being approved (shown to the supervisor)
 *   context             -- { action, saleLocalId?, customerId?, amount? }
 *   onApprove, onCancel
 */
export default function SupervisorPinModal({
  title = "Supervisor approval",
  description,
  context,
  onApprove,
  onCancel,
}) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const [loading, setLoading] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  const handleSubmit = async (event) => {
    event?.preventDefault();
    if (!/^\d{6}$/.test(pin)) {
      setError("Enter the supervisor's 6-digit PIN");
      return;
    }
    if (!online) {
      setError("Approval needs a connection -- reconnect and try again.");
      return;
    }
    setLoading(true);
    setError("");
    setLocked(false);
    try {
      const result = await verifyApprovalPin(pin, context || {});
      if (context?.action && !result?.approval_token) {
        throw new Error("Server did not return an approval. Check that the backend is up to date.");
      }
      setPin("");
      await onApprove({ approver: result.staff, approvalToken: result.approval_token || null });
    } catch (err) {
      setPin("");
      if (err.status === 423) {
        setLocked(true);
        setError("That approver account is locked after repeated wrong PINs. Try another supervisor or wait.");
      } else {
        setError(err.message || "Approval failed");
      }
      inputRef.current?.focus();
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="supervisor-pin-title">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm rounded-2xl bg-surface1 text-textPrimary shadow-2xl border border-borderColor p-5 space-y-4">
        <div className="flex items-start gap-3">
          <IconShieldCheck size={28} stroke={1.75} className="text-primary shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <h3 id="supervisor-pin-title" className="text-base font-bold text-textPrimary">{title}</h3>
            {description && <p className="text-sm text-textSecondary mt-1">{description}</p>}
            <p className="text-xs text-textMuted mt-1">
              A supervisor or admin enters their PIN. They'll be recorded as the approver.
            </p>
          </div>
        </div>

        <input
          ref={inputRef}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          value={pin}
          disabled={loading || !online}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
          placeholder="6-digit supervisor PIN"
          aria-label="Supervisor PIN"
          className="w-full px-3 py-2.5 rounded-xl bg-surface2 border border-borderColor text-textPrimary placeholder:text-textMuted focus:outline-none focus:border-primary text-sm tracking-widest disabled:opacity-50"
        />

        {!online && (
          <p className="p-2 rounded-lg bg-warning/10 text-warning text-xs font-semibold" role="status">
            Offline -- supervisor approval needs a connection.
          </p>
        )}
        {error && (
          <p className="p-2 rounded-lg bg-danger/10 text-danger text-xs font-semibold flex items-center gap-1.5" role="alert">
            {locked && <IconLock size={14} stroke={2} aria-hidden="true" />}
            {error}
          </p>
        )}

        <div className="flex gap-2">
          <button
            type="submit"
            disabled={loading || !online || pin.length !== 6}
            className="flex-1 py-2.5 rounded-xl bg-primary text-onPrimary text-sm font-semibold hover:bg-primaryDark transition-colors disabled:opacity-50">
            {loading ? "Checking..." : "Approve"}
          </button>
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="flex-1 py-2.5 rounded-xl border border-borderColor bg-surface2 text-textSecondary text-sm font-semibold hover:bg-surface3 hover:text-textPrimary transition-colors disabled:opacity-50">
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
