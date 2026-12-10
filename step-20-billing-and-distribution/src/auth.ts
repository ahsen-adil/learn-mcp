import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { importJWK, jwtVerify } from "jose";
import { resolveTenantMembership, type TenantContext } from "./tenant.js";

export type { TenantContext } from "./tenant.js";

/**
 * Validates that BETTER_AUTH_SECRET is configured with sufficient entropy.
 * Requires at least 32 characters and rejects known dummy placeholder values.
 */
export function isValidAuthSecret(secret?: string): boolean {
  if (!secret) return false;
  if (secret.length < 32) return false;
  if (secret === "your_32_character_random_secret_here_replace_me") return false;
  return true;
}

/**
 * Returns standard CORS headers for MCP and auth discovery responses.
 * Exposes WWW-Authenticate so browser clients (such as claude.ai) can read 401 discovery metadata.
 */
export function getCorsHeaders(request?: Request): Record<string, string> {
  const origin = request?.headers.get("Origin");
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Content-Type",
    "Access-Control-Max-Age": "86400",
    ...(origin ? { Vary: "Origin" } : {}),
  };
}

/**
 * Creates and configures Better Auth for Cloudflare Workers with D1.
 */
export function createAuth(env: Env, requestUrl?: string) {
  if (!isValidAuthSecret(env.BETTER_AUTH_SECRET)) {
    throw new Error("BETTER_AUTH_SECRET is not configured or does not meet security requirements (minimum 32 characters)");
  }
  const url = requestUrl ? new URL(requestUrl) : undefined;
  const baseURL = env.BETTER_AUTH_URL || (url ? url.origin : "http://localhost:8787");
  const secret = env.BETTER_AUTH_SECRET!;
  const localOrigins =
    url && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
      ? [url.origin]
      : [];

  return betterAuth({
    database: env.DB,
    baseURL,
    secret,
    trustedOrigins: Array.from(
      new Set([
        baseURL,
        ...localOrigins,
        "https://claude.ai",
        "https://chatgpt.com",
      ])
    ),
    emailAndPassword: {
      enabled: true,
    },
    plugins: [
      jwt(),
      organization({
        creatorRole: "admin",
      }),
      sso({
        organizationProvisioning: {
          disabled: false,
          defaultRole: "member",
        },
      }),
      mcp({
        resource: `${baseURL}/mcp`,
        loginPage: "/login",
        consentPage: "/consent",
        // DCR fallback enabled for clients (such as ChatGPT) that do not yet use CIMD
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, isContinuation }) => {
            if (isContinuation) return false;
            const memberships = await env.DB.prepare(
              `SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 2`
            ).bind(user.id).all<{ organizationId: string }>();
            // Prompt users with multiple companies to choose which company this token represents
            return (memberships.results?.length ?? 0) > 1;
          },
          consentReferenceId: async ({ user, session }) => {
            const activeOrgId = (session as { activeOrganizationId?: string | null })?.activeOrganizationId;
            if (activeOrgId) {
              const valid = await env.DB.prepare(
                `SELECT organizationId FROM member WHERE userId = ? AND organizationId = ?`
              ).bind(user.id, activeOrgId).first<{ organizationId: string }>();
              if (!valid) {
                throw new Error("Selected company is not an active membership for this user");
              }
              return valid.organizationId;
            }
            const memberships = await env.DB.prepare(
              `SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 2`
            ).bind(user.id).all<{ organizationId: string }>();
            const rows = memberships.results ?? [];
            if (rows.length === 1) {
              return rows[0].organizationId;
            }
            throw new Error("A company must be selected when authorizing an MCP connection");
          },
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};
          if (referenceId) {
            const memberRow = await env.DB.prepare(
              `SELECT organizationId FROM member WHERE userId = ? AND organizationId = ?`
            ).bind(user.id, referenceId).first<{ organizationId: string }>();
            return memberRow ? { org_id: memberRow.organizationId } : {};
          }
          // Single-org fallback only when user belongs to exactly one company
          const memberships = await env.DB.prepare(
            `SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 2`
          ).bind(user.id).all<{ organizationId: string }>();
          const rows = memberships.results ?? [];
          return rows.length === 1 ? { org_id: rows[0].organizationId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource: async (input, init) => {
          const urlStr = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
          const parsed = new URL(urlStr);
          // Strict scheme check: Client metadata documents must be HTTPS (or localhost for development)
          if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
            throw new Error(`Insecure client metadata document scheme: ${parsed.protocol}. Only HTTPS or localhost allowed.`);
          }
          const headers = new Headers(init?.headers);
          if (!headers.has("User-Agent")) {
            headers.set("User-Agent", "learn-mcp-step-07/1.0");
          }
          return fetch(input, { ...init, headers });
        },
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            const orgId = crypto.randomUUID();
            const orgName = `${user.name || user.email.split("@")[0]}'s Workspace`;
            const orgSlug = `org-${user.id.slice(0, 8)}-${Date.now().toString(36)}`;
            const now = new Date().toISOString();

            // Auto-create personal company on first sign-in
            await env.DB.prepare(
              `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
            ).bind(orgId, orgName, orgSlug, now).run();

            // Register default shared-tier routing for the new company
            await env.DB.prepare(
              `INSERT OR IGNORE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
            ).bind(orgId).run();

            // Assign user as admin in company
            const memberId = crypto.randomUUID();
            await env.DB.prepare(
              `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
            ).bind(memberId, orgId, user.id, "admin", now).run();
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

function base64UrlDecode(str: string): Uint8Array {
  let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) {
    base64 += "=";
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Hashes an opaque OAuth token using SHA-256 + unpadded base64url, matching
 * @better-auth/oauth-provider's default `storeTokens: "hashed"` format.
 */
async function hashOpaqueToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Validates the incoming Bearer token on /mcp, checks company tenant context,
 * and looks up user role on every request in the member table.
 */
export async function authenticateMcpRequest(
  request: Request,
  env: Env
): Promise<{ success: true; auth: TenantContext } | { success: false; response: Response }> {
  const corsHeaders = getCorsHeaders(request);

  if (!isValidAuthSecret(env.BETTER_AUTH_SECRET)) {
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Server configuration error: Authentication is not configured",
          },
          id: null,
        }),
        {
          status: 500,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders,
          },
        }
      ),
    };
  }

  const url = new URL(request.url);
  const baseURL = env.BETTER_AUTH_URL || url.origin;
  const resourceMetadataUrl = `${baseURL}/.well-known/oauth-protected-resource`;

  const authHeader = request.headers.get("Authorization");
  const authMatch = authHeader ? authHeader.match(/^Bearer\s+(.+)$/i) : null;

  if (!authMatch) {
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Unauthorized: Missing or invalid bearer token",
          },
          id: null,
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
            ...corsHeaders,
          },
        }
      ),
    };
  }

  const token = authMatch[1].trim();
  if (!token || token.length < 8 || token.length > 4096) {
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Unauthorized: Empty bearer token",
          },
          id: null,
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer error="invalid_token", error_description="Empty token", resource_metadata="${resourceMetadataUrl}"`,
            ...corsHeaders,
          },
        }
      ),
    };
  }

  let userId: string | null = null;
  let tokenOrgId: string | null = null;

  // 1. Try JWT verification if format matches header.payload.signature
  const parts = token.split(".");
  if (parts.length === 3) {
    try {
      const headerStr = new TextDecoder().decode(base64UrlDecode(parts[0]));
      const header = JSON.parse(headerStr);
      if (header.kid) {
        const jwkRow = await env.DB.prepare(
          `SELECT publicKey, alg, expiresAt FROM jwks WHERE id = ?`
        ).bind(header.kid).first<{ publicKey: string; alg: string; expiresAt: string | null }>();

        const isKeyExpired = jwkRow?.expiresAt ? new Date(jwkRow.expiresAt) <= new Date() : false;

        if (jwkRow && !isKeyExpired) {
          const alg = jwkRow.alg || "EdDSA";
          const publicKey = await importJWK(JSON.parse(jwkRow.publicKey), alg);
          const { payload } = await jwtVerify(token, publicKey, {
            audience: `${baseURL}/mcp`,
            algorithms: [alg],
          });
          if (payload.sub) {
            // Check if token was revoked in oauthAccessToken
            const revokedRow = await env.DB.prepare(
              `SELECT revoked FROM oauthAccessToken WHERE token = ?`
            ).bind(token).first<{ revoked: string | null }>();

            if (!revokedRow || !revokedRow.revoked) {
              userId = payload.sub;
              tokenOrgId = (payload.org_id as string) || (payload.orgId as string) || null;
            }
          }
        }
      }
    } catch {
      // JWT verification failed or key not yet initialized; fallback to database lookup
    }
  }

  // 2. Check oauthAccessToken table (OAuth 2.1 access tokens — supports both hashed and plaintext)
  if (!userId) {
    try {
      const hashedToken = await hashOpaqueToken(token);
      const oauthRow = await env.DB.prepare(
        `SELECT userId, clientId, expiresAt, revoked, resources, referenceId FROM oauthAccessToken WHERE token = ? OR token = ?`
      ).bind(token, hashedToken).first<{
        userId: string | null;
        clientId: string;
        expiresAt: string;
        revoked: string | null;
        resources: string | null;
        referenceId: string | null;
      }>();

      if (oauthRow && !oauthRow.revoked && new Date(oauthRow.expiresAt) > new Date() && oauthRow.userId) {
        let clientValid = true;
        if (oauthRow.clientId) {
          const clientRow = await env.DB.prepare(
            `SELECT disabled FROM oauthClient WHERE clientId = ?`
          ).bind(oauthRow.clientId).first<{ disabled: number | null }>();
          if (clientRow && clientRow.disabled) {
            clientValid = false;
          }
        }

        // Step 16: fail closed on the audience. A token must name this server's /mcp as its
        // resource (RFC 8707). A token with no resource, or one issued for another server,
        // is refused. Before, a token with no resource recorded was accepted anywhere.
        let resourceValid = false;
        if (oauthRow.resources) {
          try {
            const allowedResources = JSON.parse(oauthRow.resources);
            resourceValid = Array.isArray(allowedResources) && allowedResources.includes(`${baseURL}/mcp`);
          } catch {
            resourceValid = oauthRow.resources.includes(`${baseURL}/mcp`);
          }
        }

        if (clientValid && resourceValid) {
          userId = oauthRow.userId;
          // Bind opaque OAuth access token strictly to its issued company (referenceId)
          if (oauthRow.referenceId) {
            tokenOrgId = oauthRow.referenceId;
          }
        }
      }
    } catch {
      // Table check fallback
    }
  }

  // 3. Check session table (for session tokens)
  if (!userId) {
    try {
      const sessionRow = await env.DB.prepare(
        `SELECT userId, activeOrganizationId, expiresAt FROM session WHERE token = ?`
      ).bind(token).first<{ userId: string; activeOrganizationId: string | null; expiresAt: string }>();

      if (sessionRow && new Date(sessionRow.expiresAt) > new Date()) {
        userId = sessionRow.userId;
        if (sessionRow.activeOrganizationId) {
          tokenOrgId = sessionRow.activeOrganizationId;
        }
      }
    } catch {
      // Session check fallback
    }
  }

  if (!userId) {
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Unauthorized: Invalid or expired access token",
          },
          id: null,
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer error="invalid_token", error_description="Invalid or expired access token", resource_metadata="${resourceMetadataUrl}"`,
            ...corsHeaders,
          },
        }
      ),
    };
  }

  // 4. Require company from the verified token (no guessing), then verify active membership,
  // current role, and isolation tier against the database on EVERY request.
  if (!tokenOrgId) {
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Forbidden: Token is not bound to a company",
          },
          id: null,
        }),
        {
          status: 403,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders,
          },
        }
      ),
    };
  }

  const tenant = await resolveTenantMembership(env.DB, userId, tokenOrgId);

  // If user is not an active member of the company (e.g. removed mid-session)
  if (!tenant) {
    return {
      success: false,
      response: new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Forbidden: You are not a member of this company or membership has been revoked",
          },
          id: null,
        }),
        {
          status: 403,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders,
          },
        }
      ),
    };
  }

  return {
    success: true,
    auth: tenant,
  };
}

async function signCookieValue(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  const sigBytes = new Uint8Array(sigBuffer);
  let binary = "";
  for (let i = 0; i < sigBytes.length; i++) {
    binary += String.fromCharCode(sigBytes[i]);
  }
  return `${value}.${btoa(binary)}`;
}

/**
 * Runs a Better Auth server API call (such as organization invite/remove)
 * on behalf of an already-verified MCP `TenantContext` by minting a short-lived
 * signed session cookie and cleaning it up immediately afterward.
 */
export async function withAuthSessionHeaders<T>(
  env: Env,
  auth: Auth,
  tenant: TenantContext,
  fn: (headers: Headers) => Promise<T>
): Promise<T> {
  const sessionId = crypto.randomUUID();
  const sessionToken = `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, "");
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();

  await env.DB.prepare(
    `INSERT INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(sessionId, sessionToken, tenant.userId, tenant.orgId, expiresAt, now, now)
    .run();

  try {
    const authCtx = await auth.$context;
    const cookieName = authCtx.authCookies.sessionToken.name;
    const signedValue = await signCookieValue(sessionToken, env.BETTER_AUTH_SECRET);
    const headers = new Headers();
    headers.set("Cookie", `${cookieName}=${encodeURIComponent(signedValue)}`);
    if (env.BETTER_AUTH_URL) {
      headers.set("Origin", env.BETTER_AUTH_URL);
    }
    return await fn(headers);
  } finally {
    await env.DB.prepare(`DELETE FROM session WHERE id = ?`).bind(sessionId).run();
  }
}

