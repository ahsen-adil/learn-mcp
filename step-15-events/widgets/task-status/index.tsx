/**
 * TaskStatus widget (step 14): shows a sales report job's progress, then the report.
 *
 * It renders for generate_sales_report and get_report_status. Whatever result it is
 * given (the fallback report_id, a status, or a finished task's result), it reads the
 * report_id and polls get_report_status every few seconds until the report is built,
 * so it works the same in hosts with and without MCP Tasks support. The widget only
 * calls this server's own tools through the host (standard MCP Apps API).
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { extractPayload, useMcpApp } from "../shared/useMcpApp";

interface ReportView {
  report_id: string;
  year: number;
  period?: string;
  status: string;
  current_step?: string;
  reason?: string | null;
  pages_read?: number;
  orders_read?: number;
  finished?: boolean;
  published_at?: string | null;
  decided_by?: string | null;
}

interface Summary {
  period?: { label: string; months: number } | null;
  orders: number;
  units: number;
  revenue: number;
  average_order_value: number;
  best_month: string | null;
  months: Array<{ month: string; orders: number; revenue: number }>;
  top_products: Array<{ product_id: string; name: string; revenue: number; units: number }>;
  top_customers: Array<{ customer_id: string; name: string; revenue: number; orders: number }>;
}

interface Payload {
  success: boolean;
  report?: ReportView;
  summary?: Summary | null;
  recent_reports?: ReportView[];
  confirmation_required?: boolean;
  months?: number;
  period?: string;
  error?: { code: string; message: string };
}

const APP_INFO = { name: "StockroomTaskStatus", version: "1.0.0" };
const POLL_MS = 3000;
/** Statuses where the report is still being built, so polling continues. */
const BUILDING = new Set(["queued", "running", "awaiting_confirmation"]);

const LABEL: Record<string, string> = {
  queued: "Queued",
  running: "Building",
  awaiting_confirmation: "Waiting for your confirmation",
  awaiting_approval: "Built, awaiting admin approval",
  published: "Published",
  rejected: "Rejected",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function TaskStatusApp() {
  const { app, data, setData, error } = useMcpApp<Payload>(APP_INFO);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const timer = useRef<number | null>(null);

  const report = data?.report ?? data?.recent_reports?.[0];
  const reportId = report?.report_id;
  const status = report?.status ?? "";
  const building = BUILDING.has(status);

  const refresh = useCallback(async () => {
    if (!app || !reportId) return;
    try {
      const res = await app.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } });
      const parsed = extractPayload<Payload>(res);
      if (parsed.data?.report) {
        setData(parsed.data);
        setActionError(null);
      } else if (parsed.data?.error) {
        setActionError(parsed.data.error.message);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not refresh the report status.");
    }
  }, [app, reportId, setData]);

  // Poll while the report is being built. Stops by itself once it is built or finished.
  useEffect(() => {
    if (!building || !reportId) return;
    timer.current = window.setTimeout(refresh, POLL_MS);
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [building, reportId, refresh, data]);

  async function cancel() {
    if (!app || !reportId || cancelling) return;
    setCancelling(true);
    try {
      const res = await app.callServerTool({ name: "cancel_sales_report", arguments: { report_id: reportId } });
      const parsed = extractPayload<Payload>(res);
      if (parsed.isError || parsed.data?.error) setActionError(parsed.data?.error?.message ?? parsed.rawText ?? "Cancel failed.");
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Cancel failed.");
    } finally {
      setCancelling(false);
    }
  }

  const summary = data?.summary ?? null;
  const maxMonth = summary ? Math.max(1, ...summary.months.map((m) => m.revenue)) : 1;

  return (
    <main className="widget-shell">
      <header className="widget-header">
        <div>
          <h1 className="widget-title">Sales report {report?.period ? `· ${report.period}` : ""}</h1>
          <p className="widget-subtitle">{reportId ? <span className="mono">{reportId}</span> : "Waiting for the report…"}</p>
        </div>
        {building && (
          <div className="toolbar">
            <button className="btn btn-sm" onClick={cancel} disabled={cancelling}>
              {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          </div>
        )}
      </header>

      {(error || actionError) && (
        <div role="alert" className="banner banner-error">
          {actionError ?? error}
        </div>
      )}
      {data?.error && !report && (
        <div role="alert" className="banner banner-error">
          {data.error.message}
        </div>
      )}
      {data?.confirmation_required && (
        <div className="banner banner-warn">
          This report covers {data.months} months ({data.period}). Confirm in the chat to start it.
        </div>
      )}

      {report && (
        <section className="card" aria-live="polite">
          <div className="kpi-grid">
            <div className="kpi">
              <div className="kpi-label">Status</div>
              <div className="kpi-value" style={{ fontSize: "14px" }}>{LABEL[status] ?? status}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Pages read</div>
              <div className="kpi-value">{report.pages_read ?? 0}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Orders read</div>
              <div className="kpi-value">{(report.orders_read ?? 0).toLocaleString("en-US")}</div>
            </div>
          </div>
          {building && (
            <div style={{ marginTop: 10 }}>
              <div style={{ height: 6, borderRadius: 3, background: "var(--color-border, #ddd)", overflow: "hidden" }}>
                <div
                  style={{
                    height: "100%",
                    width: status === "queued" ? "8%" : status === "awaiting_confirmation" ? "15%" : `${Math.min(90, 20 + (report.pages_read ?? 0) * 10)}%`,
                    background: "var(--color-accent, #2563eb)",
                    transition: "width 0.4s",
                  }}
                />
              </div>
              <p className="widget-subtitle" style={{ marginTop: 6 }}>
                {status === "awaiting_confirmation"
                  ? "Answer the confirmation in the chat to continue."
                  : `Step: ${report.current_step ?? "starting"} · checking every ${POLL_MS / 1000} s`}
              </p>
            </div>
          )}
          {report.reason && <p className="widget-subtitle" style={{ marginTop: 8 }}>{report.reason}</p>}
        </section>
      )}

      {summary && (
        <>
          <section className="kpi-grid" aria-label="Report totals">
            <div className="kpi">
              <div className="kpi-label">Revenue</div>
              <div className="kpi-value">{money(summary.revenue)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Orders</div>
              <div className="kpi-value">{summary.orders.toLocaleString("en-US")}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Best month</div>
              <div className="kpi-value" style={{ fontSize: "14px" }}>{summary.best_month ?? "—"}</div>
            </div>
          </section>
          <section className="card" aria-label="Revenue by month">
            {summary.months.map((m) => (
              <div key={m.month} style={{ display: "grid", gridTemplateColumns: "70px 1fr 90px", gap: 8, alignItems: "center", fontSize: 12 }}>
                <span className="mono">{m.month}</span>
                <div style={{ height: 8, background: "var(--color-border, #eee)", borderRadius: 4 }}>
                  <div style={{ width: `${(m.revenue / maxMonth) * 100}%`, height: "100%", background: "var(--color-accent, #2563eb)", borderRadius: 4 }} />
                </div>
                <span className="num">{money(m.revenue)}</span>
              </div>
            ))}
          </section>
          <section className="card" aria-label="Top products and customers">
            <strong>Top products</strong>
            <ul>
              {summary.top_products.map((p) => (
                <li key={p.product_id}>
                  {p.name} <span className="mono">({p.product_id})</span>: {money(p.revenue)}
                </li>
              ))}
            </ul>
            <strong>Top customers</strong>
            <ul>
              {summary.top_customers.map((c) => (
                <li key={c.customer_id}>
                  {c.name} <span className="mono">({c.customer_id})</span>: {money(c.revenue)}
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
      {!report && !data && <div className="empty-state">Starting the report…</div>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatusApp />);
