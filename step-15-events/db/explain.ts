import path from "node:path";
import { fileURLToPath } from "node:url";
import { forTenant } from "../src/db.js";
import { formatPgVector, testEmbedText } from "../src/embed.js";
import { loadDevVars } from "./cli-embed.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

async function main(): Promise<void> {
  const devVars = loadDevVars(PROJECT_ROOT);
  const databaseUrl = process.env.DATABASE_URL || devVars.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL not set");

  const vec = formatPgVector(testEmbedText("15% discount"));
  const forceIndex = process.argv.includes("--force-index");

  await forTenant({ orgId: "org_stockroom_demo", databaseUrl }, async (sql) => {
    if (forceIndex) {
      await sql.query("SET LOCAL enable_seqscan = off;");
    }
    const rows = await sql.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT document_id, line, (1 - (embedding <=> $1::vector(1024)))::float8 AS similarity
       FROM policy_passages
       WHERE org_id = $2
       ORDER BY embedding <=> $1::vector(1024) ASC
       LIMIT 3;`,
      [vec, "org_stockroom_demo"]
    );
    console.log(rows.map((r) => r["QUERY PLAN"]).join("\n"));
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
