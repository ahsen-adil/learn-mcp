import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EMBEDDING_MODEL,
  assertValidEmbedding,
  isTestEmbedderEnabled,
  testEmbedText,
} from "../src/embed.js";

const DEFAULT_CF_ACCOUNT_ID = "da14e4449a4dec414ef0f95c9837c5f7";

export function loadDevVars(projectRoot: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const devVarsPath = path.resolve(projectRoot, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return vars;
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

function readWranglerOAuthToken(): string | undefined {
  const candidates = [
    process.env.APPDATA
      ? path.join(process.env.APPDATA, "xdg.config", ".wrangler", "config", "default.toml")
      : "",
    path.join(os.homedir(), ".wrangler", "config", "default.toml"),
    path.join(os.homedir(), ".config", ".wrangler", "config", "default.toml"),
  ].filter(Boolean);

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, "utf-8");
    const match = content.match(/oauth_token\s*=\s*"([^"]+)"/);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/**
 * Calls Workers AI `@cf/baai/bge-m3` from Node CLI scripts, or uses the
 * deterministic test embedder when `USE_TEST_EMBEDDER=1`.
 */
export async function embedCli(
  texts: string[],
  projectRoot: string
): Promise<{ vectors: number[][]; mode: "test" | "workers-ai" }> {
  if (texts.length === 0) {
    return { vectors: [], mode: isTestEmbedderEnabled() ? "test" : "workers-ai" };
  }

  if (isTestEmbedderEnabled()) {
    const vectors = texts.map((t) => testEmbedText(t));
    vectors.forEach((v, i) => assertValidEmbedding(v, `testEmbedding[${i}]`));
    return { vectors, mode: "test" };
  }

  const devVars = loadDevVars(projectRoot);
  const accountId =
    process.env.CLOUDFLARE_ACCOUNT_ID ||
    devVars.CLOUDFLARE_ACCOUNT_ID ||
    DEFAULT_CF_ACCOUNT_ID;
  const apiToken =
    process.env.CLOUDFLARE_API_TOKEN ||
    devVars.CLOUDFLARE_API_TOKEN ||
    readWranglerOAuthToken();

  if (!apiToken) {
    throw new Error(
      "No Cloudflare API token or Wrangler OAuth token found. Run 'npx wrangler login', set CLOUDFLARE_API_TOKEN, or set USE_TEST_EMBEDDER=1."
    );
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Workers AI REST call failed (${res.status}): ${errText}`);
  }

  const json = (await res.json()) as {
    success?: boolean;
    result?: { data?: unknown };
    errors?: unknown[];
  };

  if (!json.success || !json.result || !Array.isArray(json.result.data)) {
    throw new Error(
      `Unexpected Workers AI response: ${JSON.stringify(json.errors ?? json)}`
    );
  }

  const data = json.result.data;
  if (data.length !== texts.length) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned ${data.length} vectors for ${texts.length} inputs.`
    );
  }

  const vectors: number[][] = [];
  for (let i = 0; i < data.length; i++) {
    const vec = data[i];
    assertValidEmbedding(vec, `workersAiEmbedding[${i}]`);
    vectors.push(vec);
  }

  return { vectors, mode: "workers-ai" };
}
