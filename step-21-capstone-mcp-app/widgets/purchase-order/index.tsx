/** Purchase Order Card: one order, its lines, status and next steps. Actions go through the chat, so confirmations stay visible. */
import React from "react";
import { createRoot } from "react-dom/client";
import { useMcpApp } from "../shared/useMcpApp";
import { Banner, Empty, StatusPill, WidgetHeader, money, num } from "../shared/library";

interface Po {
  po_id: string; supplier_name: string; supplier_email: string | null; payment_terms: string; lead_time_days: number;
  status: string; note: string; created_at: string; approved_at: string | null; received_at: string | null; expected_by: string | null;
  total: number; lines: { line_no: number; sku: string; name: string; quantity: number; unit_cost: number; line_total: number }[];
}
interface Data { purchase_order: Po; currency: string; next_steps: { label: string; prompt: string }[]; error?: { message: string } }

function PurchaseOrderCard() {
  const { app, data, error } = useMcpApp<Data>({ name: "purchase-order", version: "1.0.0" });
  if (error) return <div className="widget-shell"><Banner tone="error">{error}</Banner></div>;
  if (!data) return <div className="widget-shell"><Empty>Loading purchase order…</Empty></div>;
  if (data.error || !data.purchase_order) return <div className="widget-shell"><Banner tone="error">{data.error?.message ?? "Purchase order not found."}</Banner></div>;
  const po = data.purchase_order;
  const cur = data.currency;
  const timeline = [
    `Created ${po.created_at.slice(0, 10)}`,
    po.approved_at ? `approved ${po.approved_at.slice(0, 10)}` : null,
    po.expected_by && po.status === "approved" ? `expected by ${po.expected_by}` : null,
    po.received_at ? `received ${po.received_at.slice(0, 10)}` : null,
  ].filter(Boolean).join(" · ");

  return (
    <div className="widget-shell">
      <WidgetHeader title={`${po.po_id} · ${po.supplier_name}`} subtitle={timeline}>
        <StatusPill status={po.status} />
      </WidgetHeader>
      <div className="card lib-table-wrap">
        <table className="lib-table">
          <thead><tr><th>#</th><th>Product</th><th className="lib-right">Qty</th><th className="lib-right">Unit cost</th><th className="lib-right">Line total</th></tr></thead>
          <tbody>
            {po.lines.map((l) => (
              <tr key={l.line_no}>
                <td>{l.line_no}</td>
                <td>{l.name}<div className="lib-muted mono">{l.sku}</div></td>
                <td className="lib-right">{num(l.quantity)}</td>
                <td className="lib-right">{money(l.unit_cost, cur)}</td>
                <td className="lib-right">{money(l.line_total, cur)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {po.note && <p className="lib-muted">Note (written by a user): {po.note}</p>}
      <div className="lib-foot">
        <strong>Total {money(po.total, cur)}</strong>
        <span className="lib-muted">{po.payment_terms} · lead time {po.lead_time_days} days{po.supplier_email ? ` · ${po.supplier_email}` : ""}</span>
        <div className="toolbar">
          {data.next_steps.map((s) => (
            <button key={s.label} className={`btn btn-sm${s.label === "Approve" || s.label === "Receive delivery" ? " btn-primary" : ""}`} disabled={!app}
              onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: s.prompt }] })}>
              {s.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PurchaseOrderCard />);
