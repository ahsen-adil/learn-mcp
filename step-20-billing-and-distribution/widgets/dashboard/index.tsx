/**
 * Step 19: the Dashboard widget.
 *
 * It renders whatever DashboardSpec show_sales_dashboard returns, panel by panel, using
 * only the five parts of the widget library. The widget never decides what to show:
 * the model chose the view, period and sections, and the server filled them.
 *
 * Who a click acts as (book lesson 20.4):
 *  - The period buttons re-run show_sales_dashboard (read-only) through the host, so the
 *    call carries the signed-in user's own token and is scoped to their company.
 *  - Drill-downs and action buttons only send a message as the user. Anything that
 *    writes (submitting or clearing a draft, starting a report) goes back through the
 *    model and that tool's own server-side checks, never straight from the widget.
 */
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { extractPayload, useMcpApp } from "../shared/useMcpApp";
import { BarChart, Banner, DataTable, FormCard, KpiRow, Panel, ReportCard, WidgetHeader, ActionBar } from "../shared/library";
import type { DashboardAction, DashboardPanel, DashboardSpec } from "../../src/dashboard-spec";

const APP_INFO = { name: "StockroomDashboard", version: "1.0.0" };

interface DashboardInput {
  view?: string;
  period?: string;
  start_date?: string;
  end_date?: string;
  sections?: string[];
  forecast_months?: number;
}

const QUICK_PERIODS: Array<{ key: string; label: string }> = [
  { key: "last_month", label: "Last month" },
  { key: "last_quarter", label: "Last quarter" },
  { key: "this_year", label: "This year" },
  { key: "last_12_months", label: "12 months" },
  { key: "all_time", label: "All time" },
];

/** Panels that read better at full width. */
const WIDE = new Set(["kpis", "revenue_trend", "forecast", "recent_orders", "draft_order", "imports", "reports"]);

function DashboardApp() {
  const { app, data, setData, toolInput, error } = useMcpApp<DashboardSpec & { success?: boolean; error?: { message: string } }, DashboardInput>(APP_INFO);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  const currency = data?.currency ?? "USD";
  const isWorkspace = data ? data.sections.every((s) => ["draft_order", "imports", "reports"].includes(s)) : false;

  async function changePeriod(period: string) {
    if (!app || busy || !data || period === data.period.key) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await app.callServerTool({
        name: "show_sales_dashboard",
        // Same view and sections the model chose; only the period changes.
        arguments: {
          view: data.view,
          period,
          ...(toolInput?.sections ? { sections: toolInput.sections } : {}),
          ...(toolInput?.forecast_months ? { forecast_months: toolInput.forecast_months } : {}),
        },
      });
      const parsed = extractPayload<DashboardSpec & { error?: { message: string } }>(res);
      if (parsed.isError || !parsed.data || parsed.data.error) {
        setActionError(parsed.data?.error?.message ?? parsed.parseError ?? "Could not refresh the dashboard.");
        return;
      }
      setData(parsed.data);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not refresh the dashboard.");
    } finally {
      setBusy(false);
    }
  }

  async function ask(action: DashboardAction) {
    if (!app) return;
    setActionError(null);
    try {
      await app.sendMessage({ role: "user", content: [{ type: "text", text: action.prompt }] });
      setSent(action.prompt);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not send the request.");
    }
  }

  function renderPanel(p: DashboardPanel) {
    switch (p.kind) {
      case "kpis":
        return (
          <Panel title={p.title} subtitle={p.subtitle}>
            <KpiRow items={p.items} currency={currency} />
          </Panel>
        );
      case "chart":
        return (
          <Panel title={p.title} subtitle={p.subtitle} footer={p.note}>
            <BarChart
              points={p.points}
              orientation={p.orientation}
              format={p.format}
              currency={currency}
              onSelect={(pt) => pt.drill_prompt && ask({ label: pt.label, prompt: pt.drill_prompt })}
              emptyText="No data for this period."
            />
          </Panel>
        );
      case "table":
        return (
          <Panel title={p.title} subtitle={p.subtitle}>
            <DataTable columns={p.columns} rows={p.rows} emptyText={p.empty_text} currency={currency} caption={p.title} />
          </Panel>
        );
      case "form":
        return (
          <Panel title={p.title} subtitle={p.subtitle}>
            <FormCard form={p} currency={currency} onAction={ask} />
          </Panel>
        );
      case "report":
        return (
          <Panel title={p.title} subtitle={p.subtitle} footer={<ActionBar actions={p.actions} onAction={ask} />}>
            {p.reports.length === 0 ? (
              <div className="empty-state">{p.empty_text}</div>
            ) : (
              p.reports.map((r) => <ReportCard key={r.report_id} report={r} currency={currency} />)
            )}
          </Panel>
        );
    }
  }

  return (
    <main className="widget-shell" aria-busy={busy}>
      <WidgetHeader title={data?.title ?? "Sales dashboard"} subtitle={data ? data.subtitle : "Loading…"}>
        {data && !isWorkspace && (
          <div role="group" aria-label="Period" className="toolbar">
            {QUICK_PERIODS.map((q) => (
              <button
                key={q.key}
                type="button"
                className={`btn btn-sm ${data.period.key === q.key ? "btn-active" : ""}`}
                aria-pressed={data.period.key === q.key}
                disabled={busy}
                onClick={() => changePeriod(q.key)}
              >
                {q.label}
              </button>
            ))}
          </div>
        )}
      </WidgetHeader>

      {error && <Banner tone="error">{error}</Banner>}
      {data?.error && <Banner tone="error">{data.error.message}</Banner>}
      {actionError && <Banner tone="error">{actionError}</Banner>}
      {sent && <Banner tone="success">Asked: “{sent}”</Banner>}

      {!data ? (
        <div className="card">
          <div className="empty-state">Building your dashboard…</div>
        </div>
      ) : (
        <div className="lib-grid">
          {data.panels.map((p) => (
            <div key={p.id} className={WIDE.has(p.id) ? "lib-span" : undefined}>
              {renderPanel(p)}
            </div>
          ))}
        </div>
      )}

      {data && <ActionBar actions={data.actions} onAction={ask} disabled={busy} />}
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <DashboardApp />
    </React.StrictMode>
  );
}
