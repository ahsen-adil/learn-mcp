/** Inventory Dashboard: KPIs, weekly stock flow, lowest items, value by category and recent orders. */
import React from "react";
import { createRoot } from "react-dom/client";
import { useMcpApp } from "../shared/useMcpApp";
import { Banner, Bars, Empty, FlowChart, Kpi, Panel, StatusPill, WidgetHeader, money, num } from "../shared/library";

interface Data {
  kpis: { stock_value: number; active_skus: number; low_stock: number; out_of_stock: number; open_pos: number; open_po_value: number; pending_approval: number };
  weekly: { week: string; stock_in: number; stock_out: number }[];
  low_items: { sku: string; name: string; on_hand: number; reorder_point: number; on_order: number; supplier_name: string | null }[];
  by_category: { category: string; stock_value: number }[];
  recent_pos: { po_id: string; supplier_name: string; status: string; total: number; created_at: string }[];
  currency: string;
  role: string;
  generated_at: string;
  error?: { message: string };
}

function Dashboard() {
  const { app, data, error } = useMcpApp<Data>({ name: "inventory-dashboard", version: "1.0.0" });
  if (error) return <div className="widget-shell"><Banner tone="error">{error}</Banner></div>;
  if (!data) return <div className="widget-shell"><Empty>Loading dashboard…</Empty></div>;
  if (data.error) return <div className="widget-shell"><Banner tone="error">{data.error.message}</Banner></div>;
  const k = data.kpis;
  const cur = data.currency;
  const ask = (text: string) => app?.sendMessage({ role: "user", content: [{ type: "text", text }] });

  if (k.active_skus === 0) {
    return (
      <div className="widget-shell">
        <WidgetHeader title="Inventory overview" />
        <Empty>No products yet.{data.role === "manager" ? " Load sample data to try the app." : " Ask a manager to add products."}</Empty>
        {data.role === "manager" && <div className="toolbar"><button className="btn btn-primary" onClick={() => ask("Load the cleaning sample data.")}>Load sample data</button></div>}
      </div>
    );
  }

  return (
    <div className="widget-shell">
      <WidgetHeader title="Inventory overview" subtitle={`Updated ${new Date(data.generated_at).toLocaleString()}`}>
        <button className="btn btn-sm" onClick={() => ask("What should we reorder?")}>What should we reorder?</button>
        {k.pending_approval > 0 && data.role === "manager" && <button className="btn btn-sm btn-primary" onClick={() => ask("Show the purchase orders waiting for my approval.")}>Review approvals ({k.pending_approval})</button>}
      </WidgetHeader>
      <div className="kpi-grid">
        <Kpi label="Stock value" value={money(k.stock_value, cur)} />
        <Kpi label="Products" value={num(k.active_skus)} />
        <Kpi label="Low stock" value={num(k.low_stock)} tone={k.low_stock ? "warn" : "good"} />
        <Kpi label="Out of stock" value={num(k.out_of_stock)} tone={k.out_of_stock ? "bad" : "good"} />
        <Kpi label="Open orders" value={`${k.open_pos} · ${money(k.open_po_value, cur)}`} />
        <Kpi label="Awaiting approval" value={num(k.pending_approval)} tone={k.pending_approval ? "warn" : undefined} />
      </div>
      <div className="lib-grid">
        <Panel title="Stock in vs out, by week">
          <FlowChart points={data.weekly.map((w) => ({ label: w.week, a: w.stock_in, b: w.stock_out }))} aLabel="In" bLabel="Out" />
        </Panel>
        <Panel title="Needs attention">
          {data.low_items.length === 0 ? <Empty>Everything is above its reorder point.</Empty> : (
            <table className="lib-table">
              <thead><tr><th>Product</th><th className="lib-right">On hand</th><th className="lib-right">Reorder at</th><th className="lib-right">On order</th></tr></thead>
              <tbody>
                {data.low_items.map((i) => (
                  <tr key={i.sku} className={i.on_hand <= 0 ? "lib-row-out" : "lib-row-low"}>
                    <td>{i.name}<div className="lib-muted">{i.supplier_name ?? ""}</div></td>
                    <td className="lib-right">{num(i.on_hand)}</td>
                    <td className="lib-right">{num(i.reorder_point)}</td>
                    <td className="lib-right">{i.on_order ? num(i.on_order) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Stock value by category">
          <Bars items={data.by_category.map((c) => ({ label: c.category, value: c.stock_value, display: money(c.stock_value, cur) }))} />
        </Panel>
        <Panel title="Recent purchase orders">
          {data.recent_pos.length === 0 ? <Empty>No purchase orders yet.</Empty> : (
            <table className="lib-table">
              <tbody>
                {data.recent_pos.map((p) => (
                  <tr key={p.po_id} className="lib-clickable" tabIndex={0} onClick={() => ask(`Show purchase order ${p.po_id}.`)}>
                    <td className="mono">{p.po_id}</td>
                    <td>{p.supplier_name}</td>
                    <td><StatusPill status={p.status} /></td>
                    <td className="lib-right">{money(p.total, cur)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
