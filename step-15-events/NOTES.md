Live `/mcp` URL: https://learn-mcp-step-15.learn-mcp-ahsen.workers.dev/mcp

**Project defence video:** _(add the unlisted link after recording; see SUBMITTING.md section 10)_

# Step 15 Notes: Events

## How the Events extension works (prompt 2)
Sources: [MCP Events overview](https://modelcontextprotocol.io/extensions/events/overview) and SEP-3415 (`io.modelcontextprotocol/events`, Beta; the spec repo `modelcontextprotocol/ext-events` is authoritative).

- **Advertise.** The server lists `"io.modelcontextprotocol/events": { "listChanged": false }` under `capabilities.extensions` (`server/discover`). The client declares the same key in each request's `_meta`. Protocol 2026-07-28 or later.
- **Discover.** `events/list` returns each event type: `name`, `description`, `delivery` (any of `poll`, `push`, `webhook`), `inputSchema` (its arguments) and `payloadSchema` (its `data`). Schemas only change additively.
- **Every delivered event** is an EventOccurrence: `eventId` (stable, for dedup), `name`, `timestamp`, `data`, and in push and webhook a `cursor`.
- **Cursors** are opaque positions. `null` means "start from now". A cursor the server can't serve is answered with `truncated: true` and a fresh cursor, never an error. `maxAgeMs` limits how far back a replay goes.
- **Poll.** The client calls `events/poll { name, arguments, cursor }` and gets `{ events, cursor, truncated, hasMore, nextPollMs }`. No subscribe step and no server state.
- **Push.** `events/stream { name, arguments, cursor }` is a long-lived request. On its SSE response the server sends `notifications/events/active` (first), then `…/event`, `…/heartbeat` (with the cursor), `…/error` or `…/terminated`. Every notification carries `_meta["io.modelcontextprotocol/subscriptionId"]` (the request ID). The client cancels by closing the request.
- **Webhook.** `events/subscribe { name, arguments, delivery: { url, secret }, ttlMs }` is an idempotent upsert keyed on (principal, url, name, arguments). It returns a derived `id` and `refreshBefore`. Before delivering, the server proves the endpoint wants the events with a challenge handshake. Then it POSTs each event signed with `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>` (plus `X-MCP-Subscription-Id`). It retries non-2xx for about 15 minutes, and `410 Gone` ends the subscription. `events/unsubscribe` removes it.
- **Errors:** NotFound `-32023` (`data.kind: "event" | "subscription"`), Forbidden `-32024`, ResourceExhausted `-32025`, Unsupported `-32026`, CallbackEndpointError `-32027`, plus `-32602` InvalidParams.
- **Security:** payloads are untrusted (like tool results) and minimal. Re-check authorization at delivery time. Callback URLs are https only, SSRF-checked at delivery, and no redirects are followed.

## The plan for this server
| Question | Decision |
| --- | --- |
| Event names and payloads | `order.created` `{ order_id, order_date, order_total, currency, customer_name, line_count }` and `sales.threshold_reached` `{ month, total, threshold, currency, order_count }`. IDs and totals only, never an email, city or line items. Neither event takes arguments: the company comes from the token. |
| Where events live | `events` table in Neon (migration `0013_events.sql`), the company's append-only log, with forced row-level security like every business table. `seq` counts **per company** (1, 2, 3 … in each), so a cursor never reveals another company's volume. |
| Where subscriptions live | Webhook subscriptions, the challenge-verified URLs, the last threshold sent per month, the accepted event IDs and the delivered webhook IDs all live in the user's `UserState` Durable Object (`org:<orgId>:user:<userId>`), so they are per company by construction. |
| Delivery through a queue | `create_order` and `submit_draft` send one message `{ envelope, orderId }` to `stockroom-events-step-15` and return. The consumer re-checks the envelope, builds the payloads from Neon, writes the log, fans out to the company's members, and queues one `webhook-delivery` message per webhook subscriber. Each POST is retried by the queue, then dead-lettered. |
| Avoiding duplicates | (1) Deterministic event IDs (`evt_order_created_<orderId>`, `evt_threshold_<month>_<threshold cents>`) and the primary key `(org_id, event_id)`, so a redelivered message inserts nothing. (2) `UserState.acceptEvent` remembers accepted event IDs and the highest threshold sent per month. (3) `webhook-id` is fixed per message and recorded once delivered, so a redelivered webhook message is not POSTed twice. |
| Fallback | `list_recent_events` (read-only tool): the same log, same scoping, same signed cursors (`after_cursor`). |

## What was built (prompts 3 to 6)
- `src/events.ts`: event definitions and documented payload types; signed cursors (`c1.<seq>.<HMAC over company and seq>`); the log (`appendEvent` under a per-company advisory lock so `seq` commits in order, plus readers); the producer `publishOrderCreated`; the consumer (`processOrderCreated`, `fanOut`, `deliverWebhook`, `handleEventsBatch`); webhook signing, the challenge handshake, the secret format check and the SSRF URL check.
- `src/event-tools.ts`: `events/list`, `events/poll`, `events/stream` (push over the request's SSE response; checks the log every 3 s, heartbeats, re-checks membership every 60 s, ends after `EVENTS_STREAM_MAX_MS` = 5 min so the client reconnects with its cursor), `events/subscribe` and `events/unsubscribe`, and the `list_recent_events` tool.
- `src/user-state.ts`: subscription storage, `acceptEvent` (subscription match, dedup, threshold state), delivery status, and an alarm that prunes lapsed subscriptions.
- `src/tools.ts` and `src/draft-tools.ts`: `create_order` and `submit_draft` publish `order.created` after the order commits. A queue failure is logged and never fails the order.
- `wrangler.jsonc`: the `EVENTS_QUEUE` producer, and consumers for `stockroom-events-step-15` and its DLQ (5 retries with code-set backoff of 10 s, 30 s, 90 s, 270 s and 810 s).
- **Configurable threshold:** the existing per-company `sales_threshold` setting (`update_company_settings`, admins only; default 10,000). It fires once per month and threshold value; raising the threshold can fire it again.

## Tenant isolation
- The consumer takes **only** `orgId`, `userId` and `requestId` from the message, and `resolveTenantMembership` re-checks them in D1. It reads the order under row-level security for that company, so a forged envelope naming company B for company A's order finds nothing and writes nothing.
- Fan-out recipients come from D1 members **of the envelope's company only**. Each recipient's `UserState` is named from that company and user.
- At delivery time the recipient's membership is re-checked. A removed member's subscriptions are deleted and nothing is POSTed. Open streams re-check every 60 s and end with `notifications/events/terminated` (Forbidden).
- Cursors are HMAC-signed over the company ID. Another company's cursor is a `truncated` reset in poll and push, and a `cursor_reset` in the fallback tool, never a read.
- Webhook URLs must be https on a public host (no credentials, no localhost or `.local`, no private or reserved IPs, port 443) and pass the challenge. They are checked again at every delivery, and redirects are not followed.

## Events → tasks and widgets (prompt 5)
Every event carries server-written `next_actions` (in `_meta["stockroom/next_actions"]` for poll, push and webhook, and as `next_actions` in `list_recent_events`). The server instructions tell the model to consider them.
- `order.created` → `list_orders` for that date, which opens the **OrdersTable widget** with the new order.
- `sales.threshold_reached` → `generate_sales_report { from_month: M, to_month: M }`, which starts a **report task** (step 14; with no Tasks support it returns a `report_id` and the TaskStatus widget). It also suggests `get_sales_summary { group_by: "customer" }` for the month, which opens the **SalesChart widget**.

**Example flow:**
1. A sales rep says "Create order ORD-2026-1201 for CUST-101: 40 × PROD-101". `create_order` saves it and queues `order.created`.
2. The consumer writes `order.created`. This order lifts November above the company's 10,000 threshold, so it also writes `sales.threshold_reached { month: "2026-11", total: 10,240.00, threshold: 10,000 }`.
3. The manager's client receives it by webhook (ChatGPT), stream or poll, or the manager asks "anything new?" and the model calls `list_recent_events`.
4. The model reads `next_actions` and offers: "November just crossed 10,000. Shall I build the November report?" On yes it calls `generate_sales_report` → a task with progress → the finished report. "Who drove it?" → `get_sales_summary` → SalesChart.

## Tests (prompt 6)
- `test/events.spec.ts` (unit, 8 tests): cursor round trip, and rejection from another company or after an edit; deterministic event IDs; text cleaning; next actions; the URL safety check; the whsec_ secret format; the retry backoff.
- `tests/tenancy/events.spec.ts` (end to end against Neon, through `/mcp` and the Worker's own queue consumer, 8 tests):
  - the extension is advertised, `events/list` gives both events with all three modes, and `list_recent_events` is read-only with no company or user inputs;
  - `create_order` → queue → consumer → `order.created` (120.00, "Ayesha Traders", no email) and `sales.threshold_reached` (threshold 100) appear in `list_recent_events`, with next actions. A second order in the month adds no second threshold event. **Company B sees none of A's events, even with A's cursor**;
  - `events/poll`: start from now, then only the new event, then nothing. B with A's cursor gets `truncated: true` and no events. An unknown event is `-32023`, and arguments are `-32602`;
  - `events/subscribe`: rejects http, 127.0.0.1, 10.x, localhost and a bad secret, sending nothing to those URLs. A wrong challenge answer is `-32027` (`challenge_failed`). Refresh is an idempotent upsert with no second challenge;
  - **tenant isolation:** with subscribers in A and B, A's event is queued only for A's subscriber. A forged envelope (company B, A's order) is `order_not_found` and writes nothing. Company A paired with B's user is refused;
  - **duplicate delivery:** the same queue message processed twice gives one event row, one webhook message and `inserted: false` on the second pass. The same webhook message twice gives one POST, then `duplicate`, and the receiver verifies the HMAC signature;
  - a member removed from the company: delivery returns `recipient_removed`, nothing is POSTed, and their subscriptions are gone;
  - `events/stream`: `active` first, then the missed event replayed from the cursor, with its cursor and subscription ID, then the final result. Company B's stream with A's cursor gets `truncated: true` and no events.
- Full suite (2026-12-09), run one file at a time (`npx vitest run <file>`): **21 test files, 207 tests, all passed**, including every step 11 to 14 test and the cross-tenant suite. In a single `npm test` run, the Node test host twice crashed after a file's tests had passed, on a network reset (`ECONNRESET`, an unhandled socket error from a remote connection). Running the files one by one avoids it; it is not a test failure.

## Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked 2026-12-09)
- **Claude (claude.ai), Claude Desktop, Claude Code:** no Events support listed. The rest of the server works there. Use `list_recent_events` ("Any new events since last time?").
- **ChatGPT:** Events by **webhook** only. Note that a webhook subscription is made by ChatGPT's platform with its own https endpoint, so it must pass this server's challenge handshake. Recheck the matrix in a browser before you test, and record what you see here.

## How to trigger each event and confirm it arrived
Connect `https://learn-mcp-step-15.learn-mcp-ahsen.workers.dev/mcp` and sign in.

**Claude or ChatGPT (fallback tool):**
1. "Set our company's sales threshold to 500" (admin) → `update_company_settings`.
2. "Create order ORD-2026-1501 for CUST-101 with 20 × PROD-101 dated today" → `create_order` says an `order.created` event was sent.
3. A few seconds later: "Any new events?" → `list_recent_events` shows `order.created` and, once the month passes 500, `sales.threshold_reached`, with next actions. Say "yes, build that report" → `generate_sales_report` (a task).
4. "Anything new since then?" → the model passes the returned cursor, and only newer events come back.

**MCP Inspector** (`npx @modelcontextprotocol/inspector`, connect to the `/mcp` URL, sign in), using raw requests:
1. `events/list {}` → two events.
2. `events/poll {"name":"order.created","cursor":null}` → copy `cursor`. Create an order (tool tab), then `events/poll {"name":"order.created","cursor":"<cursor>"}` → the event.
3. `events/stream {"name":"sales.threshold_reached","cursor":null}` → `notifications/events/active`. Create orders past the threshold, and a `notifications/events/event` arrives within about 3 s. The stream ends after 5 minutes; reconnect with the last cursor.
4. Webhook: use an https endpoint you control that echoes `{"challenge": …}` for `{"type":"verification"}` bodies (for example a tiny Worker). Then send `events/subscribe {"name":"order.created","delivery":{"url":"https://<your-endpoint>","secret":"whsec_<base64 of 32 random bytes>"}}`. Create an order and check the endpoint's log for the signed POST. Finish with `events/unsubscribe`.
5. `npx wrangler tail learn-mcp-step-15` shows `events.published`, `events.order-created.recorded`, `events.webhook-delivery.delivered` and so on.

## Setup notes
- **Neon branch:** like steps 13 and 14, this step **reuses the `step-12` branch and its Hyperdrive configs** instead of a new `step-15` branch. The Cloudflare account is at its 10-Hyperdrive limit, and no Neon CLI, API key or authorized Neon MCP was available in this session. Migration 0013 is additive (one new table), so steps 12 to 14 keep working. It was applied to the shared and enterprise databases with `npm run db:migrate:all`. To split it later: free a Hyperdrive slot, create `step-15` from `step-12` in the Neon console, create a Hyperdrive on it (caching disabled), update `wrangler.jsonc`, `.dev.vars` and the `DATABASE_URL*` secrets, and run `npm run db:migrate:all`.
- **Queues:** `order-imports-step-15` (+ `-dlq`) and `stockroom-events-step-15` (+ `-dlq`). Queue names are account-wide, and a queue has one consumer Worker.
- **Workflow:** `sales-report-step-15`.
- **Not evented on purpose:** `bulk_import_orders` doesn't emit `order.created` per row (an import of 2,000 rows would flood subscribers). Its imported orders still count toward the monthly threshold on the next order.
- `compatibility_date` stays `2026-12-09`, the day this step was created (the same day as step 14).
