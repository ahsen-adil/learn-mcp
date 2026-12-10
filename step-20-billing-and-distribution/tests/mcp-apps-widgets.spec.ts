import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { getTenantDb } from "../src/db.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";

describe("Step 09: MCP Apps Widgets, ui:// Resources, and Tenant Isolation", () => {
  const companyA = "org_ui_company_a";
  const companyB = "org_ui_company_b";
  const userAId = "user_ui_a";
  const userBId = "user_ui_b";
  const tokenA = "token_ui_company_a";
  const tokenB = "token_ui_company_b";

  const mcpHeaders = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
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

  async function callMcp(
    token: string,
    id: number,
    method: string,
    params: Record<string, unknown> = {}
  ) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    const text = await res.text();
    return { status: res.status, body: parseMcp(text) };
  }

  beforeAll(async () => {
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

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    )
      .bind(companyA, "UI Test Company A", "ui-test-a", now)
      .run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    )
      .bind(companyB, "UI Test Company B", "ui-test-b", now)
      .run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(userAId, "User UI A", "uia@stockroom.local", 1, now, now)
      .run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(userBId, "User UI B", "uib@stockroom.local", 1, now, now)
      .run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    )
      .bind("mem_ui_a", companyA, userAId, "admin", now)
      .run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    )
      .bind("mem_ui_b", companyB, userBId, "admin", now)
      .run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind("sess_ui_a", tokenA, userAId, companyA, future, now, now)
      .run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind("sess_ui_b", tokenB, userBId, companyB, future, now, now)
      .run();

    // Seed isolated customer + product rows in Neon for Company A and Company B
    const dbA = await getTenantDb(env, {
      orgId: companyA,
      userId: userAId,
      role: "admin",
      tier: "shared",
      databaseBindingName: "HYPERDRIVE",
    });
    await dbA.transaction(async (sql) => {
      await sql`
        INSERT INTO categories (org_id, category_id, name, description)
        VALUES (${companyA}, 'CAT-UI-A', 'UI A Category', 'UI test category A')
        ON CONFLICT (org_id, category_id) DO NOTHING;
      `;
      await sql`
        INSERT INTO customers (org_id, customer_id, name, email, city)
        VALUES (${companyA}, 'CUST-UI-A', 'Alpha Widget Customer', 'alpha@ui-a.local', 'Austin')
        ON CONFLICT (org_id, customer_id) DO NOTHING;
      `;
      await sql`
        INSERT INTO products (org_id, product_id, category_id, name, list_price)
        VALUES (${companyA}, 'PROD-UI-A', 'CAT-UI-A', 'Alpha Scanner', 49.50)
        ON CONFLICT (org_id, product_id) DO NOTHING;
      `;
    });

    const dbB = await getTenantDb(env, {
      orgId: companyB,
      userId: userBId,
      role: "admin",
      tier: "shared",
      databaseBindingName: "HYPERDRIVE",
    });
    await dbB.transaction(async (sql) => {
      await sql`
        INSERT INTO categories (org_id, category_id, name, description)
        VALUES (${companyB}, 'CAT-UI-B', 'UI B Category', 'UI test category B')
        ON CONFLICT (org_id, category_id) DO NOTHING;
      `;
      await sql`
        INSERT INTO customers (org_id, customer_id, name, email, city)
        VALUES (${companyB}, 'CUST-UI-B', 'Secret Canary B Customer', 'canary@ui-b.local', 'Seattle')
        ON CONFLICT (org_id, customer_id) DO NOTHING;
      `;
      await sql`
        INSERT INTO products (org_id, product_id, category_id, name, list_price)
        VALUES (${companyB}, 'PROD-UI-B', 'CAT-UI-B', 'Secret Canary B Product', 99.00)
        ON CONFLICT (org_id, product_id) DO NOTHING;
      `;
    });
  });

  it("links list_orders, get_sales_summary, and open_order_form to their ui:// resources", async () => {
    const res = await callMcp(tokenA, 1, "tools/list");
    expect(res.status).toBe(200);
    const tools = res.body.result.tools as Array<{
      name: string;
      _meta?: { ui?: { resourceUri?: string } };
    }>;

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("list_orders")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/orders-table.html"
    );
    expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/sales-chart.html"
    );
    expect(byName.get("open_order_form")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/order-form.html"
    );
    // Step 19: the intent-driven dashboard.
    expect(byName.get("show_sales_dashboard")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/dashboard.html"
    );
  });

  it("serves self-contained MCP App HTML bundles for all three ui:// resources", async () => {
    const listRes = await callMcp(tokenA, 2, "resources/list");
    expect(listRes.status).toBe(200);
    const uris = (listRes.body.result.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(uris).toContain("ui://stockroom/orders-table.html");
    expect(uris).toContain("ui://stockroom/sales-chart.html");
    expect(uris).toContain("ui://stockroom/order-form.html");
    expect(uris).toContain("ui://stockroom/dashboard.html");

    for (const [idx, uri] of [
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/dashboard.html",
    ].entries()) {
      const readRes = await callMcp(tokenA, 10 + idx, "resources/read", { uri });
      expect(readRes.status).toBe(200);
      const item = readRes.body.result.contents[0];
      expect(item.mimeType).toBe("text/html;profile=mcp-app");
      expect(item.text).toContain("<!doctype html>");
      expect(item.text).toContain('<meta name="color-scheme" content="light dark"');
      expect(item.text).toContain('<script type="module">');
      expect(item.text).not.toContain("https://esm.sh");
      expect(item.text).not.toContain("https://cdn.");
    }
  });

  it("enforces tenant isolation in open_order_form and widget-invoked create_order", async () => {
    const formA = await callMcp(tokenA, 20, "tools/call", {
      name: "open_order_form",
      arguments: {},
    });
    expect(formA.status).toBe(200);
    const structuredA = formA.body.result.structuredContent;
    expect(structuredA.customers.some((c: { customer_id: string }) => c.customer_id === "CUST-UI-A")).toBe(true);
    expect(structuredA.customers.some((c: { customer_id: string }) => c.customer_id === "CUST-UI-B")).toBe(false);
    expect(structuredA.products.some((p: { product_id: string }) => p.product_id === "PROD-UI-A")).toBe(true);
    expect(structuredA.products.some((p: { product_id: string }) => p.product_id === "PROD-UI-B")).toBe(false);

    // Company A cannot create an order referencing Company B's customer or product
    const crossOrder = await callMcp(tokenA, 21, "tools/call", {
      name: "create_order",
      arguments: {
        order_id: "ORD-UI-CROSS-1",
        customer_id: "CUST-UI-B",
        order_date: "2026-12-03",
        lines: [{ product_id: "PROD-UI-B", quantity: 1 }],
      },
    });
    expect(crossOrder.status).toBe(200);
    expect(crossOrder.body.result.structuredContent.success).toBe(false);
    expect(crossOrder.body.result.structuredContent.error.error_code).toBe("CUSTOMER_NOT_FOUND");
  });
});
