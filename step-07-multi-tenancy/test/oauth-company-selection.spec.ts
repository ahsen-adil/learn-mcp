import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { authenticateMcpRequest } from "../src/auth.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";

function extractCookieHeader(res: Response): string {
  const raw = res.headers.get("set-cookie");
  if (!raw) return "";
  // Extract cookie name=value pairs from Set-Cookie header(s)
  const parts: string[] = [];
  for (const segment of raw.split(/,(?=[^;]+=[^;]+)/)) {
    const nameVal = segment.split(";")[0]?.trim();
    if (nameVal && nameVal.includes("=")) {
      parts.push(nameVal);
    }
  }
  return parts.join("; ");
}

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("Step 07 OAuth /select-company flow, session persistence, consent, and token-to-company binding", () => {
  const orgA = "org_oauth_sel_alpha";
  const orgB = "org_oauth_sel_beta";
  const userEmail = "oauth-multi@stockroom.local";
  const userPassword = "StrongPassword123!";
  let userId = "";
  let clientId = "";
  let sessionCookie = "";

  const baseURL = env.BETTER_AUTH_URL || "http://localhost";
  const resource = `${baseURL}/mcp`;
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";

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

    // Sign up a real user via Better Auth so password hashing and session cookies are authentic
    const signUpRes = await worker.fetch(
      new Request("http://localhost/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
        },
        body: JSON.stringify({
          name: "OAuth Multi User",
          email: userEmail,
          password: userPassword,
        }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(signUpRes.status).toBe(200);
    const signUpData = (await signUpRes.json()) as { user: { id: string } };
    userId = signUpData.user.id;
    sessionCookie = extractCookieHeader(signUpRes);
    expect(sessionCookie).toContain("session_token=");

    // Remove auto-created personal workspace so the user has exactly our two test companies
    await env.DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(userId).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(orgA, "Alpha Distributors", "alpha-oauth-sel", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(orgB, "Beta Retailers", "beta-oauth-sel", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(orgA).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(orgB).run();

    await env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_oauth_sel_a", orgA, userId, "admin", now).run();

    await env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_oauth_sel_b", orgB, userId, "member", now).run();

    // Register an OAuth public client via DCR
    const dcrRes = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Regression Test MCP Client",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
        }),
      }),
      env,
      {} as ExecutionContext
    );
    if (!dcrRes.ok) {
      throw new Error(`DCR failed (${dcrRes.status}): ${await dcrRes.text()}`);
    }
    const dcrData = (await dcrRes.json()) as { client_id: string };
    clientId = dcrData.client_id;
    expect(clientId).toBeTruthy();
  });

  async function runOAuthFlowForCompany(companyId: string, state: string): Promise<string> {
    const codeVerifier = `verifier_${companyId}_${crypto.randomUUID()}`;
    const codeChallenge = await sha256Base64Url(codeVerifier);

    // 1. Start OAuth authorize -> should redirect to /select-company
    const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "openid profile email");
    authUrl.searchParams.set("resource", resource);
    authUrl.searchParams.set("state", state);

    const authRes = await worker.fetch(
      new Request(authUrl.toString(), {
        method: "GET",
        headers: { cookie: sessionCookie },
      }),
      env,
      {} as ExecutionContext
    );
    expect(authRes.status).toBe(302);
    const selectLocation = authRes.headers.get("location");
    expect(selectLocation).toBeTruthy();
    const selectUrl = new URL(selectLocation!, "http://localhost");
    expect(selectUrl.pathname).toBe("/select-company");
    const selectOAuthQuery = selectUrl.search.slice(1);
    expect(selectOAuthQuery).toContain("sig=");

    // 2. Persist active company on the session
    const setActiveRes = await worker.fetch(
      new Request("http://localhost/api/auth/organization/set-active", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          cookie: sessionCookie,
        },
        body: JSON.stringify({ organizationId: companyId }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(setActiveRes.status).toBe(200);

    const dbSession = await env.DB.prepare(
      `SELECT activeOrganizationId FROM session WHERE userId = ? ORDER BY createdAt DESC LIMIT 1`
    ).bind(userId).first<{ activeOrganizationId: string | null }>();
    expect(dbSession?.activeOrganizationId).toBe(companyId);

    // 3. Resume OAuth via /api/auth/oauth2/continue WITH oauth_query -> must advance to /consent (not loop to /select-company)
    const continueRes = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/continue", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          postLogin: true,
          oauth_query: selectOAuthQuery,
        }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(continueRes.status).toBe(200);
    const continueData = (await continueRes.json()) as { redirect?: boolean; url?: string; redirectURI?: string };
    const nextTarget = continueData.url || continueData.redirectURI;
    expect(nextTarget).toBeTruthy();

    const consentUrl = new URL(nextTarget!, "http://localhost");
    expect(consentUrl.pathname).toBe("/consent");
    expect(consentUrl.searchParams.get("ba_pl")).toBeTruthy();

    // 4. Submit consent -> must return callback redirect with authorization code
    const consentRes = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/consent", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: consentUrl.search.slice(1),
        }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(consentRes.status).toBe(200);
    const consentData = (await consentRes.json()) as { redirect?: boolean; url?: string; redirectURI?: string };
    const callbackTarget = consentData.url || consentData.redirectURI;
    expect(callbackTarget).toBeTruthy();

    const callbackUrl = new URL(callbackTarget!);
    expect(callbackUrl.origin + callbackUrl.pathname).toBe(redirectUri);
    expect(callbackUrl.searchParams.get("state")).toBe(state);
    const code = callbackUrl.searchParams.get("code");
    expect(code).toBeTruthy();

    // 5. Exchange code for access token
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier,
      resource,
    });
    const tokenRes = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: tokenBody.toString(),
      }),
      env,
      {} as ExecutionContext
    );
    expect(tokenRes.status).toBe(200);
    const tokenData = (await tokenRes.json()) as { access_token: string };
    expect(tokenData.access_token).toBeTruthy();
    return tokenData.access_token;
  }

  it("serves /select-company script that forwards oauth_query and does not loop back to /authorize on error", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/select-company?client_id=abc&sig=xyz", { method: "GET" }),
      env,
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("oauth_query: oauthQuery");
    expect(html).toContain("credentials: 'same-origin'");
    expect(html).not.toContain("window.location.href = '/api/auth/oauth2/authorize' + FWD");
  });

  it("rejects /api/auth/oauth2/continue without oauth_query with 400 missing oauth query", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/continue", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          cookie: sessionCookie,
        },
        body: JSON.stringify({ postLogin: true }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(res.status).toBe(400);
  });

  it("completes /select-company -> /consent -> token binding for both Company A and Company B without looping", async () => {
    const tokenA = await runOAuthFlowForCompany(orgA, "state_company_a");
    const authA = await authenticateMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${tokenA}` },
      }),
      env
    );
    expect(authA.success).toBe(true);
    if (authA.success) {
      expect(authA.auth.userId).toBe(userId);
      expect(authA.auth.orgId).toBe(orgA);
      expect(authA.auth.role).toBe("admin");
    }

    // Reconnect in the same session and pick Company B
    const tokenB = await runOAuthFlowForCompany(orgB, "state_company_b");
    const authB = await authenticateMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${tokenB}` },
      }),
      env
    );
    expect(authB.success).toBe(true);
    if (authB.success) {
      expect(authB.auth.userId).toBe(userId);
      expect(authB.auth.orgId).toBe(orgB);
      expect(authB.auth.role).toBe("member");
    }

    // Token A must remain bound to Company A even after session activeOrganizationId changed to Company B
    const authAAfter = await authenticateMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${tokenA}` },
      }),
      env
    );
    expect(authAAfter.success).toBe(true);
    if (authAAfter.success) {
      expect(authAAfter.auth.orgId).toBe(orgA);
      expect(authAAfter.auth.role).toBe("admin");
    }
  });
});
