import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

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
