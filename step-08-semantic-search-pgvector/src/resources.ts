import { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant.js";
import { getTenantDb } from "./db.js";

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
}
