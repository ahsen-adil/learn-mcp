/**
 * Free check before a live eval run: no Claude API call, so it costs nothing.
 *
 *   npm run evals:preflight
 *
 * It checks that:
 *   1. ANTHROPIC_API_KEY, MCP_URL and MCP_TOKEN are set (from the environment, or .dev.vars),
 *   2. the server at MCP_URL accepts MCP_TOKEN and lists its tools,
 *   3. every expected tool in the eval files exists on that server.
 *
 * It never prints a key or token, only whether each one is set.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

/** Environment first, then .dev.vars (same rule as the step's db scripts). */
function envValue(key) {
  if (process.env[key]) return process.env[key];
  const file = path.join(root, ".dev.vars");
  if (!fs.existsSync(file)) return undefined;
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq > 0 && t.slice(0, eq).trim() === key) return t.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

/** tools/list as a 2026-07-28 client: Mcp-Method header plus the per-request _meta envelope. */
async function listTools(url, token) {
  const tools = [];
  let cursor;
  do {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          ...(cursor ? { cursor } : {}),
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "evals-preflight", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    if (res.status === 401) throw new Error("the server refused MCP_TOKEN (401): get a fresh token for a test user");
    if (!res.ok) throw new Error(`the server returned HTTP ${res.status}`);
    const text = await res.text();
    // The reply may be plain JSON or a one-event SSE stream.
    const json = JSON.parse(text.trim().startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5));
    if (json.error) throw new Error(`tools/list failed: ${json.error.message}`);
    tools.push(...json.result.tools.map((t) => t.name));
    cursor = json.result.nextCursor;
  } while (cursor);
  return tools;
}

async function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) throw new Error("name the eval file(s), e.g. node evals/preflight.mjs tool-evals.json");

  let ok = true;
  for (const key of ["ANTHROPIC_API_KEY", "MCP_URL", "MCP_TOKEN"]) {
    const set = Boolean(envValue(key));
    console.log(`${set ? "ok  " : "MISSING"} ${key}${set ? " is set" : ""}`);
    ok &&= set;
  }
  const url = envValue("MCP_URL");
  const token = envValue("MCP_TOKEN");
  if (!url || !token) throw new Error("set MCP_URL and MCP_TOKEN (see evals/README.md)");

  const tools = await listTools(url, token);
  console.log(`ok   the server accepted the token and lists ${tools.length} tools`);

  for (const file of files) {
    const { cases } = JSON.parse(fs.readFileSync(path.join(here, file), "utf-8"));
    const expected = new Set(cases.flatMap((c) => [c.expected_tool, ...(c.also_ok ?? [])]));
    const missing = [...expected].filter((t) => !tools.includes(t));
    if (missing.length) {
      ok = false;
      console.log(`FAIL ${file}: ${missing.length} expected tool(s) not on the server: ${missing.join(", ")}`);
    } else {
      console.log(`ok   ${file}: all ${cases.length} cases name tools the server has`);
    }
  }
  if (!ok) process.exitCode = 1;
  else console.log("\nReady: `npm run evals` will now spend real API credit.");
}

main().catch((err) => {
  // Never print the error's request details: they could include the token.
  console.error(`FAIL ${err instanceof Error ? err.message : "preflight failed"}`);
  // exitCode, not process.exit(): exiting while fetch is closing crashes Node on Windows.
  process.exitCode = 1;
});
