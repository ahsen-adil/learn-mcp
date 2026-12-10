import { withSpan } from "./observability.js";
import { Client, types } from "pg";
import { resolveTenantRecord, type TenantContext } from "./tenant.js";

// Preserve Postgres DATE columns (OID 1082) as 'YYYY-MM-DD' strings rather than
// local Date instances, matching SQL ::text casts and JSON output expectations.
types.setTypeParser(1082, (val: string) => val);

export interface TenantContextInput {
  orgId: string;
  userId?: string;
  role?: string;
  databaseUrl?: string;
}

export interface PreparedStatement {
  text: string;
  params: unknown[];
}

export interface TenantTxn {
  <T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  query<T = Record<string, any>>(text: string, params?: any[]): Promise<T[]>;
  batch<T = unknown[]>(queries: any[]): Promise<T>;
  raw: (strings: TemplateStringsArray, ...values: unknown[]) => PreparedStatement;
}

export interface QueryExecutor {
  query(text: string, params?: any[]): Promise<any>;
}

/**
 * Unified database client returned by the tenant router.
 * Deliberately exposes no tier, binding name, or connection string so tool
 * handlers remain completely unaware of whether the caller is shared or dedicated.
 */
export interface TenantDbClient {
  transaction<T>(fn: (sql: TenantTxn) => Promise<T>): Promise<T>;
}

export interface RoutedDatabaseTarget {
  bindingName: string;
  connectionString: string;
  viaHyperdrive: boolean;
}

export interface DbQueryFn {
  <T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  query<T = Record<string, any>>(text: string, params?: unknown[]): Promise<T[]>;
  transaction<T = unknown[]>(queries: PreparedStatement[]): Promise<T>;
  raw: (strings: TemplateStringsArray, ...values: unknown[]) => PreparedStatement;
}

function compileTemplate(
  strings: TemplateStringsArray,
  values: unknown[]
): PreparedStatement {
  let text = strings[0] ?? "";
  const params: unknown[] = [];
  for (let i = 0; i < values.length; i++) {
    params.push(values[i]);
    text += `$${params.length}` + (strings[i + 1] ?? "");
  }
  return { text, params };
}

async function closePgClient(client: Client): Promise<void> {
  // pg-cloudflare emits 'Stream was cancelled' when closing an active Hyperdrive/Workers socket;
  // attach a no-op listener during teardown so it never becomes an unhandled rejection.
  client.on("error", () => {});
  await client.end();
}

function isHyperdriveBinding(value: unknown): value is Hyperdrive {
  return (
    typeof value === "object" &&
    value !== null &&
    "connectionString" in value &&
    typeof (value as Hyperdrive).connectionString === "string" &&
    (value as Hyperdrive).connectionString.length > 0
  );
}

/**
 * Resolves the target database binding and connection string for a verified tenant.
 *
 * Routing rules:
 * - Shared-tier companies route through the shared `HYPERDRIVE` binding.
 * - Enterprise/dedicated companies route through their own Hyperdrive binding
 *   named in `tenants.database_binding_name` (e.g. `HYPERDRIVE_ENTERPRISE`).
 * - Dedicated tenants fail closed if their binding is missing from `tenants` or `env`,
 *   so they can never silently fall back to the shared database.
 */
export async function resolveTenantDatabaseTarget(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier">
): Promise<RoutedDatabaseTarget> {
  const record = await resolveTenantRecord(env.DB, tenant.orgId);
  const effectiveTier = record.tier === "dedicated" || tenant.tier === "dedicated" ? "dedicated" : "shared";

  let bindingName: string;
  if (effectiveTier === "dedicated") {
    const configured = record.databaseBindingName?.trim();
    if (!configured || configured === "HYPERDRIVE") {
      throw new Error(
        `Dedicated tenant '${tenant.orgId}' is missing a dedicated database_binding_name in the tenants table.`
      );
    }
    bindingName = configured;
  } else {
    bindingName = record.databaseBindingName?.trim() || "HYPERDRIVE";
  }

  const envRecord = env as unknown as Record<string, unknown>;
  const binding = envRecord[bindingName];

  if (isHyperdriveBinding(binding)) {
    return {
      bindingName,
      connectionString: binding.connectionString,
      viaHyperdrive: true,
    };
  }

  // Step 18: staging and production have no Hyperdrive binding (the account is at its
  // Hyperdrive limit), so each environment connects with its own secret instead.
  // A dedicated tenant uses only the secret named after ITS binding
  // (HYPERDRIVE_ENTERPRISE -> DATABASE_URL_ENTERPRISE), never the shared DATABASE_URL,
  // so it still fails closed rather than landing in the shared database.
  if (effectiveTier === "dedicated") {
    const suffix = bindingName.replace(/^HYPERDRIVE_?/i, "");
    const dedicatedUrl = suffix ? envRecord[`DATABASE_URL_${suffix}`] : undefined;
    if (typeof dedicatedUrl === "string" && dedicatedUrl.length > 0) {
      return { bindingName, connectionString: dedicatedUrl, viaHyperdrive: false };
    }
  }

  // Shared tier without Hyperdrive: local tests, and the staging and production environments.
  if (effectiveTier === "shared" && env.DATABASE_URL) {
    return {
      bindingName,
      connectionString: env.DATABASE_URL,
      viaHyperdrive: false,
    };
  }

  throw new Error(
    `Hyperdrive binding '${bindingName}' is not configured on Worker Env for tenant '${tenant.orgId}'.`
  );
}

/**
 * Tenant router: returns a database client bound to the caller's routed Hyperdrive
 * config (shared or enterprise dedicated). Every query runs inside a single
 * tenant-scoped transaction with `SET LOCAL ROLE stockroom_app` and
 * `set_config('app.tenant_id', orgId, true)`.
 */
export async function getTenantDb(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier">
): Promise<TenantDbClient> {
  const target = await resolveTenantDatabaseTarget(env, tenant);
  return {
    async transaction<T>(fn: (sql: TenantTxn) => Promise<T>): Promise<T> {
      return await forTenant(
        { orgId: tenant.orgId, databaseUrl: target.connectionString },
        fn
      );
    },
  };
}

/**
 * Runs queries inside a tenant-scoped transaction with row-level security enforced.
 *
 * As taught in book lessons 19.8 and 19.9:
 * 1. Opens a single Postgres transaction (`BEGIN ... COMMIT`).
 * 2. Switches to connector role 'stockroom_app' (which has NOBYPASSRLS).
 * 3. Sets transaction-scoped config: set_config('app.tenant_id', $1, true).
 * 4. With is_local = true, the setting resets immediately when the transaction ends,
 *    preventing tenant leaks across pooled Hyperdrive connections.
 * 5. With FORCE ROW LEVEL SECURITY enabled on all business tables, Postgres enforces
 *    the USING and WITH CHECK policies at the database engine level.
 */
async function forTenantInner<T>(
  ctx: TenantContextInput,
  fn: (sql: TenantTxn) => Promise<T>,
  customDatabaseUrl?: string
): Promise<T> {
  const url =
    customDatabaseUrl ||
    ctx.databaseUrl ||
    (typeof process !== "undefined" ? process.env.DATABASE_URL : undefined);
  if (!url) {
    throw new Error(
      "Database connection string is not configured. Check your Hyperdrive bindings or .dev.vars."
    );
  }

  const tenantId = ctx.orgId || "";
  const client = new Client({ connectionString: url });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE stockroom_app;");
    await client.query("SELECT set_config('app.tenant_id', $1, true);", [tenantId]);

    const txn = (async <R = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<R[]> => {
      const { text, params } = compileTemplate(strings, values);
      const res = await client.query(text, params);
      return res.rows as R[];
    }) as TenantTxn;

    txn.query = async <R = Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<R[]> => {
      const res = await client.query(text, params);
      return res.rows as R[];
    };

    txn.raw = ((strings: TemplateStringsArray, ...values: unknown[]): PreparedStatement => {
      return compileTemplate(strings, values);
    }) as TenantTxn["raw"];

    txn.batch = async <R = unknown[]>(queries: PreparedStatement[]): Promise<R> => {
      const results: unknown[] = [];
      for (const q of queries) {
        const res = await client.query(q.text, q.params);
        results.push(res.rows);
      }
      return results as unknown as R;
    };

    const result = await fn(txn);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors if the connection was already aborted
    }
    throw err;
  } finally {
    await closePgClient(client);
  }
}

/**
 * Returns a standard Postgres query helper backed by `pg.Client` for health checks
 * and administrative/test setup queries.
 */
export function getDb(databaseUrl?: string): DbQueryFn {
  const url =
    databaseUrl || (typeof process !== "undefined" ? process.env.DATABASE_URL : undefined);
  if (!url) {
    throw new Error(
      "DATABASE_URL is not configured. For local development, set it in .dev.vars. For deployed runs, use 'wrangler secret put DATABASE_URL'."
    );
  }

  const execSingle = async <R = Record<string, unknown>>(
    text: string,
    params: unknown[] = []
  ): Promise<R[]> => {
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const res = await client.query(text, params);
      return res.rows as R[];
    } finally {
      await closePgClient(client);
    }
  };

  const fn = (async <R = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<R[]> => {
    const { text, params } = compileTemplate(strings, values);
    return await execSingle<R>(text, params);
  }) as DbQueryFn;

  fn.query = execSingle;
  fn.raw = (strings: TemplateStringsArray, ...values: unknown[]): PreparedStatement =>
    compileTemplate(strings, values);
  fn.transaction = async <R = unknown[]>(queries: PreparedStatement[]): Promise<R> => {
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("BEGIN");
      const results: unknown[] = [];
      for (const q of queries) {
        const res = await client.query(q.text, q.params);
        results.push(res.rows);
      }
      await client.query("COMMIT");
      return results as unknown as R;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback errors
      }
      throw err;
    } finally {
      await closePgClient(client);
    }
  };

  return fn;
}

/**
 * Verifies the database connection by querying Neon for the Postgres version.
 */
export async function testDbConnection(
  databaseUrl?: string
): Promise<{ success: boolean; version?: string; error?: string }> {
  try {
    const sql = getDb(databaseUrl);
    const result = await sql`SELECT version();`;
    const row = result[0] as { version: string } | undefined;
    return { success: true, version: row?.version };
  } catch (err: unknown) {
    let message = err instanceof Error ? err.message : String(err);
    // Sanitize any connection URL / credentials that might appear in driver error messages
    message = message.replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]:[REDACTED]@");
    return { success: false, error: message };
  }
}

/**
 * Step 17: every tenant-scoped transaction is a database span in the trace. Only the
 * company ID is attached (an opaque ID), never the SQL or the rows.
 */
export function forTenant<T>(
  ctx: TenantContextInput,
  fn: (sql: TenantTxn) => Promise<T>,
  customDatabaseUrl?: string
): Promise<T> {
  return withSpan("db.transaction", { "db.system": "postgresql", "db.tenant_scoped": true, "tenant.org_id": ctx.orgId || "" }, () =>
    forTenantInner(ctx, fn, customDatabaseUrl)
  );
}
