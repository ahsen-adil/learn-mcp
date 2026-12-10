import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { extractPayload, useMcpApp } from "../shared/useMcpApp";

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

function formatCurrency(value: number): string {
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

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
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const groupBy: GroupBy = data?.group_by ?? toolInput?.group_by ?? "month";
  const rows = data?.results ?? [];

  const maxMetricValue = useMemo(() => {
    if (rows.length === 0) return 1;
    return Math.max(
      1,
      ...rows.map((r) => (metric === "revenue" ? getRowRevenue(r) : Number(r.order_count || 0)))
    );
  }, [rows, metric]);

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
    setActiveIndex(null);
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

  function handleDrillDown(row: SalesRow) {
    if (!app) return;
    const label = getRowLabel(row, groupBy);
    const prompt =
      groupBy === "month"
        ? `List orders placed in ${label}.`
        : groupBy === "product"
          ? `List recent orders containing product ${row.product_id ?? label}.`
          : `List orders for customer ${row.customer_id ?? label} (${label}).`;
    app.sendMessage({
      role: "user",
      content: [{ type: "text", text: prompt }],
    });
  }

  return (
    <main className="widget-shell">
      <style>{`
        .bar-list { display: flex; flex-direction: column; gap: 10px; padding: 12px; }
        .bar-row {
          display: flex;
          flex-direction: column;
          gap: 4px;
          padding: 6px 8px;
          border-radius: 7px;
          cursor: pointer;
          transition: background-color 0.12s ease;
        }
        .bar-row:hover, .bar-row:focus-visible {
          background: var(--surface-hover);
          outline: none;
        }
        .bar-meta {
          display: flex;
          justify-content: space-between;
          align-items: baseline;
          gap: 8px;
        }
        .bar-label { font-weight: 500; font-size: 13px; }
        .bar-sub { font-size: 11.5px; color: var(--sub); }
        .bar-val { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .bar-track {
          height: 10px;
          width: 100%;
          border-radius: 999px;
          background: var(--surface-hover);
          overflow: hidden;
        }
        .bar-fill {
          height: 100%;
          border-radius: 999px;
          background: var(--accent);
          transition: width 0.25s ease;
        }
      `}</style>

      <header className="widget-header">
        <div>
          <h1 className="widget-title">Sales Performance</h1>
          <p className="widget-subtitle">
            Grouped by {groupBy}
            {toolInput?.start_date || toolInput?.end_date
              ? ` (${toolInput.start_date ?? "start"} → ${toolInput.end_date ?? "now"})`
              : ""}
          </p>
        </div>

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
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setMetric((m) => (m === "revenue" ? "orders" : "revenue"))}
          >
            Metric: {metric === "revenue" ? "Revenue ($)" : "Orders"}
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="banner banner-error">
          {error}
        </div>
      )}
      {actionError && (
        <div role="alert" className="banner banner-error">
          {actionError}
        </div>
      )}

      {data && (
        <section className="kpi-grid" aria-label="Summary metrics">
          <div className="kpi">
            <div className="kpi-label">Revenue in view</div>
            <div className="kpi-value">{formatCurrency(data.overallRevenue)}</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Orders in view</div>
            <div className="kpi-value">{totalOrdersInView}</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Top {groupBy}</div>
            <div className="kpi-value" style={{ fontSize: "13.5px" }}>
              {topEntry ? getRowLabel(topEntry, groupBy) : "—"}
            </div>
          </div>
        </section>
      )}

      <div className="card">
        {!data ? (
          <div className="empty-state">Loading sales summary…</div>
        ) : rows.length === 0 ? (
          <div className="empty-state">No sales data found for this period.</div>
        ) : (
          <div
            className="bar-list"
            role="img"
            aria-label={`Bar chart of ${metric} grouped by ${groupBy}`}
          >
            {rows.map((row, idx) => {
              const val = metric === "revenue" ? getRowRevenue(row) : Number(row.order_count || 0);
              const pct = Math.max(2, Math.round((val / maxMetricValue) * 100));
              const label = getRowLabel(row, groupBy);
              const sub = getRowSub(row, groupBy);
              return (
                <div
                  key={`${label}-${idx}`}
                  className="bar-row"
                  tabIndex={0}
                  role="button"
                  onClick={() => handleDrillDown(row)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleDrillDown(row);
                    }
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseLeave={() => setActiveIndex(null)}
                  aria-label={`${label}: ${metric === "revenue" ? formatCurrency(val) : `${val} orders`}. Click to inspect orders.`}
                >
                  <div className="bar-meta">
                    <div>
                      <span className="bar-label">{label}</span>{" "}
                      <span className="bar-sub">{sub}</span>
                    </div>
                    <span className="bar-val">
                      {metric === "revenue" ? formatCurrency(val) : `${val} orders`}
                    </span>
                  </div>
                  <div className="bar-track" aria-hidden="true">
                    <div
                      className="bar-fill"
                      style={{
                        width: `${pct}%`,
                        opacity: activeIndex === null || activeIndex === idx ? 1 : 0.65,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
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
