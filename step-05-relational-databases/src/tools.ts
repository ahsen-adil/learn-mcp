import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenantContext } from "./index.js";
import { getDb } from "./db.js";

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
export function registerTools(server: McpServer, env: Env): void {
  // 1. describe_schema tool
  server.registerTool(
    "describe_schema",
    {
      description:
        "Describe the relational sales database schema (tables, columns, data types, primary keys, and foreign keys). Use this tool when the user or model needs to inspect the tables, understand entity relationships, or verify the 3NF database architecture.",
      annotations: {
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
    }
  );

  // 2. answer_business_question tool
  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answer a business question about sales performance, monthly revenue, top products, best customers, or category volume using safe, fixed, parameterized SQL queries. NEVER accepts arbitrary SQL from the model. Always scoped to the caller's company.",
      annotations: {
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
      const { orgId } = getTenantContext();
      const sql = getDb(env.DATABASE_URL);

      let results: Record<string, unknown>[] = [];

      switch (question) {
        case "monthly_revenue":
          results = (await sql`
            SELECT 
              TO_CHAR(o.order_date, 'YYYY-MM') AS month,
              COUNT(DISTINCT o.order_id)::int AS order_count,
              COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
            FROM orders o
            JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE o.org_id = ${orgId}
            GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
            ORDER BY month ASC;
          `) as Record<string, unknown>[];
          break;

        case "top_products":
          results = (await sql`
            SELECT 
              p.product_id,
              p.name AS product_name,
              c.name AS category_name,
              SUM(oi.quantity)::int AS units_sold,
              COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
            FROM products p
            JOIN categories c ON p.org_id = c.org_id AND p.category_id = c.category_id
            JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            WHERE p.org_id = ${orgId}
            GROUP BY p.product_id, p.name, c.name
            ORDER BY total_revenue DESC
            LIMIT ${limit};
          `) as Record<string, unknown>[];
          break;

        case "best_customers":
          results = (await sql`
            SELECT 
              cust.customer_id,
              cust.name AS customer_name,
              cust.email AS customer_email,
              cust.city,
              COUNT(DISTINCT o.order_id)::int AS total_orders,
              COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_spent
            FROM customers cust
            JOIN orders o ON cust.org_id = o.org_id AND cust.customer_id = o.customer_id
            JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE cust.org_id = ${orgId}
            GROUP BY cust.customer_id, cust.name, cust.email, cust.city
            ORDER BY total_spent DESC
            LIMIT ${limit};
          `) as Record<string, unknown>[];
          break;

        case "revenue_by_category":
          results = (await sql`
            SELECT 
              cat.category_id,
              cat.name AS category_name,
              COUNT(DISTINCT oi.order_id)::int AS orders_count,
              SUM(oi.quantity)::int AS total_units_sold,
              COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
            FROM categories cat
            JOIN products p ON cat.org_id = p.org_id AND cat.category_id = p.category_id
            JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            WHERE cat.org_id = ${orgId}
            GROUP BY cat.category_id, cat.name
            ORDER BY total_revenue DESC;
          `) as Record<string, unknown>[];
          break;

        case "recent_orders":
          results = (await sql`
            SELECT 
              o.order_id,
              o.order_date,
              cust.name AS customer_name,
              cust.city AS customer_city,
              COUNT(oi.line_number)::int AS line_item_count,
              COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS order_total
            FROM orders o
            JOIN customers cust ON o.org_id = cust.org_id AND o.customer_id = cust.customer_id
            JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE o.org_id = ${orgId}
            GROUP BY o.order_id, o.order_date, cust.name, cust.city
            ORDER BY o.order_date DESC, o.order_id DESC
            LIMIT ${limit};
          `) as Record<string, unknown>[];
          break;

        case "average_order_value":
          results = (await sql`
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
          break;

        case "customer_order_history":
          results = (await sql`
            SELECT 
              cust.customer_id,
              cust.name AS customer_name,
              COUNT(o.order_id)::int AS order_count,
              MIN(o.order_date) AS first_order_date,
              MAX(o.order_date) AS last_order_date,
              COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS lifetime_value
            FROM customers cust
            LEFT JOIN orders o ON cust.org_id = o.org_id AND cust.customer_id = o.customer_id
            LEFT JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE cust.org_id = ${orgId}
            GROUP BY cust.customer_id, cust.name
            ORDER BY lifetime_value DESC;
          `) as Record<string, unknown>[];
          break;

        case "product_price_list":
          results = (await sql`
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
          break;

        case "city_sales_distribution":
          results = (await sql`
            SELECT 
              cust.city,
              COUNT(DISTINCT cust.customer_id)::int AS customer_count,
              COUNT(DISTINCT o.order_id)::int AS order_count,
              COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
            FROM customers cust
            JOIN orders o ON cust.org_id = o.org_id AND cust.customer_id = o.customer_id
            JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE cust.org_id = ${orgId}
            GROUP BY cust.city
            ORDER BY total_revenue DESC;
          `) as Record<string, unknown>[];
          break;

        case "category_product_count":
          results = (await sql`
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
          break;
      }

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
      const { orgId } = getTenantContext();
      const sql = getDb(env.DATABASE_URL);

      let flatResults: Record<string, unknown>[] = [];
      let normalizedResults: Record<string, unknown>[] = [];
      const anomalies: string[] = [];
      let conclusion = "";

      switch (comparison_type) {
        case "product_sales_volume": {
          flatResults = (await sql`
            SELECT product_name, SUM(quantity)::int AS units_sold, SUM(line_total)::numeric(12,2) AS revenue
            FROM staging.flat_sales
            WHERE org_id = ${orgId}
            GROUP BY product_name
            ORDER BY units_sold DESC;
          `) as Record<string, unknown>[];

          normalizedResults = (await sql`
            SELECT p.name AS product_name, SUM(oi.quantity)::int AS units_sold, SUM(oi.line_total)::numeric(12,2) AS revenue
            FROM products p
            JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            WHERE p.org_id = ${orgId}
            GROUP BY p.name
            ORDER BY units_sold DESC;
          `) as Record<string, unknown>[];

          // Check for multi-product bundled names in flat table
          const bundleRows = flatResults.filter((r) =>
            String(r.product_name).includes(",") || String(r.product_name).includes(";") || String(r.product_name).includes("/")
          );
          if (bundleRows.length > 0) {
            anomalies.push(
              `1NF Non-Atomic Violation in Flat Table: Found ${bundleRows.length} composite product bundle(s) (e.g. '${bundleRows[0].product_name}'). In flat data, bundle sales are NOT attributed to individual products, creating inaccurate SKU inventory counts.`
            );
          }
          conclusion =
            "The normalized 3NF design decomposes product bundles into atomic order lines, ensuring accurate inventory tracking and revenue attribution per product SKU.";
          break;
        }

        case "customer_cities": {
          flatResults = (await sql`
            SELECT customer_name, customer_email, COUNT(DISTINCT customer_city)::int AS distinct_cities, ARRAY_AGG(DISTINCT customer_city) AS cities
            FROM staging.flat_sales
            WHERE org_id = ${orgId}
            GROUP BY customer_name, customer_email
            ORDER BY distinct_cities DESC;
          `) as Record<string, unknown>[];

          normalizedResults = (await sql`
            SELECT customer_id, name AS customer_name, email AS customer_email, city
            FROM customers
            WHERE org_id = ${orgId}
            ORDER BY name ASC;
          `) as Record<string, unknown>[];

          const conflicting = flatResults.filter((r) => Number(r.distinct_cities) > 1);
          if (conflicting.length > 0) {
            anomalies.push(
              `Update Anomaly in Flat Table: Customer '${conflicting[0].customer_name}' has ${conflicting[0].distinct_cities} conflicting cities recorded across different orders.`
            );
          } else {
            anomalies.push(
              "Update Anomaly Risk in Flat Table: Customer city is repeated on every order row. Changing a customer's address in one row leaves historical rows contradictory unless every row is updated."
            );
          }
          conclusion =
            "The normalized 3NF customers table stores each customer's city exactly once, guaranteeing consistency and eliminating update anomalies.";
          break;
        }

        case "total_sales_count": {
          flatResults = (await sql`
            SELECT COUNT(DISTINCT order_id)::int AS order_count, COUNT(*)::int AS row_count, COALESCE(SUM(line_total), 0)::numeric(12,2) AS total_revenue
            FROM staging.flat_sales
            WHERE org_id = ${orgId};
          `) as Record<string, unknown>[];

          normalizedResults = (await sql`
            SELECT COUNT(DISTINCT o.order_id)::int AS order_count, COUNT(oi.line_number)::int AS row_count, COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
            FROM orders o
            JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE o.org_id = ${orgId};
          `) as Record<string, unknown>[];

          conclusion =
            "Both tables reflect the same total revenue, but the 3NF schema organizes order items atomically and enforces relational integrity via foreign keys.";
          break;
        }

        case "category_revenue": {
          flatResults = (await sql`
            SELECT product_category, SUM(line_total)::numeric(12,2) AS revenue
            FROM staging.flat_sales
            WHERE org_id = ${orgId}
            GROUP BY product_category
            ORDER BY revenue DESC;
          `) as Record<string, unknown>[];

          normalizedResults = (await sql`
            SELECT c.name AS category_name, COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS revenue
            FROM categories c
            JOIN products p ON c.org_id = p.org_id AND c.category_id = p.category_id
            JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            WHERE c.org_id = ${orgId}
            GROUP BY c.name
            ORDER BY revenue DESC;
          `) as Record<string, unknown>[];

          conclusion =
            "In the flat table, composite categories like 'Hardware, Office Supplies' create spurious ad-hoc categories. 3NF enforces a strict category taxonomy.";
          break;
        }
      }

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
}
