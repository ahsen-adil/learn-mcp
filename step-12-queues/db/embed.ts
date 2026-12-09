import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { forTenant } from "../src/db.js";
import { formatPgVector, splitPolicyPassages } from "../src/embed.js";
import { embedCli, loadDevVars } from "./cli-embed.js";
import {
  COMPANY_A_ORG_ID,
  COMPANY_B_ORG_ID,
  SEED_POLICY_DOCUMENTS,
  SEED_PRODUCT_DESCRIPTIONS,
} from "./policies-data.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

interface TenantRow {
  org_id: string;
  tier: string;
  database_binding_name: string | null;
}

function readD1Tenants(): TenantRow[] {
  try {
    const wranglerBin = path.resolve(PROJECT_ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
    const args = [
      wranglerBin,
      "d1",
      "execute",
      "learn-mcp-auth",
      "--remote",
      "--command",
      "SELECT org_id, tier, database_binding_name FROM tenants;",
      "--json",
    ];
    const output = execFileSync(process.execPath, args, {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const jsonStart = output.indexOf("[");
    const jsonText = jsonStart >= 0 ? output.slice(jsonStart) : output;
    const parsed = JSON.parse(jsonText) as Array<{ results?: TenantRow[] }>;
    return parsed?.[0]?.results ?? [];
  } catch (err) {
    console.warn(
      "[WARN] Could not query remote D1 tenants:",
      err instanceof Error ? err.message : String(err)
    );
    return [];
  }
}

function parseCliFlag(flag: string): string[] {
  const values: string[] = [];
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === flag && process.argv[i + 1]) {
      values.push(process.argv[i + 1]);
      i++;
    }
  }
  return values;
}

async function seedPoliciesForOrg(
  targetOrgId: string,
  templateOrgId: string,
  databaseUrl: string,
  embeddedDocs: Map<string, { title: string; passages: Array<{ line: number; content: string }>; vectors: number[][]; mode: string }>
): Promise<number> {
  const docs = SEED_POLICY_DOCUMENTS.filter((d) => d.orgId === templateOrgId);
  let count = 0;

  for (const doc of docs) {
    const embedded = embeddedDocs.get(`${doc.orgId}:${doc.documentId}`);
    if (!embedded || embedded.passages.length === 0) continue;

    await forTenant({ orgId: targetOrgId, databaseUrl }, async (sql) => {
      await sql`
        INSERT INTO policy_documents (org_id, document_id, title, updated_at)
        VALUES (${targetOrgId}, ${doc.documentId}, ${doc.title}, NOW())
        ON CONFLICT (org_id, document_id) DO UPDATE SET
          title = EXCLUDED.title,
          updated_at = NOW();
      `;

      await sql`
        DELETE FROM policy_passages
        WHERE org_id = ${targetOrgId} AND document_id = ${doc.documentId};
      `;

      for (let i = 0; i < embedded.passages.length; i++) {
        const p = embedded.passages[i];
        const vecLiteral = formatPgVector(embedded.vectors[i]);
        await sql`
          INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
          VALUES (${targetOrgId}, ${doc.documentId}, ${p.line}, ${p.content}, ${vecLiteral}::vector(1024));
        `;
      }
    });

    count += embedded.passages.length;
    console.log(
      `[OK] ${targetOrgId} / ${doc.documentId}: ${embedded.passages.length} passages (${embedded.mode})`
    );
  }

  return count;
}

async function seedProductDescriptionsForOrg(
  targetOrgId: string,
  databaseUrl: string,
  prodVectors: number[][],
  prodMode: string
): Promise<void> {
  await forTenant({ orgId: targetOrgId, databaseUrl }, async (sql) => {
    await sql`
      INSERT INTO categories (org_id, category_id, name, description)
      VALUES (${targetOrgId}, 'CAT-HARD', 'Hardware', 'Printers, scanners, shelving, and warehouse hardware')
      ON CONFLICT (org_id, category_id) DO NOTHING;
    `;
  });

  for (let i = 0; i < SEED_PRODUCT_DESCRIPTIONS.length; i++) {
    const prod = SEED_PRODUCT_DESCRIPTIONS[i];
    const vecLiteral = formatPgVector(prodVectors[i]);

    await forTenant({ orgId: targetOrgId, databaseUrl }, async (sql) => {
      if (prod.categoryId && prod.name && prod.listPrice !== undefined) {
        await sql`
          INSERT INTO products (org_id, product_id, category_id, name, list_price, description, description_embedding)
          VALUES (${targetOrgId}, ${prod.productId}, ${prod.categoryId}, ${prod.name}, ${prod.listPrice}, ${prod.description}, ${vecLiteral}::vector(1024))
          ON CONFLICT (org_id, product_id) DO UPDATE SET
            description = EXCLUDED.description,
            description_embedding = EXCLUDED.description_embedding;
        `;
      } else {
        await sql`
          UPDATE products
          SET description = ${prod.description},
              description_embedding = ${vecLiteral}::vector(1024)
          WHERE org_id = ${targetOrgId} AND product_id = ${prod.productId};
        `;
      }
    });
  }

  console.log(
    `[OK] ${targetOrgId}: embedded ${SEED_PRODUCT_DESCRIPTIONS.length} product descriptions (${prodMode})`
  );
}

async function main(): Promise<void> {
  const devVars = loadDevVars(PROJECT_ROOT);
  const databaseUrl = process.env.DATABASE_URL || devVars.DATABASE_URL;
  const enterpriseDatabaseUrl =
    process.env.DATABASE_URL_ENTERPRISE ||
    devVars.DATABASE_URL_ENTERPRISE ||
    process.env.DATABASE_URL_HYPERDRIVE_ENTERPRISE ||
    devVars.DATABASE_URL_HYPERDRIVE_ENTERPRISE;

  if (!databaseUrl || databaseUrl.includes("placeholder")) {
    throw new Error("DATABASE_URL is not configured in env or .dev.vars.");
  }

  console.log("=== Step 08: Embedding Sales Policies & Product Descriptions ===");

  // Embed all policy documents once per template document
  const embeddedDocs = new Map<
    string,
    { title: string; passages: Array<{ line: number; content: string }>; vectors: number[][]; mode: string }
  >();

  for (const doc of SEED_POLICY_DOCUMENTS) {
    const passages = splitPolicyPassages(doc.content);
    if (passages.length === 0) continue;
    const { vectors, mode } = await embedCli(
      passages.map((p) => p.content),
      PROJECT_ROOT
    );
    embeddedDocs.set(`${doc.orgId}:${doc.documentId}`, {
      title: doc.title,
      passages,
      vectors,
      mode,
    });
  }

  // Embed all product descriptions once
  const { vectors: prodVectors, mode: prodMode } = await embedCli(
    SEED_PRODUCT_DESCRIPTIONS.map((p) => p.description),
    PROJECT_ROOT
  );

  // Discover target organizations: demo IDs + CLI flags + remote D1 tenants
  const d1Tenants = readD1Tenants();
  const sharedOrgIds = new Set<string>([
    COMPANY_A_ORG_ID,
    ...parseCliFlag("--company-a"),
    ...d1Tenants
      .filter((t) => t.tier === "shared" && (!t.database_binding_name || t.database_binding_name === "HYPERDRIVE"))
      .map((t) => t.org_id),
  ]);

  const enterpriseOrgIds = new Set<string>([
    ...parseCliFlag("--company-b"),
    ...d1Tenants
      .filter((t) => t.tier === "enterprise" || t.tier === "dedicated" || t.database_binding_name === "HYPERDRIVE_ENTERPRISE")
      .map((t) => t.org_id),
  ]);

  let totalPassages = 0;

  // 1. Seed shared Neon database: Company A orgs + demo Company B org (for retrieval evals)
  for (const orgId of sharedOrgIds) {
    totalPassages += await seedPoliciesForOrg(orgId, COMPANY_A_ORG_ID, databaseUrl, embeddedDocs);
    await seedProductDescriptionsForOrg(orgId, databaseUrl, prodVectors, prodMode);
  }

  // Keep demo Company B org seeded in shared DB for evals/retrieval.json
  await forTenant({ orgId: COMPANY_B_ORG_ID, databaseUrl }, async (sql) => {
    await sql`
      INSERT INTO categories (org_id, category_id, name, description)
      VALUES (${COMPANY_B_ORG_ID}, 'CAT-COLD', 'Cold Chain', 'Temperature-controlled medical and vaccine transport')
      ON CONFLICT (org_id, category_id) DO NOTHING;
    `;
  });
  totalPassages += await seedPoliciesForOrg(COMPANY_B_ORG_ID, COMPANY_B_ORG_ID, databaseUrl, embeddedDocs);

  // 2. Seed enterprise Neon database (if configured): Company B enterprise orgs
  if (enterpriseDatabaseUrl && !enterpriseDatabaseUrl.includes("placeholder")) {
    for (const orgId of enterpriseOrgIds) {
      totalPassages += await seedPoliciesForOrg(
        orgId,
        COMPANY_B_ORG_ID,
        enterpriseDatabaseUrl,
        embeddedDocs
      );
    }
  } else if (enterpriseOrgIds.size > 0) {
    console.warn(
      "[WARN] Enterprise tenants found in D1, but DATABASE_URL_ENTERPRISE is not configured; skipping enterprise DB."
    );
  }

  console.log(`Done. Total policy passages loaded: ${totalPassages}.`);
}

main().catch((err) => {
  console.error("Embed script failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
