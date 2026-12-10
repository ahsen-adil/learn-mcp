// Step 18: the release gate for automated evals.
//
// Reads evals/results/latest.json (written by `npm run evals`) and evals/baseline.json
// (committed), and exits non-zero when the pass rate drops below the baseline minus the
// allowed tolerance. CI runs this against staging before the production approval, so a
// change that makes the model pick the wrong tools never reaches production.
//
// Raise the baseline (in a reviewed commit) when you improve tool descriptions.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const latestPath = path.join(root, "evals", "results", "latest.json");
const baselinePath = path.join(root, "evals", "baseline.json");

if (!existsSync(latestPath)) {
  console.error("No evals/results/latest.json: the eval run did not finish. Blocking the release.");
  process.exit(1);
}
const latest = JSON.parse(readFileSync(latestPath, "utf-8"));
const baseline = JSON.parse(readFileSync(baselinePath, "utf-8"));
const minimum = baseline.passRate - (baseline.tolerance ?? 0);

const pct = (n) => `${(n * 100).toFixed(1)}%`;
console.log(`Eval pass rate: ${pct(latest.passRate)} (${latest.passed}/${latest.total}) against ${latest.mcpUrl}`);
console.log(`Baseline: ${pct(baseline.passRate)}, tolerance ${pct(baseline.tolerance ?? 0)}, minimum ${pct(minimum)}`);

if (latest.total === 0 || latest.passRate < minimum) {
  console.error("Pass rate dropped below the baseline. Blocking the release: review tool names and descriptions.");
  process.exit(1);
}
console.log("Eval gate passed.");
