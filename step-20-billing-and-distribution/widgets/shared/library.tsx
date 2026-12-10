/**
 * Step 19: the Stockroom widget library.
 *
 * Five small, composable parts with consistent props, shared by every widget:
 *
 *   KpiRow / KpiCard   headline numbers, with change vs the previous period
 *   BarChart           a time series (columns) or a ranked list (bars), forecasts hatched
 *   DataTable          rows and typed columns (text, number, currency, percent, date)
 *   FormCard           a read-only form (the draft order) with follow-up actions
 *   ReportCard         a sales report run: status, metrics, highlights
 *
 * Every part takes `currency` when it shows money, and colours come only from the host's
 * theme variables (theme.css), so the library looks native in Claude and ChatGPT, light or
 * dark. All text is rendered by React as text, never as HTML, so a customer or product
 * name that contains markup is shown as-is and can't run (book lesson 20.7).
 */
import React from "react";
import "./library.css";
import type {
  ChartPoint,
  DashboardAction,
  FormPanel,
  Kpi,
  ReportPanel,
  TableColumn,
  ValueFormat,
} from "../../src/dashboard-spec";

// -----------------------------------------------------------------------------
// Formatting
// -----------------------------------------------------------------------------

export function formatValue(value: unknown, format: ValueFormat = "text", currency = "USD"): string {
  if (value === null || value === undefined || value === "") return "—";
  if (format === "text" || format === "date") return String(value);
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (format === "currency") {
    try {
      return n.toLocaleString("en-US", { style: "currency", currency, maximumFractionDigits: 2 });
    } catch {
      // Unknown currency code in company settings: fall back to a plain number.
      return `${currency} ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
    }
  }
  if (format === "percent") return `${n.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Short form for chart axes: 12.3k, 1.2M. */
export function compactValue(value: number, format: "currency" | "number", currency = "USD"): string {
  try {
    return value.toLocaleString("en-US", {
      notation: "compact",
      maximumFractionDigits: 1,
      ...(format === "currency" ? { style: "currency", currency } : {}),
    });
  } catch {
    return value.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
  }
}

// -----------------------------------------------------------------------------
// Layout
// -----------------------------------------------------------------------------

export function WidgetHeader(props: { title: string; subtitle?: string; children?: React.ReactNode }) {
  return (
    <header className="widget-header">
      <div>
        <h1 className="widget-title">{props.title}</h1>
        {props.subtitle && <p className="widget-subtitle">{props.subtitle}</p>}
      </div>
      {props.children && <div className="toolbar">{props.children}</div>}
    </header>
  );
}

export function Banner(props: { tone: "error" | "warn" | "success"; children: React.ReactNode }) {
  return (
    <div role={props.tone === "error" ? "alert" : "status"} className={`banner banner-${props.tone}`}>
      {props.children}
    </div>
  );
}

/** A titled card around one library part. */
export function Panel(props: { title: string; subtitle?: string; children: React.ReactNode; footer?: React.ReactNode }) {
  return (
    <section className="lib-panel card" aria-label={props.title}>
      <div className="lib-panel-head">
        <h2 className="lib-panel-title">{props.title}</h2>
        {props.subtitle && <p className="lib-panel-sub">{props.subtitle}</p>}
      </div>
      <div className="lib-panel-body">{props.children}</div>
      {props.footer && <div className="lib-panel-foot">{props.footer}</div>}
    </section>
  );
}

export function ActionBar(props: { actions: DashboardAction[]; onAction: (a: DashboardAction) => void; disabled?: boolean }) {
  if (props.actions.length === 0) return null;
  return (
    <div className="toolbar" role="group" aria-label="Suggested next steps">
      {props.actions.map((a) => (
        <button key={a.label} type="button" className="btn btn-sm" disabled={props.disabled} onClick={() => props.onAction(a)}>
          {a.label}
        </button>
      ))}
    </div>
  );
}

// -----------------------------------------------------------------------------
// 1. KPI cards
// -----------------------------------------------------------------------------

export function KpiCard(props: Kpi & { currency?: string }) {
  const { label, value, format, delta_pct, hint, currency } = props;
  const tone = delta_pct == null || delta_pct === 0 ? "flat" : delta_pct > 0 ? "up" : "down";
  return (
    <div className="kpi" title={hint}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{formatValue(value, format, currency)}</div>
      {delta_pct != null && (
        <div className={`lib-delta lib-delta-${tone}`}>
          <span aria-hidden="true">{tone === "up" ? "▲" : tone === "down" ? "▼" : "■"}</span>{" "}
          {delta_pct > 0 ? "+" : ""}
          {delta_pct}% <span className="lib-delta-sub">vs previous</span>
        </div>
      )}
    </div>
  );
}

export function KpiRow(props: { items: Kpi[]; currency?: string }) {
  return (
    <div className="kpi-grid" role="list">
      {props.items.map((k) => (
        <div role="listitem" key={k.label}>
          <KpiCard {...k} currency={props.currency} />
        </div>
      ))}
    </div>
  );
}

// -----------------------------------------------------------------------------
// 2. Chart
// -----------------------------------------------------------------------------

export function BarChart(props: {
  points: ChartPoint[];
  orientation: "columns" | "bars";
  format: "currency" | "number";
  currency?: string;
  /** Called for a point the user clicks or activates with the keyboard. */
  onSelect?: (p: ChartPoint) => void;
  emptyText?: string;
}) {
  const { points, orientation, format, currency, onSelect } = props;
  if (points.length === 0) return <div className="empty-state">{props.emptyText ?? "No data."}</div>;
  const max = Math.max(1, ...points.map((p) => p.value));
  // Only points with a drill_prompt are clickable; the click becomes the user's next message.
  const itemProps = (p: ChartPoint) =>
    onSelect && p.drill_prompt
      ? {
          role: "button" as const,
          tabIndex: 0,
          onClick: () => onSelect?.(p),
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onSelect?.(p);
            }
          },
        }
      : {};
  const aria = (p: ChartPoint) => `${p.label}${p.forecast ? " (forecast)" : ""}: ${formatValue(p.value, format, currency)}${p.detail ? `, ${p.detail}` : ""}`;

  if (orientation === "bars") {
    return (
      <div className="lib-bars">
        {points.map((p, i) => (
          <div key={`${p.label}-${i}`} className={`lib-bar-row ${p.drill_prompt ? "lib-clickable" : ""}`} aria-label={aria(p)} {...itemProps(p)}>
            <div className="lib-bar-meta">
              <span className="lib-bar-label">{p.label}</span>
              <span className="lib-bar-val">{formatValue(p.value, format, currency)}</span>
            </div>
            {p.detail && <div className="lib-bar-sub">{p.detail}</div>}
            <div className="lib-track" aria-hidden="true">
              <div className={`lib-fill ${p.forecast ? "lib-fill-forecast" : ""}`} style={{ width: `${Math.max(2, (p.value / max) * 100)}%` }} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="lib-columns" role="img" aria-label={points.map(aria).join("; ")}>
      <div className="lib-columns-max" aria-hidden="true">{compactValue(max, format, currency)}</div>
      <div className="lib-columns-plot">
        {points.map((p, i) => (
          <div
            key={`${p.label}-${i}`}
            className={`lib-col ${p.drill_prompt ? "lib-clickable" : ""}`}
            title={aria(p)}
            aria-label={aria(p)}
            {...itemProps(p)}
          >
            <div className="lib-col-bar-wrap">
              <div className={`lib-col-bar ${p.forecast ? "lib-fill-forecast" : ""}`} style={{ height: `${Math.max(1.5, (p.value / max) * 100)}%` }} />
            </div>
            <div className="lib-col-label">{p.label.length === 7 ? p.label.slice(2) : p.label}</div>
          </div>
        ))}
      </div>
      {points.some((p) => p.forecast) && (
        <div className="lib-legend" aria-hidden="true">
          <span className="lib-swatch" /> actual <span className="lib-swatch lib-fill-forecast" /> forecast
        </div>
      )}
    </div>
  );
}

// -----------------------------------------------------------------------------
// 3. Table
// -----------------------------------------------------------------------------

export function DataTable(props: {
  columns: TableColumn[];
  rows: Array<Record<string, unknown>>;
  emptyText: string;
  currency?: string;
  caption?: string;
}) {
  const { columns, rows, currency } = props;
  if (rows.length === 0) return <div className="empty-state">{props.emptyText}</div>;
  const numeric = (c: TableColumn) => c.format === "number" || c.format === "currency" || c.format === "percent";
  return (
    <div className="lib-table-wrap">
      <table className="lib-table">
        {props.caption && <caption className="sr-only">{props.caption}</caption>}
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={numeric(c) ? "num" : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((c) => (
                <td key={c.key} className={numeric(c) ? "num" : c.key.endsWith("_id") ? "mono" : undefined}>
                  {formatValue(r[c.key], c.format ?? "text", currency)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// -----------------------------------------------------------------------------
// 4. Form (read-only: changes go through the model and the server's own checks)
// -----------------------------------------------------------------------------

export function FormCard(props: {
  form: Pick<FormPanel, "fields" | "lines" | "total" | "problems" | "actions" | "empty_text">;
  currency?: string;
  onAction: (a: DashboardAction) => void;
}) {
  const { form, currency } = props;
  if (form.fields.length === 0) {
    return (
      <div className="lib-form-empty">
        <div className="empty-state">{form.empty_text}</div>
        <ActionBar actions={form.actions} onAction={props.onAction} />
      </div>
    );
  }
  return (
    <div className="lib-form">
      <dl className="lib-fields">
        {form.fields.map((f) => (
          <div key={f.key} className="lib-field">
            <dt>{f.label}</dt>
            <dd className={f.value ? undefined : "lib-missing"}>{f.value ?? "not set"}</dd>
          </div>
        ))}
      </dl>
      <DataTable
        columns={[
          { key: "product", label: "Product" },
          { key: "quantity", label: "Qty", format: "number" },
          { key: "line_total", label: "Estimate", format: "currency" },
        ]}
        rows={form.lines.map((l) => ({
          product: l.product_name ? `${l.product_name} (${l.product_id})` : `${l.product_id} (unknown)`,
          quantity: l.quantity,
          line_total: l.line_total,
        }))}
        emptyText="No products yet."
        currency={currency}
      />
      <div className="lib-form-total">
        Estimated total <strong>{formatValue(form.total, "currency", currency)}</strong>
        <span className="lib-delta-sub"> · final prices are fixed when the order is submitted</span>
      </div>
      {form.problems.length > 0 && <Banner tone="warn">Before submitting: {form.problems.join(" ")}</Banner>}
      <ActionBar actions={form.actions} onAction={props.onAction} />
    </div>
  );
}

// -----------------------------------------------------------------------------
// 5. Report card
// -----------------------------------------------------------------------------

const STATUS_TONE: Record<string, string> = {
  published: "good",
  awaiting_approval: "warn",
  awaiting_confirmation: "warn",
  queued: "neutral",
  running: "neutral",
  failed: "bad",
  refused: "bad",
  rejected: "bad",
  expired: "bad",
  cancelled: "bad",
};

export function StatusPill(props: { status: string }) {
  return <span className={`lib-pill lib-pill-${STATUS_TONE[props.status] ?? "neutral"}`}>{props.status.replace(/_/g, " ")}</span>;
}

export function ReportCard(props: { report: ReportPanel["reports"][number]; currency?: string }) {
  const r = props.report;
  return (
    <article className="lib-report" aria-label={`Report ${r.report_id}`}>
      <div className="lib-report-head">
        <div>
          <div className="lib-report-title">{r.period}</div>
          <div className="mono lib-delta-sub">{r.report_id}</div>
        </div>
        <StatusPill status={r.status} />
      </div>
      {r.metrics.length > 0 && <KpiRow items={r.metrics} currency={props.currency} />}
      {r.highlights.length > 0 && (
        <ul className="lib-highlights">
          {r.highlights.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      )}
    </article>
  );
}
