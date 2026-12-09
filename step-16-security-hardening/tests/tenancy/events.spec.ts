/**
 * Step 15 end-to-end: business events through the MCP Events extension.
 *
 * Against the Neon test branch, through /mcp and the Worker's own queue consumer:
 * - the extension is advertised; events/list describes order.created and
 *   sales.threshold_reached with poll, push and webhook delivery;
 * - create_order publishes through the events queue; the consumer writes both events and
 *   list_recent_events (the fallback) and events/poll return them;
 * - tenant isolation: company B never sees company A's events (fallback tool, poll, a
 *   stolen cursor), fan-out only reaches subscribers of the envelope's company, and a
 *   forged envelope can't create an event in another company;
 * - duplicate delivery: the same queue message twice writes one event and queues one
 *   webhook; the same webhook message twice POSTs once;
 * - webhook subscribe: https only, no private hosts, a whsec_ secret, and a challenge
 *   handshake before anything is delivered; a removed member stops receiving;
 * - push: events/stream sends active, then the event, on its SSE response.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker from "../../src/index.js";
import { getDb } from "../../src/db.js";
import { getUserState } from "../../src/user-state.js";
import { setChallengeFetchForTests, subscriptionId } from "../../src/event-tools.js";
import {
  EVENTS_EXTENSION_ID,
  deliverWebhook,
  processOrderCreated,
  type EventDeps,
  type OrderCreatedMessage,
  type WebhookDeliveryMessage,
} from "../../src/events.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

const EVENTS_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest-events", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS_EXTENSION_ID]: {} } },
};

// A valid whsec_ secret: base64 of 32 bytes.
const SECRET = `whsec_${btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 256)))}`;
const HOOK_A = "https://hooks.company-a.example.com/stockroom";
const HOOK_B = "https://hooks.company-b.example.com/stockroom";

describe("Step 15: events", { timeout: 120_000 }, () => {
  const orgA = "org_ev_e2e_a";
  const orgB = "org_ev_e2e_b";
  const adminA = "user_ev_admin_a";
  const memberA = "user_ev_member_a"; // webhook subscriber in A
  const adminB = "user_ev_admin_b"; // webhook subscriber in B

  const tokens: Record<string, string> = {
    [adminA]: "token_ev_admin_a",
    [memberA]: "token_ev_member_a",
    [adminB]: "token_ev_admin_b",
  };

  const sql = () => getDb(env.DATABASE_URL);

  function parseMcp(text: string): any {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) return JSON.parse(trimmed.substring(6));
    }
    return JSON.parse(text);
  }
  /** All JSON-RPC messages in an SSE body (notifications and the final result). */
  function sseMessages(text: string): any[] {
    return text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.substring(6)));
  }

  let nextId = 1;
  function request(user: string, method: string, params: Record<string, unknown>, modern = true) {
    return new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokens[user]}`,
        ...(modern ? { "mcp-protocol-version": "2026-07-28", "mcp-method": method } : {}),
        ...(modern && typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: modern ? { ...params, _meta: EVENTS_META } : params }),
    });
  }
  async function rpc(user: string, method: string, params: Record<string, unknown>, modern = true) {
    const res = await worker.fetch(request(user, method, params, modern), env, createExecutionContext());
    return parseMcp(await res.text());
  }
  async function callTool(user: string, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(user, "tools/call", { name, arguments: args }, false);
    return body.result as { isError?: boolean; content: { text: string }[]; structuredContent: any };
  }

  async function setMember(user: string, org: string, role: "admin" | "member") {
    await env.DB.prepare(`INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
      .bind(`mem_${user}`, org, user, role, new Date().toISOString())
      .run();
  }

  /** Inserts an order directly (as if create_order had committed it). */
  async function insertOrder(org: string, orderId: string, date: string, quantity: number) {
    await sql()`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (${org}, ${orderId}, 'CUST-EV-1', ${date}::date)`;
    await sql()`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      VALUES (${org}, ${orderId}, 1, 'PROD-EV-1', 10.00, ${quantity}, ${quantity * 10})
    `;
  }
  function orderMessage(org: string, user: string, orderId: string): OrderCreatedMessage {
    return { kind: "order-created", version: 1, envelope: { orgId: org, userId: user, requestId: crypto.randomUUID() }, orderId };
  }
  async function eventRows(org: string) {
    return await sql()<{ event_id: string; name: string; seq: string; data: any }>`
      SELECT event_id, name, seq, data FROM events WHERE org_id = ${org} ORDER BY seq
    `;
  }

  /** A fake webhook receiver: answers the challenge, records deliveries. */
  function fakeReceiver(status = 200) {
    const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
    const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      calls.push({ url: String(input), headers, body });
      if (body.type === "verification") return Response.json({ challenge: body.challenge });
      return new Response("ok", { status });
    }) as typeof fetch;
    return { fn, calls };
  }
  function deps(enqueued: WebhookDeliveryMessage[], fetchImpl: typeof fetch): EventDeps {
    return { enqueue: async (m) => void enqueued.push(m), fetch: fetchImpl, now: () => Date.now() };
  }

  async function cleanBusinessData() {
    for (const org of [orgA, orgB]) {
      await sql()`DELETE FROM events WHERE org_id = ${org}`;
      await sql()`DELETE FROM order_items WHERE org_id = ${org}`;
      await sql()`DELETE FROM orders WHERE org_id = ${org}`;
    }
  }

  beforeAll(async () => {
    for (const s of [migrationSql as string, tenantsMigrationSql as string]) {
      for (const stmt of s.split(";").map((x) => x.replace(/--.*$/gm, "").trim()).filter(Boolean)) {
        await env.DB.prepare(stmt).run();
      }
    }
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();
    for (const org of [orgA, orgB]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
        .bind(org, `Events ${org}`, org.replace(/_/g, "-"), now).run();
      await env.DB.prepare(`INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`)
        .bind(org).run();
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`)
      .bind("oc_ev_e2e", "client_ev_e2e", "Events E2E Client", JSON.stringify(["http://localhost/cb"])).run();
    for (const u of [adminA, memberA, adminB]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(u, u, `${u}@ev.local`, 1, now, now).run();
    }
    await setMember(adminA, orgA, "admin");
    await setMember(memberA, orgA, "member");
    await setMember(adminB, orgB, "admin");
    for (const [user, org] of [[adminA, orgA], [memberA, orgA], [adminB, orgB]] as const) {
      await env.DB.prepare(
        `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', `oat_${user}`, tokens[user], "client_ev_e2e", user, org, future, now, "openid").run();
    }

    await cleanBusinessData();
    // The same customer and product IDs in BOTH companies, so a leak would be silent.
    for (const org of [orgA, orgB]) {
      await sql()`INSERT INTO categories (org_id, category_id, name, description) VALUES (${org}, 'CAT-EV', 'Events Category', 'Step 15 test') ON CONFLICT (org_id, category_id) DO NOTHING`;
      await sql()`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES (${org}, 'CUST-EV-1', 'Ayesha Traders', 'private@ev.local', 'Lahore') ON CONFLICT (org_id, customer_id) DO NOTHING`;
      await sql()`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${org}, 'PROD-EV-1', 'CAT-EV', 'Carton', 10.00) ON CONFLICT (org_id, product_id) DO NOTHING`;
      // A low threshold so one order of 10 cartons (100.00) crosses it.
      await sql()`
        INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold) VALUES (${org}, 'USD', 1, 100)
        ON CONFLICT (org_id) DO UPDATE SET sales_threshold = 100, currency = 'USD'
      `;
    }
  });

  afterEach(() => setChallengeFetchForTests(null));

  afterAll(async () => {
    await cleanBusinessData();
    for (const org of [orgA, orgB]) {
      await sql()`DELETE FROM company_settings WHERE org_id = ${org}`;
      await sql()`DELETE FROM products WHERE org_id = ${org}`;
      await sql()`DELETE FROM customers WHERE org_id = ${org}`;
      await sql()`DELETE FROM categories WHERE org_id = ${org}`;
    }
  });

  it("advertises the extension and lists both events with all three delivery modes", async () => {
    const discover = await rpc(adminA, "server/discover", {});
    expect(discover.result?.capabilities?.extensions?.[EVENTS_EXTENSION_ID]).toEqual({ listChanged: false });

    const list = await rpc(adminA, "events/list", {});
    const events = list.result.events as { name: string; delivery: string[]; inputSchema: any; payloadSchema: any }[];
    expect(events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of events) {
      expect(e.delivery).toEqual(["poll", "push", "webhook"]);
      expect(e.inputSchema.properties).toEqual({});
    }
    // The payload never carries personal data beyond a display name.
    expect(Object.keys(events[0]!.payloadSchema.properties)).not.toEqual(expect.arrayContaining(["email", "customer_email", "city"]));

    const tools = (await rpc(adminA, "tools/list", {}, false)).result.tools as { name: string; annotations: any; inputSchema: any }[];
    const fallback = tools.find((t) => t.name === "list_recent_events")!;
    expect(fallback.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(Object.keys(fallback.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining(["org_id", "orgId", "user_id", "userId"]));
  });

  it("create_order publishes through the queue; the fallback tool shows the events to company A only", async () => {
    const created = await callTool(adminA, "create_order", {
      order_id: "ORD-EV-A-1",
      customer_id: "CUST-EV-1",
      order_date: "2026-11-05",
      lines: [{ product_id: "PROD-EV-1", quantity: 12 }],
    });
    expect(created.structuredContent.success).toBe(true);
    expect(created.content[0]!.text).toContain("order.created event was sent");

    // The Worker's own queue consumer picks it up; poll like a model would.
    let result: any;
    for (let i = 0; i < 30; i++) {
      result = (await callTool(memberA, "list_recent_events", {})).structuredContent;
      if (result.events.length >= 2) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const names = result.events.map((e: any) => e.name);
    expect(names).toEqual(["order.created", "sales.threshold_reached"]);
    const order = result.events[0];
    expect(order.event_id).toBe("evt_order_created_ORD-EV-A-1");
    expect(order.data).toEqual({
      order_id: "ORD-EV-A-1",
      order_date: "2026-11-05",
      order_total: 120,
      currency: "USD",
      customer_name: "Ayesha Traders",
      line_count: 1,
    });
    expect(JSON.stringify(order.data)).not.toContain("private@ev.local");
    expect(result.events[1].data).toMatchObject({ month: "2026-11", total: 120, threshold: 100, order_count: 1 });
    // Events lead to tasks and widgets.
    expect(result.events[1].next_actions[0]).toMatchObject({ tool: "generate_sales_report", arguments: { from_month: "2026-11", to_month: "2026-11" } });
    expect(order.next_actions[0].tool).toBe("list_orders");

    // Company B sees nothing of A's, with or without A's cursor.
    const asB = (await callTool(adminB, "list_recent_events", {})).structuredContent;
    expect(asB.events).toEqual([]);
    const stolen = (await callTool(adminB, "list_recent_events", { after_cursor: result.cursor })).structuredContent;
    expect(stolen.events).toEqual([]);
    expect(stolen.cursor_reset).toBe(true);

    // A second order in the same month: a new order.created, but no second threshold event.
    await callTool(adminA, "create_order", {
      order_id: "ORD-EV-A-2",
      customer_id: "CUST-EV-1",
      order_date: "2026-11-06",
      lines: [{ product_id: "PROD-EV-1", quantity: 1 }],
    });
    let newer: any;
    for (let i = 0; i < 30; i++) {
      newer = (await callTool(memberA, "list_recent_events", { after_cursor: result.cursor })).structuredContent;
      if (newer.events.length >= 1) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(newer.events.map((e: any) => e.event_id)).toEqual(["evt_order_created_ORD-EV-A-2"]);
    expect((await eventRows(orgA)).filter((r) => r.name === "sales.threshold_reached")).toHaveLength(1);
  });

  it("events/poll: start from now, then only newer events; another company's cursor is a reset", async () => {
    const first = (await rpc(adminA, "events/poll", { name: "order.created", cursor: null })).result;
    expect(first).toMatchObject({ resultType: "complete", events: [], truncated: false, hasMore: false });
    expect(first.cursor).toMatch(/^c1\.\d+\./);

    await insertOrder(orgA, "ORD-EV-POLL-1", "2026-10-02", 1);
    const outcome = await processOrderCreated(env, orderMessage(orgA, adminA, "ORD-EV-POLL-1"), deps([], fakeReceiver().fn));
    expect(outcome.kind).toBe("recorded");

    const second = (await rpc(adminA, "events/poll", { name: "order.created", cursor: first.cursor })).result;
    expect(second.events.map((e: any) => e.eventId)).toEqual(["evt_order_created_ORD-EV-POLL-1"]);
    expect(second.events[0]).toMatchObject({ name: "order.created", data: { order_id: "ORD-EV-POLL-1", order_total: 10 } });
    expect(second.events[0].cursor).toBeUndefined(); // poll carries the cursor at response level

    const third = (await rpc(adminA, "events/poll", { name: "order.created", cursor: second.cursor })).result;
    expect(third.events).toEqual([]);

    // Company B with A's cursor: truncated reset, nothing of A's.
    const stolen = (await rpc(adminB, "events/poll", { name: "order.created", cursor: first.cursor })).result;
    expect(stolen.truncated).toBe(true);
    expect(stolen.events).toEqual([]);

    // Unknown events and arguments are refused with the extension's error codes.
    expect((await rpc(adminA, "events/poll", { name: "order.deleted", cursor: null })).error.code).toBe(-32023);
    expect((await rpc(adminA, "events/poll", { name: "order.created", arguments: { org_id: orgB }, cursor: null })).error.code).toBe(-32602);
  });

  it("webhook subscribe: https only, no private hosts, a valid secret, and a passed challenge", async () => {
    const receiver = fakeReceiver();
    setChallengeFetchForTests(receiver.fn);
    const sub = (url: string, secret = SECRET) =>
      rpc(memberA, "events/subscribe", { name: "order.created", delivery: { url, secret } });

    expect((await sub("http://hooks.company-a.example.com/x")).error.code).toBe(-32602);
    expect((await sub("https://127.0.0.1/x")).error.code).toBe(-32602);
    expect((await sub("https://10.1.2.3/x")).error.code).toBe(-32602);
    expect((await sub("https://localhost/x")).error.code).toBe(-32602);
    expect((await sub(HOOK_A, "not-a-secret")).error.code).toBe(-32602);
    expect(receiver.calls).toHaveLength(0); // nothing was sent to a rejected URL

    // An endpoint that doesn't echo the challenge is never subscribed.
    setChallengeFetchForTests((async () => Response.json({ challenge: "wrong" })) as typeof fetch);
    const failed = await sub("https://evil.example.org/hook");
    expect(failed.error.code).toBe(-32027);
    expect(failed.error.data).toMatchObject({ reason: "challenge_failed" });

    setChallengeFetchForTests(receiver.fn);
    const ok = (await sub(HOOK_A)).result;
    expect(ok.id).toBe(await subscriptionId({ orgId: orgA, userId: memberA }, HOOK_A, "order.created"));
    expect(new Date(ok.refreshBefore).getTime()).toBeGreaterThan(Date.now());
    expect(receiver.calls).toHaveLength(1);
    expect(receiver.calls[0]!.body.type).toBe("verification");
    expect(receiver.calls[0]!.headers["webhook-signature"]).toMatch(/^v1,/);

    // Refresh is an idempotent upsert with the same ID, and no new challenge.
    const again = (await sub(HOOK_A)).result;
    expect(again.id).toBe(ok.id);
    expect(receiver.calls).toHaveLength(1);

    // Company B's admin subscribes to the same event with their own endpoint.
    const b = (await rpc(adminB, "events/subscribe", { name: "order.created", delivery: { url: HOOK_B, secret: SECRET } })).result;
    expect(b.id).not.toBe(ok.id);
  });

  it("tenant isolation: fan-out reaches only the envelope's company, and a forged envelope creates nothing", async () => {
    const receiver = fakeReceiver();
    setChallengeFetchForTests(receiver.fn);
    // Subscriptions exist in both companies (from the previous test, refreshed here).
    await rpc(memberA, "events/subscribe", { name: "order.created", delivery: { url: HOOK_A, secret: SECRET } });
    await rpc(adminB, "events/subscribe", { name: "order.created", delivery: { url: HOOK_B, secret: SECRET } });

    await insertOrder(orgA, "ORD-EV-ISO-1", "2026-09-03", 2);
    const enqueued: WebhookDeliveryMessage[] = [];
    const outcome = await processOrderCreated(env, orderMessage(orgA, adminA, "ORD-EV-ISO-1"), deps(enqueued, receiver.fn));
    expect(outcome).toMatchObject({ kind: "recorded", webhooksQueued: 1 });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.envelope).toMatchObject({ orgId: orgA, userId: memberA });
    expect(enqueued[0]!.subscriptionId).toBe(await subscriptionId({ orgId: orgA, userId: memberA }, HOOK_A, "order.created"));
    // Company B's subscriber got nothing, and B's log is empty of A's order.
    expect(enqueued.some((m) => m.envelope.orgId === orgB || m.envelope.userId === adminB)).toBe(false);
    expect((await eventRows(orgB)).map((r) => r.event_id)).not.toContain("evt_order_created_ORD-EV-ISO-1");

    // A forged envelope naming company B (with B's real admin) for A's order: row-level
    // security hides the order, so no event is written anywhere.
    const forged = await processOrderCreated(env, orderMessage(orgB, adminB, "ORD-EV-ISO-1"), deps(enqueued, receiver.fn));
    expect(forged.kind).toBe("order_not_found");
    expect(await eventRows(orgB)).toHaveLength(0);

    // An envelope pairing company A with B's user (not a member of A) is refused.
    const mixed = await processOrderCreated(env, orderMessage(orgA, adminB, "ORD-EV-ISO-1"), deps(enqueued, receiver.fn));
    expect(mixed.kind).toBe("refused");
    expect(enqueued).toHaveLength(1);
  });

  it("duplicate delivery is ignored: one event row, one webhook message, one POST", async () => {
    const receiver = fakeReceiver();
    setChallengeFetchForTests(receiver.fn);
    await rpc(memberA, "events/subscribe", { name: "order.created", delivery: { url: HOOK_A, secret: SECRET } });

    await insertOrder(orgA, "ORD-EV-DUP-1", "2026-08-04", 3);
    const msg = orderMessage(orgA, adminA, "ORD-EV-DUP-1");
    const enqueued: WebhookDeliveryMessage[] = [];

    const first = await processOrderCreated(env, msg, deps(enqueued, receiver.fn));
    const second = await processOrderCreated(env, msg, deps(enqueued, receiver.fn)); // the queue redelivers it
    expect(first).toMatchObject({ kind: "recorded", webhooksQueued: 1 });
    expect(second).toMatchObject({ kind: "recorded", webhooksQueued: 0 });
    if (second.kind === "recorded") {
      expect(second.events.every((e) => e.inserted === false)).toBe(true);
      expect(second.duplicates).toBeGreaterThan(0);
    }
    expect((await eventRows(orgA)).filter((r) => r.event_id === "evt_order_created_ORD-EV-DUP-1")).toHaveLength(1);
    expect(enqueued).toHaveLength(1);

    // The webhook message itself delivered twice: POSTed once, signed, then "duplicate".
    const delivery = enqueued[0]!;
    const d1 = await deliverWebhook(env, delivery, deps([], receiver.fn));
    const d2 = await deliverWebhook(env, delivery, deps([], receiver.fn));
    expect(d1).toEqual({ kind: "delivered", status: 200 });
    expect(d2).toEqual({ kind: "duplicate" });
    const posts = receiver.calls.filter((c) => c.body.eventId === "evt_order_created_ORD-EV-DUP-1");
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.url).toBe(HOOK_A);
    expect(post.headers["webhook-id"]).toBe(delivery.webhookId);
    expect(post.headers["x-mcp-subscription-id"]).toBe(delivery.subscriptionId);

    // The receiver can verify the signature with the secret it chose.
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(SECRET.slice(6)), (c) => c.charCodeAt(0)), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const signed = `${post.headers["webhook-id"]}.${post.headers["webhook-timestamp"]}.${JSON.stringify(post.body)}`;
    const sig = Uint8Array.from(atob(post.headers["webhook-signature"]!.slice(3)), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(signed))).toBe(true);
  });

  it("a member removed from the company stops receiving webhooks", async () => {
    const receiver = fakeReceiver();
    setChallengeFetchForTests(receiver.fn);
    await rpc(memberA, "events/subscribe", { name: "order.created", delivery: { url: HOOK_A, secret: SECRET } });
    await insertOrder(orgA, "ORD-EV-RM-1", "2026-07-04", 1);
    const enqueued: WebhookDeliveryMessage[] = [];
    await processOrderCreated(env, orderMessage(orgA, adminA, "ORD-EV-RM-1"), deps(enqueued, receiver.fn));
    expect(enqueued).toHaveLength(1);

    await env.DB.prepare(`DELETE FROM member WHERE id = ?`).bind(`mem_${memberA}`).run();
    try {
      const outcome = await deliverWebhook(env, enqueued[0]!, deps([], receiver.fn));
      expect(outcome).toEqual({ kind: "recipient_removed" });
      expect(receiver.calls.filter((c) => c.body.eventId === "evt_order_created_ORD-EV-RM-1")).toHaveLength(0);
      expect(await getUserState(env, { orgId: orgA, userId: memberA }).listWebhookSubscriptions()).toEqual([]);
    } finally {
      await setMember(memberA, orgA, "member");
    }
  });

  it("events/stream (push): active first, then the events after the cursor, on the SSE response", async () => {
    // A client that was disconnected reconnects with its last cursor and gets what it missed.
    const before = (await rpc(adminA, "events/poll", { name: "order.created", cursor: null })).result.cursor as string;
    await insertOrder(orgA, "ORD-EV-PUSH-1", "2026-06-04", 1);
    await processOrderCreated(env, orderMessage(orgA, adminA, "ORD-EV-PUSH-1"), deps([], fakeReceiver().fn));

    const res = await worker.fetch(request(adminA, "events/stream", { name: "order.created", cursor: before }), env, createExecutionContext());
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const messages = sseMessages(await res.text());
    expect(messages[0].method).toBe("notifications/events/active");
    expect(messages[0].params).toMatchObject({ truncated: false });
    const events = messages.filter((m) => m.method === "notifications/events/event");
    expect(events.map((m) => m.params.eventId)).toEqual(["evt_order_created_ORD-EV-PUSH-1"]);
    expect(events[0].params.cursor).toMatch(/^c1\./);
    expect(events[0].params._meta?.["io.modelcontextprotocol/subscriptionId"]).toBeDefined();
    expect(events[0].params._meta?.["stockroom/next_actions"]?.[0]?.tool).toBe("list_orders");
    expect(messages[messages.length - 1].result).toMatchObject({ resultType: "complete" });

    // Company B's stream with A's cursor: a truncated reset, and no event of A's.
    const resB = await worker.fetch(request(adminB, "events/stream", { name: "order.created", cursor: before }), env, createExecutionContext());
    const messagesB = sseMessages(await resB.text());
    expect(messagesB[0].method).toBe("notifications/events/active");
    expect(messagesB[0].params.truncated).toBe(true);
    expect(messagesB.some((m) => m.method === "notifications/events/event")).toBe(false);
  });
});
