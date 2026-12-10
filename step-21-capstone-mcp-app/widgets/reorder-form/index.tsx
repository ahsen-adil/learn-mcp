/** Reorder Form: an editable purchase order for one supplier. Submitting calls create_purchase_order. */
import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpApp, extractPayload } from "../shared/useMcpApp";
import { Banner, Empty, StatusPill, WidgetHeader, money, num } from "../shared/library";

interface Line { sku: string; name: string; unit: string; on_hand: number; on_order: number; reorder_point: number; unit_cost: number; quantity: number }
interface CatalogItem { sku: string; name: string; unit: string; unit_cost: number; on_hand: number; reorder_qty: number }
interface Data {
  supplier: { supplier_id: string; name: string; lead_time_days: number; min_order_value: number; payment_terms: string };
  lines: Line[];
  catalog: CatalogItem[];
  currency: string;
  approval_threshold: number;
  error?: { message: string };
}
interface Created { purchase_order?: { po_id: string; status: string; total: number }; error?: { code: string; message: string } }

function ReorderForm() {
  const { app, data, error } = useMcpApp<Data>({ name: "reorder-form", version: "1.0.0" });
  const [lines, setLines] = useState<Line[]>([]);
  const [note, setNote] = useState("");
  const [adding, setAdding] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created["purchase_order"] | null>(null);

  useEffect(() => {
    if (data?.lines) setLines(data.lines);
  }, [data]);

  const total = useMemo(() => lines.reduce((s, l) => s + l.quantity * l.unit_cost, 0), [lines]);

  if (error) return <div className="widget-shell"><Banner tone="error">{error}</Banner></div>;
  if (!data) return <div className="widget-shell"><Empty>Loading reorder form…</Empty></div>;
  if (data.error) return <div className="widget-shell"><Banner tone="error">{data.error.message}</Banner></div>;

  const cur = data.currency;
  const available = data.catalog.filter((c) => !lines.some((l) => l.sku === c.sku));

  function setQty(sku: string, value: string) {
    const q = Math.max(0, Math.min(100000, Math.floor(Number(value) || 0)));
    setLines((ls) => ls.map((l) => (l.sku === sku ? { ...l, quantity: q } : l)));
  }

  function addLine() {
    const item = data!.catalog.find((c) => c.sku === adding);
    if (!item) return;
    setLines((ls) => [...ls, { sku: item.sku, name: item.name, unit: item.unit, on_hand: item.on_hand, on_order: 0, reorder_point: 0, unit_cost: item.unit_cost, quantity: item.reorder_qty }]);
    setAdding("");
  }

  async function submit() {
    if (!app) return;
    const orderLines = lines.filter((l) => l.quantity > 0).map((l) => ({ sku: l.sku, quantity: l.quantity }));
    if (orderLines.length === 0) {
      setSubmitError("Add at least one product with a quantity above 0.");
      return;
    }
    setBusy(true);
    setSubmitError(null);
    try {
      const res = await app.callServerTool({
        name: "create_purchase_order",
        arguments: { supplier_id: data!.supplier.supplier_id, lines: orderLines, ...(note.trim() ? { note: note.trim() } : {}) },
      });
      const parsed = extractPayload<Created>(res);
      if (parsed.data?.purchase_order) {
        setCreated(parsed.data.purchase_order);
        await app.updateModelContext({
          content: [{ type: "text", text: `The user submitted the reorder form: created ${parsed.data.purchase_order.po_id} (${parsed.data.purchase_order.status}).` }],
        });
      } else {
        setSubmitError(parsed.data?.error ? `${parsed.data.error.code}: ${parsed.data.error.message}` : parsed.parseError ?? "The order could not be created.");
      }
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <div className="widget-shell">
        <Banner tone="success">
          Created {created.po_id} for {money(created.total, cur)} — <StatusPill status={created.status} />
          {created.status === "pending_approval" ? " A manager needs to approve it." : " It's approved and ready to send."}
        </Banner>
        <div className="toolbar">
          <button className="btn btn-primary" onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: `Show purchase order ${created.po_id}.` }] })}>View purchase order</button>
        </div>
      </div>
    );
  }

  const s = data.supplier;
  return (
    <div className="widget-shell">
      <WidgetHeader title={`Reorder from ${s.name}`} subtitle={`Lead time ${s.lead_time_days} days · minimum order ${money(s.min_order_value, cur)} · ${s.payment_terms}`} />
      {submitError && <Banner tone="error">{submitError}</Banner>}
      {lines.length === 0 ? (
        <Empty>Nothing from {s.name} needs reordering. Add a product below.</Empty>
      ) : (
        <div className="card lib-table-wrap">
          <table className="lib-table">
            <thead><tr><th>Product</th><th className="lib-right">On hand</th><th className="lib-right">On order</th><th className="lib-right">Unit cost</th><th className="lib-right">Quantity</th><th className="lib-right">Line total</th></tr></thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.sku}>
                  <td>{l.name}<div className="lib-muted mono">{l.sku}</div></td>
                  <td className="lib-right">{num(l.on_hand)}</td>
                  <td className="lib-right">{l.on_order ? num(l.on_order) : "—"}</td>
                  <td className="lib-right">{money(l.unit_cost, cur)}</td>
                  <td className="lib-right"><input className="input lib-qty" type="number" min={0} max={100000} aria-label={`Quantity of ${l.name}`} value={l.quantity} onChange={(e) => setQty(l.sku, e.target.value)} /></td>
                  <td className="lib-right">{money(l.quantity * l.unit_cost, cur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {available.length > 0 && (
        <div className="toolbar">
          <select className="select" aria-label="Add a product" value={adding} onChange={(e) => setAdding(e.target.value)}>
            <option value="">Add a product…</option>
            {available.map((c) => <option key={c.sku} value={c.sku}>{c.name} ({c.sku})</option>)}
          </select>
          <button className="btn btn-sm" disabled={!adding} onClick={addLine}>Add</button>
        </div>
      )}
      <input className="input" placeholder="Note for the supplier or approver (optional)" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
      {total < s.min_order_value && lines.length > 0 && <Banner tone="warn">Below {s.name}'s minimum order of {money(s.min_order_value, cur)}.</Banner>}
      <div className="lib-foot">
        <strong>Total {money(total, cur)}</strong>
        <span className="lib-muted">{total > data.approval_threshold ? `Over ${money(data.approval_threshold, cur)}: needs a manager's approval.` : "Within the approval threshold: approved on submit."}</span>
        <button className="btn btn-primary" disabled={busy || !app} onClick={() => void submit()}>{busy ? "Creating…" : "Create purchase order"}</button>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderForm />);
