/**
 * Test helpers: a local D1 with Better Auth's tables, companies, people and OAuth tokens,
 * and a client that calls the Worker's /mcp endpoint exactly as Claude or ChatGPT would.
 *
 * Business data lives on the Neon "dev" branch. Each test file uses its own random company
 * IDs, so runs never collide, and cleanup() removes those companies' rows afterwards.
 */
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { getDb } from "../src/db.js";
// @ts-expect-error raw import of the D1 migration
import betterAuthSql from "../migrations/0000_better_auth.sql?raw";

export const BASE = "http://localhost:8787";

let schemaReady = false;
export async function setupAuthSchema(): Promise<void> {
  if (schemaReady) return;
  const statements = (betterAuthSql as string)
    .split(";")
    .map((s) => s.replace(/--.*$/gm, "").trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await env.DB.prepare(stmt).run();
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`)
    .bind("oc_test", "client_test", "Test client", JSON.stringify(["http://localhost/cb"]))
    .run();
  schemaReady = true;
}

export function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

export async function createCompany(name: string): Promise<string> {
  const orgId = uid("org_test");
  await env.DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
    .bind(orgId, name, orgId, new Date().toISOString())
    .run();
  return orgId;
}

export interface Person {
  userId: string;
  email: string;
  token: string;
}

/** Creates a user, a membership with the given Better Auth role, and an OAuth token bound to the company. */
export async function createPerson(orgId: string, role: "admin" | "member" | "owner", label: string): Promise<Person> {
  const userId = uid("user");
  const email = `${label}-${userId}@test.local`.toLowerCase();
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`)
    .bind(userId, label, email, now, now)
    .run();
  await env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(uid("mem"), orgId, userId, role, now)
    .run();
  const token = await issueToken(userId, orgId);
  return { userId, email, token };
}

export async function issueToken(userId: string, orgId: string, resource = `${BASE}/mcp`): Promise<string> {
  const token = uid("tok") + uid("x");
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(JSON.stringify([resource]), uid("oat"), token, "client_test", userId, orgId, new Date(Date.now() + 3_600_000).toISOString(), now, "openid")
    .run();
  return token;
}

function parseMcp(text: string): any {
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t.startsWith("data: ")) return JSON.parse(t.slice(6));
  }
  return JSON.parse(text);
}

let rpcId = 1;
export async function mcp(token: string | null, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await worker.fetch(
    new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) }),
    env,
    { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  );
  const text = await res.text();
  let body: any = text;
  try {
    body = parseMcp(text);
  } catch {
    // leave as text
  }
  return { status: res.status, body };
}

/** Calls a tool and returns its result (content, structuredContent, isError). */
export async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const { status, body } = await mcp(token, "tools/call", { name, arguments: args });
  if (status !== 200 || !body?.result) throw new Error(`tools/call ${name} failed: HTTP ${status} ${JSON.stringify(body).slice(0, 500)}`);
  return body.result;
}

export function text(result: any): string {
  return (result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
}

/** Confirms a gated tool the way a client does: first call, then retry with the token and typed text. */
export async function confirmAndRun(token: string, name: string, args: Record<string, unknown>, typed: string): Promise<any> {
  const first = await tool(token, name, args);
  const requestState = first.structuredContent?.requestState;
  if (!requestState) return first;
  return tool(token, name, { ...args, confirmation_token: requestState, confirm_text: typed });
}

/** Removes every Neon row of the given companies (owner role, which bypasses row-level security). */
export async function cleanup(orgIds: string[]): Promise<void> {
  const sql = getDb(env.DATABASE_URL_OWNER);
  for (const table of ["stock_movements", "purchase_order_lines", "purchase_orders", "products", "suppliers", "company_settings"]) {
    await sql.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgIds]);
  }
}
