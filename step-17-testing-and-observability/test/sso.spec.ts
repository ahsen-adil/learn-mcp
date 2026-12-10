import { describe, it, expect, beforeAll, vi } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { createAuth } from "../src/auth.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";

describe("Step 07 Prompt 6: Per-company OIDC SSO linked to organization", () => {
  const orgId = "org_sso_acme";
  const otherOrgId = "org_sso_other";
  const adminUserId = "user_sso_admin";
  const memberUserId = "user_sso_member";
  const dualUserId = "user_sso_dual";

  const adminToken = "token_sso_admin";
  const memberToken = "token_sso_member";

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
    return { status: res.status, body: parseMcp(await res.text()) };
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
    ).bind(orgId, "Acme SSO Corp", "acme-sso", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(otherOrgId, "Other Corp", "other-corp", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`
    ).bind("oc_sso", "client_sso_mcp", "SSO Test Client", JSON.stringify(["http://localhost/cb"])).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(adminUserId, "SSO Admin", "sso-admin@acme.test", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(memberUserId, "SSO Member", "sso-member@acme.test", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(dualUserId, "Dual Org Staff", "dual@acme.test", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_sso_admin", orgId, adminUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_sso_member", orgId, memberUserId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_dual_1", orgId, dualUserId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_dual_2", otherOrgId, dualUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-17.learn-mcp-ahsen.workers.dev/mcp"]', "oat_sso_admin", adminToken, "client_sso_mcp", adminUserId, orgId, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-17.learn-mcp-ahsen.workers.dev/mcp"]', "oat_sso_member", memberToken, "client_sso_mcp", memberUserId, orgId, future, now, "openid").run();
  });

  it("configures Better Auth SSO plugin with organizationProvisioning defaultRole='member'", async () => {
    const auth = createAuth(env, "http://localhost");
    const ctx = await auth.$context;
    const ssoPlugin = ctx.options.plugins?.find((p) => p.id === "sso") as
      | { options?: { organizationProvisioning?: { disabled?: boolean; defaultRole?: string } } }
      | undefined;

    expect(ssoPlugin).toBeDefined();
    expect(ssoPlugin?.options?.organizationProvisioning?.disabled).toBe(false);
    expect(ssoPlugin?.options?.organizationProvisioning?.defaultRole).toBe("member");
  });

  it("allows an admin (and blocks a member with 403) to link an OIDC provider to their organization", async () => {
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url === "https://idp.acme.test/.well-known/openid-configuration") {
        return new Response(
          JSON.stringify({
            issuer: "https://idp.acme.test",
            authorization_endpoint: "https://idp.acme.test/oauth2/authorize",
            token_endpoint: "https://idp.acme.test/oauth2/token",
            userinfo_endpoint: "https://idp.acme.test/oauth2/userinfo",
            jwks_uri: "https://idp.acme.test/.well-known/jwks.json",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return origFetch(input, init);
    });

    try {
      const denied = await callMcp(memberToken, 1, "tools/call", {
        name: "register_company_sso",
        arguments: {
          provider_id: "acme-oidc",
          domain: "acme.test",
          issuer: "https://idp.acme.test",
          discovery_endpoint: "https://idp.acme.test/.well-known/openid-configuration",
          client_id: "acme-client-id",
          client_secret: "acme-client-secret",
        },
      });
      expect(denied.body.result.isError).toBe(true);
      expect(denied.body.result.structuredContent.error.status).toBe(403);

      const res = await callMcp(adminToken, 2, "tools/call", {
        name: "register_company_sso",
        arguments: {
          provider_id: "acme-oidc",
          domain: "acme.test",
          issuer: "https://idp.acme.test",
          discovery_endpoint: "https://idp.acme.test/.well-known/openid-configuration",
          client_id: "acme-client-id",
          client_secret: "acme-client-secret",
          skip_discovery: true,
          authorization_endpoint: "https://idp.acme.test/oauth2/authorize",
          token_endpoint: "https://idp.acme.test/oauth2/token",
          jwks_endpoint: "https://idp.acme.test/.well-known/jwks.json",
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.result.isError).toBeFalsy();
      expect(res.body.result.structuredContent).toEqual({
        success: true,
        provider: {
          provider_id: "acme-oidc",
          domain: "acme.test",
          issuer: "https://idp.acme.test",
          organization_id: orgId,
          default_role: "member",
        },
      });

      const row = await env.DB.prepare(
        `SELECT providerId, domain, issuer, organizationId FROM ssoProvider WHERE providerId = ?`
      )
        .bind("acme-oidc")
        .first<{ providerId: string; domain: string; issuer: string; organizationId: string }>();

      expect(row).toEqual({
        providerId: "acme-oidc",
        domain: "acme.test",
        issuer: "https://idp.acme.test",
        organizationId: orgId,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("prompts users belonging to two companies to select a company after sign-in", async () => {
    const auth = createAuth(env, "http://localhost");
    const ctx = await auth.$context;
    const mcpPlugin = ctx.options.plugins?.find((p) => p.id === "oauth-provider") as
      | {
          options?: {
            postLogin?: {
              shouldRedirect: (arg: { user: { id: string }; isContinuation: boolean }) => Promise<boolean>;
            };
          };
        }
      | undefined;

    expect(mcpPlugin).toBeDefined();

    const shouldRedirectDual = await mcpPlugin?.options?.postLogin?.shouldRedirect({
      user: { id: dualUserId },
      isContinuation: false,
    });
    expect(shouldRedirectDual).toBe(true);

    const shouldRedirectSingle = await mcpPlugin?.options?.postLogin?.shouldRedirect({
      user: { id: memberUserId },
      isContinuation: false,
    });
    expect(shouldRedirectSingle).toBe(false);
  });
});
