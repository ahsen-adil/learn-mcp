import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { embedCli, loadDevVars } from "../db/cli-embed.js";
import { forTenant } from "../src/db.js";
import { DEFAULT_SIMILARITY_THRESHOLD, isTestEmbedderEnabled } from "../src/embed.js";
import { findProductsByMeaning, searchSalesPolicy } from "../src/policy-tools.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

interface RetrievalQuestion {
  id: string;
  org_id: string;
  query: string;
  expected:
    | { type: "passage"; document_id: string; line: number }
    | { type: "abstain" };
}

interface ProductCodeQuestion {
  id: string;
  org_id: string;
  query: string;
  expected_product_id: string;
}

interface EvalSuite {
  questions: RetrievalQuestion[];
  product_code_questions?: ProductCodeQuestion[];
}

async function main(): Promise<void> {
  const devVars = loadDevVars(PROJECT_ROOT);
  const databaseUrl = process.env.DATABASE_URL || devVars.DATABASE_URL;
  const threshold = Number(
    process.env.SEARCH_SIMILARITY_THRESHOLD || DEFAULT_SIMILARITY_THRESHOLD
  );

  if (!databaseUrl || databaseUrl.includes("placeholder")) {
    throw new Error("DATABASE_URL is not configured in env or .dev.vars.");
  }

  const evalPath = path.join(__dirname, "retrieval.json");
  const suite = JSON.parse(fs.readFileSync(evalPath, "utf-8")) as EvalSuite;

  const mode = isTestEmbedderEnabled() ? "test-embedder" : "workers-ai (@cf/baai/bge-m3)";
  console.log(`=== Retrieval Evaluation (${mode}, threshold=${threshold}) ===\n`);

  const { vectors } = await embedCli(
    suite.questions.map((q) => q.query),
    PROJECT_ROOT
  );

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstentions = 0;

  let minAnswerableSim = 1;
  let maxAbstainSim = 0;

  for (let i = 0; i < suite.questions.length; i++) {
    const q = suite.questions[i];
    const vec = vectors[i];

    const res = await forTenant({ orgId: q.org_id, databaseUrl }, async (sql) => {
      return await searchSalesPolicy(sql, q.org_id, vec, { limit: 3, threshold });
    });

    if (q.expected.type === "passage") {
      answerableTotal++;
      const expectedDoc = q.expected.document_id;
      const expectedLine = q.expected.line;
      const hit = res.passages.some(
        (p) => p.document_id === expectedDoc && p.line === expectedLine
      );
      if (hit) foundInTop3++;
      const topSim = res.topSimilarity ?? 0;
      if (topSim < minAnswerableSim) minAnswerableSim = topSim;

      const topLabel = res.passages[0]
        ? `${res.passages[0].document_id}:${res.passages[0].line} (sim=${res.passages[0].similarity.toFixed(4)})`
        : `ABSTAINED (topSim=${topSim.toFixed(4)})`;

      console.log(
        `[${hit ? "PASS" : "FAIL"}] ${q.id} (${q.org_id}): expected ${expectedDoc}:${expectedLine}, got ${topLabel}`
      );
    } else {
      abstainTotal++;
      const ok = res.abstained;
      if (ok) correctAbstentions++;
      const topSim = res.topSimilarity ?? 0;
      if (topSim > maxAbstainSim) maxAbstainSim = topSim;

      console.log(
        `[${ok ? "PASS" : "FAIL"}] ${q.id} (${q.org_id}): expected abstain, got ${
          res.abstained ? "abstained" : `returned ${res.passages.length}`
        } (topSim=${topSim.toFixed(4)})`
      );
    }
  }

  console.log("\n--- Summary ---");
  console.log(`Found in top 3:      ${foundInTop3}/${answerableTotal}`);
  console.log(`Correct abstentions: ${correctAbstentions}/${abstainTotal}`);
  console.log(
    `Similarity margin:   min_answerable=${minAnswerableSim.toFixed(4)}, max_abstain=${maxAbstainSim.toFixed(4)}`
  );

  // Check product-code questions (semantic-only baseline vs hybrid)
  if (suite.product_code_questions && suite.product_code_questions.length > 0) {
    console.log("\n--- Product-Code Retrieval Check ---");
    const { vectors: prodVecs } = await embedCli(
      suite.product_code_questions.map((p) => p.query),
      PROJECT_ROOT
    );
    let prodHits = 0;
    for (let i = 0; i < suite.product_code_questions.length; i++) {
      const pq = suite.product_code_questions[i];
      const matches = await forTenant({ orgId: pq.org_id, databaseUrl }, async (sql) => {
        return await findProductsByMeaning(sql, pq.org_id, prodVecs[i], {
          limit: 3,
          queryText: pq.query,
        });
      });
      const hit = matches[0]?.product_id === pq.expected_product_id;
      if (hit) prodHits++;
      console.log(
        `[${hit ? "PASS" : "MISS"}] ${pq.id} ("${pq.query}"): expected ${pq.expected_product_id}, top1=${
          matches[0] ? `${matches[0].product_id} (sim=${matches[0].similarity.toFixed(4)})` : "none"
        }`
      );
    }
    console.log(`Product-code top-1:  ${prodHits}/${suite.product_code_questions.length}`);
  }

  if (foundInTop3 < answerableTotal || correctAbstentions < abstainTotal) {
    console.error("\nRetrieval evaluation failed: accuracy or abstention dropped below 100%.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Eval error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
