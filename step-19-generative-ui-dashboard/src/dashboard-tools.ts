/**
 * Step 19: show_sales_dashboard, the tool behind the intent-driven dashboard.
 *
 * One read-only tool, one widget (ui://stockroom/dashboard.html) and a library of five
 * panel kinds. The model picks a view and a period from the user's words (and may
 * compose its own list of sections); the server fills the panels with live, tenant-
 * scoped data. The other widgets stay for the jobs they do best: OrdersTable for
 * browsing and filtering orders, SalesChart for one switchable chart, OrderForm for
 * entering an order and TaskStatus for following a report job.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";
import { DASHBOARD_URI } from "./resources.js";
import { buildDashboard, dashboardInputSchema, dashboardText, PeriodError, type DashboardRequest } from "./dashboard.js";
import { toolError, sanitize } from "./report-tools.js";

/** A widget payload above this is trimmed (hosts and models both pay for every byte). */
export const MAX_DASHBOARD_BYTES = 60_000;

export function registerDashboardTools(server: McpServer, env: Env, tenant: TenantContext): void {
  registerAppTool(
    server,
    "show_sales_dashboard",
    {
      description:
        "Show an interactive sales dashboard for the signed-in user's company, chosen from the user's intent. " +
        "Use it for open questions about how the business is doing: 'how did we do last quarter?', 'show me a sales forecast', " +
        "'which products/categories drive revenue?', 'who are our best customers and where are they?', or 'what am I working on?' " +
        "(the user's draft order, bulk imports and report runs). Pick a view and a period; optionally compose your own sections. " +
        "Renders the Dashboard widget (KPI cards, charts, tables, the draft order form and report cards). " +
        "Do NOT use it to browse or filter individual orders (use list_orders), to enter an order (use open_order_form), " +
        "to switch one chart between month/product/customer (use get_sales_summary), or to build a full report (use generate_sales_report).",
      annotations: {
        title: "Sales Dashboard",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: DASHBOARD_URI } },
      inputSchema: dashboardInputSchema,
      outputSchema: {
        title: z.string(),
        subtitle: z.string(),
        view: z.string(),
        sections: z.array(z.string()),
        period: z.object({ key: z.string(), label: z.string(), start: z.string().nullable(), end: z.string().nullable() }),
        currency: z.string(),
        generated_at: z.string(),
        // Panels are a discriminated union (dashboard-spec.ts); validated loosely here to keep the schema small.
        panels: z.array(z.object({ kind: z.enum(["kpis", "chart", "table", "form", "report"]), id: z.string(), title: z.string() }).passthrough()),
        actions: z.array(z.object({ label: z.string(), prompt: z.string() })),
        truncated: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const spec = await buildDashboard(env, tenant, args as DashboardRequest);
        let truncated = false;
        // Keep the payload small: trim the longest panels until it fits.
        while (JSON.stringify(spec).length > MAX_DASHBOARD_BYTES) {
          const biggest = spec.panels
            .map((p) => ({ p, n: p.kind === "chart" ? p.points.length : p.kind === "table" ? p.rows.length : 0 }))
            .sort((a, b) => b.n - a.n)[0];
          if (!biggest || biggest.n <= 1) break;
          if (biggest.p.kind === "chart") biggest.p.points = biggest.p.points.slice(-Math.ceil(biggest.n / 2));
          if (biggest.p.kind === "table") biggest.p.rows = biggest.p.rows.slice(0, Math.ceil(biggest.n / 2));
          truncated = true;
        }
        return {
          content: [{ type: "text" as const, text: dashboardText(spec) }],
          structuredContent: { ...spec, ...(truncated ? { truncated: true } : {}) } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        if (err instanceof PeriodError) return toolError("INVALID_PERIOD", err.message);
        return toolError("INTERNAL_ERROR", `Could not build the dashboard: ${sanitize(err)}. Try again shortly.`);
      }
    }
  );
}
