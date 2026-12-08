/**
 * Multi-tenant context resolution, role guards, and tenant-scoped naming helpers.
 *
 * Security invariants:
 * 1. The company (`orgId`) comes ONLY from the verified token (JWT `org_id` claim,
 *    opaque OAuth `referenceId`, or session `activeOrganizationId`). Never from tool input.
 * 2. A token speaks for one company for its entire lifetime.
 * 3. Membership and role are re-checked against D1 on EVERY request so removed members
 *    and demoted admins lose access immediately on the next call.
 */

export type TenantRole = "member" | "admin";
export type TenantTier = "shared" | "dedicated";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: TenantRole;
  tier: TenantTier;
}

export interface TenantRecord {
  orgId: string;
  tier: TenantTier;
  databaseBindingName: string | null;
}

/**
 * Envelope attached to background queue messages, Workflow runs, MCP tasks, and events
 * so async handlers can re-verify tenant membership before acting.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export class TenantPermissionError extends Error {
  public readonly status = 403;

  constructor(message = "Forbidden: Administrator role required for this action") {
    super(message);
    this.name = "TenantPermissionError";
  }
}

/**
 * Enforces that the active tenant context carries the `admin` role.
 * Throws `TenantPermissionError` when called by a non-admin member.
 */
export function requireAdmin(ctx: Pick<TenantContext, "role">): void {
  if (ctx.role !== "admin") {
    throw new TenantPermissionError();
  }
}

function assertNonEmptySegment(value: string, label: string): void {
  if (!value || !value.trim()) {
    throw new Error(`Invalid tenant ${label}: must be a non-empty string`);
  }
}

/**
 * Builds a tenant-scoped Workers KV or cache key: `org:<orgId>:<part1>:<part2>...`
 * Ensures two companies can never collide in shared KV namespaces.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  assertNonEmptySegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key part");
  }
  for (const part of parts) {
    assertNonEmptySegment(part, "key part");
  }
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/**
 * Builds a deterministic Durable Object name from verified tenant context.
 * Defaults to per-user isolation (`org:<orgId>:user:<userId>`), or company-wide (`org:<orgId>`).
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "org" = "user"
): string {
  assertNonEmptySegment(ctx.orgId, "orgId");
  if (scope === "org") {
    return `org:${ctx.orgId}`;
  }
  assertNonEmptySegment(ctx.userId, "userId");
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * Creates a `TenantEnvelope` from verified context for queues, Workflows, tasks, and events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID()
): TenantEnvelope {
  assertNonEmptySegment(ctx.orgId, "orgId");
  assertNonEmptySegment(ctx.userId, "userId");
  assertNonEmptySegment(requestId, "requestId");
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId,
  };
}

/**
 * Resolves a company's isolation tier (`shared` vs `dedicated`) and Hyperdrive binding name.
 * Checks the `tenants` table if present, then falls back to `organization.metadata`.
 */
export async function resolveTenantRecord(
  db: D1Database,
  orgId: string,
  orgMetadata?: string | null
): Promise<TenantRecord> {
  try {
    const tenantRow = await db
      .prepare(`SELECT tier, database_binding_name FROM tenants WHERE org_id = ?`)
      .bind(orgId)
      .first<{ tier: string; database_binding_name: string | null }>();
    if (tenantRow?.tier === "dedicated" || tenantRow?.tier === "enterprise") {
      return {
        orgId,
        tier: "dedicated",
        databaseBindingName: tenantRow.database_binding_name?.trim() || null,
      };
    }
    if (tenantRow?.tier === "shared") {
      return {
        orgId,
        tier: "shared",
        databaseBindingName: tenantRow.database_binding_name?.trim() || "HYPERDRIVE",
      };
    }
  } catch {
    // `tenants` table may not exist yet before its migration is applied; fall back gracefully.
  }

  if (orgMetadata) {
    try {
      const parsed = JSON.parse(orgMetadata) as { tier?: string };
      if (parsed?.tier === "dedicated" || parsed?.tier === "enterprise") {
        return {
          orgId,
          tier: "dedicated",
          databaseBindingName: null,
        };
      }
    } catch {
      // Ignore malformed metadata JSON
    }
  }

  return {
    orgId,
    tier: "shared",
    databaseBindingName: "HYPERDRIVE",
  };
}

/**
 * Resolves a company's isolation tier (`shared` vs `dedicated`).
 * Checks the `tenants` table if present, then falls back to `organization.metadata`.
 */
export async function resolveTenantTier(
  db: D1Database,
  orgId: string,
  orgMetadata?: string | null
): Promise<TenantTier> {
  const record = await resolveTenantRecord(db, orgId, orgMetadata);
  return record.tier;
}

/**
 * Verifies active membership and reads the caller's current role from D1 on every request.
 * Returns null if the user was removed, deleted, or the organization no longer exists.
 */
export async function resolveTenantMembership(
  db: D1Database,
  userId: string,
  orgId: string
): Promise<TenantContext | null> {
  const row = await db
    .prepare(
      `SELECT m.role, o.metadata AS orgMetadata
       FROM member m
       JOIN "user" u ON u.id = m.userId
       JOIN organization o ON o.id = m.organizationId
       WHERE m.organizationId = ? AND m.userId = ?`
    )
    .bind(orgId, userId)
    .first<{ role: string; orgMetadata: string | null }>();

  if (!row) {
    return null;
  }

  const role: TenantRole = row.role === "admin" ? "admin" : "member";
  const tier = await resolveTenantTier(db, orgId, row.orgMetadata);

  return {
    orgId,
    userId,
    role,
    tier,
  };
}
