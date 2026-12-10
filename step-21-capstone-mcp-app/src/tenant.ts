/**
 * Tenant context, role guards and tenant-scoped naming helpers for Stockroom Inventory.
 *
 * Security invariants:
 * 1. The company (`orgId`) comes ONLY from the verified token (JWT `org_id` claim,
 *    opaque OAuth `referenceId`, or session `activeOrganizationId`). Never from tool input.
 * 2. A token speaks for one company for its entire lifetime.
 * 3. Membership and role are re-checked against D1 on EVERY request, so a removed
 *    staff member or a demoted manager loses access on their next call.
 *
 * Roles: Better Auth's organization plugin stores owner, admin or member. Stockroom
 * Inventory has two business roles: `manager` (owner or admin) and `staff` (member).
 * There is one tier only (shared tables with row-level security): the enterprise tier
 * was deliberately left out of this product (see NOTES.md).
 */

export type TenantRole = "staff" | "manager";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: TenantRole;
}

export class TenantPermissionError extends Error {
  public readonly status = 403;

  constructor(message = "Only a manager can do this. Ask a manager in your company.") {
    super(message);
    this.name = "TenantPermissionError";
  }
}

/** Maps a Better Auth organization role to the product's role. Unknown roles get the least access. */
export function toTenantRole(betterAuthRole: string | null | undefined): TenantRole {
  const roles = String(betterAuthRole ?? "").split(",").map((r) => r.trim());
  return roles.includes("owner") || roles.includes("admin") ? "manager" : "staff";
}

/** Throws TenantPermissionError unless the caller is a manager. */
export function requireManager(ctx: Pick<TenantContext, "role">): void {
  if (ctx.role !== "manager") {
    throw new TenantPermissionError();
  }
}

function assertNonEmptySegment(value: string, label: string): void {
  if (!value || !value.trim()) {
    throw new Error(`Invalid tenant ${label}: must be a non-empty string`);
  }
}

/**
 * Builds a tenant-scoped Workers KV key: `org:<orgId>:<part1>:<part2>...`
 * Two companies can never collide in the shared KV namespace.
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
 * Builds a Durable Object name from the verified tenant context:
 * per user (`org:<orgId>:user:<userId>`) or company-wide (`org:<orgId>`).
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
 * Verifies active membership and reads the caller's current role from D1 on every request.
 * Returns null if the user was removed, deleted, or the company no longer exists.
 */
export async function resolveTenantMembership(
  db: D1Database,
  userId: string,
  orgId: string
): Promise<TenantContext | null> {
  const row = await db
    .prepare(
      `SELECT m.role
       FROM member m
       JOIN "user" u ON u.id = m.userId
       JOIN organization o ON o.id = m.organizationId
       WHERE m.organizationId = ? AND m.userId = ?`
    )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!row) {
    return null;
  }
  return { orgId, userId, role: toTenantRole(row.role) };
}
