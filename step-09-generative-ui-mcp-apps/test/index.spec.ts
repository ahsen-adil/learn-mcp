import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";

describe("learn-mcp-step-05 sales tools, 3NF schema, and auth protection", () => {
  const adminToken = "test_auth_token_admin_123";
  const adminUserId = "user_test_admin";
  const testOrgId = "org_test_default";

  const memberToken = "test_auth_token_member_456";
  const memberUserId = "user_test_member";

  const otherUserToken = "test_auth_token_other_789";
  const otherUserId = "user_other_tenant";
  const otherOrgId = "org_other_tenant";

  const headers = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
  };

  const adminHeaders = {
    ...headers,
    authorization: `Bearer ${adminToken}`,
  };

  const memberHeaders = {
    ...headers,
    authorization: `Bearer ${memberToken}`,
  };

  const otherHeaders = {
    ...headers,
    authorization: `Bearer ${otherUserToken}`,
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
    // Run schema migrations on test D1 database instance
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

    // 1. Company 1 (testOrgId) with Admin and Member
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(testOrgId, "Stockroom Test Tenant", "stockroom-test", now).run();

    // Admin user
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(adminUserId, "Admin User", "admin@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_test_admin", testOrgId, adminUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_test_admin", adminToken, adminUserId, testOrgId, future, now, now).run();

    // Member user in same company
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(memberUserId, "Member User", "member@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_test_member", testOrgId, memberUserId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_test_member", memberToken, memberUserId, testOrgId, future, now, now).run();

    // 2. Company 2 (otherOrgId) with separate user
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(otherOrgId, "Other Company", "other-company", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(otherUserId, "Other User", "other@other.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_other_user", otherOrgId, otherUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_other_user", otherUserToken, otherUserId, otherOrgId, future, now, now).run();
  });

  it("returns 404 for non-/mcp routes", async () => {
    const req = new Request("http://localhost/", { method: "GET" });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(404);
  });

  it("rejects unauthenticated requests on /mcp with 401 and WWW-Authenticate discovery header", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate");
    expect(wwwAuth).not.toBeNull();
    const expectedBaseUrl = env.BETTER_AUTH_URL || "http://localhost:8787";
    expect(wwwAuth).toContain(`resource_metadata="${expectedBaseUrl}/.well-known/oauth-protected-resource"`);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("Unauthorized");
  });

  it("rejects invalid bearer tokens on /mcp with 401 invalid_token", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...headers,
        authorization: "Bearer invalid_nonexistent_token_999",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate");
    expect(wwwAuth).toContain("invalid_token");
  });

  it("lists the three read-only sales tools with readOnlyHint annotations", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = parseMcp(await res.text());
    const tools = body.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;

    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("describe_schema");
    expect(toolNames).toContain("answer_business_question");
    expect(toolNames).toContain("compare_designs");

    // Verify readOnlyHint annotation is set on all 3 tools
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("describes the full database schema via describe_schema tool", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "describe_schema",
          arguments: {},
        },
      }),
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = parseMcp(await res.text());
    expect(body.result.isError).toBeFalsy();
    const text = body.result.content[0].text;
    expect(text).toContain("customers");
    expect(text).toContain("categories");
    expect(text).toContain("products");
    expect(text).toContain("orders");
    expect(text).toContain("order_items");
    expect(text).toContain("staging.flat_sales");
    expect(text).toContain("Multi-Tenancy Rule");

    const structured = body.result.structuredContent;
    expect(structured.tables).toBeInstanceOf(Array);
    expect(structured.tables.length).toBe(6);
  });

  it("describes a specific table via describe_schema with table_name filter", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "describe_schema",
          arguments: { table_name: "order_items" },
        },
      }),
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = parseMcp(await res.text());
    expect(body.result.isError).toBeFalsy();
    const structured = body.result.structuredContent;
    expect(structured.tables.length).toBe(1);
    expect(structured.tables[0].table_name).toBe("order_items");
    expect(structured.tables[0].primary_key).toEqual(["org_id", "order_id", "line_number"]);
  });

  it("answers business questions via answer_business_question tool", async () => {
    // 1. Monthly revenue
    const revReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "answer_business_question",
          arguments: { question: "monthly_revenue" },
        },
      }),
    });
    const revRes = await worker.fetch(revReq, env, {} as ExecutionContext);
    expect(revRes.status).toBe(200);
    const revBody = parseMcp(await revRes.text());
    expect(revBody.result.isError).toBeFalsy();
    expect(revBody.result.structuredContent.question).toBe("monthly_revenue");
    expect(revBody.result.structuredContent.orgId).toBe(testOrgId);

    // 2. Top products
    const prodReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "answer_business_question",
          arguments: { question: "top_products", limit: 5 },
        },
      }),
    });
    const prodRes = await worker.fetch(prodReq, env, {} as ExecutionContext);
    expect(prodRes.status).toBe(200);
    const prodBody = parseMcp(await prodRes.text());
    expect(prodBody.result.isError).toBeFalsy();
    expect(prodBody.result.structuredContent.question).toBe("top_products");

    // 3. Best customers
    const custReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "answer_business_question",
          arguments: { question: "best_customers", limit: 3 },
        },
      }),
    });
    const custRes = await worker.fetch(custReq, env, {} as ExecutionContext);
    expect(custRes.status).toBe(200);
    const custBody = parseMcp(await custRes.text());
    expect(custBody.result.isError).toBeFalsy();
    expect(custBody.result.structuredContent.question).toBe("best_customers");
  });

  it("rejects arbitrary SQL or non-enum question inputs to answer_business_question", async () => {
    const evilReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        params: {
          name: "answer_business_question",
          arguments: {
            question: "SELECT * FROM users; DROP TABLE orders; --",
          },
        },
      }),
    });

    const evilRes = await worker.fetch(evilReq, env, {} as ExecutionContext);
    expect(evilRes.status).toBe(200);
    const evilBody = parseMcp(await evilRes.text());
    expect(evilBody.result.isError).toBe(true);
    expect(evilBody.result.content[0].text).toMatch(/Invalid (input parameters|arguments)/);
  });

  it("compares flat spreadsheet and 3NF designs via compare_designs", async () => {
    // 1. Compare product sales volume
    const compReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "compare_designs",
          arguments: { comparison_type: "product_sales_volume" },
        },
      }),
    });

    const compRes = await worker.fetch(compReq, env, {} as ExecutionContext);
    expect(compRes.status).toBe(200);
    const compBody = parseMcp(await compRes.text());
    expect(compBody.result.isError).toBeFalsy();
    const structured = compBody.result.structuredContent;
    expect(structured.comparison_type).toBe("product_sales_volume");
    expect(structured.conclusion).toContain("3NF");

    // 2. Compare customer cities
    const cityReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "compare_designs",
          arguments: { comparison_type: "customer_cities" },
        },
      }),
    });
    const cityRes = await worker.fetch(cityReq, env, {} as ExecutionContext);
    expect(cityRes.status).toBe(200);
    const cityBody = parseMcp(await cityRes.text());
    expect(cityBody.result.isError).toBeFalsy();
    expect(cityBody.result.structuredContent.anomalies_detected.length).toBeGreaterThan(0);
  });

  it("enforces tenant isolation across different companies in sales queries", async () => {
    // User from other company (org_other_tenant) calls answer_business_question
    const otherReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: otherHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "answer_business_question",
          arguments: { question: "best_customers" },
        },
      }),
    });

    const otherRes = await worker.fetch(otherReq, env, {} as ExecutionContext);
    expect(otherRes.status).toBe(200);
    const otherBody = parseMcp(await otherRes.text());
    expect(otherBody.result.isError).toBeFalsy();
    expect(otherBody.result.structuredContent.orgId).toBe(otherOrgId);
    // Unseeded other company must receive 0 rows
    expect(otherBody.result.structuredContent.rowCount).toBe(0);
  });

  it("lists sales resources and reads sales://schema via resources/read", async () => {
    // 1. List resources
    const listResReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 50,
        method: "resources/list",
        params: {},
      }),
    });
    const listResRes = await worker.fetch(listResReq, env, {} as ExecutionContext);
    expect(listResRes.status).toBe(200);
    const listBody = parseMcp(await listResRes.text());
    const uris = listBody.result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).toContain("sales://schema");
    expect(uris).toContain("sales://summary");

    // 2. Read sales://schema
    const readReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 51,
        method: "resources/read",
        params: { uri: "sales://schema" },
      }),
    });
    const readRes = await worker.fetch(readReq, env, {} as ExecutionContext);
    expect(readRes.status).toBe(200);
    const readBody = parseMcp(await readRes.text());
    expect(readBody.result.contents[0].text).toContain("Stockroom Sales Schema");
    expect(readBody.result.contents[0].text).toContain(testOrgId);
  });

  it("lists and gets the analyze_sales prompt via /mcp with auth", async () => {
    const listPromptsReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 60,
        method: "prompts/list",
        params: {},
      }),
    });
    const listPromptsRes = await worker.fetch(listPromptsReq, env, {} as ExecutionContext);
    expect(listPromptsRes.status).toBe(200);
    const listPromptsBody = parseMcp(await listPromptsRes.text());
    const promptNames = listPromptsBody.result.prompts.map((p: { name: string }) => p.name);
    expect(promptNames).toContain("analyze_sales");

    const getPromptReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 61,
        method: "prompts/get",
        params: {
          name: "analyze_sales",
          arguments: { focus: "revenue" },
        },
      }),
    });
    const getPromptRes = await worker.fetch(getPromptReq, env, {} as ExecutionContext);
    expect(getPromptRes.status).toBe(200);
    const getPromptBody = parseMcp(await getPromptRes.text());
    expect(getPromptBody.result.messages[0].content.text).toContain("describe_schema");
    expect(getPromptBody.result.messages[0].content.text).toContain("answer_business_question");
  });

  it("fails safely with 500 when BETTER_AUTH_SECRET is not configured, without exposing working auth", async () => {
    const envWithoutSecret = {
      ...env,
      BETTER_AUTH_SECRET: undefined as unknown as string,
    };

    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 70,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await worker.fetch(req, envWithoutSecret, {} as ExecutionContext);
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toContain("Authentication is not configured");
  });

  it("supports CORS preflight OPTIONS requests on /mcp, exposing required headers", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "OPTIONS",
      headers: {
        Origin: "https://claude.ai",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Authorization, Content-Type",
      },
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("includes clickjacking defense and CSP headers on /login and /consent pages", async () => {
    const loginReq = new Request("http://localhost/login", { method: "GET" });
    const loginRes = await worker.fetch(loginReq, env, {} as ExecutionContext);
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
    expect(loginRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    const consentReq = new Request("http://localhost/consent", { method: "GET" });
    const consentRes = await worker.fetch(consentReq, env, {} as ExecutionContext);
    expect(consentRes.status).toBe(200);
    expect(consentRes.headers.get("x-frame-options")).toBe("DENY");
  });

  it("renders company SSO sign-in option on /login page", async () => {
    const req = new Request("http://localhost/login", { method: "GET" });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in with Company SSO");
  });

  it("handles /api/db-check endpoint and returns JSON status without exposing secrets", async () => {
    const req = new Request("http://localhost/api/db-check", {
      method: "GET",
      headers: { accept: "application/json" },
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.headers.get("content-type")).toContain("application/json");
    const data = (await res.json()) as { success: boolean; version?: string; error?: string };
    expect(typeof data.success).toBe("boolean");
    // Ensure no connection URL or raw database credentials leak into error or output
    const jsonStr = JSON.stringify(data);
    expect(jsonStr).not.toContain("postgresql://");
    expect(jsonStr).not.toContain("sslmode");
    expect(jsonStr).not.toContain("npg_");
  });

  it("lists orders with cursor pagination and filters via list_orders", async () => {
    // 1. Fetch first page with limit = 2
    const req1 = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "list_orders",
          arguments: {
            limit: 2,
          },
        },
      }),
    });

    const res1 = await worker.fetch(req1, env, {} as ExecutionContext);
    expect(res1.status).toBe(200);
    const body1 = parseMcp(await res1.text());
    expect(body1.result.isError).toBeFalsy();
    const sc1 = body1.result.structuredContent;
    expect(sc1.orders.length).toBeLessThanOrEqual(2);
    expect(sc1.has_more).toBe(true);
    expect(sc1.next_cursor).toBeTruthy();

    // 2. Fetch second page using next_cursor
    const req2 = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "list_orders",
          arguments: {
            limit: 2,
            cursor: sc1.next_cursor,
          },
        },
      }),
    });

    const res2 = await worker.fetch(req2, env, {} as ExecutionContext);
    expect(res2.status).toBe(200);
    const body2 = parseMcp(await res2.text());
    expect(body2.result.isError).toBeFalsy();
    const sc2 = body2.result.structuredContent;
    expect(sc2.orders.length).toBeGreaterThan(0);
    // Ensure order IDs on page 2 differ from page 1
    const p1Ids = sc1.orders.map((o: any) => o.order_id);
    const p2Ids = sc2.orders.map((o: any) => o.order_id);
    for (const id of p2Ids) {
      expect(p1Ids).not.toContain(id);
    }

    // 3. Filter by customer_id
    const req3 = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "list_orders",
          arguments: {
            customer_id: "CUST-101",
          },
        },
      }),
    });

    const res3 = await worker.fetch(req3, env, {} as ExecutionContext);
    const body3 = parseMcp(await res3.text());
    expect(body3.result.isError).toBeFalsy();
    for (const o of body3.result.structuredContent.orders) {
      expect(o.customer_id).toBe("CUST-101");
    }
  });

  it("returns aggregated sales summaries by month, product, and customer via get_sales_summary", async () => {
    // 1. Group by month
    const monthReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: {
          name: "get_sales_summary",
          arguments: {
            group_by: "month",
          },
        },
      }),
    });

    const monthRes = await worker.fetch(monthReq, env, {} as ExecutionContext);
    const monthBody = parseMcp(await monthRes.text());
    expect(monthBody.result.isError).toBeFalsy();
    expect(monthBody.result.structuredContent.group_by).toBe("month");
    expect(monthBody.result.structuredContent.results.length).toBeGreaterThan(0);
    expect(monthBody.result.structuredContent.overallRevenue).toBeGreaterThan(0);

    // 2. Group by product
    const prodReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 44,
        method: "tools/call",
        params: {
          name: "get_sales_summary",
          arguments: {
            group_by: "product",
            limit: 5,
          },
        },
      }),
    });

    const prodRes = await worker.fetch(prodReq, env, {} as ExecutionContext);
    const prodBody = parseMcp(await prodRes.text());
    expect(prodBody.result.isError).toBeFalsy();
    expect(prodBody.result.structuredContent.group_by).toBe("product");
    expect(prodBody.result.structuredContent.results.length).toBeLessThanOrEqual(5);

    // 3. Group by customer
    const custReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 45,
        method: "tools/call",
        params: {
          name: "get_sales_summary",
          arguments: {
            group_by: "customer",
            limit: 5,
          },
        },
      }),
    });

    const custRes = await worker.fetch(custReq, env, {} as ExecutionContext);
    const custBody = parseMcp(await custRes.text());
    expect(custBody.result.isError).toBeFalsy();
    expect(custBody.result.structuredContent.group_by).toBe("customer");
  });

  describe("create_order transactional write tool", () => {
    it("advertises create_order with readOnlyHint: false, destructiveHint: true, and idempotentHint: false", async () => {
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 50,
          method: "tools/list",
          params: {},
        }),
      });

      const res = await worker.fetch(req, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      const createTool = body.result.tools.find((t: any) => t.name === "create_order");
      expect(createTool).toBeDefined();
      expect(createTool.annotations).toBeDefined();
      expect(createTool.annotations.readOnlyHint).toBe(false);
      expect(createTool.annotations.destructiveHint).toBe(true);
      expect(createTool.annotations.idempotentHint).toBe(false);
    });

    it("returns recoverable CUSTOMER_NOT_FOUND error when customer does not exist", async () => {
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 51,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-TEST-NONEXIST-CUST",
              customer_id: "CUST-NONEXISTENT-999",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-101", quantity: 1 }],
            },
          },
        }),
      });

      const res = await worker.fetch(req, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      expect(body.result.structuredContent.success).toBe(false);
      expect(body.result.structuredContent.order).toBeNull();
      expect(body.result.structuredContent.error.error_code).toBe("CUSTOMER_NOT_FOUND");
    });

    it("returns recoverable PRODUCT_NOT_FOUND error when a product SKU is invalid", async () => {
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 52,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-TEST-NONEXIST-PROD",
              customer_id: "CUST-101",
              order_date: "2026-11-30",
              lines: [{ product_id: "PROD-NONEXISTENT-999", quantity: 2 }],
            },
          },
        }),
      });

      const res = await worker.fetch(req, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      expect(body.result.structuredContent.success).toBe(false);
      expect(body.result.structuredContent.order).toBeNull();
      expect(body.result.structuredContent.error.error_code).toBe("PRODUCT_NOT_FOUND");
    });

    it("returns recoverable DUPLICATE_PRODUCT_LINE error when duplicate products appear in lines", async () => {
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 53,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: "ORD-TEST-DUP-LINE",
              customer_id: "CUST-101",
              order_date: "2026-11-30",
              lines: [
                { product_id: "PROD-101", quantity: 1 },
                { product_id: "PROD-101", quantity: 2 },
              ],
            },
          },
        }),
      });

      const res = await worker.fetch(req, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      expect(body.result.structuredContent.success).toBe(false);
      expect(body.result.structuredContent.order).toBeNull();
      expect(body.result.structuredContent.error.error_code).toBe("DUPLICATE_PRODUCT_LINE");
    });

    it("creates an order transactionally, snapshotting product list prices into unit_price", async () => {
      const testOrderId = `ORD-TEST-TX-${Date.now()}`;
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 54,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: testOrderId,
              customer_id: "CUST-101",
              order_date: "2026-11-30",
              lines: [
                { product_id: "PROD-101", quantity: 2 }, // Ergonomic Keyboard list_price is 89.99
                { product_id: "PROD-102", quantity: 3 }, // Wireless Mouse list_price is 29.99
              ],
            },
          },
        }),
      });

      const res = await worker.fetch(req, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      expect(body.result.isError).toBeFalsy();
      const sc = body.result.structuredContent;
      expect(sc.success).toBe(true);
      expect(sc.error).toBeNull();
      expect(sc.order.order_id).toBe(testOrderId);
      expect(sc.order.customer_id).toBe("CUST-101");
      expect(sc.order.order_date).toBe("2026-11-30");
      expect(sc.order.line_count).toBe(2);

      // Verify line 1: PROD-101
      const line1 = sc.order.lines.find((l: any) => l.product_id === "PROD-101");
      expect(line1).toBeDefined();
      expect(line1.unit_price).toBe(89.99);
      expect(line1.quantity).toBe(2);
      expect(line1.line_total).toBe(179.98);

      // Verify line 2: PROD-102
      const line2 = sc.order.lines.find((l: any) => l.product_id === "PROD-102");
      expect(line2).toBeDefined();
      expect(line2.unit_price).toBe(29.99);
      expect(line2.quantity).toBe(3);
      expect(line2.line_total).toBe(89.97);

      expect(sc.order.order_total).toBe(269.95);

      // Verify subsequent call with same order_id is rejected with DUPLICATE_ORDER_ID
      const dupReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 56,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: {
              order_id: testOrderId,
              customer_id: "CUST-101",
              order_date: "2026-11-30",
              lines: [
                { product_id: "PROD-101", quantity: 1 },
              ],
            },
          },
        }),
      });
      const dupRes = await worker.fetch(dupReq, env, {} as ExecutionContext);
      const dupBody = parseMcp(await dupRes.text());
      expect(dupBody.result.structuredContent.success).toBe(false);
      expect(dupBody.result.structuredContent.error.error_code).toBe("DUPLICATE_ORDER_ID");

      // Verify the new order shows up in list_orders
      const verifyReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 55,
          method: "tools/call",
          params: {
            name: "list_orders",
            arguments: {
              customer_id: "CUST-101",
              product_id: "PROD-101",
            },
          },
        }),
      });
      const verifyRes = await worker.fetch(verifyReq, env, {} as ExecutionContext);
      const verifyBody = parseMcp(await verifyRes.text());
      const found = verifyBody.result.structuredContent.orders.find((o: any) => o.order_id === testOrderId);
      expect(found).toBeDefined();
      expect(found.order_total).toBe(269.95);
    });
  });
});
