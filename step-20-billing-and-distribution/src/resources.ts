import { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { TenantContext } from "./tenant.js";
import { getTenantDb } from "./db.js";
import {
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
  ORDER_FORM_HTML,
  DASHBOARD_HTML,
  PLAN_USAGE_HTML,
} from "./widgets/generated.js";

export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
// Step 19: the intent-driven dashboard, composed from the widget library.
export const DASHBOARD_URI = "ui://stockroom/dashboard.html";
// Step 20: the company's plan and usage (no checkout inside it).
export const PLAN_USAGE_URI = "ui://stockroom/plan-usage.html";

/**
 * Register Stockroom sales resources on the McpServer instance.
 * Scoped per tenant via the verified request TenantContext.
 */
export function registerResources(server: McpServer, env: Env, tenant: TenantContext): void {

  server.registerResource(
    "sales-schema",
    "sales://schema",
    {
      description: "Schema architecture and table definitions for the Stockroom 3NF sales database.",
      mimeType: "text/plain",
    },
    async () => {
      const { orgId } = tenant;
      return {
        contents: [
          {
            uri: "sales://schema",
            mimeType: "text/plain",
            text: [
              `# Stockroom Sales Schema (Tenant: ${orgId})`,
              "",
              "Architecture: 3NF Relational Database on Neon Postgres with Multi-Tenant Composite Keys",
              "",
              "Tables:",
              "- categories: (org_id, category_id) PK, name (unique), description",
              "- customers: (org_id, customer_id) PK, name, email (unique), city",
              "- products: (org_id, product_id) PK, (org_id, category_id) FK, name (unique), list_price",
              "- orders: (org_id, order_id) PK, (org_id, customer_id) FK, order_date",
              "- order_items: (org_id, order_id, line_number) PK, (org_id, product_id) FK, unit_price, quantity, line_total",
              "- staging.flat_sales: Unnormalized spreadsheet staging table",
            ].join("\n"),
          },
        ],
      };
    }
  );

  server.registerResource(
    "sales-summary",
    "sales://summary",
    {
      description: "High-level summary of tenant sales metrics (order counts and gross revenue).",
      mimeType: "application/json",
    },
    async () => {
      const { orgId } = tenant;
      const db = await getTenantDb(env, tenant);
      const res = (await db.transaction(async (sql) => {
        return await sql`
          SELECT 
             COUNT(DISTINCT o.order_id)::int AS total_orders,
             COUNT(DISTINCT o.customer_id)::int AS active_customers,
             COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS gross_revenue
           FROM orders o
           JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
           WHERE o.org_id = ${orgId};
        `;
      })) as Record<string, unknown>[];

      return {
        contents: [
          {
            uri: "sales://summary",
            mimeType: "application/json",
            text: JSON.stringify(
              {
                orgId,
                metrics: res[0] || { total_orders: 0, active_customers: 0, gross_revenue: 0 },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // MCP Apps UI resources (self-contained React bundles)
  registerAppResource(
    server,
    "Stockroom Orders Table",
    ORDERS_TABLE_URI,
    {
      description: "Interactive React table for browsing, filtering, sorting, and paging company orders.",
    },
    async () => ({
      contents: [
        {
          uri: ORDERS_TABLE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDERS_TABLE_HTML,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Sales Chart",
    SALES_CHART_URI,
    {
      description: "Interactive React chart for visualizing sales revenue and order volume by month, product, or customer.",
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: SALES_CHART_HTML,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom New Order Form",
    ORDER_FORM_URI,
    {
      description: "Interactive React order-entry form that submits create_order back to the MCP server.",
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDER_FORM_HTML,
        },
      ],
    })
  );

  // Step 14: progress of a sales report task, then the finished report.
  registerAppResource(
    server,
    "Stockroom Task Status",
    TASK_STATUS_URI,
    {
      description: "React widget that shows a sales report job's progress (it polls get_report_status) and then the finished report.",
    },
    async () => ({
      contents: [
        {
          uri: TASK_STATUS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: TASK_STATUS_HTML,
        },
      ],
    })
  );

  // Step 19: the Dashboard widget renders any mix of the five library panels
  // (KPI cards, chart, table, form, report) that show_sales_dashboard returns.
  registerAppResource(
    server,
    "Stockroom Sales Dashboard",
    DASHBOARD_URI,
    {
      description:
        "Intent-driven React dashboard built from the Stockroom widget library: KPI cards, charts, tables, the draft order form and report cards.",
    },
    async () => ({
      contents: [
        {
          uri: DASHBOARD_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: DASHBOARD_HTML,
        },
      ],
    })
  );

  // Step 20: plan and usage. Upgrade buttons open Stripe in the browser (openLink); the
  // widget never shows a payment form.
  registerAppResource(
    server,
    "Stockroom Plan and Usage",
    PLAN_USAGE_URI,
    {
      description: "React widget that shows the company's plan, this month's usage against its limit, and upgrade links that open Stripe Checkout outside the chat.",
    },
    async () => ({
      contents: [
        {
          uri: PLAN_USAGE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: PLAN_USAGE_HTML,
        },
      ],
    })
  );
}
