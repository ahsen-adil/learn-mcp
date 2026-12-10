import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { extractPayload, useMcpApp } from "../shared/useMcpApp";
import { Banner, BarChart, KpiRow, WidgetHeader } from "../shared/library";
import type { ChartPoint } from "../../src/dashboard-spec";

type GroupBy = "month" | "product" | "customer";

interface SalesRow {
  period?: string;
  product_id?: string;
  product_name?: string;
  category_name?: string;
  customer_id?: string;
  customer_name?: string;
  customer_city?: string;
  order_count: number;
  units_sold?: number;
  total_items?: number;
  total_revenue?: string | number;
  total_spent?: string | number;
}

interface SalesSummaryData {
  group_by: GroupBy;
  rowCount: number;
  overallRevenue: number;
  results: SalesRow[];
}

interface SalesSummaryInput {
  group_by?: GroupBy;
  start_date?: string;
  end_date?: string;
  limit?: number;
}

type Metric = "revenue" | "orders";

const APP_INFO = { name: "StockroomSalesChart", version: "1.0.0" };

function getRowLabel(row: SalesRow, groupBy: GroupBy): string {
  if (groupBy === "month") return row.period ?? "Unknown";
  if (groupBy === "product") return row.product_name ?? row.product_id ?? "Unknown";
  return row.customer_name ?? row.customer_id ?? "Unknown";
}

function getRowSub(row: SalesRow, groupBy: GroupBy): string {
  if (groupBy === "month") return `${row.order_count} orders · ${row.units_sold ?? 0} units`;
  if (groupBy === "product") return `${row.category_name ?? ""} · ${row.units_sold ?? 0} units`;
  return `${row.customer_city ?? ""} · ${row.order_count} orders`;
}

function getRowRevenue(row: SalesRow): number {
  return Number(row.total_revenue ?? row.total_spent ?? 0);
}

function SalesChartApp() {
  const { app, data, setData, toolInput, error } = useMcpApp<SalesSummaryData, SalesSummaryInput>(
    APP_INFO
  );
  const [metric, setMetric] = useState<Metric>("revenue");
  const [switching, setSwitching] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const groupBy: GroupBy = data?.group_by ?? toolInput?.group_by ?? "month";
  const rows = data?.results ?? [];

  const totalOrdersInView = useMemo(
    () => rows.reduce((sum, r) => sum + Number(r.order_count || 0), 0),
    [rows]
  );

  const topEntry = useMemo(() => {
    if (rows.length === 0) return null;
    return [...rows].sort((a, b) => getRowRevenue(b) - getRowRevenue(a))[0];
  }, [rows]);

  async function handleSwitchGroup(nextGroup: GroupBy) {
    if (!app || switching || nextGroup === groupBy) return;
    setSwitching(true);
    setActionError(null);
    try {
      const res = await app.callServerTool({
        name: "get_sales_summary",
        arguments: {
          group_by: nextGroup,
          start_date: toolInput?.start_date,
          end_date: toolInput?.end_date,
          limit: toolInput?.limit ?? 10,
        },
      });
      const parsed = extractPayload<SalesSummaryData>(res);
      if (parsed.parseError || !parsed.data) {
        setActionError(parsed.parseError ?? "Failed to load sales summary.");
        return;
      }
      setData(parsed.data);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to switch grouping.");
    } finally {
      setSwitching(false);
    }
  }

  function drillPrompt(row: SalesRow): string {
    const label = getRowLabel(row, groupBy);
    return groupBy === "month"
      ? `List orders placed in ${label}.`
      : groupBy === "product"
        ? `List recent orders containing product ${row.product_id ?? label}.`
        : `List orders for customer ${row.customer_id ?? label} (${label}).`;
  }

  function handleDrillDown(prompt: string) {
    if (!app) return;
    // Sent as the user's own message, so the follow-up runs as them, through the model.
    app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
  }

  // Step 19: the chart is now built from the shared widget library (KpiRow + BarChart).
  const points: ChartPoint[] = rows.map((row) => ({
    label: getRowLabel(row, groupBy),
    value: metric === "revenue" ? getRowRevenue(row) : Number(row.order_count || 0),
    detail: getRowSub(row, groupBy),
    drill_prompt: drillPrompt(row),
  }));

  return (
    <main className="widget-shell">
      <WidgetHeader
        title="Sales Performance"
        subtitle={`Grouped by ${groupBy}${
          toolInput?.start_date || toolInput?.end_date ? ` (${toolInput.start_date ?? "start"} → ${toolInput.end_date ?? "now"})` : ""
        }`}
      >
        <div className="toolbar" role="group" aria-label="Grouping and metric controls">
          {(["month", "product", "customer"] as GroupBy[]).map((g) => (
            <button
              key={g}
              type="button"
              className={`btn btn-sm ${groupBy === g ? "btn-active" : ""}`}
              onClick={() => handleSwitchGroup(g)}
              disabled={switching}
              aria-pressed={groupBy === g}
            >
              {g === "month" ? "Monthly" : g === "product" ? "Products" : "Customers"}
            </button>
          ))}
          <button type="button" className="btn btn-sm" onClick={() => setMetric((m) => (m === "revenue" ? "orders" : "revenue"))}>
            Metric: {metric === "revenue" ? "Revenue ($)" : "Orders"}
          </button>
        </div>
      </WidgetHeader>

      {error && <Banner tone="error">{error}</Banner>}
      {actionError && <Banner tone="error">{actionError}</Banner>}

      {data && (
        <KpiRow
          items={[
            { label: "Revenue in view", value: data.overallRevenue, format: "currency" },
            { label: "Orders in view", value: totalOrdersInView, format: "number" },
          ]}
        />
      )}
      {data && topEntry && (
        <p className="widget-subtitle">
          Top {groupBy}: <strong>{getRowLabel(topEntry, groupBy)}</strong>
        </p>
      )}

      <div className="card" style={{ padding: 12 }}>
        {!data ? (
          <div className="empty-state">Loading sales summary…</div>
        ) : (
          <BarChart
            points={points}
            orientation={groupBy === "month" ? "columns" : "bars"}
            format={metric === "revenue" ? "currency" : "number"}
            onSelect={(p) => p.drill_prompt && handleDrillDown(p.drill_prompt)}
            emptyText="No sales data found for this period."
          />
        )}
      </div>
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <SalesChartApp />
    </React.StrictMode>
  );
}
