/**
 * Applies db/migrations/*.sql in order, once each, to one Neon branch.
 *
 *   npm run db:migrate                      (dev branch, from .dev.vars)
 *   DATABASE_URL_OWNER=... APP_DB_PASSWORD=... npx tsx db/migrate.ts   (staging / production, CI)
 *
 * Runs as the OWNER role (DATABASE_URL_OWNER). If APP_DB_PASSWORD is set (or the
 * password inside DATABASE_URL, the app's own connection string), it also turns on
 * LOGIN for the stockroom_app role with that password, so the Worker can connect as
 * the least-privilege role. The password never appears in a migration file.
 */
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { envValue, maskUrl, PROJECT_ROOT } from "./env.js";

const MIGRATIONS_DIR = path.join(PROJECT_ROOT, "db", "migrations");

async function main(): Promise<void> {
  const url = envValue("DATABASE_URL_OWNER");
  if (!url) throw new Error("DATABASE_URL_OWNER is not set (owner connection string for migrations).");
  console.log(`Migrating ${maskUrl(url)}`);

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = new Set(
      (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name)
    );
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`skip   ${file}`);
        continue;
      }
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf-8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        console.log(`apply  ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // The app role's password: APP_DB_PASSWORD, or the one inside the app's DATABASE_URL.
    let password = envValue("APP_DB_PASSWORD");
    const appUrl = envValue("DATABASE_URL");
    if (!password && appUrl) {
      const parsed = new URL(appUrl);
      if (decodeURIComponent(parsed.username) === "stockroom_app") password = decodeURIComponent(parsed.password);
    }
    if (password) {
      await client.query(`ALTER ROLE stockroom_app WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
      console.log("stockroom_app can log in (password set from the environment).");
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
