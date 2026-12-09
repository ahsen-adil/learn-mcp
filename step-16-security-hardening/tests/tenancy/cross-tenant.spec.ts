import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../../src/index.js";
import { getDb, getTenantDb } from "../../src/db.js";
import { tenantKey } from "../../src/tenant.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

describe("Cross-Tenant Isolation Suite (Shared Company A vs Dedicated Company B)", () => {
  const companyA = "org_ct_shared_a";
  const companyB = "org_ct_dedicated_b";
  const companyC = "org_ct_shared_c";

  const userAId = "user_ct_a";
  const userAMemberId = "user_ct_a_member";
  const userBId = "user_ct_b";

  const tokenA = "token_ct_shared_a";
  const tokenAMember = "token_ct_shared_a_member";
  const tokenB = "token_ct_dedicated_b";
  const forgedTokenAForB = "token_ct_forged_a_for_b";

  const orderAId = "ORD-CT-A-001";
  const orderBId = "ORD-CT-B-999";
  const orderCId = "ORD-CT-C-888";

  const canaryCustomerB = "Secret Enterprise Canary Customer";
  const canaryCustomerC = "Secret Shared C Canary Customer";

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

  async function callMcp(token: string, id: number, method: string, params: Record<string, unknown> = {}) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    const text = await res.text();
    let body: any = null;
    try {
      body = parseMcp(text);
    } catch {
      body = text;
    }
    return { status: res.status, body };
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

    // Companies: A (shared), B (dedicated enterprise), C (shared same-DB neighbor)
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(companyA, "Company A Shared", "company-a-shared", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(companyB, "Company B Dedicated", "company-b-dedicated", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(companyC, "Company C Shared", "company-c-shared", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(companyA).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`
    ).bind(companyB).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(companyC).run();

    // Users & memberships
    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`
    ).bind("oc_ct", "client_ct_mcp", "Cross-Tenant Client", JSON.stringify(["http://localhost/cb"])).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(userAId, "Admin A", "admin-a@ct.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(userAMemberId, "Member A", "member-a@ct.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(userBId, "Admin B", "admin-b@ct.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_ct_a", companyA, userAId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_ct_a_mem", companyA, userAMemberId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_ct_b", companyB, userBId, "admin", now).run();

    // OAuth tokens
    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_ct_a", tokenA, "client_ct_mcp", userAId, companyA, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_ct_a_mem", tokenAMember, "client_ct_mcp", userAMemberId, companyA, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_ct_b", tokenB, "client_ct_mcp", userBId, companyB, future, now, "openid").run();

    // Token claiming User A is acting for Company B (user A is NOT a member of B)
    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_ct_forged", forgedTokenAForB, "client_ct_mcp", userAId, companyB, future, now, "openid").run();

    // Seed shared Neon DB for Company A and Company C
    const sharedSql = getDb(env.DATABASE_URL);
    for (const [org, custId, custName, prodId, orderId, total] of [
      [companyA, "CUST-CT-A", "Company A Buyer", "PROD-CT-A", orderAId, 150],
      [companyC, "CUST-CT-C", canaryCustomerC, "PROD-CT-C", orderCId, 950],
    ] as const) {
      await sharedSql`
        INSERT INTO categories (org_id, category_id, name, description)
        VALUES (${org}, 'CAT-CT', 'CT Category', 'Cross-tenant test')
        ON CONFLICT (org_id, category_id) DO NOTHING;
      `;
      await sharedSql`
        INSERT INTO customers (org_id, customer_id, name, email, city)
        VALUES (${org}, ${custId}, ${custName}, ${`${custId.toLowerCase()}@ct.local`}, 'Austin')
        ON CONFLICT (org_id, customer_id) DO NOTHING;
      `;
      await sharedSql`
        INSERT INTO products (org_id, product_id, category_id, name, list_price)
        VALUES (${org}, ${prodId}, 'CAT-CT', ${`Product ${prodId}`}, ${total})
        ON CONFLICT (org_id, product_id) DO NOTHING;
      `;
      await sharedSql`
        INSERT INTO orders (org_id, order_id, customer_id, order_date)
        VALUES (${org}, ${orderId}, ${custId}, '2026-11-20'::date)
        ON CONFLICT (org_id, order_id) DO NOTHING;
      `;
      await sharedSql`
        INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
        VALUES (${org}, ${orderId}, 1, ${prodId}, ${total}, 1, ${total})
        ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
      `;
    }

    // Seed dedicated Neon DB for Company B
    const entSql = getDb(env.DATABASE_URL_ENTERPRISE);
    await entSql`
      INSERT INTO categories (org_id, category_id, name, description)
      VALUES (${companyB}, 'CAT-CT-B', 'Dedicated Category', 'Enterprise')
      ON CONFLICT (org_id, category_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO customers (org_id, customer_id, name, email, city)
      VALUES (${companyB}, 'CUST-CT-B', ${canaryCustomerB}, 'secret-b@ct.local', 'Zurich')
      ON CONFLICT (org_id, customer_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO products (org_id, product_id, category_id, name, list_price)
      VALUES (${companyB}, 'PROD-CT-B', 'CAT-CT-B', 'Enterprise Secret SKU', 9999.00)
      ON CONFLICT (org_id, product_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      VALUES (${companyB}, ${orderBId}, 'CUST-CT-B', '2026-11-21'::date)
      ON CONFLICT (org_id, order_id) DO NOTHING;
    `;
    await entSql`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      VALUES (${companyB}, ${orderBId}, 1, 'PROD-CT-B', 9999.00, 1, 9999.00)
      ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
    `;

    // Seed Company B settings in Neon + KV
    await entSql`
      INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold)
      VALUES (${companyB}, 'CHF', 7, 500000)
      ON CONFLICT (org_id) DO UPDATE SET currency = 'CHF', fiscal_year_start = 7, sales_threshold = 500000;
    `;
    await env.SETTINGS_KV.put(
      tenantKey({ orgId: companyB }, "settings"),
      JSON.stringify({ org_id: companyB, currency: "CHF", fiscal_year_start: 7, sales_threshold: 500000 })
    );
    // Reset test-only Company A/C settings in Neon + KV so interrupted runs leave no stale currency
    await sharedSql`DELETE FROM company_settings WHERE org_id IN (${companyA}, ${companyC});`;
    await env.SETTINGS_KV.delete(tenantKey({ orgId: companyA }, "settings"));
  });

  afterAll(async () => {
    const sharedSql = getDb(env.DATABASE_URL);
    await sharedSql`DELETE FROM order_items WHERE org_id IN (${companyA}, ${companyC});`;
    await sharedSql`DELETE FROM orders WHERE org_id IN (${companyA}, ${companyC});`;
    await sharedSql`DELETE FROM company_settings WHERE org_id IN (${companyA}, ${companyC});`;

    const entSql = getDb(env.DATABASE_URL_ENTERPRISE);
    await entSql`DELETE FROM order_items WHERE org_id = ${companyB};`;
    await entSql`DELETE FROM orders WHERE org_id = ${companyB};`;
    await entSql`DELETE FROM company_settings WHERE org_id = ${companyB};`;
  });

  it("blocks Company A from reaching Company B across every MCP tool (including guessed order/customer/product IDs and injected org_id)", async () => {
    // 1. describe_schema
    const schemaRes = await callMcp(tokenA, 1, "tools/call", {
      name: "describe_schema",
      arguments: { org_id: companyB },
    });
    expect(JSON.stringify(schemaRes.body)).not.toContain(companyB);

    // 2. answer_business_question
    const qRes = await callMcp(tokenA, 2, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "best_customers", org_id: companyB },
    });
    expect(qRes.body.result.structuredContent.orgId).toBe(companyA);
    expect(JSON.stringify(qRes.body)).not.toContain(canaryCustomerB);
    expect(JSON.stringify(qRes.body)).not.toContain(canaryCustomerC);

    // 3. compare_designs
    const cmpRes = await callMcp(tokenA, 3, "tools/call", {
      name: "compare_designs",
      arguments: { comparison_type: "total_sales_count", org_id: companyB },
    });
    expect(cmpRes.body.result.structuredContent.comparison_type).toBe("total_sales_count");
    expect(JSON.stringify(cmpRes.body)).not.toContain(companyB);
    expect(JSON.stringify(cmpRes.body)).not.toContain(canaryCustomerB);

    // 4. list_orders with guessed Company B customer_id and product_id
    const listRes = await callMcp(tokenA, 4, "tools/call", {
      name: "list_orders",
      arguments: { customer_id: "CUST-CT-B", product_id: "PROD-CT-B", org_id: companyB },
    });
    expect(listRes.body.result.structuredContent.orders).toEqual([]);
    expect(JSON.stringify(listRes.body)).not.toContain(orderBId);

    // 5. get_sales_summary
    const sumRes = await callMcp(tokenA, 5, "tools/call", {
      name: "get_sales_summary",
      arguments: { group_by: "customer", org_id: companyB },
    });
    expect(JSON.stringify(sumRes.body)).not.toContain(canaryCustomerB);
    expect(JSON.stringify(sumRes.body)).not.toContain("9999");

    // 6. create_order targeting Company B's customer/product/order IDs
    const createRes = await callMcp(tokenA, 6, "tools/call", {
      name: "create_order",
      arguments: {
        order_id: orderBId,
        customer_id: "CUST-CT-B",
        order_date: "2026-11-25",
        lines: [{ product_id: "PROD-CT-B", quantity: 1 }],
        org_id: companyB,
      },
    });
    expect(createRes.body.result.structuredContent.success).toBe(false);
    expect(createRes.body.result.structuredContent.error.error_code).toBe("CUSTOMER_NOT_FOUND");

    // 7. list_my_companies
    const compRes = await callMcp(tokenA, 7, "tools/call", {
      name: "list_my_companies",
      arguments: { org_id: companyB },
    });
    expect(compRes.body.result.structuredContent.current_org_id).toBe(companyA);
    expect(compRes.body.result.structuredContent.companies.map((c: any) => c.org_id)).not.toContain(companyB);

    // 8. get_company_settings & KV key isolation
    const getSetRes = await callMcp(tokenA, 8, "tools/call", {
      name: "get_company_settings",
      arguments: { org_id: companyB },
    });
    expect(getSetRes.body.result.structuredContent.org_id).toBe(companyA);
    expect(getSetRes.body.result.structuredContent.currency).toBe("USD");

    // 9. update_company_settings never modifies Company B's KV or Neon settings
    const updSetRes = await callMcp(tokenA, 9, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "GBP", org_id: companyB },
    });
    expect(updSetRes.body.result.structuredContent.settings.org_id).toBe(companyA);
    const kvB = await env.SETTINGS_KV.get<any>(tenantKey({ orgId: companyB }, "settings"), "json");
    expect(kvB?.currency).toBe("CHF");

    // 10. invite_member stays scoped to Company A
    const invRes = await callMcp(tokenA, 10, "tools/call", {
      name: "invite_member",
      arguments: { email: "invitee-a@ct.local", role: "member", org_id: companyB },
    });
    expect(invRes.body.result.structuredContent.invitation.organization_id).toBe(companyA);

    // 11. remove_member cannot remove Company B's admin
    const remBRes = await callMcp(tokenA, 11, "tools/call", {
      name: "remove_member",
      arguments: { email: "admin-b@ct.local", org_id: companyB },
    });
    expect(remBRes.body.result.isError).toBe(true);
    expect(remBRes.body.result.structuredContent.error.code).toBe("MEMBER_NOT_FOUND");

    // 12. register_company_sso binds only to Company A
    const ssoRes = await callMcp(tokenA, 12, "tools/call", {
      name: "register_company_sso",
      arguments: {
        provider_id: "ct-a-oidc",
        domain: "ct-a.local",
        issuer: "https://idp.ct-a.local",
        discovery_endpoint: "https://idp.ct-a.local/.well-known/openid-configuration",
        client_id: "ct-a-client",
        client_secret: "ct-a-secret",
        skip_discovery: true,
        authorization_endpoint: "https://idp.ct-a.local/auth",
        token_endpoint: "https://idp.ct-a.local/token",
        jwks_endpoint: "https://idp.ct-a.local/jwks",
        org_id: companyB,
      },
    });
    expect(ssoRes.body.result.structuredContent.provider.organization_id).toBe(companyA);
  });

  it("blocks Company A from reaching Company B through resources, guessed URIs, and prompts", async () => {
    // 1. sales://schema
    const schemaRes = await callMcp(tokenA, 20, "resources/read", { uri: "sales://schema" });
    expect(schemaRes.body.result.contents[0].text).toContain(companyA);
    expect(schemaRes.body.result.contents[0].text).not.toContain(companyB);

    // 2. sales://summary
    const sumRes = await callMcp(tokenA, 21, "resources/read", { uri: "sales://summary" });
    const parsed = JSON.parse(sumRes.body.result.contents[0].text);
    expect(parsed.orgId).toBe(companyA);
    expect(Number(parsed.metrics.gross_revenue)).toBe(150);

    // 3. Guessed note and resource URIs targeting Company B
    for (const guessedUri of [
      `notes://${companyB}/secret`,
      `sales://orders/${orderBId}`,
      `sales://summary?org_id=${companyB}`,
    ]) {
      const badRes = await callMcp(tokenA, 22, "resources/read", { uri: guessedUri });
      expect(badRes.body.error).toBeDefined();
    }

    // 4. analyze_sales prompt
    const promptRes = await callMcp(tokenA, 23, "prompts/get", {
      name: "analyze_sales",
      arguments: { focus: "revenue", org_id: companyB },
    });
    const promptText = promptRes.body.result.messages[0].content.text;
    expect(promptText).toContain(companyA);
    expect(promptText).not.toContain(companyB);
  });

  it("blocks cross-tenant rows under RLS even when a query omits its WHERE clause", async () => {
    const dbA = await getTenantDb(env, { orgId: companyA, tier: "shared" });
    const ordersSeenByA = await dbA.transaction(async (sql) => {
      // Deliberately NO WHERE clause: RLS must filter out Company C in the same shared DB
      return await sql<{ org_id: string; order_id: string }>`
        SELECT org_id, order_id FROM orders
      `;
    });

    expect(ordersSeenByA.length).toBeGreaterThanOrEqual(1);
    for (const row of ordersSeenByA) {
      expect(row.org_id).toBe(companyA);
      expect(row.order_id).not.toBe(orderCId);
      expect(row.order_id).not.toBe(orderBId);
    }
  });

  it("rejects switching to a company the user does not belong to and revokes access immediately after removal", async () => {
    // 1. Forged/switched token claiming Company B for User A (not a member of B) -> 403
    const switchAttempt = await callMcp(forgedTokenAForB, 30, "tools/list");
    expect(switchAttempt.status).toBe(403);

    // 2. Member A works before removal
    const beforeRemoval = await callMcp(tokenAMember, 31, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(beforeRemoval.status).toBe(200);

    // 3. Admin A removes Member A via remove_member tool
    // Step 16: the confirmation comes first; the retry sends back the token and the typed email.
    const removeAsk = await callMcp(tokenA, 31, "tools/call", {
      name: "remove_member",
      arguments: { email: "member-a@ct.local" },
    });
    const removed = await callMcp(tokenA, 32, "tools/call", {
      name: "remove_member",
      arguments: {
        email: "member-a@ct.local",
        confirmation_token: removeAsk.body.result.structuredContent.requestState,
        confirm_text: "member-a@ct.local",
      },
    });
    expect(removed.status).toBe(200);
    expect(removed.body.result.structuredContent.success).toBe(true);

    // 4. Member A's very next /mcp call with the same unexpired token is rejected with 403
    const afterRemoval = await callMcp(tokenAMember, 33, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(afterRemoval.status).toBe(403);
  });
});
