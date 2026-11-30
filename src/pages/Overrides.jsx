import { useEffect, useState } from "react";
import { getOverridesReport } from "../lib/api";

export default function Overrides() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getOverridesReport()
      .then((report) => {
        if (!cancelled) setData(report);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || "Failed to load overrides.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const creditRows = data?.creditOverrides || [];
  const payoutRows = data?.pendingPayouts || [];
  const discountRows = data?.discountApprovals || [];
  const redemptionRows = data?.redemptionApprovals || [];
  const exchangeRows = data?.exchangeApprovals || [];

  return (
    <main className="p-3 sm:p-6 max-w-5xl mx-auto space-y-6">
      <h1 className="text-2xl font-bold text-textPrimary">Overrides & approvals</h1>
      <p className="text-textSecondary text-sm">
        Credit-limit overrides, pending promotional payouts, and cashier actions a
        supervisor approved by PIN (discounts, redemptions, cross-brand exchanges).
      </p>

      {error && (
        <p className="p-3 rounded-xl bg-danger/10 text-danger text-sm">{error}</p>
      )}

      {loading && <p className="text-textMuted text-sm">Loading...</p>}

      <section className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-3">
        <h2 className="text-lg font-bold text-textPrimary">
          Credit-limit overrides ({creditRows.length})
        </h2>
        {creditRows.length === 0 && !loading && (
          <p className="text-textMuted text-sm">No credit-limit overrides on record.</p>
        )}
        {creditRows.length > 0 && (
          <div className="rounded-xl overflow-hidden border border-borderColor">
            <table className="w-full text-sm">
              <thead className="bg-surface2 text-textSecondary">
                <tr>
                  <th className="p-3 text-left">Date</th>
                  <th className="p-3 text-left">Branch</th>
                  <th className="p-3 text-left">Customer</th>
                  <th className="p-3 text-right">Total</th>
                  <th className="p-3 text-right">Discount</th>
                  <th className="p-3 text-left">Approver</th>
                </tr>
              </thead>
              <tbody>
                {creditRows.map((row) => (
                  <tr key={row.id} className="border-t border-borderColor text-textPrimary">
                    <td className="p-3">{new Date(row.created_at).toLocaleString("en-KE")}</td>
                    <td className="p-3">{row.location_name || "—"}</td>
                    <td className="p-3">{row.customer_name || row.customer_phone || "—"}</td>
                    <td className="p-3 text-right">KES {Number(row.total || 0).toFixed(2)}</td>
                    <td className="p-3 text-right">KES {Number(row.discount_amount || 0).toFixed(2)}</td>
                    <td className="p-3">{row.approver_name} ({row.approver_role})</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-3">
        <h2 className="text-lg font-bold text-textPrimary">
          Pending promo payouts ({payoutRows.length})
        </h2>
        {payoutRows.length === 0 && !loading && (
          <p className="text-textMuted text-sm">No pending promo payouts.</p>
        )}
        {payoutRows.length > 0 && (
          <div className="rounded-xl overflow-hidden border border-borderColor">
            <table className="w-full text-sm">
              <thead className="bg-surface2 text-textSecondary">
                <tr>
                  <th className="p-3 text-left">Date</th>
                  <th className="p-3 text-left">Branch</th>
                  <th className="p-3 text-left">Customer</th>
                  <th className="p-3 text-left">Type</th>
                  <th className="p-3 text-right">Value</th>
                </tr>
              </thead>
              <tbody>
                {payoutRows.map((row) => (
                  <tr key={row.id} className="border-t border-borderColor text-textPrimary">
                    <td className="p-3">{new Date(row.created_at).toLocaleString("en-KE")}</td>
                    <td className="p-3">{row.location_name || "—"}</td>
                    <td className="p-3">{row.customer_name || row.customer_phone || "—"}</td>
                    <td className="p-3 capitalize">{row.type}</td>
                    <td className="p-3 text-right">
                      KES {Number(row.cashback_amount || row.cost_value || 0).toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ApprovalSection
        title="Discount approvals"
        empty="No supervisor-approved discounts on record."
        loading={loading}
        rows={discountRows}
        columns={[
          { label: "Date", render: (row) => formatDate(row.created_at) },
          { label: "Branch", render: (row) => row.location_name || "—" },
          { label: "Cashier", render: (row) => row.cashier_name || "—" },
          { label: "Approver", render: approverLabel },
          { label: "Discount", align: "right", render: (row) => formatKes(row.discount_amount) },
          { label: "Sale total", align: "right", render: (row) => formatKes(row.total) },
        ]}
      />

      <ApprovalSection
        title="Redemption approvals"
        empty="No supervisor-approved point or reward redemptions on record."
        loading={loading}
        rows={redemptionRows}
        columns={[
          { label: "Date", render: (row) => formatDate(row.created_at) },
          { label: "Branch", render: (row) => row.location_name || "—" },
          { label: "Cashier", render: (row) => row.cashier_name || "—" },
          { label: "Approver", render: approverLabel },
          { label: "Customer", render: (row) => row.customer_name || row.customer_phone || "—" },
          {
            label: "Redeemed",
            render: (row) => (row.kind === "reward" ? `Reward: ${row.reward_name || "—"}` : "Points"),
          },
          { label: "Points", align: "right", render: (row) => row.points },
          { label: "Value", align: "right", render: (row) => formatKes(row.kes_value) },
        ]}
      />

      <ApprovalSection
        title="Cross-brand exchange approvals"
        empty="No supervisor-approved cross-brand exchanges on record."
        loading={loading}
        rows={exchangeRows}
        columns={[
          { label: "Date", render: (row) => formatDate(row.created_at) },
          { label: "Branch", render: (row) => row.location_name || "—" },
          { label: "Cashier", render: (row) => row.cashier_name || "—" },
          { label: "Approver", render: approverLabel },
          { label: "Empty in → Issued", render: (row) => `${row.empty_brand || "—"} → ${row.issued_brand || "—"}` },
          { label: "Qty", align: "right", render: (row) => row.quantity },
          { label: "Top-up", align: "right", render: (row) => formatKes(row.price_adjustment) },
        ]}
      />
    </main>
  );
}

const formatDate = (value) => (value ? new Date(value).toLocaleString("en-KE") : "—");
const formatKes = (value) => `KES ${Number(value || 0).toFixed(2)}`;
const approverLabel = (row) => `${row.approver_name || "—"}${row.approver_role ? ` (${row.approver_role})` : ""}`;

// Shared table for the supervisor-PIN approval sections (same structure as
// the credit-override table above).
function ApprovalSection({ title, empty, loading, rows, columns }) {
  return (
    <section className="p-4 rounded-2xl bg-surface1 border border-borderColor space-y-3">
      <h2 className="text-lg font-bold text-textPrimary">
        {title} ({rows.length})
      </h2>
      {rows.length === 0 && !loading && <p className="text-textMuted text-sm">{empty}</p>}
      {rows.length > 0 && (
        <div className="rounded-xl overflow-x-auto border border-borderColor">
          <table className="w-full text-sm">
            <thead className="bg-surface2 text-textSecondary">
              <tr>
                {columns.map((column) => (
                  <th key={column.label} className={`p-3 ${column.align === "right" ? "text-right" : "text-left"}`}>
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key || row.id} className="border-t border-borderColor text-textPrimary">
                  {columns.map((column) => (
                    <td key={column.label} className={`p-3 ${column.align === "right" ? "text-right" : ""}`}>
                      {column.render(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
