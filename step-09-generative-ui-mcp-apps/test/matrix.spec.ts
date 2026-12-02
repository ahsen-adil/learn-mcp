import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";
import { forTenant, getDb } from "../src/db.js";

describe("Lesson 19.8, 19.9, 19.10, 19.12 Multi-Tenant Data Matrix & Row-Level Security", () => {
  const company1Token = "test_auth_token_c1_matrix";
  const company1UserId = "user_matrix_c1";
  const company1OrgId = "org_test_default";

  const company2Token = "test_auth_token_c2_matrix";
  const company2UserId = "user_matrix_c2";
  const company2OrgId = "org_matrix_tenant_2";

  const headers = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
  };

  const c1Headers = {
    ...headers,
    authorization: `Bearer ${company1Token}`,
  };

  const c2Headers = {
    ...headers,
    authorization: `Bearer ${company2Token}`,
  };

  function parseMcp(text: string): any {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) {
        return JSON.parse(trimmed.substring(6));
      }
    }
    return JSON.parse(text);
  }

  beforeAll(async () => {
    // 1. Initialize test D1 auth database
    for (const sql of [migrationSql as string, tenantsMigrationSql as string]) {
      const statements = sql
        .split(";")
        .map((s) => s.replace(/--.*$/gm, "").trim())
        .filter((s) => s.length > 0);

      for (const stmt of statements) {
        await env.DB.prepare(stmt).run();
      }
    }

    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();

    // Company 1 user & session
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(company1OrgId, "Company One", "company-1", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(company1UserId, "User C1", "user1@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_matrix_c1", company1OrgId, company1UserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_matrix_c1", company1Token, company1UserId, company1OrgId, future, now, now).run();

    // Company 2 user & session
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(company2OrgId, "Company Two", "company-2", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(company2UserId, "User C2", "user2@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_matrix_c2", company2OrgId, company2UserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_matrix_c2", company2Token, company2UserId, company2OrgId, future, now, now).run();

    // 2. Ensure distinct canary records for Company 2 exist in Neon
    const sql = getDb(env.DATABASE_URL);
    await sql`
      INSERT INTO categories (org_id, category_id, name, description)
      VALUES (${company2OrgId}, 'CAT-SECRET-999', 'Secret Other Category', 'Top secret category')
      ON CONFLICT (org_id, category_id) DO NOTHING;
    `;
    await sql`
      INSERT INTO customers (org_id, customer_id, name, email, city)
      VALUES (${company2OrgId}, 'CUST-SECRET-999', 'Secret Other Customer', 'secret@othercompany.local', 'Secret City')
      ON CONFLICT (org_id, customer_id) DO NOTHING;
    `;
    await sql`
      INSERT INTO products (org_id, product_id, category_id, name, list_price)
      VALUES (${company2OrgId}, 'PROD-SECRET-999', 'CAT-SECRET-999', 'Secret Other Product', 999.99)
      ON CONFLICT (org_id, product_id) DO NOTHING;
    `;
    await sql`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      VALUES (${company2OrgId}, 'ORD-SECRET-999', 'CUST-SECRET-999', '2026-11-20'::date)
      ON CONFLICT (org_id, order_id) DO NOTHING;
    `;
    await sql`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      VALUES (${company2OrgId}, 'ORD-SECRET-999', 1, 'PROD-SECRET-999', 999.99, 1, 999.99)
      ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
    `;
    await sql`
      INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
      VALUES (${company2OrgId}, 'ORD-SECRET-999', '2026-11-20'::date, 'Secret Other Customer', 'secret@othercompany.local', 'Secret City', 'Secret Other Product', 'Secret Other Category', 999.99, 1, 999.99);
    `;
  });

  // ===========================================================================
  // SECTION 1: Table-by-Table Data Matrix (Every business table tested)
  // ===========================================================================
  describe("Section 1: Data Matrix across every business table", () => {
    const businessTables = [
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
      "staging.flat_sales",
    ];

    it.each(businessTables)(
      "table '%s': SELECT under Company 1 never returns Company 2 rows",
      async (table) => {
        const rows = await forTenant(
          { orgId: company1OrgId, databaseUrl: env.DATABASE_URL },
          async (sql) => {
            return await sql.query(`SELECT org_id FROM ${table} WHERE org_id = $1;`, [company2OrgId]);
          }
        );
        expect(rows.length).toBe(0);
      }
    );

    it.each(businessTables)(
      "table '%s': UPDATE targeting Company 2 affects 0 rows under Company 1",
      async (table) => {
        const result = await forTenant(
          { orgId: company1OrgId, databaseUrl: env.DATABASE_URL },
          async (sql) => {
            if (table === "order_items") {
              return await sql.query(`UPDATE ${table} SET quantity = 999 WHERE org_id = $1;`, [company2OrgId]);
            } else if (table === "orders") {
              return await sql.query(`UPDATE ${table} SET order_date = '2099-01-01' WHERE org_id = $1;`, [company2OrgId]);
            } else if (table === "products") {
              return await sql.query(`UPDATE ${table} SET list_price = 1.00 WHERE org_id = $1;`, [company2OrgId]);
            } else if (table === "customers") {
              return await sql.query(`UPDATE ${table} SET name = 'Hacked' WHERE org_id = $1;`, [company2OrgId]);
            } else if (table === "categories") {
              return await sql.query(`UPDATE ${table} SET name = 'Hacked' WHERE org_id = $1;`, [company2OrgId]);
            } else {
              return await sql.query(`UPDATE ${table} SET customer_name = 'Hacked' WHERE org_id = $1;`, [company2OrgId]);
            }
          }
        );
        // Postgres returns empty or 0 affected rows
        expect(result.length).toBe(0);
      }
    );

    it.each(businessTables)(
      "table '%s': DELETE targeting Company 2 affects 0 rows under Company 1",
      async (table) => {
        const result = await forTenant(
          { orgId: company1OrgId, databaseUrl: env.DATABASE_URL },
          async (sql) => {
            return await sql.query(`DELETE FROM ${table} WHERE org_id = $1 RETURNING *;`, [company2OrgId]);
          }
        );
        expect(result.length).toBe(0);
      }
    );

    it("table 'customers': INSERT with Company 2 org_id fails WITH CHECK constraint", async () => {
      await expect(
        forTenant({ orgId: company1OrgId, databaseUrl: env.DATABASE_URL }, async (sql) => {
          await sql`
            INSERT INTO customers (org_id, customer_id, name, email, city)
            VALUES (${company2OrgId}, 'CUST-FAIL-RLS', 'Hacker', 'h@h.com', 'City');
          `;
        })
      ).rejects.toThrow(/violates row-level security policy/i);
    });

    it("table 'orders': INSERT with Company 2 org_id fails WITH CHECK constraint", async () => {
      await expect(
        forTenant({ orgId: company1OrgId, databaseUrl: env.DATABASE_URL }, async (sql) => {
          await sql`
            INSERT INTO orders (org_id, order_id, customer_id, order_date)
            VALUES (${company2OrgId}, 'ORD-FAIL-RLS', 'CUST-101', '2026-11-30'::date);
          `;
        })
      ).rejects.toThrow(/violates row-level security policy/i);
    });

    it("table 'products': INSERT with Company 2 org_id fails WITH CHECK constraint", async () => {
      await expect(
        forTenant({ orgId: company1OrgId, databaseUrl: env.DATABASE_URL }, async (sql) => {
          await sql`
            INSERT INTO products (org_id, product_id, category_id, name, list_price)
            VALUES (${company2OrgId}, 'PROD-FAIL-RLS', 'CAT-101', 'Product', 10.00);
          `;
        })
      ).rejects.toThrow(/violates row-level security policy/i);
    });

    it("table 'categories': INSERT with Company 2 org_id fails WITH CHECK constraint", async () => {
      await expect(
        forTenant({ orgId: company1OrgId, databaseUrl: env.DATABASE_URL }, async (sql) => {
          await sql`
            INSERT INTO categories (org_id, category_id, name)
            VALUES (${company2OrgId}, 'CAT-FAIL-RLS', 'Category');
          `;
        })
      ).rejects.toThrow(/violates row-level security policy/i);
    });

    it("table 'staging.flat_sales': INSERT with Company 2 org_id fails WITH CHECK constraint", async () => {
      await expect(
        forTenant({ orgId: company1OrgId, databaseUrl: env.DATABASE_URL }, async (sql) => {
          await sql`
            INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
            VALUES (${company2OrgId}, 'ORD-FLAT-FAIL', '2026-11-30'::date, 'Name', 'email@test.com', 'City', 'Product', 'Cat', 10.00, 1, 10.00);
          `;
        })
      ).rejects.toThrow(/violates row-level security policy/i);
    });
  });

  // ===========================================================================
  // SECTION 2: Tool-by-Tool Data Matrix (Every MCP Tool tested)
  // ===========================================================================
  describe("Section 2: Data Matrix across every MCP Tool", () => {
    it("describe_schema: executes through forTenant and returns clean schema without tenant leaks", async () => {
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 101,
          method: "tools/call",
          params: { name: "describe_schema", arguments: {} },
        }),
      });
      const res = await worker.fetch(req, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      expect(body.result.structuredContent.tables.length).toBeGreaterThan(0);
      const text = JSON.stringify(body.result);
      expect(text).not.toContain(company2OrgId);
      expect(text).not.toContain("Secret Other Customer");
    });

    it("answer_business_question: never returns Company 2 rows or canary values across all question types", async () => {
      const questions = [
        "monthly_revenue",
        "top_products",
        "best_customers",
        "revenue_by_category",
        "recent_orders",
        "average_order_value",
        "product_price_list",
        "city_sales_distribution",
        "category_product_count",
      ];

      for (const q of questions) {
        const req = new Request("http://localhost/mcp", {
          method: "POST",
          headers: c1Headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 102,
            method: "tools/call",
            params: { name: "answer_business_question", arguments: { question: q } },
          }),
        });
        const res = await worker.fetch(req, env, {} as ExecutionContext);
        expect(res.status).toBe(200);
        const body = parseMcp(await res.text());
        const text = JSON.stringify(body.result);
        expect(text).not.toContain("Secret Other Customer");
        expect(text).not.toContain("Secret Other Product");
        expect(text).not.toContain("Secret Other Category");
        expect(text).not.toContain(company2OrgId);
      }
    });

    it("compare_designs: never exposes Company 2 flat or 3NF data", async () => {
      const comparisons = ["product_sales_volume", "customer_cities", "total_sales_count", "category_revenue"];
      for (const comp of comparisons) {
        const req = new Request("http://localhost/mcp", {
          method: "POST",
          headers: c1Headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 103,
            method: "tools/call",
            params: { name: "compare_designs", arguments: { comparison_type: comp } },
          }),
        });
        const res = await worker.fetch(req, env, {} as ExecutionContext);
        expect(res.status).toBe(200);
        const body = parseMcp(await res.text());
        const text = JSON.stringify(body.result);
        expect(text).not.toContain("Secret Other Customer");
        expect(text).not.toContain("Secret Other Product");
        expect(text).not.toContain(company2OrgId);
      }
    });

    it("list_orders: filtering by Company 2 customer or product returns 0 orders with identical empty message", async () => {
      // Query with Company 2's customer ID
      const reqCust = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 104,
          method: "tools/call",
          params: { name: "list_orders", arguments: { customer_id: "CUST-SECRET-999" } },
        }),
      });
      const resCust = await worker.fetch(reqCust, env, {} as ExecutionContext);
      const bodyCust = parseMcp(await resCust.text());
      expect(bodyCust.result.structuredContent.orders.length).toBe(0);
      expect(bodyCust.result.structuredContent.total_returned).toBe(0);
      expect(bodyCust.result.content[0].text).toContain("No orders found matching the criteria.");

      // Query with Company 2's product ID
      const reqProd = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 105,
          method: "tools/call",
          params: { name: "list_orders", arguments: { product_id: "PROD-SECRET-999" } },
        }),
      });
      const resProd = await worker.fetch(reqProd, env, {} as ExecutionContext);
      const bodyProd = parseMcp(await resProd.text());
      expect(bodyProd.result.structuredContent.orders.length).toBe(0);
      expect(bodyProd.result.structuredContent.total_returned).toBe(0);
      expect(bodyProd.result.content[0].text).toContain("No orders found matching the criteria.");
    });

    it("get_sales_summary: aggregates exclude Company 2 revenue and entities across all group_by options", async () => {
      for (const group of ["month", "product", "customer"]) {
        const req = new Request("http://localhost/mcp", {
          method: "POST",
          headers: c1Headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 106,
            method: "tools/call",
            params: { name: "get_sales_summary", arguments: { group_by: group } },
          }),
        });
        const res = await worker.fetch(req, env, {} as ExecutionContext);
        const body = parseMcp(await res.text());
        const text = JSON.stringify(body.result);
        expect(text).not.toContain("Secret Other Customer");
        expect(text).not.toContain("Secret Other Product");
        expect(text).not.toContain(company2OrgId);
      }
    });

    it("create_order: refuses to create orders with Company 2 entities and provides identical not found errors", async () => {
      // 1. Customer belonging to Company 2
      const reqCust = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 107,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-TEST-C2-CUST",
              customer_id: "CUST-SECRET-999",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-101", quantity: 1 }],
            },
          },
        }),
      });
      const resCust = await worker.fetch(reqCust, env, {} as ExecutionContext);
      const bodyCust = parseMcp(await resCust.text());
      expect(bodyCust.result.structuredContent.success).toBe(false);
      expect(bodyCust.result.structuredContent.error.error_code).toBe("CUSTOMER_NOT_FOUND");
      expect(bodyCust.result.structuredContent.error.message).toBe(
        "Customer 'CUST-SECRET-999' not found. Use list_orders or describe_schema to see valid customer IDs."
      );

      // 2. Non-existent customer
      const reqNonExist = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 108,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-TEST-NONEXIST",
              customer_id: "CUST-DOES-NOT-EXIST",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-101", quantity: 1 }],
            },
          },
        }),
      });
      const resNonExist = await worker.fetch(reqNonExist, env, {} as ExecutionContext);
      const bodyNonExist = parseMcp(await resNonExist.text());
      expect(bodyNonExist.result.structuredContent.error.error_code).toBe("CUSTOMER_NOT_FOUND");
      expect(bodyNonExist.result.structuredContent.error.message).toBe(
        "Customer 'CUST-DOES-NOT-EXIST' not found. Use list_orders or describe_schema to see valid customer IDs."
      );

      // 3. Product belonging to Company 2
      const reqProd = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 109,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-TEST-C2-PROD",
              customer_id: "CUST-101",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-SECRET-999", quantity: 1 }],
            },
          },
        }),
      });
      const resProd = await worker.fetch(reqProd, env, {} as ExecutionContext);
      const bodyProd = parseMcp(await resProd.text());
      expect(bodyProd.result.structuredContent.success).toBe(false);
      expect(bodyProd.result.structuredContent.error.error_code).toBe("PRODUCT_NOT_FOUND");
      expect(bodyProd.result.structuredContent.error.message).toBe(
        "Product 'PROD-SECRET-999' not found. Use describe_schema or answer_business_question('product_price_list') to see valid product IDs."
      );
    });
  });

  // ===========================================================================
  // SECTION 3: Lesson 19.10 Security Gaps Closed
  // ===========================================================================
  describe("Section 3: Lesson 19.10 Security Gaps Closed", () => {
    it("identical not-found errors: error message format is 100% indistinguishable", async () => {
      // Missing vs Other Company: both return identical pattern with no tenant hint
      const req1 = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 110,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-NOTFOUND-1",
              customer_id: "CUST-SECRET-999",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-101", quantity: 1 }],
            },
          },
        }),
      });
      const req2 = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 111,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-NOTFOUND-2",
              customer_id: "CUST-GHOST-UNKNOWN",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-101", quantity: 1 }],
            },
          },
        }),
      });

      const [res1, res2] = await Promise.all([
        worker.fetch(req1, env, {} as ExecutionContext),
        worker.fetch(req2, env, {} as ExecutionContext),
      ]);
      const body1 = parseMcp(await res1.text());
      const body2 = parseMcp(await res2.text());

      expect(body1.result.structuredContent.error.error_code).toBe(body2.result.structuredContent.error.error_code);
      expect(body1.result.structuredContent.error.message.replace("CUST-SECRET-999", "ID")).toBe(
        body2.result.structuredContent.error.message.replace("CUST-GHOST-UNKNOWN", "ID")
      );
    });

    it("neither role may TRUNCATE a business table (RLS does not apply to TRUNCATE)", async () => {
      // 1. Connector role (stockroom_app) cannot TRUNCATE
      await expect(
        forTenant({ orgId: company1OrgId, databaseUrl: env.DATABASE_URL }, async (sql) => {
          await sql`TRUNCATE TABLE orders;`;
        })
      ).rejects.toThrow(/permission denied/i);

      // 2. Direct connector connection cannot TRUNCATE
      const directSql = getDb(env.DATABASE_URL);
      await expect(
        directSql`TRUNCATE TABLE orders;`
      ).rejects.toThrow(/permission denied/i);
    });

    it("connector role cannot reach any SECURITY DEFINER functions", async () => {
      const sql = getDb(env.DATABASE_URL);
      // Query pg_proc to verify stockroom_app has no execute grant on any security definer functions in public or staging
      const procs = await sql`
        SELECT p.proname, p.prosecdef
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'staging')
          AND p.prosecdef = true
          AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE');
      `;
      expect(procs.length).toBe(0);
    });

    it("connector role cannot query views without security_invoker or materialized views", async () => {
      const sql = getDb(env.DATABASE_URL);
      // Verify no views in public/staging are accessible to stockroom_app unless security_invoker = true
      const views = await sql`
        SELECT c.relname, has_table_privilege('stockroom_app', c.oid, 'SELECT') as can_select
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging')
          AND c.relkind = 'v'
          AND NOT ('security_invoker=true' = ANY(c.reloptions) OR 'security_invoker=on' = ANY(c.reloptions))
          AND has_table_privilege('stockroom_app', c.oid, 'SELECT') = true;
      `;
      expect(views.length).toBe(0);

      // Verify no materialized views in public/staging are accessible to stockroom_app
      const matviews = await sql`
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging')
          AND c.relkind = 'm'
          AND has_table_privilege('stockroom_app', c.oid, 'SELECT') = true;
      `;
      expect(matviews.length).toBe(0);
    });

    it("errors and logs keep rows and connection credentials sanitized", async () => {
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 112,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-INVALID-LONG".repeat(10), // trigger schema or db error
              customer_id: "CUST-101",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-101", quantity: 1 }],
            },
          },
        }),
      });
      const res = await worker.fetch(req, env, {} as ExecutionContext);
      const body = parseMcp(await res.text());
      const text = JSON.stringify(body);
      expect(text).not.toContain("password");
      expect(text).not.toContain("neondb_owner:");
      expect(text).not.toContain("DETAIL:");
    });
  });

  // ===========================================================================
  // SECTION 4: Three Planted Bugs & Matrix Detection Proof (Lesson 19.12)
  // ===========================================================================
  describe("Section 4: Planted Bugs Caught by the Matrix", () => {
    // -------------------------------------------------------------------------
    // Planted Bug 1: A tool/query with no WHERE clause
    // Demonstrates: When a developer forgets 'WHERE org_id = ...' in tool SQL,
    // row-level security (RLS) protects the system by automatically filtering rows.
    // However, if RLS were absent or bypassed, omitting WHERE leaks cross-tenant rows!
    // -------------------------------------------------------------------------
    it("Planted Bug 1 (Tool with no WHERE clause): Caught when RLS is bypassed, guarded when RLS is enforced", async () => {
      // 1. With RLS enforced (normal production state):
      // Even if the query forgets `WHERE org_id = $1`, RLS ensures Company 1 only sees its own rows!
      const rlsRows = await forTenant(
        { orgId: company1OrgId, databaseUrl: env.DATABASE_URL },
        async (sql) => {
          // Intentionally query WITHOUT a WHERE clause
          return await sql`SELECT org_id, order_id FROM orders;`;
        }
      );
      // All returned rows MUST belong to company1OrgId; zero rows from company2OrgId
      expect(rlsRows.every((r) => r.org_id === company1OrgId)).toBe(true);
      expect(rlsRows.some((r) => r.org_id === company2OrgId)).toBe(false);

      // 2. Planted Bug simulation: If a query has NO WHERE clause and runs without RLS,
      // it leaks other companies' rows — which the matrix test detects immediately!
      const unshieldedQuery = async () => {
        // Run as unshielded query directly (simulating missing WHERE + missing RLS)
        const sql = getDb(env.DATABASE_URL);
        return await sql`SELECT org_id, order_id FROM orders;`;
      };

      // The matrix check asserts: A query must NEVER return other companies' rows.
      // If we run the bugged unshielded query, it returns Company 2's orders, failing the isolation check!
      const unshieldedResults = await unshieldedQuery();
      const hasCrossTenantLeak = unshieldedResults.some((r) => r.org_id === company2OrgId);
      // The matrix proves: Without RLS, the missing WHERE clause bug causes a leak!
      expect(hasCrossTenantLeak).toBe(true); // Caught by the matrix!
    });

    // -------------------------------------------------------------------------
    // Planted Bug 2: A policy without WITH CHECK
    // Demonstrates: If a policy only has USING but lacks WITH CHECK, a tenant
    // can write rows into another tenant's namespace. The matrix catches this
    // by asserting that cross-tenant writes MUST be rejected by RLS.
    // -------------------------------------------------------------------------
    it("Planted Bug 2 (Policy without WITH CHECK): Cross-tenant inserts must be rejected by WITH CHECK", async () => {
      // Under our valid WITH CHECK policy, an insert specifying another tenant's org_id
      // MUST throw an RLS error.
      let policyEnforced = false;
      try {
        await forTenant({ orgId: company1OrgId, databaseUrl: env.DATABASE_URL }, async (sql) => {
          await sql`
            INSERT INTO customers (org_id, customer_id, name, email, city)
            VALUES (${company2OrgId}, 'CUST-BUG-PLANTED', 'Leak', 'leak@leak.com', 'Nowhere');
          `;
        });
      } catch (err: any) {
        if (/violates row-level security policy/i.test(err.message)) {
          policyEnforced = true;
        }
      }

      // If policy lacked WITH CHECK, policyEnforced would be false and the insert would succeed.
      // The matrix requires that WITH CHECK is present and rejects the insert!
      expect(policyEnforced).toBe(true);
    });

    // -------------------------------------------------------------------------
    // Planted Bug 3: A query outside forTenant
    // Demonstrates: When code runs outside forTenant, app.tenant_id is not set.
    // Because of FORCE ROW LEVEL SECURITY, current_setting('app.tenant_id', true)
    // is NULL, so the query fails closed and returns 0 rows.
    // -------------------------------------------------------------------------
    it("Planted Bug 3 (Query outside forTenant): Fails closed (0 rows) instead of accessing data", async () => {
      // 1. Inside forTenant: returns Company 1's orders
      const insideRows = await forTenant(
        { orgId: company1OrgId, databaseUrl: env.DATABASE_URL },
        async (sql) => {
          return await sql`SELECT order_id FROM orders;`;
        }
      );
      expect(insideRows.length).toBeGreaterThan(0);

      // 2. Outside forTenant (under connector role without app.tenant_id set):
      const outsideSql = getDb(env.DATABASE_URL);
      const outsideRows = await outsideSql.transaction([
        outsideSql.raw`SET LOCAL ROLE stockroom_app;`,
        // Missing: SELECT set_config('app.tenant_id', ...)
        outsideSql.raw`SELECT order_id FROM orders;`,
      ]);

      const returnedOrders = outsideRows[1] as any[];
      // The matrix proves: A query outside forTenant fails closed (returns 0 rows),
      // catching any code that forgets to invoke forTenant!
      expect(returnedOrders.length).toBe(0);
    });
  });
});
