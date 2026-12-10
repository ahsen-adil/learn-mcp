/** Stock Table: stock levels with filters and paging. Filters re-call show_stock_levels from the widget. */
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpApp, extractPayload } from "../shared/useMcpApp";
import { Banner, Empty, StatusPill, WidgetHeader, money, num } from "../shared/library";

interface Row { sku: string; name: string; category: string; unit: string; unit_cost: number; on_hand: number; on_order: number; reorder_point: number; supplier_id: string | null; supplier_name: string | null; status: string; stock_value: number }
interface Data {
  rows: Row[];
  total: number;
  counts: { all: number; low: number; out: number };
  categories: string[];
  currency: string;
  filters: { search?: string; category?: string; status?: string; limit: number; offset: number };
  next_offset: number | null;
  error?: { message: string };
}

function StockTable() {
  const { app, data, setData, error } = useMcpApp<Data>({ name: "stock-table", version: "1.0.0" });
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  async function reload(change: Partial<Data["filters"]>) {
    if (!app || !data) return;
    setBusy(true);
    setLocalError(null);
    try {
      const args = { ...data.filters, offset: 0, ...change };
      const res = await app.callServerTool({ name: "show_stock_levels", arguments: args });
      const parsed = extractPayload<Data>(res);
      if (parsed.data?.error) setLocalError(parsed.data.error.message);
      else if (parsed.data) setData(parsed.data);
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (error) return <div className="widget-shell"><Banner tone="error">{error}</Banner></div>;
  if (!data) return <div className="widget-shell"><Empty>Loading stock levels…</Empty></div>;
  if (data.error) return <div className="widget-shell"><Banner tone="error">{data.error.message}</Banner></div>;

  const f = data.filters;
  const low = data.rows.filter((r) => r.status !== "ok");
  const suppliersToReorder = [...new Set(low.map((r) => r.supplier_id).filter(Boolean))] as string[];

  return (
    <div className="widget-shell">
      <WidgetHeader title="Stock levels" subtitle={`${data.total} products · ${data.counts.low} low · ${data.counts.out} out of stock`}>
        <form onSubmit={(e) => { e.preventDefault(); void reload({ search: search || undefined }); }}>
          <input className="input" placeholder="Search name or SKU" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search products" />
        </form>
        <select className="select" aria-label="Category" value={f.category ?? ""} disabled={busy} onChange={(e) => void reload({ category: e.target.value || undefined })}>
          <option value="">All categories</option>
          {data.categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select className="select" aria-label="Status" value={f.status ?? "all"} disabled={busy} onChange={(e) => void reload({ status: e.target.value })}>
          <option value="all">All</option>
          <option value="low">Low</option>
          <option value="out">Out</option>
          <option value="needs_reorder">Needs reorder</option>
        </select>
      </WidgetHeader>
      {localError && <Banner tone="error">{localError}</Banner>}
      {data.rows.length === 0 ? (
        <Empty>No products match.</Empty>
      ) : (
        <div className="card lib-table-wrap">
          <table className="lib-table">
            <thead>
              <tr><th>SKU</th><th>Product</th><th className="lib-right">On hand</th><th className="lib-right">On order</th><th className="lib-right">Reorder at</th><th>Status</th><th className="lib-right">Value</th><th>Supplier</th></tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.sku} className={r.status === "out" ? "lib-row-out" : r.status === "low" ? "lib-row-low" : ""}>
                  <td className="mono">{r.sku}</td>
                  <td>{r.name}<div className="lib-muted">{r.category}</div></td>
                  <td className="lib-right">{num(r.on_hand)} {r.unit}</td>
                  <td className="lib-right">{r.on_order ? num(r.on_order) : "—"}</td>
                  <td className="lib-right">{num(r.reorder_point)}</td>
                  <td><StatusPill status={r.status} /></td>
                  <td className="lib-right">{money(r.stock_value, data.currency)}</td>
                  <td>{r.supplier_name ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="lib-foot">
        <span className="lib-muted">Showing {f.offset + 1}–{f.offset + data.rows.length} of {data.total}</span>
        <div className="toolbar">
          {suppliersToReorder.slice(0, 2).map((s) => (
            <button key={s} className="btn btn-sm" disabled={!app} onClick={() => app?.sendMessage({ role: "user", content: [{ type: "text", text: `Open the reorder form for supplier ${s}.` }] })}>
              Reorder from {s}
            </button>
          ))}
          <button className="btn btn-sm" disabled={busy || f.offset === 0} onClick={() => void reload({ offset: Math.max(0, f.offset - f.limit) })}>Previous</button>
          <button className="btn btn-sm" disabled={busy || data.next_offset === null} onClick={() => void reload({ offset: data.next_offset ?? 0 })}>Next</button>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
