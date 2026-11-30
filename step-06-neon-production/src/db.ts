import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

export interface TenantContextInput {
  orgId: string;
  userId?: string;
  role?: string;
  databaseUrl?: string;
}

export interface TenantTxn {
  <T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  query<T = Record<string, any>>(text: string, params?: any[]): Promise<T[]>;
  batch<T = unknown[]>(queries: any[]): Promise<T>;
  raw: NeonQueryFunction<false, false>;
}

export interface QueryExecutor {
  query(text: string, params?: any[]): Promise<any>;
}

/**
 * Runs queries inside a tenant-scoped transaction with row-level security enforced.
 *
 * As taught in book lessons 19.8 and 19.9:
 * 1. Switches to connector role 'stockroom_app' (which has NOBYPASSRLS).
 * 2. Sets transaction-scoped config: set_config('app.tenant_id', $1, true).
 * 3. With is_local = true, the setting resets immediately when the transaction ends,
 *    preventing tenant leaks across pooled connections.
 * 4. With FORCE ROW LEVEL SECURITY enabled on all business tables, Postgres enforces
 *    the USING and WITH CHECK policies at the database engine level.
 */
export async function forTenant<T>(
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
      "DATABASE_URL is not configured. For local development, set it in .dev.vars. For deployed runs, use 'wrangler secret put DATABASE_URL'."
    );
  }

  const rawSql = neon(url);
  const tenantId = ctx.orgId || "";

  const txn = (async <R = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<R[]> => {
    const [_, _2, res] = await rawSql.transaction([
      rawSql`SET LOCAL ROLE stockroom_app;`,
      rawSql`SELECT set_config('app.tenant_id', ${tenantId}, true);`,
      rawSql(strings, ...values),
    ]);
    return res as R[];
  }) as TenantTxn;

  txn.query = async <R = Record<string, unknown>>(
    text: string,
    params: unknown[] = []
  ): Promise<R[]> => {
    const [_, _2, res] = await rawSql.transaction([
      rawSql`SET LOCAL ROLE stockroom_app;`,
      rawSql`SELECT set_config('app.tenant_id', ${tenantId}, true);`,
      rawSql.query(text, params),
    ]);
    return res as R[];
  };

  txn.batch = async <R = unknown[]>(queries: any[]): Promise<R> => {
    const [_, _2, ...results] = await rawSql.transaction([
      rawSql`SET LOCAL ROLE stockroom_app;`,
      rawSql`SELECT set_config('app.tenant_id', ${tenantId}, true);`,
      ...queries,
    ]);
    return results as unknown as R;
  };

  txn.raw = rawSql;

  return await fn(txn);
}

/**
 * Returns a Neon SQL query function for Cloudflare Workers.
 * Executes queries over HTTPS fetch, minimizing latency and connection overhead.
 */
export function getDb(databaseUrl?: string): NeonQueryFunction<false, false> {
  const url = databaseUrl || (typeof process !== "undefined" ? process.env.DATABASE_URL : undefined);
  if (!url) {
    throw new Error(
      "DATABASE_URL is not configured. For local development, set it in .dev.vars. For deployed runs, use 'wrangler secret put DATABASE_URL'."
    );
  }
  return neon(url);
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
