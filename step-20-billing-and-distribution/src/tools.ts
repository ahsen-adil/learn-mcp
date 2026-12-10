import { McpServer } from "@modelcontextprotocol/server";
import { enforceWriteRateLimit } from "./rate-limit.js";
import { registerDraftTools } from "./draft-tools.js";
import { registerImportTools } from "./import-tools.js";
import { registerReportTools } from "./report-tools.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";
import { getTenantDb } from "./db.js";
import { registerCompanyTools } from "./company-tools.js";
import { registerPolicyTools } from "./policy-tools.js";
import { registerDashboardTools } from "./dashboard-tools.js";
import { publishOrderCreated } from "./events.js";
import { ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI } from "./resources.js";
import {
  queryMonthlyRevenue,
  queryTopProducts,
  queryTopCustomers,
  queryListOrders,
  queryOrderFormOptions,
  createOrder,
  OrderValidationError,
  type ListOrdersResult,
} from "./queries.js";

const MAX_WIDGET_PAYLOAD_BYTES = 130_000;

function capOrdersPayload(result: ListOrdersResult): ListOrdersResult & { truncated?: boolean } {
  if (JSON.stringify(result.orders).length <= MAX_WIDGET_PAYLOAD_BYTES) {
    return result;
  }
  const perRowBytes = Math.max(1, JSON.stringify(result.orders[0] ?? {}).length);
  const maxRows = Math.max(1, Math.floor(MAX_WIDGET_PAYLOAD_BYTES / perRowBytes));
  const trimmed = result.orders.slice(0, maxRows);
  return {
    ...result,
    orders: trimmed,
    total_returned: trimmed.length,
    has_more: true,
    truncated: true,
  };
}

// The 10 supported business questions as a strict Zod enum
export const BusinessQuestionEnum = z.enum([
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "recent_orders",
  "average_order_value",
  "customer_order_history",
  "product_price_list",
  "city_sales_distribution",
  "category_product_count",
]).describe(
  "One of ten predefined business questions. Select the question that best matches the user's intent."
);

export type BusinessQuestion = z.infer<typeof BusinessQuestionEnum>;

export const ComparisonTypeEnum = z.enum([
  "product_sales_volume",
  "customer_cities",
  "total_sales_count",
  "category_revenue",
]).describe("The type of comparison to perform between flat spreadsheet data and normalized 3NF data.");

export type ComparisonType = z.infer<typeof ComparisonTypeEnum>;

/**
 * Register read-only business sales tools on the McpServer instance.
 *
 * All tools are read-only and strictly scoped to the authenticated caller's company (orgId).
 * Raw SQL from the model is NEVER accepted.
 */
export function registerTools(server: McpServer, env: Env, tenant: TenantContext): void {
  registerCompanyTools(server, env, tenant);
  registerPolicyTools(server, env, tenant);
  registerDraftTools(server, env, tenant);
  registerImportTools(server, env, tenant);
  registerReportTools(server, env, tenant);
  // Step 19: the intent-driven sales dashboard.
  registerDashboardTools(server, env, tenant);

  // 1. describe_schema tool
  server.registerTool(
    "describe_schema",
    {
      description:
        "Describe the relational sales database schema (tables, columns, data types, primary keys, and foreign keys). Use this tool when the user or model needs to inspect the tables, understand entity relationships, or verify the 3NF database architecture.",
      annotations: {
        title: "Describe Schema",
        readOnlyHint: true,
      },
      inputSchema: {
        table_name: z
          .enum(["customers", "categories", "products", "orders", "order_items", "staging.flat_sales"])
          .optional()
          .describe("Optional specific table to inspect. Omit to describe all business tables in the schema."),
      },
      outputSchema: {
        tables: z.array(
          z.object({
            table_name: z.string(),
            description: z.string(),
            primary_key: z.array(z.string()),
            foreign_keys: z.array(
              z.object({
                columns: z.array(z.string()),
                references_table: z.string(),
                references_columns: z.array(z.string()),
              })
            ),
            columns: z.array(
              z.object({
                column_name: z.string(),
                data_type: z.string(),
                nullable: z.boolean(),
                description: z.string(),
              })
            ),
          })
        ),
        multi_tenant_rule: z.string(),
      },
    },
    async ({ table_name }) => {
      const ctx = tenant;
      const db = await getTenantDb(env, ctx);
      return await db.transaction(async () => {
        const allTables = [
        {
          table_name: "categories",
          description: "Product categories extracted to 3NF. Eliminates category name repetition in products.",
          primary_key: ["org_id", "category_id"],
          foreign_keys: [],
          columns: [
            { column_name: "org_id", data_type: "varchar(64)", nullable: false, description: "Owning company identifier (tenant key)" },
            { column_name: "category_id", data_type: "varchar(32)", nullable: false, description: "Unique category identifier within company" },
            { column_name: "name", data_type: "varchar(64)", nullable: false, description: "Category display name" },
            { column_name: "description", data_type: "text", nullable: true, description: "Detailed description of the category" },
            { column_name: "created_at", data_type: "timestamptz", nullable: false, description: "Record creation timestamp" },
          ],
        },
        {
          table_name: "customers",
          description: "Customer accounts extracted to 3NF. Eliminates name, email, and city update anomalies.",
          primary_key: ["org_id", "customer_id"],
          foreign_keys: [],
          columns: [
            { column_name: "org_id", data_type: "varchar(64)", nullable: false, description: "Owning company identifier (tenant key)" },
            { column_name: "customer_id", data_type: "varchar(32)", nullable: false, description: "Unique customer identifier within company" },
            { column_name: "name", data_type: "varchar(128)", nullable: false, description: "Customer full name" },
            { column_name: "email", data_type: "varchar(128)", nullable: false, description: "Customer email address (unique per company)" },
            { column_name: "city", data_type: "varchar(64)", nullable: false, description: "Customer billing / shipping city" },
            { column_name: "created_at", data_type: "timestamptz", nullable: false, description: "Record creation timestamp" },
          ],
        },
        {
          table_name: "products",
          description: "Product catalog items extracted to 2NF & 3NF. Can exist without active orders.",
          primary_key: ["org_id", "product_id"],
          foreign_keys: [
            { columns: ["org_id", "category_id"], references_table: "categories", references_columns: ["org_id", "category_id"] },
          ],
          columns: [
            { column_name: "org_id", data_type: "varchar(64)", nullable: false, description: "Owning company identifier (tenant key)" },
            { column_name: "product_id", data_type: "varchar(32)", nullable: false, description: "Unique product catalog SKU" },
            { column_name: "category_id", data_type: "varchar(32)", nullable: false, description: "Foreign key to categories" },
            { column_name: "name", data_type: "varchar(255)", nullable: false, description: "Product catalog name" },
            { column_name: "list_price", data_type: "numeric(10,2)", nullable: false, description: "Current active catalog price" },
            { column_name: "created_at", data_type: "timestamptz", nullable: false, description: "Record creation timestamp" },
          ],
        },
        {
          table_name: "orders",
          description: "Order headers (2NF). Captures order-level facts that depend solely on order_id.",
          primary_key: ["org_id", "order_id"],
          foreign_keys: [
            { columns: ["org_id", "customer_id"], references_table: "customers", references_columns: ["org_id", "customer_id"] },
          ],
          columns: [
            { column_name: "org_id", data_type: "varchar(64)", nullable: false, description: "Owning company identifier (tenant key)" },
            { column_name: "order_id", data_type: "varchar(32)", nullable: false, description: "Unique order reference number" },
            { column_name: "customer_id", data_type: "varchar(32)", nullable: false, description: "Foreign key to customer who placed order" },
            { column_name: "order_date", data_type: "date", nullable: false, description: "Calendar date order was placed" },
            { column_name: "created_at", data_type: "timestamptz", nullable: false, description: "Record creation timestamp" },
          ],
        },
        {
          table_name: "order_items",
          description: "Atomic order line items (1NF). Contains intentional snapshot unit_price for audit ledger.",
          primary_key: ["org_id", "order_id", "line_number"],
          foreign_keys: [
            { columns: ["org_id", "order_id"], references_table: "orders", references_columns: ["org_id", "order_id"] },
            { columns: ["org_id", "product_id"], references_table: "products", references_columns: ["org_id", "product_id"] },
          ],
          columns: [
            { column_name: "org_id", data_type: "varchar(64)", nullable: false, description: "Owning company identifier (tenant key)" },
            { column_name: "order_id", data_type: "varchar(32)", nullable: false, description: "Foreign key to parent order" },
            { column_name: "line_number", data_type: "integer", nullable: false, description: "Line sequence number within order (1, 2, ...)" },
            { column_name: "product_id", data_type: "varchar(32)", nullable: false, description: "Foreign key to purchased product" },
            { column_name: "unit_price", data_type: "numeric(10,2)", nullable: false, description: "Deliberate copy of price at time of sale" },
            { column_name: "quantity", data_type: "integer", nullable: false, description: "Quantity purchased (must be > 0)" },
            { column_name: "line_total", data_type: "numeric(10,2)", nullable: false, description: "Computed total: quantity * unit_price" },
            { column_name: "created_at", data_type: "timestamptz", nullable: false, description: "Record creation timestamp" },
          ],
        },
        {
          table_name: "staging.flat_sales",
          description: "Unnormalized staging table loaded from raw spreadsheet. Exhibits 1NF, 2NF, and 3NF violations.",
          primary_key: ["row_id"],
          foreign_keys: [],
          columns: [
            { column_name: "row_id", data_type: "integer", nullable: false, description: "Auto-incrementing surrogate row identifier" },
            { column_name: "org_id", data_type: "varchar(64)", nullable: false, description: "Owning company identifier" },
            { column_name: "order_id", data_type: "varchar(32)", nullable: false, description: "Order ID (repeated per line)" },
            { column_name: "order_date", data_type: "date", nullable: false, description: "Order date" },
            { column_name: "customer_name", data_type: "varchar(128)", nullable: false, description: "Repeated customer name" },
            { column_name: "customer_email", data_type: "varchar(128)", nullable: false, description: "Repeated customer email" },
            { column_name: "customer_city", data_type: "varchar(64)", nullable: false, description: "Repeated customer city" },
            { column_name: "product_name", data_type: "varchar(255)", nullable: false, description: "Product name (contains multi-product bundles)" },
            { column_name: "product_category", data_type: "varchar(64)", nullable: false, description: "Repeated category" },
            { column_name: "unit_price", data_type: "numeric(10,2)", nullable: false, description: "Unit price" },
            { column_name: "quantity", data_type: "integer", nullable: false, description: "Quantity" },
            { column_name: "line_total", data_type: "numeric(10,2)", nullable: false, description: "Line total" },
          ],
        },
      ];

      const filteredTables = table_name
        ? allTables.filter((t) => t.table_name === table_name)
        : allTables;

      const summaryText = filteredTables
        .map(
          (t) =>
            `### Table: ${t.table_name}\n${t.description}\n- Primary Key: (${t.primary_key.join(", ")})\n- Columns: ${t.columns.map((c) => `${c.column_name} (${c.data_type})`).join(", ")}`
        )
        .join("\n\n");

      return {
        content: [
          {
            type: "text",
            text: `## Sales Database Schema Architecture\n\n${summaryText}\n\n**Multi-Tenancy Rule**: Every business table includes 'org_id' in its primary key and foreign keys. Cross-tenant references are strictly prohibited at the database engine level.`,
          },
        ],
        structuredContent: {
          tables: filteredTables,
          multi_tenant_rule:
            "Every table is keyed by (org_id, ...) and foreign keys include org_id, ensuring physical tenant isolation.",
        },
      };
      });
    }
  );

  // 2. answer_business_question tool
  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answer a business question about sales performance, monthly revenue, top products, best customers, or category volume using safe, fixed, parameterized SQL queries. NEVER accepts arbitrary SQL from the model. Always scoped to the caller's company.",
      annotations: {
        title: "Answer Business Question",
        readOnlyHint: true,
      },
      inputSchema: {
        question: BusinessQuestionEnum,
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .optional()
          .describe("Maximum rows to return for ranked questions (e.g. top_products, best_customers, recent_orders). Default 10."),
      },
      outputSchema: {
        question: BusinessQuestionEnum,
        orgId: z.string(),
        rowCount: z.number(),
        results: z.array(z.record(z.string(), z.any())),
      },
    },
    async ({ question, limit = 10 }) => {
      const ctx = tenant;
      const orgId = ctx.orgId;
      const db = await getTenantDb(env, ctx);

      const results = (await db.transaction(async (sql) => {
        switch (question) {
          // ── Shared helpers ───────────────────────────────────────────────────
          case "monthly_revenue":
            return (await queryMonthlyRevenue(sql, orgId)) as unknown as Record<string, unknown>[];

          case "top_products":
            return (await queryTopProducts(sql, orgId, { limit })) as unknown as Record<string, unknown>[];

          case "best_customers":
            return (await queryTopCustomers(sql, orgId, { limit })) as unknown as Record<string, unknown>[];

          // ── Questions that have no shared helper (unique to this tool) ───────
          case "revenue_by_category":
            return (await sql`
              SELECT
                cat.category_id,
                cat.name AS category_name,
                COUNT(DISTINCT oi.order_id)::int AS orders_count,
                SUM(oi.quantity)::int AS total_units_sold,
                COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
              FROM categories cat
              JOIN products p   ON cat.org_id = p.org_id  AND cat.category_id = p.category_id
              JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id    = oi.product_id
              WHERE cat.org_id = ${orgId}
              GROUP BY cat.category_id, cat.name
              ORDER BY total_revenue DESC;
            `) as Record<string, unknown>[];

          case "recent_orders":
            return (await sql`
              SELECT
                o.order_id,
                o.order_date,
                cust.name AS customer_name,
                cust.city AS customer_city,
                COUNT(oi.line_number)::int AS line_item_count,
                COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS order_total
              FROM orders o
              JOIN customers cust ON o.org_id = cust.org_id AND o.customer_id = cust.customer_id
              JOIN order_items oi ON o.org_id = oi.org_id  AND o.order_id    = oi.order_id
              WHERE o.org_id = ${orgId}
              GROUP BY o.order_id, o.order_date, cust.name, cust.city
              ORDER BY o.order_date DESC, o.order_id DESC
              LIMIT ${limit};
            `) as Record<string, unknown>[];

          case "average_order_value":
            return (await sql`
              WITH order_totals AS (
                SELECT o.order_id, SUM(oi.line_total) AS total
                FROM orders o
                JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                WHERE o.org_id = ${orgId}
                GROUP BY o.order_id
              )
              SELECT
                COUNT(*)::int AS total_orders,
                COALESCE(SUM(total), 0)::numeric(12,2) AS gross_revenue,
                COALESCE(AVG(total), 0)::numeric(10,2) AS average_order_value,
                COALESCE(MIN(total), 0)::numeric(10,2) AS min_order_value,
                COALESCE(MAX(total), 0)::numeric(10,2) AS max_order_value
              FROM order_totals;
            `) as Record<string, unknown>[];

          case "customer_order_history":
            return (await sql`
              SELECT
                cust.customer_id,
                cust.name AS customer_name,
                COUNT(o.order_id)::int AS order_count,
                MIN(o.order_date) AS first_order_date,
                MAX(o.order_date) AS last_order_date,
                COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS lifetime_value
              FROM customers cust
              LEFT JOIN orders o      ON cust.org_id = o.org_id  AND cust.customer_id = o.customer_id
              LEFT JOIN order_items oi ON o.org_id = oi.org_id   AND o.order_id       = oi.order_id
              WHERE cust.org_id = ${orgId}
              GROUP BY cust.customer_id, cust.name
              ORDER BY lifetime_value DESC;
            `) as Record<string, unknown>[];

          case "product_price_list":
            return (await sql`
              SELECT
                p.product_id,
                p.name AS product_name,
                c.name AS category_name,
                p.list_price
              FROM products p
              JOIN categories c ON p.org_id = c.org_id AND p.category_id = c.category_id
              WHERE p.org_id = ${orgId}
              ORDER BY c.name ASC, p.name ASC;
            `) as Record<string, unknown>[];

          case "city_sales_distribution":
            return (await sql`
              SELECT
                cust.city,
                COUNT(DISTINCT cust.customer_id)::int AS customer_count,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
              FROM customers cust
              JOIN orders o      ON cust.org_id = o.org_id AND cust.customer_id = o.customer_id
              JOIN order_items oi ON o.org_id = oi.org_id  AND o.order_id       = oi.order_id
              WHERE cust.org_id = ${orgId}
              GROUP BY cust.city
              ORDER BY total_revenue DESC;
            `) as Record<string, unknown>[];

          case "category_product_count":
            return (await sql`
              SELECT
                c.category_id,
                c.name AS category_name,
                COUNT(p.product_id)::int AS product_count,
                COALESCE(AVG(p.list_price), 0)::numeric(10,2) AS average_list_price
              FROM categories c
              LEFT JOIN products p ON c.org_id = p.org_id AND c.category_id = p.category_id
              WHERE c.org_id = ${orgId}
              GROUP BY c.category_id, c.name
              ORDER BY product_count DESC;
            `) as Record<string, unknown>[];
        }
      })) || [];

      const summaryText =
        results.length === 0
          ? `No records found for business question '${question}' under company '${orgId}'.`
          : `### Question: ${question} (${results.length} row(s))\n` +
            JSON.stringify(results, null, 2);

      return {
        content: [
          {
            type: "text",
            text: summaryText,
          },
        ],
        structuredContent: {
          question,
          orgId,
          rowCount: results.length,
          results,
        },
      };
    }
  );

  // 3. compare_designs tool
  server.registerTool(
    "compare_designs",
    {
      description:
        "Compare query results between the flat spreadsheet table ('staging.flat_sales') and the normalized 3NF schema ('orders', 'order_items', 'customers', 'products'). Demonstrates why normalization matters by exposing discrepancies, 1NF bundle distortions, and update anomalies.",
      annotations: {
        title: "Compare Designs",
        readOnlyHint: true,
      },
      inputSchema: {
        comparison_type: ComparisonTypeEnum,
      },
      outputSchema: {
        comparison_type: ComparisonTypeEnum,
        flat_results: z.array(z.record(z.string(), z.any())),
        normalized_results: z.array(z.record(z.string(), z.any())),
        anomalies_detected: z.array(z.string()),
        conclusion: z.string(),
      },
    },
    async ({ comparison_type }) => {
      const ctx = tenant;
      const orgId = ctx.orgId;
      const db = await getTenantDb(env, ctx);

      const { flatResults, normalizedResults, anomalies, conclusion } = await db.transaction(
        async (sql) => {
          let flatRes: Record<string, unknown>[] = [];
          let normRes: Record<string, unknown>[] = [];
          const anoms: string[] = [];
          let conc = "";

          switch (comparison_type) {
            case "product_sales_volume": {
              flatRes = (await sql`
                SELECT product_name, SUM(quantity)::int AS units_sold, SUM(line_total)::numeric(12,2) AS revenue
                FROM staging.flat_sales
                WHERE org_id = ${orgId}
                GROUP BY product_name
                ORDER BY units_sold DESC;
              `) as Record<string, unknown>[];

              normRes = (await sql`
                SELECT p.name AS product_name, SUM(oi.quantity)::int AS units_sold, SUM(oi.line_total)::numeric(12,2) AS revenue
                FROM products p
                JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id = oi.product_id
                WHERE p.org_id = ${orgId}
                GROUP BY p.name
                ORDER BY units_sold DESC;
              `) as Record<string, unknown>[];

              // Check for multi-product bundled names in flat table
              const bundleRows = flatRes.filter((r) =>
                String(r.product_name).includes(",") || String(r.product_name).includes(";") || String(r.product_name).includes("/")
              );
              if (bundleRows.length > 0) {
                anoms.push(
                  `1NF Non-Atomic Violation in Flat Table: Found ${bundleRows.length} composite product bundle(s) (e.g. '${bundleRows[0].product_name}'). In flat data, bundle sales are NOT attributed to individual products, creating inaccurate SKU inventory counts.`
                );
              }
              conc =
                "The normalized 3NF design decomposes product bundles into atomic order lines, ensuring accurate inventory tracking and revenue attribution per product SKU.";
              break;
            }

            case "customer_cities": {
              flatRes = (await sql`
                SELECT customer_name, customer_email, COUNT(DISTINCT customer_city)::int AS distinct_cities, ARRAY_AGG(DISTINCT customer_city) AS cities
                FROM staging.flat_sales
                WHERE org_id = ${orgId}
                GROUP BY customer_name, customer_email
                ORDER BY distinct_cities DESC;
              `) as Record<string, unknown>[];

              normRes = (await sql`
                SELECT customer_id, name AS customer_name, email AS customer_email, city
                FROM customers
                WHERE org_id = ${orgId}
                ORDER BY name ASC;
              `) as Record<string, unknown>[];

              const conflicting = flatRes.filter((r) => Number(r.distinct_cities) > 1);
              if (conflicting.length > 0) {
                anoms.push(
                  `Update Anomaly in Flat Table: Customer '${conflicting[0].customer_name}' has ${conflicting[0].distinct_cities} conflicting cities recorded across different orders.`
                );
              } else {
                anoms.push(
                  "Update Anomaly Risk in Flat Table: Customer city is repeated on every order row. Changing a customer's address in one row leaves historical rows contradictory unless every row is updated."
                );
              }
              conc =
                "The normalized 3NF customers table stores each customer's city exactly once, guaranteeing consistency and eliminating update anomalies.";
              break;
            }

            case "total_sales_count": {
              flatRes = (await sql`
                SELECT COUNT(DISTINCT order_id)::int AS order_count, COUNT(*)::int AS row_count, COALESCE(SUM(line_total), 0)::numeric(12,2) AS total_revenue
                FROM staging.flat_sales
                WHERE org_id = ${orgId};
              `) as Record<string, unknown>[];

              normRes = (await sql`
                SELECT COUNT(DISTINCT o.order_id)::int AS order_count, COUNT(oi.line_number)::int AS row_count, COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
                FROM orders o
                JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                WHERE o.org_id = ${orgId};
              `) as Record<string, unknown>[];

              conc =
                "Both tables reflect the same total revenue, but the 3NF schema organizes order items atomically and enforces relational integrity via foreign keys.";
              break;
            }

            case "category_revenue": {
              flatRes = (await sql`
                SELECT product_category, SUM(line_total)::numeric(12,2) AS revenue
                FROM staging.flat_sales
                WHERE org_id = ${orgId}
                GROUP BY product_category
                ORDER BY revenue DESC;
              `) as Record<string, unknown>[];

              normRes = (await sql`
                SELECT c.name AS category_name, COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS revenue
                FROM categories c
                JOIN products p    ON c.org_id = p.org_id  AND c.category_id = p.category_id
                JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id  = oi.product_id
                WHERE c.org_id = ${orgId}
                GROUP BY c.name
                ORDER BY revenue DESC;
              `) as Record<string, unknown>[];

              conc =
                "In the flat table, composite categories like 'Hardware, Office Supplies' create spurious ad-hoc categories. 3NF enforces a strict category taxonomy.";
              break;
            }
          }

          return { flatResults: flatRes, normalizedResults: normRes, anomalies: anoms, conclusion: conc };
        }
      );

      return {
        content: [
          {
            type: "text",
            text: `## Comparison: ${comparison_type}\n\n### Flat Spreadsheet Results:\n${JSON.stringify(flatResults, null, 2)}\n\n### Normalized 3NF Results:\n${JSON.stringify(normalizedResults, null, 2)}\n\n### Anomalies & Discrepancies:\n${anomalies.map((a) => `- ${a}`).join("\n")}\n\n**Conclusion:** ${conclusion}`,
          },
        ],
        structuredContent: {
          comparison_type,
          flat_results: flatResults,
          normalized_results: normalizedResults,
          anomalies_detected: anomalies,
          conclusion,
        },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // 4. list_orders — filtered, cursor-paginated order list
  //
  // Uses the shared queryListOrders helper from queries.ts, which is the
  // same keyset-pagination query that powers the recent_orders branch of
  // answer_business_question but adds per-call date, customer, and product
  // filters and returns a cursor so the model can page through large result
  // sets without loading them all at once.
  // ---------------------------------------------------------------------------
  registerAppTool(
    server,
    "list_orders",
    {
      description:
        "List and filter individual customer orders for the signed-in company, rendered in the OrdersTable widget with keyset pagination.",
      annotations: {
        title: "Orders Table",
        readOnlyHint: true,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_URI,
        },
      },
      inputSchema: {
        start_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be in YYYY-MM-DD format")
          .optional()
          .describe("Filter: orders placed on or after this date (YYYY-MM-DD)."),
        end_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be in YYYY-MM-DD format")
          .optional()
          .describe("Filter: orders placed on or before this date (YYYY-MM-DD)."),
        customer_id: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter: return only orders placed by this customer ID (e.g. CUST-101)."),
        product_id: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter: return only orders that contain this product ID (e.g. PROD-101)."),
        cursor: z
          .string()
          .optional()
          .describe("Opaque pagination cursor returned by a previous list_orders call. Omit for the first page."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .optional()
          .describe("Orders per page (default 20, max 100). Keep small to fit model context."),
      },
      outputSchema: {
        orders: z.array(
          z.object({
            order_id: z.string(),
            order_date: z.string(),
            customer_id: z.string(),
            customer_name: z.string(),
            customer_city: z.string(),
            item_count: z.number(),
            order_total: z.number(),
          })
        ),
        next_cursor: z.string().nullable(),
        has_more: z.boolean(),
        total_returned: z.number(),
        truncated: z.boolean().optional(),
      },
    },
    async ({ start_date, end_date, customer_id, product_id, cursor, limit = 20 }) => {
      const ctx = tenant;
      const db = await getTenantDb(env, ctx);

      const rawResult = await db.transaction(async (sql) => {
        return await queryListOrders(sql, ctx.orgId, {
          startDate: start_date,
          endDate: end_date,
          customerId: customer_id,
          productId: product_id,
          cursor,
          limit,
        });
      });

      const result = capOrdersPayload(rawResult);
      const { orders, next_cursor, has_more, total_returned, truncated } = result;

      const summaryLines = orders.map(
        (o) =>
          `- **${o.order_id}** (${o.order_date}): ${o.customer_name} (${o.customer_city}) — ${o.item_count} items, $${o.order_total.toFixed(2)}`
      );

      const paginationNote = next_cursor
        ? `\n\n*More orders available.* Pass \`cursor: "${next_cursor}"\` to fetch the next page.`
        : "\n\n*End of results.*";

      return {
        content: [
          {
            type: "text",
            text: `### Orders (${total_returned} shown)\n\n${summaryLines.length > 0 ? summaryLines.join("\n") : "No orders found matching the criteria."}${paginationNote}`,
          },
        ],
        structuredContent: {
          orders,
          next_cursor,
          has_more,
          total_returned,
          ...(truncated ? { truncated: true } : {}),
        },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // 5. get_sales_summary — high-density aggregated totals
  //
  // Groups by month, product, or customer and returns totals in a compact
  // format. The underlying queries are the same parameterized helpers used by
  // answer_business_question("monthly_revenue"), ("top_products"), and
  // ("best_customers"), extended with optional date-range filters so the
  // model can scope summaries to any time window.
  // ---------------------------------------------------------------------------
  registerAppTool(
    server,
    "get_sales_summary",
    {
      description:
        "Return aggregated sales revenue and order volume grouped by month, product, or customer for the signed-in company, rendered in the SalesChart widget.",
      annotations: {
        title: "Sales Chart",
        readOnlyHint: true,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_URI,
        },
      },
      inputSchema: {
        group_by: z
          .enum(["month", "product", "customer"])
          .describe(
            "'month' — revenue timeline, one row per YYYY-MM. 'product' — top-selling SKUs ranked by revenue. 'customer' — top accounts ranked by total spend."
          ),
        start_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be in YYYY-MM-DD format")
          .optional()
          .describe("Optional: include only orders on or after this date (YYYY-MM-DD)."),
        end_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be in YYYY-MM-DD format")
          .optional()
          .describe("Optional: include only orders on or before this date (YYYY-MM-DD)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .optional()
          .describe("Max ranked rows for product or customer groupings (default 10, max 50). Ignored for month grouping."),
      },
      outputSchema: {
        group_by: z.enum(["month", "product", "customer"]),
        rowCount: z.number(),
        overallRevenue: z.number(),
        results: z.array(z.record(z.string(), z.any())),
      },
    },
    async ({ group_by, start_date, end_date, limit = 10 }) => {
      const ctx = tenant;
      const orgId = ctx.orgId;

      const dateOpts = { startDate: start_date, endDate: end_date };

      // Delegate to the shared query helpers inside the routed tenant transaction
      const db = await getTenantDb(env, ctx);
      const rows = await db.transaction(async (sql) => {
        if (group_by === "month") {
          return (await queryMonthlyRevenue(sql, orgId, dateOpts)) as unknown as Record<string, unknown>[];
        } else if (group_by === "product") {
          return (await queryTopProducts(sql, orgId, { ...dateOpts, limit })) as unknown as Record<string, unknown>[];
        } else {
          return (await queryTopCustomers(sql, orgId, { ...dateOpts, limit })) as unknown as Record<string, unknown>[];
        }
      });

      // Compute the overall total across all returned rows.
      let overallRevenue = 0;
      for (const row of rows) {
        overallRevenue += Number(row.total_revenue ?? row.total_spent ?? 0);
      }
      overallRevenue = Math.round(overallRevenue * 100) / 100;

      // Build a compact one-line-per-row text summary.
      let formattedText = `### Sales Summary — by ${group_by}\n\n`;
      if (rows.length === 0) {
        formattedText += "No sales data found for the specified period.";
      } else {
        if (group_by === "month") {
          formattedText += rows
            .map(
              (r) =>
                `- **${r.period}**: $${Number(r.total_revenue).toFixed(2)} (${r.order_count} orders, ${r.units_sold} units)`
            )
            .join("\n");
        } else if (group_by === "product") {
          formattedText += rows
            .map(
              (r) =>
                `- **${r.product_name}** [${r.category_name}]: $${Number(r.total_revenue).toFixed(2)} · ${r.units_sold} units · ${r.order_count} orders`
            )
            .join("\n");
        } else {
          formattedText += rows
            .map(
              (r) =>
                `- **${r.customer_name}** (${r.customer_city}): $${Number(r.total_spent).toFixed(2)} across ${r.order_count} orders`
            )
            .join("\n");
        }
        formattedText += `\n\n**Total revenue in view:** $${overallRevenue.toFixed(2)}`;
      }

      return {
        content: [{ type: "text", text: formattedText }],
        structuredContent: { group_by, rowCount: rows.length, overallRevenue, results: rows },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // 5b. open_order_form — interactive OrderForm widget
  // ---------------------------------------------------------------------------
  registerAppTool(
    server,
    "open_order_form",
    {
      description:
        "Open the OrderForm widget pre-populated with the signed-in company's customers and product catalog for entering a new sales order.",
      annotations: {
        title: "New Order Form",
        readOnlyHint: true,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
      inputSchema: {
        customer_id: z
          .string()
          .min(1)
          .max(32)
          .optional()
          .describe("Optional customer ID to pre-select in the form."),
        product_id: z
          .string()
          .min(1)
          .max(32)
          .optional()
          .describe("Optional product ID to pre-select on the first line item."),
        order_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
          .optional()
          .describe("Optional order date (YYYY-MM-DD) to prefill. Defaults to today."),
      },
      outputSchema: {
        customers: z.array(
          z.object({
            customer_id: z.string(),
            name: z.string(),
            city: z.string(),
          })
        ),
        products: z.array(
          z.object({
            product_id: z.string(),
            name: z.string(),
            category_name: z.string(),
            list_price: z.number(),
          })
        ),
        suggested_order_id: z.string(),
        default_order_date: z.string(),
        prefill: z.object({
          customer_id: z.string().optional(),
          product_id: z.string().optional(),
          order_date: z.string().optional(),
        }),
      },
    },
    async ({ customer_id, product_id, order_date }) => {
      const ctx = tenant;
      const db = await getTenantDb(env, ctx);
      const options = await db.transaction(async (sql) => {
        return await queryOrderFormOptions(sql, ctx.orgId);
      });

      const now = new Date();
      const defaultOrderDate = now.toISOString().slice(0, 10);
      const randomSuffix = String(Math.floor(1000 + Math.random() * 9000));
      const suggestedOrderId = `ORD-${now.getUTCFullYear()}-${randomSuffix}`;

      const payload = {
        customers: options.customers,
        products: options.products,
        suggested_order_id: suggestedOrderId,
        default_order_date: defaultOrderDate,
        prefill: {
          ...(customer_id ? { customer_id } : {}),
          ...(product_id ? { product_id } : {}),
          ...(order_date ? { order_date } : {}),
        },
      };

      return {
        content: [
          {
            type: "text",
            text:
              `Opened the interactive New Order Form (${options.customers.length} customers, ${options.products.length} products loaded). ` +
              `If your client does not render widgets, provide order_id, customer_id, order_date, and lines to create_order.`,
          },
        ],
        structuredContent: payload,
      };
    }
  );

  // ---------------------------------------------------------------------------
  // 6. create_order — transactional write: order header + line items
  //
  // Why destructive / not idempotent:
  //   Each successful call inserts permanent rows. Retrying with the same
  //   order_id returns DUPLICATE_ORDER_ID, so the caller can safely retry with
  //   a fresh ID.
  //
  // Price snapshot:
  //   unit_price is copied from products.list_price at insert time — the
  //   caller never supplies a price. This is the deliberate audit-ledger
  //   pattern from step 5: tomorrow's price change must not alter today's bill.
  //
  // Validation strategy:
  //   Pre-flight checks (order_id uniqueness, customer exists, no duplicate
  //   product lines, all product_ids exist) run before the transaction.
  //   Recoverable errors are returned as structured content with an error_code
  //   the caller can act on without reading a stack trace.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "create_order",
    {
      description:
        "Create a new sales order and its line items in a single atomic transaction, snapshotting each product's current catalog list_price into unit_price.",
      annotations: {
        title: "Create Order",
        // This tool writes to the database — it is not read-only.
        readOnlyHint: false,
        // A second call with the same order_id returns DUPLICATE_ORDER_ID, so
        // it is safe to retry with a new ID; it does not silently double-insert.
        idempotentHint: false,
        // Inserts can be undone only by a manual delete — treat as destructive.
        destructiveHint: true,
      },
      inputSchema: {
        order_id: z
          .string()
          .min(1)
          .max(32)
          .regex(/^[A-Za-z0-9\-]+$/, "Only letters, digits and hyphens")
          .describe(
            "Unique order reference, e.g. 'ORD-2026-9999'. Must not already exist. Use a consistent naming scheme (e.g. ORD-YYYY-NNNN)."
          ),
        customer_id: z
          .string()
          .min(1)
          .max(32)
          .describe("Existing customer ID, e.g. 'CUST-101'. Use list_orders or answer_business_question('best_customers') to find valid IDs."),
        order_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
          .describe("Date the order was placed (YYYY-MM-DD)."),
        lines: z
          .array(
            z.object({
              product_id: z
                .string()
                .min(1)
                .max(32)
                .describe("Catalog product ID, e.g. 'PROD-101'. Use answer_business_question('product_price_list') to find valid IDs."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(10_000)
                .describe("Units ordered (minimum 1)."),
            })
          )
          .min(1, "An order must have at least one line item.")
          .max(50, "Maximum 50 line items per order.")
          .describe("One entry per distinct product. Each product_id must appear at most once — merge duplicates before calling."),
      },
      outputSchema: {
        success: z.boolean(),
        order: z
          .object({
            order_id: z.string(),
            customer_id: z.string(),
            order_date: z.string(),
            line_count: z.number(),
            order_total: z.number(),
            lines: z.array(
              z.object({
                line_number: z.number(),
                product_id: z.string(),
                product_name: z.string(),
                unit_price: z.number(),
                quantity: z.number(),
                line_total: z.number(),
              })
            ),
          })
          .nullable(),
        error: z
          .object({
            error_code: z.enum([
              "DUPLICATE_ORDER_ID",
              "CUSTOMER_NOT_FOUND",
              "PRODUCT_NOT_FOUND",
              "DUPLICATE_PRODUCT_LINE",
              "INTERNAL_ERROR",
            ]),
            message: z.string(),
          })
          .nullable(),
      },
    },
    async ({ order_id, customer_id, order_date, lines }) => {
      // Step 11: per-user write rate limit, checked before anything else runs.
      const limited = await enforceWriteRateLimit(env, tenant, "create_order");
      if (limited) return limited;

      const ctx = tenant;

      try {
        const db = await getTenantDb(env, ctx);
        const result = await createOrder(db, ctx.orgId, {
          order_id,
          customer_id,
          order_date,
          lines,
        });

        // Step 15: the order is committed; tell subscribers through the events queue.
        // One small queue message, then return: a slow or broken client never delays
        // (or fails) the order. The consumer builds the payload from Neon.
        const eventQueued = await publishOrderCreated(env, ctx, result.order_id);

        const lineText = result.lines
          .map(
            (l) =>
              `  ${l.line_number}. ${l.product_name} (${l.product_id}) × ${l.quantity} @ $${l.unit_price.toFixed(2)} = $${l.line_total.toFixed(2)}`
          )
          .join("\n");

        return {
          content: [
            {
              type: "text" as const,
              text:
                `### ✅ Order Created: ${result.order_id}\n\n` +
                `**Customer:** ${result.customer_id}  \n` +
                `**Date:** ${result.order_date}  \n` +
                `**Lines:**\n${lineText}\n\n` +
                `**Order total:** $${result.order_total.toFixed(2)}` +
                (eventQueued ? "\n\n_An order.created event was sent to the company's subscribers._" : ""),
            },
          ],
          structuredContent: {
            success: true,
            order: result,
            error: null,
          },
        };
      } catch (err: unknown) {
        if (err instanceof OrderValidationError) {
          // Recoverable — the caller can read error_code and fix the input.
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `### ❌ Order Not Created (${err.code})\n\n${err.message}`,
              },
            ],
            structuredContent: {
              success: false,
              order: null,
              error: { error_code: err.code, message: err.message },
            },
          };
        }

        // Unexpected DB / network error — sanitize credentials and internal row values from message.
        const raw = err instanceof Error ? err.message : String(err);
        let safe = raw.replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]:[REDACTED]@");
        safe = safe.replace(/DETAIL:.*$/m, "").replace(/\n+/g, " ").trim();
        return {
          content: [
            {
              type: "text" as const,
              text: `### ❌ Order Not Created (INTERNAL_ERROR)\n\n${safe}`,
            },
          ],
          structuredContent: {
            success: false,
            order: null,
            error: { error_code: "INTERNAL_ERROR" as const, message: safe },
          },
        };
      }
    }
  );
}

