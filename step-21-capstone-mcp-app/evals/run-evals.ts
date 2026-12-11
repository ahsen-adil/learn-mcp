/**
 * Stockroom Inventory: automated evaluation of tool and screen choice, through the Claude
 * API's MCP connector.
 *
 * For each case in evals/prompts.json, the prompt goes to the model with the deployed /mcp
 * server attached, and the FIRST tool the model calls is compared with the expected tool
 * (some cases accept more than one). The expected tool decides the screen, because each
 * screen belongs to one tool. Results go to evals/results/ (Markdown + latest.json for the gate).
 *
 * Needs (shell or .dev.vars):
 *   ANTHROPIC_API_KEY   Claude API key (a run of 25 prompts costs a few cents)
 *   MCP_URL             e.g. https://learn-mcp-step-21-staging.<you>.workers.dev/mcp
 *   MCP_TOKEN           an access token for a test user (see NOTES.md, "Running the evals")
 * Optional: EVAL_MODEL (default claude-sonnet-5-5)
 *
 *   npm run evals
 */
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envValue } from "../db/env.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODEL = process.env.EVAL_MODEL || "claude-sonnet-5-5";
const SERVER_NAME = "stockroom-inventory";
// The MCP connector beta header from the Claude API docs (mcp-connector).
const MCP_BETA = "mcp-client-2025-11-20";

type EvalCase = {
  id: string;
  persona?: string;
  intent?: string;
  prompt: string;
  expected_tool: string;
  also_ok?: string[];
  expected_widget: string | null;
  expected_input?: Record<string, unknown>;
};
type ToolCall = { name: string; input: Record<string, unknown> };

/** Step 19: the keys of `expected` that the call's input does not match (empty = all match). */
function inputMismatches(expected: Record<string, unknown> | undefined, input: Record<string, unknown>): string[] {
  return Object.entries(expected ?? {})
    .filter(([k, v]) => JSON.stringify(input[k]) !== JSON.stringify(v))
    .map(([k, v]) => `${k}=${JSON.stringify(input[k])} (expected ${JSON.stringify(v)})`);
}
type Evals = { cases: EvalCase[] };

interface ContentBlock {
  type: string;
  name?: string;
  server_name?: string;
  input?: Record<string, unknown>;
}

async function askModel(prompt: string, apiKey: string, mcpUrl: string, mcpToken: string): Promise<ToolCall[]> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": MCP_BETA,
    },
    body: JSON.stringify({
      model: MODEL,
      // Room for adaptive thinking before the first tool call; 1024 could stop the turn early.
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
      mcp_servers: [{ type: "url", url: mcpUrl, name: SERVER_NAME, authorization_token: mcpToken }],
      tools: [{ type: "mcp_toolset", mcp_server_name: SERVER_NAME }],
    }),
  });
  if (!res.ok) {
    // Report the status and error type only: the body can echo request details.
    const err = (await res.json().catch(() => null)) as { error?: { type?: string } } | null;
    throw new Error(`Claude API returned HTTP ${res.status}${err?.error?.type ? ` (${err.error.type})` : ""}`);
  }
  const body = (await res.json()) as { content: ContentBlock[]; stop_reason?: string };
  // Check why the turn ended before reading it, so a refusal isn't scored as "no tool".
  if (body.stop_reason === "refusal") throw new Error("the model declined (stop_reason refusal)");
  return body.content
    .filter((b) => b.type === "mcp_tool_use" && b.name)
    .map((b) => ({ name: b.name as string, input: b.input ?? {} }));
}

async function main(): Promise<void> {
  const apiKey = envValue("ANTHROPIC_API_KEY");
  const mcpUrl = envValue("MCP_URL");
  const mcpToken = envValue("MCP_TOKEN");
  if (!apiKey || !mcpUrl || !mcpToken) {
    console.error("Set ANTHROPIC_API_KEY, MCP_URL and MCP_TOKEN first (see the header of this file).");
    process.exit(1);
  }

  const setFile = process.argv[2] || "prompts.json";
  const setName = path.basename(setFile, ".json");
  const isDefaultSet = setName === "prompts";
  const evals = JSON.parse(readFileSync(path.join(here, setFile), "utf-8")) as Evals;
  const rows: string[] = [];
  let passed = 0;

  for (const c of evals.cases) {
    let calls: ToolCall[] = [];
    let note = "";
    try {
      calls = await askModel(c.prompt, apiKey, mcpUrl, mcpToken);
    } catch (err) {
      note = err instanceof Error ? err.message : "request failed";
    }
    const first = calls[0]?.name ?? "(none)";
    const accepted = [c.expected_tool, ...(c.also_ok ?? [])];
    const mismatches = calls[0] && accepted.includes(first) ? inputMismatches(c.expected_input, calls[0].input) : [];
    if (mismatches.length) note = `${note ? `${note}; ` : ""}args: ${mismatches.join(", ")}`;
    const ok = accepted.includes(first) && mismatches.length === 0;
    if (ok) passed++;
    const widget = c.expected_widget ?? "none";
    rows.push(`| ${c.id} | ${c.persona ?? c.intent ?? ""} | ${c.prompt} | ${c.expected_tool} | ${widget} | ${first} | ${ok ? "pass" : "FAIL"} | ${note} |`);
    console.log(`${ok ? "pass" : "FAIL"} ${c.id} expected ${c.expected_tool}, got ${first}${note ? ` (${note})` : ""}`);
  }

  const date = new Date().toISOString().slice(0, 10);
  const outDir = path.join(here, "results");
  mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, isDefaultSet ? `automated-${date}.md` : `${setName}-automated-${date}.md`);
  const table = [
    `# Automated tool-selection evals (${date})`,
    "",
    `Model: \`${MODEL}\`. Result: **${passed} of ${evals.cases.length}** first tool calls matched.`,
    "",
    "| Case | Persona / intent | Prompt | Expected tool | Expected widget | First tool called | Result | Note |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  writeFileSync(outFile, table);
  // Step 18: a machine-readable summary for the release gate (scripts/eval-gate.mjs).
  writeFileSync(
    path.join(outDir, isDefaultSet ? "latest.json" : `${setName}-latest.json`),
    JSON.stringify({ date, model: MODEL, mcpUrl, passed, total: evals.cases.length, passRate: passed / evals.cases.length }, null, 2) + "\n"
  );
  console.log(`\n${passed}/${evals.cases.length} passed. Wrote ${outFile}`);
  // A failing eval is a signal to review tool descriptions, so exit non-zero.
  if (passed < evals.cases.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : "eval run failed");
  process.exit(1);
});
