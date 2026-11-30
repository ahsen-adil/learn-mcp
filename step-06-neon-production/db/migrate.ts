import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, neonConfig } from "@neondatabase/serverless";
import ws from "ws";

// Configure WebSocket for serverless Client in Node.js runtime
neonConfig.webSocketConstructor = ws;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.resolve(PROJECT_ROOT, "db", "migrations");

/**
 * Loads DATABASE_URL from process.env or parses local .dev.vars file.
 */
function getDatabaseUrl(): string {
  if (process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("placeholder")) {
    return process.env.DATABASE_URL;
  }

  const devVarsPath = path.resolve(PROJECT_ROOT, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const [key, ...values] = trimmed.split("=");
      if (key?.trim() === "DATABASE_URL") {
        const val = values.join("=").trim().replace(/^["']|["']$/g, "");
        if (val && !val.includes("placeholder")) {
          return val;
        }
      }
    }
  }

  throw new Error(
    "DATABASE_URL is not set or contains a placeholder.\n" +
      "Please set DATABASE_URL in step-05-relational-databases/.dev.vars with your Neon connection string, " +
      "or pass it via environment: DATABASE_URL=... npm run db:migrate"
  );
}

/**
 * Applies pending SQL migrations from db/migrations/ in order.
 */
export async function runMigrations(): Promise<void> {
  console.log("=== Neon Postgres Migration Runner ===");
  console.log(`Scanning migrations in: ${MIGRATIONS_DIR}`);

  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`Migrations directory not found: ${MIGRATIONS_DIR}`);
  }

  const databaseUrl = getDatabaseUrl();
  // Mask password for safe logging
  const maskedUrl = databaseUrl.replace(/:([^:@]+)@/, ":****@");
  console.log(`Connecting to Neon: ${maskedUrl}`);

  const client = new Client(databaseUrl);
  await client.connect();

  try {
    // 1. Ensure master tracking table and logs table exist
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migration_logs (
        log_id SERIAL PRIMARY KEY,
        migration_id INTEGER NOT NULL REFERENCES schema_migrations(id) ON DELETE CASCADE,
        executed_by VARCHAR(100) DEFAULT CURRENT_USER,
        duration_ms INTEGER,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 2. Fetch already applied migrations
    const res = await client.query<{ name: string }>(
      "SELECT name FROM schema_migrations ORDER BY id ASC;"
    );
    const appliedNames = new Set(res.rows.map((r) => r.name));

    // 3. Collect and sort all .sql files in db/migrations/
    const allFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

    const pendingFiles = allFiles.filter((file) => !appliedNames.has(file));

    if (pendingFiles.length === 0) {
      console.log(`All migrations are up to date. (${appliedNames.size} migration(s) on record)`);
      return;
    }

    console.log(`Found ${pendingFiles.length} pending migration(s) to apply.`);

    // 4. Apply each pending migration inside an atomic transaction
    for (const file of pendingFiles) {
      const filePath = path.join(MIGRATIONS_DIR, file);
      const sqlContent = fs.readFileSync(filePath, "utf-8");

      console.log(`\nApplying: ${file}...`);
      const startTime = Date.now();

      await client.query("BEGIN");
      try {
        await client.query(sqlContent);

        // Record in master tracking table
        const recordRes = await client.query<{ id: number }>(
          "INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id;",
          [file]
        );

        const durationMs = Date.now() - startTime;
        const migrationId = recordRes.rows[0]?.id;

        if (migrationId) {
          // Record in execution log (Foreign Key to schema_migrations)
          await client.query(
            "INSERT INTO schema_migration_logs (migration_id, duration_ms) VALUES ($1, $2);",
            [migrationId, durationMs]
          );
        }

        await client.query("COMMIT");
        console.log(`[APPLIED] ${file} (${durationMs}ms)`);
      } catch (migrationErr) {
        await client.query("ROLLBACK");
        console.error(`[FAILED] Migration failed: ${file}. Transaction rolled back.`);
        throw migrationErr;
      }
    }

    console.log("\nAll pending migrations applied successfully.");
  } finally {
    await client.end();
  }
}

// Execute when invoked directly
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runMigrations().catch((err) => {
    let msg = err instanceof Error ? err.message : String(err);
    msg = msg.replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]:[REDACTED]@");
    console.error("\nMigration error:", msg);
    process.exit(1);
  });
}
