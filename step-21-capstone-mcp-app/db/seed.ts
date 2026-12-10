/**
 * Seeds two sample companies into one Neon branch, through the same row-level-security
 * path the Worker uses (app.tenant_id set per transaction, as the stockroom_app role).
 *
 *   npm run db:seed
 *
 * The companies' IDs are fixed so the demo and docs can refer to them:
 *   org_sample_cleanco    cleaning-supply distributor (10 products, 3 suppliers)
 *   org_sample_beanhouse  coffee shop (5 products, 2 suppliers)
 * A company that already has products is skipped, so the script is safe to re-run.
 */
import pg from "pg";
import { envValue, maskUrl } from "./env.js";
import { hasProducts, loadSampleData, type SampleKind } from "../src/sample-data.js";
import type { TenantTxn } from "../src/db.js";

const COMPANIES: { orgId: string; kind: SampleKind }[] = [
  { orgId: "org_sample_cleanco", kind: "cleaning" },
  { orgId: "org_sample_beanhouse", kind: "cafe" },
];

function txnFor(client: pg.Client): TenantTxn {
  const run = async (text: string, params: unknown[] = []) => (await client.query(text, params as unknown[])).rows;
  const fn = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? "";
    values.forEach((_, i) => (text += `$${i + 1}${strings[i + 1] ?? ""}`));
    return run(text, values);
  }) as TenantTxn;
  fn.query = run as TenantTxn["query"];
  return fn;
}

async function main(): Promise<void> {
  const url = envValue("DATABASE_URL_OWNER");
  if (!url) throw new Error("DATABASE_URL_OWNER is not set.");
  console.log(`Seeding ${maskUrl(url)}`);
  for (const c of COMPANIES) {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE stockroom_app");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [c.orgId]);
      const sql = txnFor(client);
      if (await hasProducts(sql)) {
        console.log(`skip   ${c.orgId} (already has products)`);
        await client.query("ROLLBACK");
        continue;
      }
      const result = await loadSampleData(sql, c.orgId, "seed-script", c.kind);
      await client.query("COMMIT");
      console.log(`seeded ${c.orgId}: ${JSON.stringify(result)}`);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      await client.end();
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
