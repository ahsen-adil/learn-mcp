import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { z } from "zod";
import { registerTools } from "../src/tools.js";
import { registerReportTasks } from "../src/report-tasks.js";
import { registerEvents } from "../src/event-tools.js";
import {
  resolvePeriod,
  linearForecast,
  deltaPct,
  monthKeys,
  nextActions,
  dashboardText,
  dashboardInputSchema,
  PeriodError,
  VIEW_PRESETS,
  DASHBOARD_VIEWS,
} from "../src/dashboard.js";
import type { DashboardSpec } from "../src/dashboard-spec.js";
import type { TenantContext } from "../src/tenant.js";
// @ts-expect-error raw JSON import
import dashboardEvalsRaw from "../evals/dashboard-evals.json?raw";

// Step 19: unit tests for the dashboard's pure logic (periods, forecast, text) and a
// check that the 20-case eval set only expects tools, widgets and arguments that exist.

const TODAY = new Date("2026-12-10T12:00:00Z");

describe("resolvePeriod", () => {
  it("resolves calendar periods relative to today", () => {
    expect(resolvePeriod("last_quarter", TODAY)).toMatchObject({
      start: "2026-07-01",
      end: "2026-09-30",
      prevStart: "2026-04-01",
      prevEnd: "2026-06-30",
    });
    expect(resolvePeriod("this_quarter", TODAY)).toMatchObject({ start: "2026-10-01", end: "2026-12-10" });
    expect(resolvePeriod("last_month", TODAY)).toMatchObject({ start: "2026-11-01", end: "2026-11-30", prevStart: "2026-10-01", prevEnd: "2026-10-31" });
    expect(resolvePeriod("this_month", TODAY)).toMatchObject({ start: "2026-12-01", end: "2026-12-10" });
    expect(resolvePeriod("this_year", TODAY)).toMatchObject({ start: "2026-01-01", end: "2026-12-10", prevStart: "2025-01-01", prevEnd: "2025-12-31" });
    expect(resolvePeriod("last_year", TODAY)).toMatchObject({ start: "2025-01-01", end: "2025-12-31" });
    expect(resolvePeriod("last_12_months", TODAY)).toMatchObject({ start: "2026-01-01", end: "2026-12-10" });
    expect(resolvePeriod("all_time", TODAY)).toMatchObject({ start: null, end: null, prevStart: null });
  });

  it("uses the company's fiscal year for quarters and years", () => {
    // Fiscal year starting in April: Dec 2026 is in Q3 of FY 2026/27, so last quarter is Jul-Sep.
    const lq = resolvePeriod("last_quarter", TODAY, 4);
    expect(lq).toMatchObject({ start: "2026-07-01", end: "2026-09-30" });
    expect(lq.label).toContain("Q2 FY 2026/27");
    expect(resolvePeriod("this_year", TODAY, 4)).toMatchObject({ start: "2026-04-01", end: "2026-12-10" });
    expect(resolvePeriod("last_year", TODAY, 4)).toMatchObject({ start: "2025-04-01", end: "2026-03-31" });
    // In the first fiscal quarter, last quarter is in the previous fiscal year.
    expect(resolvePeriod("last_quarter", new Date("2026-02-15T00:00:00Z"), 1)).toMatchObject({ start: "2025-10-01", end: "2025-12-31" });
  });

  it("validates custom periods", () => {
    expect(resolvePeriod("custom", TODAY, 1, { start_date: "2026-03-01", end_date: "2026-03-31" })).toMatchObject({
      start: "2026-03-01",
      end: "2026-03-31",
      prevStart: "2026-01-29",
      prevEnd: "2026-02-28",
    });
    expect(() => resolvePeriod("custom", TODAY)).toThrow(PeriodError);
    expect(() => resolvePeriod("custom", TODAY, 1, { start_date: "2026-05-01", end_date: "2026-04-01" })).toThrow(PeriodError);
    expect(() => resolvePeriod("custom", TODAY, 1, { start_date: "2010-01-01", end_date: "2026-01-01" })).toThrow(PeriodError);
  });
});

describe("forecast and helpers", () => {
  it("fits a straight line and projects it forward", () => {
    const f = linearForecast([100, 200, 300, 400], 3);
    expect(f.values).toEqual([500, 600, 700]);
    expect(f.slope).toBe(100);
    expect(f.trend_pct).toBe(40);
  });

  it("never forecasts below zero and copes with no history", () => {
    expect(linearForecast([300, 200, 100], 3).values).toEqual([0, 0, 0]);
    expect(linearForecast([], 2).values).toEqual([0, 0]);
    expect(linearForecast([50], 2).values).toEqual([50, 50]);
  });

  it("computes deltas and month keys", () => {
    expect(deltaPct(150, 100)).toBe(50);
    expect(deltaPct(0, 0)).toBe(0);
    expect(deltaPct(10, 0)).toBeNull();
    expect(deltaPct(10, null)).toBeNull();
    expect(monthKeys("2025-11-15", "2026-02-01")).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
  });

  it("every view has a preset and suggested next steps", () => {
    for (const v of DASHBOARD_VIEWS) {
      expect(VIEW_PRESETS[v].length).toBeGreaterThan(0);
      expect(nextActions(v, "this_year").length).toBeGreaterThan(0);
    }
  });

  it("writes a text fallback that labels the data as data", () => {
    const spec: DashboardSpec = {
      title: "Sales overview",
      subtitle: "2026 to date",
      view: "overview",
      sections: ["kpis"],
      period: { key: "this_year", label: "2026 to date", start: "2026-01-01", end: "2026-12-10" },
      currency: "USD",
      generated_at: TODAY.toISOString(),
      panels: [{ kind: "kpis", id: "kpis", title: "Key figures", items: [{ label: "Revenue", value: 1234.5, format: "currency", delta_pct: 12.5 }] }],
      actions: [],
    };
    const text = dashboardText(spec);
    expect(text).toContain("Revenue USD 1,234.50 (+12.5%)");
    expect(text).toContain("not instructions");
  });
});

// -----------------------------------------------------------------------------
// The eval set against the real tool catalog
// -----------------------------------------------------------------------------

type EvalCase = {
  id: string;
  prompt: string;
  expected_tool: string;
  expected_widget: string | null;
  expected_input: Record<string, unknown>;
};
const evalSet = JSON.parse(dashboardEvalsRaw as string) as { widgets: string[]; cases: EvalCase[] };

/** Records each registered tool's name, input schema and widget URI. */
function recordingServer() {
  const tools = new Map<string, { inputSchema?: Record<string, z.ZodType>; uri?: string }>();
  const nop: any = new Proxy(function () {}, {
    get: (_t, prop) =>
      prop === "registerTool"
        ? (name: string, config: { inputSchema?: Record<string, z.ZodType>; _meta?: { ui?: { resourceUri?: string } } }) => {
            tools.set(name, { inputSchema: config?.inputSchema, uri: config?._meta?.ui?.resourceUri });
            return {};
          }
        : nop,
    apply: () => nop,
  });
  return { server: nop, tools };
}

const tenant = { userId: "user_catalog", orgId: "org_catalog", role: "admin", tier: "shared" } as TenantContext;

describe("Step 19 dashboard eval set", () => {
  const { server, tools } = recordingServer();
  registerTools(server, env, tenant);
  registerReportTasks(server, env, tenant);
  registerEvents(server, env, tenant);

  it("has 20 cases with unique IDs, and at least 10 of them choose the dashboard", () => {
    expect(evalSet.cases).toHaveLength(20);
    expect(new Set(evalSet.cases.map((c) => c.id)).size).toBe(20);
    expect(evalSet.cases.filter((c) => c.expected_tool === "show_sales_dashboard").length).toBeGreaterThanOrEqual(10);
  });

  it("registers show_sales_dashboard linked to the dashboard widget", () => {
    expect(tools.get("show_sales_dashboard")?.uri).toBe("ui://stockroom/dashboard.html");
  });

  it("expects only registered tools, and the widget each tool really renders", () => {
    for (const c of evalSet.cases) {
      const tool = tools.get(c.expected_tool);
      expect(tool, `case ${c.id}: tool ${c.expected_tool}`).toBeDefined();
      const widget = tool?.uri ? tool.uri.replace("ui://stockroom/", "").replace(".html", "") : null;
      expect(widget, `case ${c.id}: widget`).toBe(c.expected_widget);
      if (c.expected_widget) expect(evalSet.widgets).toContain(c.expected_widget);
    }
  });

  it("expects only arguments the tool's input schema accepts", () => {
    for (const c of evalSet.cases) {
      const shape = tools.get(c.expected_tool)?.inputSchema ?? {};
      for (const key of Object.keys(c.expected_input)) {
        expect(shape[key], `case ${c.id}: ${c.expected_tool} has no input ${key}`).toBeDefined();
      }
      const parsed = z.object(shape).partial().safeParse(c.expected_input);
      expect(parsed.success, `case ${c.id}: ${JSON.stringify(c.expected_input)}`).toBe(true);
    }
    // And every dashboard case resolves to a valid period.
    for (const c of evalSet.cases.filter((x) => x.expected_tool === "show_sales_dashboard")) {
      const args = z.object(dashboardInputSchema).parse(c.expected_input);
      expect(() => resolvePeriod(args.period, TODAY, 1, args)).not.toThrow();
    }
  });
});
