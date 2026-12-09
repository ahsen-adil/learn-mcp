import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { getDb, getTenantDb, resolveTenantDatabaseTarget } from "../src/db.js";
import { resolveTenantRecord } from "../src/tenant.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";
// @ts-expect-error raw source import for static isolation assertion
import toolsSource from "../src/tools.ts?raw";
// @ts-expect-error raw source import for static isolation assertion
import resourcesSource from "../src/resources.ts?raw";

describe("Step 07 Prompt 4: tenants table, tenant router, and dedicated enterprise DB", () => {
  const sharedOrgId = "org_router_shared_test";
  const enterpriseOrgId = "org_router_enterprise_test";
  const brokenEntOrgId = "org_router_broken_ent";

  const sharedUserId = "user_router_shared";
  const enterpriseUserId = "user_router_enterprise";

  const sharedToken = "token_router_shared_12345";
  const enterpriseToken = "token_router_enterprise_12345";

  const createdOrderIdShared = "ORD-ROUTER-SH-1";
  const createdOrderIdEnt = "ORD-ROUTER-ENT-1";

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

    // 1. Seed organizations in D1
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(sharedOrgId, "Shared Distributor Co", "shared-dist-co", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(enterpriseOrgId, "Enterprise Retail Co", "enterprise-retail-co", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(brokenEntOrgId, "Broken Enterprise Co", "broken-ent-co", now).run();

    // 2. Register tenant routing entries in D1 `tenants` table
    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(sharedOrgId).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`
    ).bind(enterpriseOrgId).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'enterprise', 'HYPERDRIVE_NONEXISTENT')`
    ).bind(brokenEntOrgId).run();

    // 3. Seed users, memberships, and bound OAuth tokens
    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`
    ).bind("oc_router_1", "client_router_mcp", "Router Test Client", JSON.stringify(["http://localhost/cb"])).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(sharedUserId, "Shared User", "shared-router@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(enterpriseUserId, "Enterprise User", "ent-router@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_router_sh", sharedOrgId, sharedUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_router_ent", enterpriseOrgId, enterpriseUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_router_sh", sharedToken, "client_router_mcp", sharedUserId, sharedOrgId, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_router_ent", enterpriseToken, "client_router_mcp", enterpriseUserId, enterpriseOrgId, future, now, "openid").run();

    // 4. Seed isolated canary data into shared Neon DB (neondb) ONLY
    const sharedSql = getDb(env.DATABASE_URL);
    await sharedSql`
      INSERT INTO categories (org_id, category_id, name, description)
      VALUES (${sharedOrgId}, 'CAT-SH-1', 'Shared Hardware', 'Shared DB category')
      ON CONFLICT (org_id, category_id) DO NOTHING;
    `;
    await sharedSql`
      INSERT INTO customers (org_id, customer_id, name, email, city)
      VALUES (${sharedOrgId}, 'CUST-SH-1', 'Shared Canary Customer', 'shared-canary@test.local', 'Denver')
      ON CONFLICT (org_id, customer_id) DO NOTHING;
    `;
    await sharedSql`
      INSERT INTO products (org_id, product_id, category_id, name, list_price)
      VALUES (${sharedOrgId}, 'PROD-SH-1', 'CAT-SH-1', 'Shared Canary Scanner', 111.00)
      ON CONFLICT (org_id, product_id) DO NOTHING;
    `;
    await sharedSql`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      VALUES (${sharedOrgId}, 'ORD-SH-CANARY', 'CUST-SH-1', '2026-11-10'::date)
      ON CONFLICT (org_id, order_id) DO NOTHING;
    `;
    await sharedSql`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      VALUES (${sharedOrgId}, 'ORD-SH-CANARY', 1, 'PROD-SH-1', 111.00, 2, 222.00)
      ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
    `;

    // 5. Seed isolated canary data into enterprise Neon DB (stockroom_enterprise) ONLY
    const entSql = getDb(env.DATABASE_URL_ENTERPRISE);
    await entSql`
      INSERT INTO categories (org_id, category_id, name, description)
      VALUES (${enterpriseOrgId}, 'CAT-ENT-1', 'Enterprise Logistics', 'Dedicated DB category')
      ON CONFLICT (org_id, category_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO customers (org_id, customer_id, name, email, city)
      VALUES (${enterpriseOrgId}, 'CUST-ENT-1', 'Enterprise Canary Customer', 'ent-canary@test.local', 'Zurich')
      ON CONFLICT (org_id, customer_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO products (org_id, product_id, category_id, name, list_price)
      VALUES (${enterpriseOrgId}, 'PROD-ENT-1', 'CAT-ENT-1', 'Enterprise Canary Forklift', 2500.00)
      ON CONFLICT (org_id, product_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      VALUES (${enterpriseOrgId}, 'ORD-ENT-CANARY', 'CUST-ENT-1', '2026-11-15'::date)
      ON CONFLICT (org_id, order_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      VALUES (${enterpriseOrgId}, 'ORD-ENT-CANARY', 1, 'PROD-ENT-1', 2500.00, 1, 2500.00)
      ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
    `;
  });

  afterAll(async () => {
    const sharedSql = getDb(env.DATABASE_URL);
    await sharedSql`DELETE FROM order_items WHERE org_id = ${sharedOrgId};`;
    await sharedSql`DELETE FROM orders WHERE org_id = ${sharedOrgId};`;

    const entSql = getDb(env.DATABASE_URL_ENTERPRISE);
    await entSql`DELETE FROM order_items WHERE org_id = ${enterpriseOrgId};`;
    await entSql`DELETE FROM orders WHERE org_id = ${enterpriseOrgId};`;
  });

  it("enforces tenants table schema and resolves tier + database_binding_name", async () => {
    const sharedRecord = await resolveTenantRecord(env.DB, sharedOrgId);
    expect(sharedRecord).toEqual({
      orgId: sharedOrgId,
      tier: "shared",
      databaseBindingName: "HYPERDRIVE",
    });

    const entRecord = await resolveTenantRecord(env.DB, enterpriseOrgId);
    expect(entRecord).toEqual({
      orgId: enterpriseOrgId,
      tier: "dedicated",
      databaseBindingName: "HYPERDRIVE_ENTERPRISE",
    });

    await expect(
      env.DB.prepare(
        `INSERT INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'invalid_tier', 'HYPERDRIVE')`
      ).bind("org_invalid_tier").run()
    ).rejects.toThrow();
  });

  it("routes shared tenants to HYPERDRIVE (neondb) and enterprise tenants to HYPERDRIVE_ENTERPRISE (stockroom_enterprise)", async () => {
    const sharedTarget = await resolveTenantDatabaseTarget(env, { orgId: sharedOrgId, tier: "shared" });
    expect(sharedTarget.bindingName).toBe("HYPERDRIVE");
    expect(sharedTarget.viaHyperdrive).toBe(true);

    const entTarget = await resolveTenantDatabaseTarget(env, { orgId: enterpriseOrgId, tier: "dedicated" });
    expect(entTarget.bindingName).toBe("HYPERDRIVE_ENTERPRISE");
    expect(entTarget.viaHyperdrive).toBe(true);

    const sharedDb = await getTenantDb(env, { orgId: sharedOrgId, tier: "shared" });
    const sharedDbInfo = await sharedDb.transaction(async (sql) => {
      return await sql<{ db: string; tenant: string; role: string }>`
        SELECT current_database() AS db, current_setting('app.tenant_id', true) AS tenant, current_user AS role;
      `;
    });
    expect(sharedDbInfo[0].db).toBe("neondb");
    expect(sharedDbInfo[0].tenant).toBe(sharedOrgId);

    const entDb = await getTenantDb(env, { orgId: enterpriseOrgId, tier: "dedicated" });
    const entDbInfo = await entDb.transaction(async (sql) => {
      return await sql<{ db: string; tenant: string }>`
        SELECT current_database() AS db, current_setting('app.tenant_id', true) AS tenant;
      `;
    });
    expect(entDbInfo[0].db).toBe("stockroom_enterprise");
    expect(entDbInfo[0].tenant).toBe(enterpriseOrgId);
  });

  it("fails closed when a dedicated tenant's Hyperdrive binding is missing or unconfigured", async () => {
    await expect(
      resolveTenantDatabaseTarget(env, { orgId: brokenEntOrgId, tier: "dedicated" })
    ).rejects.toThrow(/HYPERDRIVE_NONEXISTENT/);

    await env.DB.prepare(
      `UPDATE tenants SET database_binding_name = 'HYPERDRIVE' WHERE org_id = ?`
    ).bind(brokenEntOrgId).run();

    await expect(
      resolveTenantDatabaseTarget(env, { orgId: brokenEntOrgId, tier: "dedicated" })
    ).rejects.toThrow(/missing a dedicated database_binding_name/);
  });

  it("keeps identical numbered migrations applied across both shared and enterprise Neon databases", async () => {
    const sharedSql = getDb(env.DATABASE_URL);
    const entSql = getDb(env.DATABASE_URL_ENTERPRISE);

    const sharedMigrations = await sharedSql<{ name: string }>`
      SELECT name FROM schema_migrations ORDER BY name ASC;
    `;
    const entMigrations = await entSql<{ name: string }>`
      SELECT name FROM schema_migrations ORDER BY name ASC;
    `;

    expect(sharedMigrations.map((r) => r.name)).toEqual(entMigrations.map((r) => r.name));
    expect(entMigrations.length).toBeGreaterThanOrEqual(6);
  });

  it("routes MCP tool calls and writes transparently across shared and dedicated databases", async () => {
    // 1. Shared company sees only shared DB orders
    const shListRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${sharedToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_orders", arguments: {} },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    const shListBody = parseMcp(await shListRes.text());
    expect(shListBody.result.structuredContent.orders.map((o: any) => o.order_id)).toContain("ORD-SH-CANARY");
    expect(JSON.stringify(shListBody)).not.toContain("ORD-ENT-CANARY");
    expect(JSON.stringify(shListBody)).not.toContain("Enterprise Canary");

    // 2. Enterprise company sees only dedicated DB orders
    const entListRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${enterpriseToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_orders", arguments: {} },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    const entListBody = parseMcp(await entListRes.text());
    expect(entListBody.result.structuredContent.orders.map((o: any) => o.order_id)).toContain("ORD-ENT-CANARY");
    expect(JSON.stringify(entListBody)).not.toContain("ORD-SH-CANARY");
    expect(JSON.stringify(entListBody)).not.toContain("Shared Canary");

    // 3. Shared company creates an order -> lands ONLY in neondb
    const shCreateRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${sharedToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: createdOrderIdShared,
              customer_id: "CUST-SH-1",
              order_date: "2026-12-01",
              lines: [{ product_id: "PROD-SH-1", quantity: 1 }],
            },
          },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    const shCreateBody = parseMcp(await shCreateRes.text());
    expect(shCreateBody.result.structuredContent.success).toBe(true);

    // 4. Enterprise company creates an order -> lands ONLY in stockroom_enterprise
    const entCreateRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${enterpriseToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: createdOrderIdEnt,
              customer_id: "CUST-ENT-1",
              order_date: "2026-12-01",
              lines: [{ product_id: "PROD-ENT-1", quantity: 2 }],
            },
          },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    const entCreateBody = parseMcp(await entCreateRes.text());
    expect(entCreateBody.result.structuredContent.success).toBe(true);

    // 5. Verify physical database placement directly
    const sharedSql = getDb(env.DATABASE_URL);
    const entSql = getDb(env.DATABASE_URL_ENTERPRISE);

    const shInShared = await sharedSql`SELECT order_id FROM orders WHERE order_id = ${createdOrderIdShared};`;
    const entInShared = await sharedSql`SELECT order_id FROM orders WHERE order_id = ${createdOrderIdEnt};`;
    expect(shInShared.length).toBe(1);
    expect(entInShared.length).toBe(0);

    const entInEnt = await entSql`SELECT order_id FROM orders WHERE order_id = ${createdOrderIdEnt};`;
    const shInEnt = await entSql`SELECT order_id FROM orders WHERE order_id = ${createdOrderIdShared};`;
    expect(entInEnt.length).toBe(1);
    expect(shInEnt.length).toBe(0);
  });

  it("hides tier and Hyperdrive routing details completely from tools and resources", async () => {
    const client = await getTenantDb(env, { orgId: enterpriseOrgId, tier: "dedicated" });
    expect(Object.keys(client)).toEqual(["transaction"]);

    for (const src of [toolsSource as string, resourcesSource as string]) {
      expect(src).not.toMatch(/\.tier\b/);
      expect(src).not.toContain("HYPERDRIVE");
      expect(src).not.toContain("DATABASE_URL");
      expect(src).not.toContain("tenants");
    }
  });
});
