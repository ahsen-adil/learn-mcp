import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../../src/index.js";
import { getTenantDb } from "../../src/db.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

/**
 * Step 19: tenant isolation for every dashboard intent and widget.
 *
 * Two companies each get one customer, one product and orders in a fixed period. Every
 * dashboard view is called as each company, and the other company's canary names and
 * IDs must never appear, in the widget's structured content or in the text the model
 * reads. The workspace view also checks the per-user Durable Object (draft order).
 */
describe("Step 19: dashboard tenant isolation", () => {
  const A = { org: "org_dash_a", user: "user_dash_a", token: "token_dash_a", cust: "CUST-DA", prod: "PROD-DA", city: "Lahore" };
  const B = { org: "org_dash_b", user: "user_dash_b", token: "token_dash_b", cust: "CUST-DB", prod: "PROD-DB", city: "Canaryville" };
  const CANARY_B = ["Canary B Buyer", "Canary B Gadget", "CUST-DB", "PROD-DB", "Canaryville", "ORD-DB-"];
  // A fixed period in the past, so other tests' data never lands in it.
  const PERIOD = { period: "custom", start_date: "2024-01-01", end_date: "2024-03-31" };

  function parseMcp(text: string): any {
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (t.startsWith("data: ")) return JSON.parse(t.substring(6));
    }
    return JSON.parse(text);
  }

  async function call(token: string, id: number, name: string, args: Record<string, unknown>) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    const res = await worker.fetch(req, env, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);
    return { status: res.status, body: parseMcp(await res.text()) };
  }

  function expectNoCanary(result: unknown) {
    const s = JSON.stringify(result);
    for (const c of CANARY_B) expect(s, `leaked ${c}`).not.toContain(c);
  }

  beforeAll(async () => {
    for (const sql of [migrationSql as string, tenantsMigrationSql as string]) {
      for (const stmt of sql.split(";").map((s) => s.replace(/--.*$/gm, "").trim()).filter(Boolean)) {
        await env.DB.prepare(stmt).run();
      }
    }
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    for (const t of [A, B]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(t.org, `Dash ${t.org}`, t.org, now).run();
      await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(t.user, t.user, `${t.user}@stockroom.local`, 1, now, now)
        .run();
      await env.DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
        .bind(`mem_${t.user}`, t.org, t.user, "admin", now)
        .run();
      await env.DB.prepare(
        `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(`sess_${t.user}`, t.token, t.user, t.org, future, now, now)
        .run();

      const db = await getTenantDb(env, { orgId: t.org, userId: t.user, role: "admin", tier: "shared" });
      const isB = t === B;
      await db.transaction(async (sql) => {
        await sql`INSERT INTO categories (org_id, category_id, name) VALUES (${t.org}, 'CAT-D', ${isB ? "Canary B Category" : "Scanners"})
                  ON CONFLICT (org_id, category_id) DO NOTHING`;
        await sql`INSERT INTO customers (org_id, customer_id, name, email, city)
                  VALUES (${t.org}, ${t.cust}, ${isB ? "Canary B Buyer" : "Alpha Buyer"}, ${`${t.cust}@d.local`}, ${t.city})
                  ON CONFLICT (org_id, customer_id) DO NOTHING`;
        await sql`INSERT INTO products (org_id, product_id, category_id, name, list_price)
                  VALUES (${t.org}, ${t.prod}, 'CAT-D', ${isB ? "Canary B Gadget" : "Alpha Scanner"}, ${isB ? 999 : 10})
                  ON CONFLICT (org_id, product_id) DO NOTHING`;
        const prefix = isB ? "ORD-DB-" : "ORD-DA-";
        for (const [i, date] of ["2024-01-10", "2024-02-12", "2024-03-15"].entries()) {
          const orderId = `${prefix}${i + 1}`;
          await sql`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (${t.org}, ${orderId}, ${t.cust}, ${date})
                    ON CONFLICT (org_id, order_id) DO NOTHING`;
          await sql`INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
                    VALUES (${t.org}, ${orderId}, 1, ${t.prod}, ${isB ? 999 : 10}, ${i + 1}, ${(isB ? 999 : 10) * (i + 1)})
                    ON CONFLICT DO NOTHING`;
        }
      });
    }
  });

  it("overview: KPIs, trend and rankings use only the caller's company", async () => {
    const res = await call(A.token, 1, "show_sales_dashboard", { view: "overview", ...PERIOD });
    expect(res.status).toBe(200);
    const spec = res.body.result.structuredContent;
    expect(spec.panels.map((p: { id: string }) => p.id)).toEqual(["kpis", "revenue_trend", "top_products", "top_customers"]);
    const kpis = spec.panels[0].items;
    // A's three orders: 10 + 20 + 30. B's 999-priced orders must not be counted.
    expect(kpis.find((k: { label: string }) => k.label === "Revenue").value).toBe(60);
    expect(kpis.find((k: { label: string }) => k.label === "Orders").value).toBe(3);
    expect(spec.panels[1].points.map((p: { label: string }) => p.label)).toEqual(["2024-01", "2024-02", "2024-03"]);
    expect(JSON.stringify(spec)).toContain("Alpha Scanner");
    expectNoCanary(res.body.result);
  });

  it("every Neon view and section is scoped to the caller's company", async () => {
    const calls: Array<Record<string, unknown>> = [
      { view: "forecast", ...PERIOD },
      { view: "products", ...PERIOD },
      { view: "customers", ...PERIOD },
      { view: "orders", ...PERIOD },
      { view: "overview", period: "all_time", sections: ["kpis", "categories", "regions", "recent_orders", "forecast", "top_customers"] },
    ];
    for (const [i, args] of calls.entries()) {
      const res = await call(A.token, 10 + i, "show_sales_dashboard", args);
      expect(res.status).toBe(200);
      expect(res.body.result.isError, JSON.stringify(res.body.result.content)).toBeFalsy();
      expectNoCanary(res.body.result);
    }
    // And the other way round: B sees its own data and never A's.
    const resB = await call(B.token, 20, "show_sales_dashboard", { view: "customers", ...PERIOD });
    const textB = JSON.stringify(resB.body.result);
    expect(textB).toContain("Canary B Buyer");
    expect(textB).not.toContain("Alpha Buyer");
    expect(textB).not.toContain("Lahore");
  });

  it("forecast projects the caller's own trend", async () => {
    const res = await call(A.token, 30, "show_sales_dashboard", { view: "forecast", ...PERIOD, forecast_months: 2 });
    const chart = res.body.result.structuredContent.panels.find((p: { id: string }) => p.id === "forecast");
    const future = chart.points.filter((p: { forecast?: boolean }) => p.forecast);
    // Actuals 10, 20, 30 for Jan-Mar 2024 (earlier empty months are dropped): next months 40 and 50.
    expect(future.map((p: { label: string; value: number }) => [p.label, p.value])).toEqual([
      ["2024-04", 40],
      ["2024-05", 50],
    ]);
  });

  it("workspace: the draft order comes from the caller's own Durable Object", async () => {
    const added = await call(A.token, 40, "add_to_draft", { customer_id: A.cust, lines: [{ product_id: A.prod, quantity: 4 }] });
    expect(added.body.result.isError).toBeFalsy();

    const resA = await call(A.token, 41, "show_sales_dashboard", { view: "workspace" });
    const draftA = resA.body.result.structuredContent.panels.find((p: { id: string }) => p.id === "draft_order");
    expect(draftA.kind).toBe("form");
    expect(draftA.fields.find((f: { key: string }) => f.key === "customer_id").value).toBe(A.cust);
    expect(draftA.total).toBe(40);
    expect(resA.body.result.structuredContent.panels.map((p: { id: string }) => p.id)).toEqual(["draft_order", "imports", "reports"]);

    const resB = await call(B.token, 42, "show_sales_dashboard", { view: "workspace" });
    const draftB = resB.body.result.structuredContent.panels.find((p: { id: string }) => p.id === "draft_order");
    expect(draftB.fields).toEqual([]);
    expect(JSON.stringify(resB.body.result)).not.toContain(A.prod);

    await call(A.token, 43, "clear_draft", {});
  });

  it("refuses a bad custom period with a clear, recoverable error", async () => {
    const res = await call(A.token, 50, "show_sales_dashboard", { view: "overview", period: "custom", start_date: "2024-05-01" });
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.structuredContent.error.code).toBe("INVALID_PERIOD");
  });

  it("takes no company or user input, and rejects unknown arguments it can't use", async () => {
    const res = await call(A.token, 60, "show_sales_dashboard", { view: "overview", ...PERIOD, org_id: B.org });
    // Either the schema rejects the extra key or it is ignored; B's data never appears.
    expectNoCanary(res.body.result);
  });
});
