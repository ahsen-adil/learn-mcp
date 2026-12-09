import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { getDb } from "../src/db.js";
import { tenantKey } from "../src/tenant.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";

describe("Step 07 Prompt 5: list_my_companies, company settings (Neon + KV), and member management", () => {
  const orgA = "org_p5_alpha";
  const orgB = "org_p5_beta";

  const adminUserId = "user_p5_admin";
  const memberUserId = "user_p5_member";
  const adminEmail = "p5-admin@stockroom.local";
  const memberEmail = "p5-member@stockroom.local";

  const adminTokenOrgA = "token_p5_admin_orga";
  const memberTokenOrgA = "token_p5_member_orga";
  const adminTokenOrgB = "token_p5_admin_orgb";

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

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(orgA, "P5 Alpha Co", "p5-alpha", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(orgB, "P5 Beta Co", "p5-beta", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(orgA).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(orgB).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`
    ).bind("oc_p5", "client_p5_mcp", "P5 Test Client", JSON.stringify(["http://localhost/cb"])).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(adminUserId, "P5 Admin", adminEmail, 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(memberUserId, "P5 Member", memberEmail, 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_p5_admin_a", orgA, adminUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_p5_admin_b", orgB, adminUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_p5_member_a", orgA, memberUserId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_p5_admin_a", adminTokenOrgA, "client_p5_mcp", adminUserId, orgA, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_p5_admin_b", adminTokenOrgB, "client_p5_mcp", adminUserId, orgB, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_p5_member_a", memberTokenOrgA, "client_p5_mcp", memberUserId, orgA, future, now, "openid").run();

    await env.SETTINGS_KV.delete(tenantKey({ orgId: orgA }, "settings"));
    await env.SETTINGS_KV.delete(tenantKey({ orgId: orgB }, "settings"));

    const sql = getDb(env.DATABASE_URL);
    await sql`DELETE FROM company_settings WHERE org_id IN (${orgA}, ${orgB});`;
  });

  afterAll(async () => {
    const sql = getDb(env.DATABASE_URL);
    await sql`DELETE FROM company_settings WHERE org_id IN (${orgA}, ${orgB});`;
  });

  it("exposes expected annotations and no org_id/user_id inputs on the new tools", async () => {
    const { status, body } = await callMcp(adminTokenOrgA, 1, "tools/list");
    expect(status).toBe(200);
    const tools = body.result.tools as Array<{
      name: string;
      annotations?: Record<string, boolean>;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("list_my_companies")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_company_settings")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("update_company_settings")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("update_company_settings")?.annotations?.idempotentHint).toBe(true);
    expect(byName.get("invite_member")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("remove_member")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("remove_member")?.annotations?.destructiveHint).toBe(true);

    for (const name of [
      "list_my_companies",
      "get_company_settings",
      "update_company_settings",
      "invite_member",
      "remove_member",
    ]) {
      const props = Object.keys(byName.get(name)?.inputSchema?.properties ?? {});
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("user_id");
      expect(props).not.toContain("userId");
    }
  });

  it("list_my_companies lists memberships and instructs user to reconnect to switch companies", async () => {
    const res = await callMcp(adminTokenOrgA, 2, "tools/call", {
      name: "list_my_companies",
      arguments: {},
    });
    expect(res.status).toBe(200);
    const sc = res.body.result.structuredContent;
    expect(sc.current_org_id).toBe(orgA);
    expect(sc.switching_instruction.toLowerCase()).toContain("reconnect");
    expect(sc.companies.length).toBe(2);

    const cur = sc.companies.find((c: any) => c.org_id === orgA);
    const other = sc.companies.find((c: any) => c.org_id === orgB);
    expect(cur.is_current).toBe(true);
    expect(other.is_current).toBe(false);
  });

  it("caches company settings in Workers KV under tenantKey(ctx, 'settings') and clears on admin update", async () => {
    // 1. First read: no DB row yet -> returns default and populates KV
    const first = await callMcp(adminTokenOrgA, 3, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(first.status).toBe(200);
    expect(first.body.result.structuredContent).toEqual({
      org_id: orgA,
      currency: "USD",
      fiscal_year_start: 1,
      sales_threshold: 10000,
      source: "default",
    });

    const cachedRaw = await env.SETTINGS_KV.get(tenantKey({ orgId: orgA }, "settings"), "json");
    expect(cachedRaw).toMatchObject({ org_id: orgA, currency: "USD" });

    // 2. Second read: served from KV cache
    const second = await callMcp(memberTokenOrgA, 4, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(second.body.result.structuredContent.source).toBe("kv_cache");

    // 3. Non-admin member cannot update settings -> 403 Forbidden
    const denied = await callMcp(memberTokenOrgA, 5, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "EUR" },
    });
    expect(denied.status).toBe(200);
    expect(denied.body.result.isError).toBe(true);
    expect(denied.body.result.structuredContent.error.status).toBe(403);

    // 4. Admin updates settings -> persisted in Neon with RLS and KV cache cleared
    const updated = await callMcp(adminTokenOrgA, 6, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "EUR", fiscal_year_start: 4, sales_threshold: 25000 },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.result.isError).toBeFalsy();
    expect(updated.body.result.structuredContent.cache_cleared).toBe(true);
    expect(updated.body.result.structuredContent.settings).toEqual({
      org_id: orgA,
      currency: "EUR",
      fiscal_year_start: 4,
      sales_threshold: 25000,
    });

    // KV entry was cleared on update
    const afterDelete = await env.SETTINGS_KV.get(tenantKey({ orgId: orgA }, "settings"));
    expect(afterDelete).toBeNull();

    // 5. Next read loads updated values from Neon database and re-caches
    const third = await callMcp(memberTokenOrgA, 7, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(third.body.result.structuredContent).toEqual({
      org_id: orgA,
      currency: "EUR",
      fiscal_year_start: 4,
      sales_threshold: 25000,
      source: "database",
    });

    // 6. Company B remains isolated and still sees its own defaults
    const orgBRes = await callMcp(adminTokenOrgB, 8, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(orgBRes.body.result.structuredContent.org_id).toBe(orgB);
    expect(orgBRes.body.result.structuredContent.currency).toBe("USD");
  });

  it("invites and removes members via Better Auth organization plugin, enforcing 403 for members and revoking access on next call", async () => {
    // 1. Non-admin member cannot invite or remove -> 403
    const memberInvite = await callMcp(memberTokenOrgA, 9, "tools/call", {
      name: "invite_member",
      arguments: { email: "new-hire@stockroom.local", role: "member" },
    });
    expect(memberInvite.body.result.isError).toBe(true);
    expect(memberInvite.body.result.structuredContent.error.status).toBe(403);

    const memberRemove = await callMcp(memberTokenOrgA, 10, "tools/call", {
      name: "remove_member",
      arguments: { email: adminEmail },
    });
    expect(memberRemove.body.result.isError).toBe(true);
    expect(memberRemove.body.result.structuredContent.error.status).toBe(403);

    // 2. Admin invites a new member via Better Auth
    const inviteRes = await callMcp(adminTokenOrgA, 11, "tools/call", {
      name: "invite_member",
      arguments: { email: "new-hire@stockroom.local", role: "member" },
    });
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.body.result.isError).toBeFalsy();
    expect(inviteRes.body.result.structuredContent.success).toBe(true);
    expect(inviteRes.body.result.structuredContent.invitation.email).toBe("new-hire@stockroom.local");

    const invRow = await env.DB.prepare(
      `SELECT email, role, status FROM invitation WHERE organizationId = ? AND email = ?`
    ).bind(orgA, "new-hire@stockroom.local").first<{ email: string; role: string; status: string }>();
    expect(invRow).toEqual({
      email: "new-hire@stockroom.local",
      role: "member",
      status: "pending",
    });

    // 3. Admin removes member via Better Auth -> member loses access on next call
    // Step 16: remove_member asks for a confirmation first; the retry sends back the token and the typed email.
    const removeAsk = await callMcp(adminTokenOrgA, 12, "tools/call", {
      name: "remove_member",
      arguments: { email: memberEmail },
    });
    expect(removeAsk.body.result.structuredContent.confirmation_required).toBe(true);
    const removeRes = await callMcp(adminTokenOrgA, 13, "tools/call", {
      name: "remove_member",
      arguments: {
        email: memberEmail,
        confirmation_token: removeAsk.body.result.structuredContent.requestState,
        confirm_text: memberEmail,
      },
    });
    expect(removeRes.status).toBe(200);
    expect(removeRes.body.result.isError).toBeFalsy();
    expect(removeRes.body.result.structuredContent.removed_email).toBe(memberEmail);

    // Member's very next /mcp call is rejected with 403
    const nextCall = await callMcp(memberTokenOrgA, 13, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(nextCall.status).toBe(403);
  });
});
