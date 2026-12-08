import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.resolve(PROJECT_ROOT, "db", "migrations");

interface MigrationTarget {
  label: string;
  bindingName: string;
  databaseUrl: string;
}

/**
 * Loads key/value pairs from .dev.vars without mutating already-set process.env keys.
 */
function loadDevVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  const devVarsPath = path.resolve(PROJECT_ROOT, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return vars;
  }

  const content = fs.readFileSync(devVarsPath, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
    if (key && val && !val.includes("placeholder")) {
      vars[key] = val;
    }
  }
  return vars;
}

function getEnvValue(key: string, devVars: Record<string, string>): string | undefined {
  const fromProc = process.env[key];
  if (fromProc && !fromProc.includes("placeholder")) {
    return fromProc;
  }
  return devVars[key];
}

function maskUrl(url: string): string {
  return url.replace(/:([^:@]+)@/, ":****@");
}

/**
 * Maps a Hyperdrive binding name (e.g. HYPERDRIVE, HYPERDRIVE_ENTERPRISE)
 * to its owner Postgres migration URL from env / .dev.vars.
 */
function resolveOwnerUrlForBinding(
  bindingName: string,
  devVars: Record<string, string>
): string | undefined {
  if (bindingName === "HYPERDRIVE") {
    return (
      getEnvValue("DATABASE_URL_HYPERDRIVE", devVars) ||
      getEnvValue("DATABASE_URL", devVars)
    );
  }

  const suffix = bindingName.replace(/^HYPERDRIVE_?/i, "");
  const candidates = [
    `DATABASE_URL_${bindingName}`,
    suffix ? `DATABASE_URL_${suffix}` : "",
  ].filter(Boolean);

  for (const key of candidates) {
    const val = getEnvValue(key, devVars);
    if (val) return val;
  }

  return undefined;
}

/**
 * Discovers Hyperdrive binding names from wrangler.jsonc.
 */
function readWranglerBindings(): string[] {
  const wranglerPath = path.resolve(PROJECT_ROOT, "wrangler.jsonc");
  if (!fs.existsSync(wranglerPath)) return ["HYPERDRIVE"];
  try {
    const raw = fs.readFileSync(wranglerPath, "utf-8");
    // Strip JSONC comments safely before parsing
    const cleaned = raw.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    const parsed = JSON.parse(cleaned) as { hyperdrive?: Array<{ binding?: string }> };
    const bindings = (parsed.hyperdrive ?? [])
      .map((h) => h.binding?.trim())
      .filter((b): b is string => Boolean(b));
    return bindings.length > 0 ? bindings : ["HYPERDRIVE"];
  } catch {
    return ["HYPERDRIVE"];
  }
}

/**
 * Discovers distinct database_binding_name values from the D1 `tenants` table.
 */
function readD1TenantBindings(useRemoteD1: boolean): string[] {
  try {
    const args = [
      "wrangler",
      "d1",
      "execute",
      "learn-mcp-auth",
      useRemoteD1 ? "--remote" : "--local",
      "--command",
      "SELECT DISTINCT database_binding_name FROM tenants;",
      "--json",
    ];
    const output = execFileSync(process.platform === "win32" ? "npx.cmd" : "npx", args, {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(output) as Array<{
      results?: Array<{ database_binding_name?: string }>;
    }>;
    const rows = parsed[0]?.results ?? [];
    return rows
      .map((r) => r.database_binding_name?.trim())
      .filter((b): b is string => Boolean(b));
  } catch {
    // D1 may not be initialized locally or wrangler may be offline; fall back to wrangler.jsonc
    return [];
  }
}

/**
 * Builds the deduplicated list of all tenant database migration targets.
 */
export function collectAllTenantTargets(useRemoteD1: boolean = false): MigrationTarget[] {
  const devVars = loadDevVars();
  const bindingSet = new Set<string>([
    ...readWranglerBindings(),
    ...readD1TenantBindings(useRemoteD1),
  ]);

  const targets: MigrationTarget[] = [];
  const seenUrls = new Set<string>();

  for (const bindingName of bindingSet) {
    const url = resolveOwnerUrlForBinding(bindingName, devVars);
    if (!url) {
      throw new Error(
        `Missing owner migration connection string for tenant binding '${bindingName}'. ` +
          `Set DATABASE_URL_${bindingName.replace(/^HYPERDRIVE_?/i, "") || "HYPERDRIVE"} in .dev.vars or env.`
      );
    }
    if (!seenUrls.has(url)) {
      seenUrls.add(url);
      targets.push({
        label: bindingName,
        bindingName,
        databaseUrl: url,
      });
    }
  }

  // Also include any explicit extra TENANT_DATABASE_URLS (comma-separated)
  const extraRaw = getEnvValue("TENANT_DATABASE_URLS", devVars);
  if (extraRaw) {
    for (const [idx, rawUrl] of extraRaw.split(",").map((s) => s.trim()).filter(Boolean).entries()) {
      if (!seenUrls.has(rawUrl)) {
        seenUrls.add(rawUrl);
        targets.push({
          label: `EXTRA_TENANT_${idx + 1}`,
          bindingName: `EXTRA_TENANT_${idx + 1}`,
          databaseUrl: rawUrl,
        });
      }
    }
  }

  return targets;
}

/**
 * Applies pending numbered SQL migrations from db/migrations/ to a single Postgres database.
 */
export async function runMigrationsOnDatabase(
  databaseUrl: string,
  label: string = "default"
): Promise<{ applied: string[]; total: number }> {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`Migrations directory not found: ${MIGRATIONS_DIR}`);
  }

  console.log(`\n--- Target [${label}] ---`);
  console.log(`Connecting to Neon: ${maskUrl(databaseUrl)}`);

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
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

    const res = await client.query<{ name: string }>(
      "SELECT name FROM schema_migrations ORDER BY id ASC;"
    );
    const appliedNames = new Set(res.rows.map((r) => r.name));

    const allFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

    const pendingFiles = allFiles.filter((file) => !appliedNames.has(file));

    if (pendingFiles.length === 0) {
      console.log(`[${label}] Up to date (${appliedNames.size} migration(s) on record).`);
      return { applied: [], total: appliedNames.size };
    }

    console.log(`[${label}] Applying ${pendingFiles.length} pending migration(s)...`);
    const newlyApplied: string[] = [];

    for (const file of pendingFiles) {
      const filePath = path.join(MIGRATIONS_DIR, file);
      const sqlContent = fs.readFileSync(filePath, "utf-8");

      console.log(`[${label}] Applying: ${file}...`);
      const startTime = Date.now();

      await client.query("BEGIN");
      try {
        await client.query(sqlContent);

        const recordRes = await client.query<{ id: number }>(
          "INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id;",
          [file]
        );

        const durationMs = Date.now() - startTime;
        const migrationId = recordRes.rows[0]?.id;

        if (migrationId) {
          await client.query(
            "INSERT INTO schema_migration_logs (migration_id, duration_ms) VALUES ($1, $2);",
            [migrationId, durationMs]
          );
        }

        await client.query("COMMIT");
        newlyApplied.push(file);
        console.log(`[${label}] [APPLIED] ${file} (${durationMs}ms)`);
      } catch (migrationErr) {
        await client.query("ROLLBACK");
        console.error(`[${label}] [FAILED] Migration failed: ${file}. Transaction rolled back.`);
        throw migrationErr;
      }
    }

    return { applied: newlyApplied, total: appliedNames.size + newlyApplied.length };
  } finally {
    await client.end();
  }
}

/**
 * Applies pending SQL migrations to the default database, or across every tenant database with `--all`.
 */
export async function runMigrations(options: { all?: boolean; remoteD1?: boolean } = {}): Promise<void> {
  console.log("=== Neon Postgres Multi-Tenant Migration Runner ===");
  console.log(`Scanning migrations in: ${MIGRATIONS_DIR}`);

  if (options.all) {
    const targets = collectAllTenantTargets(Boolean(options.remoteD1));
    console.log(`Discovered ${targets.length} tenant database target(s): ${targets.map((t) => t.label).join(", ")}`);
    for (const target of targets) {
      await runMigrationsOnDatabase(target.databaseUrl, target.label);
    }
    console.log(`\nCompleted migrations across ${targets.length} tenant database(s).`);
    return;
  }

  const devVars = loadDevVars();
  const databaseUrl = getEnvValue("DATABASE_URL", devVars);
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is not set or contains a placeholder.\n" +
        "Set DATABASE_URL in step-07-multi-tenancy/.dev.vars with your Neon connection string, " +
        "or pass it via environment: DATABASE_URL=... npm run db:migrate"
    );
  }

  await runMigrationsOnDatabase(databaseUrl, "HYPERDRIVE");
  console.log("\nAll pending migrations applied successfully.");
}

// Execute when invoked directly
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = new Set(process.argv.slice(2));
  const all = args.has("--all");
  const remoteD1 = args.has("--remote-d1");
  runMigrations({ all, remoteD1 }).catch((err) => {
    let msg = err instanceof Error ? err.message : String(err);
    msg = msg.replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]:[REDACTED]@");
    console.error("\nMigration error:", msg);
    process.exit(1);
  });
}
