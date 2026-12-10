/**
 * Step 19: the contract between the server and the widget library.
 *
 * The server never sends HTML. It sends a small JSON "dashboard spec": a list of
 * panels, each one of five kinds from the widget library (KPI cards, a chart, a table,
 * a form, a report). The Dashboard widget renders whatever panels arrive, in order.
 * This is the "approved parts" model from book lesson 20.10: the model chooses which
 * parts to show and the server fills them with live data, but it can never invent a
 * new kind of screen or inject markup.
 *
 * Types only (no runtime code), so both the Worker (src/) and the React widgets
 * (widgets/) import this file.
 */

export type ValueFormat = "currency" | "number" | "percent" | "text" | "date";

/** Something the user can click that becomes their next message to the model. */
export interface DashboardAction {
  label: string;
  /** Sent as a user message, so the click acts as the signed-in user, through the model. */
  prompt: string;
}

export interface Kpi {
  label: string;
  value: number;
  format: "currency" | "number" | "percent";
  /** Change against the previous period of the same length, in percent. null = no comparison. */
  delta_pct?: number | null;
  hint?: string;
}

interface PanelBase {
  /** Stable section ID, e.g. "kpis" or "top_products". */
  id: string;
  title: string;
  subtitle?: string;
}

export interface KpiPanel extends PanelBase {
  kind: "kpis";
  items: Kpi[];
}

export interface ChartPoint {
  label: string;
  value: number;
  /** Second line under the label, e.g. "12 orders". */
  detail?: string;
  /** A forecast (not an actual) value: drawn hatched. */
  forecast?: boolean;
  /** If set, clicking the bar sends this as the user's next message. */
  drill_prompt?: string;
}

export interface ChartPanel extends PanelBase {
  kind: "chart";
  /** "columns" for time series, "bars" for ranked lists. */
  orientation: "columns" | "bars";
  format: "currency" | "number";
  points: ChartPoint[];
  note?: string;
}

export interface TableColumn {
  key: string;
  label: string;
  format?: ValueFormat;
}

export interface TablePanel extends PanelBase {
  kind: "table";
  columns: TableColumn[];
  rows: Array<Record<string, string | number | null>>;
  empty_text: string;
}

export interface FormField {
  key: string;
  label: string;
  value: string | null;
}

export interface FormPanel extends PanelBase {
  kind: "form";
  fields: FormField[];
  lines: Array<{ product_id: string; product_name: string | null; quantity: number; line_total: number | null }>;
  total: number;
  problems: string[];
  actions: DashboardAction[];
  empty_text: string;
}

export interface ReportPanel extends PanelBase {
  kind: "report";
  reports: Array<{
    report_id: string;
    period: string;
    status: string;
    metrics: Kpi[];
    highlights: string[];
  }>;
  empty_text: string;
  actions: DashboardAction[];
}

export type DashboardPanel = KpiPanel | ChartPanel | TablePanel | FormPanel | ReportPanel;

export interface DashboardSpec {
  title: string;
  subtitle: string;
  view: string;
  sections: string[];
  period: { key: string; label: string; start: string | null; end: string | null };
  currency: string;
  generated_at: string;
  panels: DashboardPanel[];
  /** Suggested next intents, shown as buttons. */
  actions: DashboardAction[];
}
