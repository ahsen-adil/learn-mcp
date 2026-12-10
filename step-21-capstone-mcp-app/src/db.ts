import { withSpan } from "./observability.js";
import { Client, types } from "pg";
import type { TenantContext } from "./tenant.js";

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
 * Exposes no connection string, so tool handlers only ever see their own company's rows.
 */
export interface TenantDbClient {
  transaction<T>(fn: (sql: TenantTxn) => Promise<T>): Promise<T>;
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

/**
 * Returns the connection string the Worker uses for business data.
 *
 * Stockroom Inventory has one tier: every company shares the same tables, kept apart by
 * row-level security. The Worker connects as the least-privilege `stockroom_app` role
 * (NOBYPASSRLS) through the DATABASE_URL secret. A HYPERDRIVE binding is used instead
 * when one is configured (the account used for this bootcamp is at its Hyperdrive limit,
 * so the deployed environments use the secret; see NOTES.md).
 */
export function appDatabaseUrl(env: Env): string {
  const hyperdrive = (env as unknown as { HYPERDRIVE?: Hyperdrive }).HYPERDRIVE;
  if (hyperdrive?.connectionString) return hyperdrive.connectionString;
  const url = (env as unknown as { DATABASE_URL?: string }).DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not configured. Set it in .dev.vars locally, or with wrangler secret put.");
  }
  return url;
}

/**
 * Returns a database client for the caller's company. Every query runs inside one
 * transaction with `app.tenant_id` set to the verified company, so row-level security
 * returns and accepts only that company's rows. Tools never pass a company ID in SQL
 * filters as their only protection: the database enforces it too.
 */
export function getTenantDb(env: Env, tenant: Pick<TenantContext, "orgId">): TenantDbClient {
  const url = appDatabaseUrl(env);
  return {
    transaction<T>(fn: (sql: TenantTxn) => Promise<T>): Promise<T> {
      return forTenant({ orgId: tenant.orgId, databaseUrl: url }, fn);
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
