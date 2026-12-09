import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import worker from "../src/index.js";
import { authenticateMcpRequest } from "../src/auth.js";
import {
  tenantKey,
  tenantObjectName,
  createTenantEnvelope,
  requireAdmin,
  resolveTenantTier,
  resolveTenantMembership,
  TenantPermissionError,
  type TenantContext,
} from "../src/tenant.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";

describe("Step 07 Tenant Module, Helpers, and Negative Isolation Tests", () => {
  const orgA = "org_tenant_unit_a";
  const orgB = "org_tenant_unit_b";
  const orgEnterprise = "org_tenant_enterprise";

  const multiUserId = "user_multi_org";
  const tokenForOrgA = "opaque_oauth_token_for_org_a";
  const tokenForOrgB = "opaque_oauth_token_for_org_b";
  const unboundToken = "opaque_oauth_token_unbound";

  const removableUserId = "user_to_remove";
  const removableToken = "session_token_removable";

  const demotableUserId = "user_to_demote";
  const demotableToken = "session_token_demotable";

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

    // Seed companies (A shared, B shared, Enterprise dedicated)
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt, metadata) VALUES (?, ?, ?, ?, ?)`
    ).bind(orgA, "Alpha Distributors", "alpha-dist", now, JSON.stringify({ tier: "shared" })).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt, metadata) VALUES (?, ?, ?, ?, ?)`
    ).bind(orgB, "Beta Retailers", "beta-ret", now, null).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt, metadata) VALUES (?, ?, ?, ?, ?)`
    ).bind(orgEnterprise, "Enterprise Retail Corp", "enterprise-corp", now, JSON.stringify({ tier: "dedicated" })).run();

    // OAuth client for opaque oauthAccessToken tests
    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`
    ).bind("oc_test_1", "client_test_mcp", "Test MCP Client", JSON.stringify(["http://localhost/cb"])).run();

    // Multi-company user with two separate OAuth tokens bound to Org A and Org B
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(multiUserId, "Multi Org User", "multi@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_multi_a", orgA, multiUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_multi_b", orgB, multiUserId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_multi_ent", orgEnterprise, multiUserId, "admin", now).run();

    // Mutable session activeOrganizationId points to Org B, yet Token A must still resolve Org A
    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_multi_browser", "browser_sess_multi", multiUserId, orgB, future, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthAccessToken (resources, id, token, clientId, sessionId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_a", tokenForOrgA, "client_test_mcp", "sess_multi_browser", multiUserId, orgA, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthAccessToken (resources, id, token, clientId, sessionId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_b", tokenForOrgB, "client_test_mcp", "sess_multi_browser", multiUserId, orgB, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthAccessToken (resources, id, token, clientId, sessionId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_unbound", unboundToken, "client_test_mcp", "sess_multi_browser", multiUserId, null, future, now, "openid").run();

    // Removable member
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(removableUserId, "Removable Member", "remove@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_removable", orgA, removableUserId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_removable", removableToken, removableUserId, orgA, future, now, now).run();

    // Demotable admin
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(demotableUserId, "Demotable Admin", "demote@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_demotable", orgA, demotableUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_demotable", demotableToken, demotableUserId, orgA, future, now, now).run();
  });

  describe("Tenant-scoped helpers and TenantEnvelope", () => {
    const sampleCtx: TenantContext = {
      orgId: "org_abc123",
      userId: "user_xyz789",
      role: "admin",
      tier: "shared",
    };

    it("builds company-scoped KV keys via tenantKey(ctx, ...parts)", () => {
      expect(tenantKey(sampleCtx, "settings")).toBe("org:org_abc123:settings");
      expect(tenantKey(sampleCtx, "cache", "orders", "2026")).toBe("org:org_abc123:cache:orders:2026");

      expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
      expect(() => tenantKey(sampleCtx)).toThrow();
      expect(() => tenantKey(sampleCtx, "settings", "   ")).toThrow();
    });

    it("builds deterministic Durable Object names via tenantObjectName(ctx)", () => {
      expect(tenantObjectName(sampleCtx)).toBe("org:org_abc123:user:user_xyz789");
      expect(tenantObjectName(sampleCtx, "user")).toBe("org:org_abc123:user:user_xyz789");
      expect(tenantObjectName(sampleCtx, "org")).toBe("org:org_abc123");

      expect(() => tenantObjectName({ orgId: "", userId: "u1" })).toThrow();
      expect(() => tenantObjectName({ orgId: "o1", userId: "" })).toThrow();
    });

    it("creates a TenantEnvelope { orgId, userId, requestId } for async work", () => {
      const explicit = createTenantEnvelope(sampleCtx, "req-001");
      expect(explicit).toEqual({
        orgId: "org_abc123",
        userId: "user_xyz789",
        requestId: "req-001",
      });

      const generated = createTenantEnvelope(sampleCtx);
      expect(generated.orgId).toBe("org_abc123");
      expect(generated.userId).toBe("user_xyz789");
      expect(generated.requestId.length).toBeGreaterThan(10);

      expect(() => createTenantEnvelope(sampleCtx, "")).toThrow();
    });

    it("resolves shared vs dedicated isolation tiers", async () => {
      expect(await resolveTenantTier(env.DB, orgA, JSON.stringify({ tier: "shared" }))).toBe("shared");
      expect(await resolveTenantTier(env.DB, orgB, null)).toBe("shared");
      expect(await resolveTenantTier(env.DB, orgEnterprise, JSON.stringify({ tier: "dedicated" }))).toBe("dedicated");
      expect(await resolveTenantTier(env.DB, orgEnterprise, JSON.stringify({ tier: "enterprise" }))).toBe("dedicated");
    });
  });

  describe("Token-bound company lifetime and per-request resolution", () => {
    it("binds each OAuth token to the single company chosen at connect time", async () => {
      const reqA = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${tokenForOrgA}` },
      });
      const resA = await authenticateMcpRequest(reqA, env);
      expect(resA.success).toBe(true);
      if (resA.success) {
        expect(resA.auth).toEqual({
          orgId: orgA,
          userId: multiUserId,
          role: "admin",
          tier: "shared",
        });
      }

      const reqB = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${tokenForOrgB}` },
      });
      const resB = await authenticateMcpRequest(reqB, env);
      expect(resB.success).toBe(true);
      if (resB.success) {
        expect(resB.auth).toEqual({
          orgId: orgB,
          userId: multiUserId,
          role: "member",
          tier: "shared",
        });
      }
    });

    it("rejects tokens not bound to a company instead of guessing one", async () => {
      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${unboundToken}` },
      });
      const res = await authenticateMcpRequest(req, env);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.response.status).toBe(403);
      }
    });

    it("resolves dedicated tier on TenantContext when organization is enterprise", async () => {
      const membership = await resolveTenantMembership(env.DB, multiUserId, orgEnterprise);
      expect(membership).toEqual({
        orgId: orgEnterprise,
        userId: multiUserId,
        role: "admin",
        tier: "dedicated",
      });
    });
  });

  describe("Negative isolation and authorization tests", () => {
    it("rejects a removed member's token immediately on the next /mcp call", async () => {
      // 1. Before removal: token works on /mcp
      const beforeReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${removableToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const beforeRes = await worker.fetch(beforeReq, env, {} as ExecutionContext);
      expect(beforeRes.status).toBe(200);

      // 2. Remove membership from D1 while the token itself has not expired
      await env.DB.prepare(
        `DELETE FROM member WHERE organizationId = ? AND userId = ?`
      ).bind(orgA, removableUserId).run();

      // 3. Next call with the exact same token must be rejected with 403
      const afterReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${removableToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const afterRes = await worker.fetch(afterReq, env, {} as ExecutionContext);
      expect(afterRes.status).toBe(403);
      const afterBody = (await afterRes.json()) as any;
      expect(afterBody.error.message).toContain("not a member");
    });

    it("blocks a demoted admin from calling an admin-only tool on the very next call", async () => {
      // Harness handler simulating an admin-only MCP tool protected by requireAdmin(tenant)
      async function callAdminTool(token: string): Promise<Response> {
        const req = new Request("http://localhost/mcp", {
          method: "POST",
          headers: { ...mcpHeaders, authorization: `Bearer ${token}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: { name: "admin_only_action", arguments: {} },
          }),
        });
        const auth = await authenticateMcpRequest(req, env);
        if (!auth.success) return auth.response;

        const handler = createMcpHandler(
          async () => {
            const server = new McpServer({ name: "admin-test", version: "0.1.0" });
            server.registerTool("admin_only_action", { description: "Admin action", inputSchema: {} }, async () => {
              try {
                requireAdmin(auth.auth);
                return { content: [{ type: "text" as const, text: `Allowed for ${auth.auth.orgId}` }] };
              } catch (err) {
                if (err instanceof TenantPermissionError) {
                  return { isError: true, content: [{ type: "text" as const, text: `403 ${err.message}` }] };
                }
                throw err;
              }
            });
            return server;
          },
          { route: "/mcp" }
        );
        return handler(req, env, {} as ExecutionContext);
      }

      // 1. Before demotion: admin succeeds
      const beforeRes = await callAdminTool(demotableToken);
      expect(beforeRes.status).toBe(200);
      const beforeBody = parseMcp(await beforeRes.text());
      expect(beforeBody.result.isError).toBeFalsy();
      expect(beforeBody.result.content[0].text).toContain(`Allowed for ${orgA}`);

      // 2. Demote admin to member in D1 without revoking their token
      await env.DB.prepare(
        `UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`
      ).bind(orgA, demotableUserId).run();

      // 3. Next call with the exact same token resolves role="member" and is refused
      const afterRes = await callAdminTool(demotableToken);
      expect(afterRes.status).toBe(200);
      const afterBody = parseMcp(await afterRes.text());
      expect(afterBody.result.isError).toBe(true);
      expect(afterBody.result.content[0].text).toContain("403");
    });

    it("never accepts org_id or user_id on any tool and ignores injected company arguments", async () => {
      // 1. Verify no tool in tools/list exposes org_id, orgId, user_id, or userId
      const listReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${tokenForOrgA}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} }),
      });
      const listRes = await worker.fetch(listReq, env, {} as ExecutionContext);
      expect(listRes.status).toBe(200);
      const listBody = parseMcp(await listRes.text());
      const tools = listBody.result.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
      expect(tools.length).toBeGreaterThanOrEqual(6);

      for (const tool of tools) {
        const props = Object.keys(tool.inputSchema?.properties ?? {});
        expect(props).not.toContain("org_id");
        expect(props).not.toContain("orgId");
        expect(props).not.toContain("user_id");
        expect(props).not.toContain("userId");
      }

      // 2. Attempt to pass another company's org_id as a tool argument: must still stay scoped to token's orgA
      const injectedReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${tokenForOrgA}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "answer_business_question",
            arguments: {
              question: "best_customers",
              org_id: "org_matrix_tenant_2",
            },
          },
        }),
      });
      const injectedRes = await worker.fetch(injectedReq, env, {} as ExecutionContext);
      expect(injectedRes.status).toBe(200);
      const injectedBody = parseMcp(await injectedRes.text());
      expect(injectedBody.result.structuredContent.orgId).toBe(orgA);
      expect(JSON.stringify(injectedBody.result)).not.toContain("Secret Other Customer");
    });

    it("passes tenant context to resources and enforces RLS on sales://summary", async () => {
      const resReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${tokenForOrgA}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 30,
          method: "resources/read",
          params: { uri: "sales://summary" },
        }),
      });
      const res = await worker.fetch(resReq, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      expect(body.error).toBeUndefined();
      const parsed = JSON.parse(body.result.contents[0].text);
      expect(parsed.orgId).toBe(orgA);
      expect(parsed.metrics.total_orders).toBe(0);
    });

    it("passes tenant context to prompts without accepting org_id or user_id arguments", async () => {
      const promptReq = new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${tokenForOrgA}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 31,
          method: "prompts/get",
          params: { name: "analyze_sales", arguments: { focus: "revenue" } },
        }),
      });
      const res = await worker.fetch(promptReq, env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = parseMcp(await res.text());
      expect(body.result.messages[0].content.text).toContain(orgA);
      expect(body.result.messages[0].content.text).toContain("role: admin");
    });
  });
});
