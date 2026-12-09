Live `/mcp` URL: https://learn-mcp-step-12.learn-mcp-ahsen.workers.dev/mcp

# Step 12 Notes: Background Work with Queues

## Queues in plain words (prompt 2)
- **Producer and consumer.** A *producer* puts messages on a queue; a *consumer* takes them off later and does the work. Here the same Worker is both: the `bulk_import_orders` tool sends messages through the `ORDER_IMPORTS` binding, and the Worker's `queue()` handler (in `src/index.ts`) consumes them.
- **Batching.** The consumer doesn't get one message at a time: Cloudflare hands it up to `max_batch_size` messages at once (or whatever has arrived after `max_batch_timeout` seconds). Fewer invocations, fewer database round trips.
- **At-least-once delivery.** A message is guaranteed to be delivered, but it *can* be delivered more than once (a retry after a timeout, a crash after writing but before acking). So every write the consumer makes must be safe to repeat: *idempotent*.
- **Retries.** If the consumer calls `msg.retry()` (or throws), the message comes back later, up to `max_retries` times. `msg.retry({ delaySeconds })` lets the code back off.
- **Dead-letter queue (DLQ).** A message that still fails after its last retry is moved to another queue instead of being thrown away, so it can be inspected and handled.

## Plan: bulk order import
| Piece | Choice |
| --- | --- |
| Tools | `bulk_import_orders` (producer, admins only) and `get_import_status` (read-only, the caller's own imports) |
| Queues | `order-imports` (main) and `order-imports-dlq` (dead letters), both consumed by this Worker |
| Tables (Neon, migration `0010_order_imports.sql`) | `imports` (one row per import: status, totals, counters, reason) and `import_rows` (one row per CSV row: imported or failed, with code and message). Both have `org_id` in the key and forced row-level security |
| Message | `{ kind: "order-import-batch", version: 1, envelope: { orgId, userId, requestId }, importId, batchNumber, totalBatches, rows: [...] }`, up to ~50 CSV rows, all lines of one order always in the same message |
| Idempotency | The ledger key `(org_id, import_id, row_number)`. Each order and its ledger rows are written in **one transaction**, so either both exist or neither does. A redelivered message finds its rows in the ledger and skips them. Order IDs are also unique per company, so an import can never overwrite an existing order |

### CSV format
`order_id,customer_id,order_date,product_id,quantity` (any column order, case-insensitive). One row per order line; rows with the same `order_id` become one order and must share `customer_id` and `order_date`. Prices are snapshotted from the catalog, like `create_order`. Limits: 2,000 rows and 200,000 characters per import, 50 lines per order. One bad line fails its whole order (a half-imported order is worse than none); the other lines say `ORDER_HAS_INVALID_ROWS` and point at the bad row.

## Queue settings (prompt 3)
Commands (run once per Cloudflare account):
```bash
npx wrangler queues create order-imports
npx wrangler queues create order-imports-dlq
```
`wrangler.jsonc`:
- `producers: ORDER_IMPORTS → order-imports`: the binding the tool sends with.
- Consumer `order-imports`:
  - `max_batch_size: 10`: up to 10 messages (≈500 CSV rows) per invocation.
  - `max_batch_timeout: 5`: don't wait more than 5 s to fill a batch, so small imports start quickly.
  - `max_retries: 5`: a failing message is tried 6 times in all.
  - `retry_delay: 10`: default wait before a retry; the code overrides it per message with an exponential backoff (10 s, 20 s, 40 s, 80 s, 160 s, capped at 300 s) so a sleeping Neon compute has time to wake.
  - `dead_letter_queue: order-imports-dlq`: where a message goes after its last retry.
  - `max_concurrency: 3`: at most 3 consumer invocations at once, so a big import can't flood Neon with connections.
- Consumer `order-imports-dlq` (`max_retries: 3`): the same Worker marks the dead batch's rows `BATCH_FAILED_AFTER_RETRIES` so the import still finishes and the user sees why. It never writes orders.

## The consumer (prompt 5)
For each message, in `processImportBatch()` (`src/imports.ts`):
1. Parse the message with Zod. A malformed message is acked and logged: retrying can never fix it.
2. Read the company's tier and the user's **current** membership and role from D1 (`resolveTenantMembership`), not the role captured when the import started.
3. Open one tenant transaction through the step 7 router (`getTenantDb`), so `app.tenant_id` is the envelope's company and row-level security applies.
4. Look up the import with `FOR UPDATE` in that company only. Not found → ignored (another company's import, or a forged envelope). Created by a different user → ignored. Already `refused`/`failed` → ignored.
5. If the user is no longer a member, or no longer an admin: mark the import `refused` with a reason, write nothing, ack.
6. Skip rows already in the ledger; validate the rest; insert each valid order (header, lines, ledger rows) and record failed rows with a code and message; recompute the counters from the ledger and finish the import when every row is accounted for.

**Retry or not?**
| Error | What happens | Why |
| --- | --- | --- |
| Neon or Hyperdrive unreachable, compute waking up, D1 error, a write conflict with a concurrent copy of the same message | `msg.retry({ delaySeconds })` with backoff → DLQ after 5 retries | Transient: the same message will likely succeed later, and the ledger makes the retry safe |
| Bad row (unknown customer or product, bad date or quantity, duplicate order ID, wrong column count…) | Recorded as a failed row, message acked | Permanent: retrying would fail the same way; the user has to fix the data |
| User removed or demoted mid-import | Import marked `refused`, acked | The right to import is gone; later batches are refused too |
| Import not in this company / user mismatch / malformed message | Logged and acked | Can never succeed, and must never write anywhere |

## Status (prompt 6)
`get_import_status(import_id)` returns the status (`queued`, `processing`, `completed`, `completed_with_errors`, `refused`, `failed`), rows imported / failed / pending, `finished`, the first 20 failed rows (row number, order ID, code, message) and a count of failures by code. It only finds imports **started by the signed-in user in their current company**. Without `import_id` it lists the user's 5 most recent imports.

## Tenant isolation and authority at run time
- No tool takes a company or user ID. The envelope (`createTenantEnvelope`) is built from the verified token, and the consumer re-checks it against D1 and Neon before writing.
- `imports` and `import_rows` carry `org_id` in every key, with forced RLS, like every other business table.
- Tests (`tests/tenancy/bulk-import.spec.ts`):
  - a message whose envelope names company B but points at company A's import writes nothing anywhere (the lookup runs under B's RLS and finds nothing);
  - the same company with a different user is ignored;
  - another company's admin, or another user in the same company, gets `IMPORT_NOT_FOUND` from `get_import_status`;
  - **removal mid-import**: batch 1 is written, the user is removed from the company in D1, batch 2 is refused, and a redelivered batch 2 is ignored;
  - **demotion mid-import**: the same with the role changed from admin to member.

## Tests
- `test/imports.spec.ts` (unit): CSV parsing (quotes, CRLF, BOM, header errors, size and row limits, wrong column counts), batching (≤50 rows, an order never split, oversized orders), row validation, and the retry backoff.
- `tests/tenancy/bulk-import.spec.ts` (end to end, real Neon branch, Miniflare queue):
  - tool annotations, no company or user inputs;
  - a member gets `FORBIDDEN`, a bad header gets `CSV_BAD_HEADER`, and nothing is recorded;
  - a CSV with 3 good and 7 bad rows goes through `/mcp`, the real queue consumer, and `get_import_status`, with the exact failure codes, catalog prices, and nothing leaking into company B;
  - idempotency: the same message processed twice, and twice in one batch through `queue()`, gives one copy of each order;
  - removal and demotion mid-import, cross-tenant envelopes;
  - transient error → retry (not ack), malformed → ack, DLQ → rows marked failed.

## Queue or Workflow?
A Queue suits **many independent pieces**: each batch of rows can be processed on its own, in any order, in parallel, and retried alone. A Workflow (step 13) suits **one job with ordered steps**, waits and a status to check, for example "import, then wait for a manager's approval, then email a report". If the import needed "all or nothing" across batches, or steps after it, that's a Workflow.

## Looking ahead: file uploads
Today the CSV travels as text inside the tool call, so it passes through the model's context (hence the 200,000-character limit). With MCP's File Uploads extension, `bulk_import_orders` would change to:
1. A first call (e.g. `start_order_import`) creates the `imports` row and returns an upload target: a pre-signed PUT URL to Cloudflare R2 for the key `org:<orgId>:imports:<importId>.csv`, valid for a few minutes and limited in size.
2. The client uploads the file straight to R2 over HTTPS; the bytes never touch the model.
3. An R2 event notification (or a `finish_import` call) puts one "parse this file" message on the queue. The consumer streams the object from R2, splits it into the same 50-row batch messages, and the rest of this step is unchanged.
The row limit could then grow to hundreds of thousands, because only the status summary ever enters the model's context.

## Setup notes
- **Neon branch:** `step-12` (`br-dry-wildflower-bebevwfv`) created from `step-11` (`br-rapid-voice-be3paf5v`), with auto-delete set to **Never**. Endpoint: `ep-icy-band-bex5x9du.c-9.us-east-2.aws.neon.tech` (pooler `ep-icy-band-bex5x9du-pooler…`). The Neon project was at its 10-branch limit, so the unused `step-06-dev` branch was deleted first.
- **`stockroom_app` password:** reset on the `step-12` branch only (a random value, stored only in the Hyperdrive config), because the step 11 password isn't kept locally. Other branches are unchanged.
- **Hyperdrive:**
  - `HYPERDRIVE` → `learn-mcp-step-12-hyperdrive` (`e8e9d44bd4ea42de9a9450ae2fad2259`) → step-12 branch `neondb` as `stockroom_app`, caching disabled.
  - `HYPERDRIVE_ENTERPRISE` → **reuses** `learn-mcp-step-11-enterprise-hyperdrive` (`efff14e872d9432a87c1ecdac7550e97`), because the Cloudflare account is at its 10-Hyperdrive limit. Enterprise (dedicated-tier) tenants of step 12 therefore use the step-11 branch's `stockroom_enterprise` database, and migration 0010 was applied there too (additive: two new tables, nothing step 11 uses changes). `.dev.vars` points `DATABASE_URL_ENTERPRISE` there as well. To give step 12 its own enterprise database, free a Hyperdrive slot (or move to Workers Paid), then `npx wrangler hyperdrive create learn-mcp-step-12-enterprise-hyperdrive --connection-string="postgresql://stockroom_app:<password>@ep-icy-band-bex5x9du.c-9.us-east-2.aws.neon.tech/stockroom_enterprise?sslmode=require" --caching-disabled=true`, update the ID in `wrangler.jsonc` and `.dev.vars`, and run `npm run db:migrate:all`.
- **Queue names are account-wide**, and a queue can have only one consumer Worker. Step 13 will need its own queue names (or must stop step 12 consuming these) if it copies this config.
- **Verification:**
  - `npm run db:migrate:all`: `0010_order_imports.sql` applied to `HYPERDRIVE` (step-12 `neondb`) and `HYPERDRIVE_ENTERPRISE` (step-11 `stockroom_enterprise`).
  - `npm run typecheck`: clean.
  - `npm test`: 16 test files, 159 tests passed against the `step-12` branch (all step 11 tests plus the new step 12 ones).
  - `npm run deploy`: `learn-mcp-step-12` (Version ID `1fd0af86-40a5-4234-b57c-e74e91a453fe`), producer for `order-imports`, consumer for `order-imports` and `order-imports-dlq`. Secrets `BETTER_AUTH_SECRET`, `DATABASE_URL`, `DATABASE_URL_ENTERPRISE` set with `wrangler secret bulk`.
  - `GET /api/db-check`: `200`, PostgreSQL 18.7 through Hyperdrive. `POST /mcp` without a token: `401`. `/.well-known/oauth-protected-resource`: OK.
- `compatibility_date` stays `2026-12-08`: Cloudflare (UTC) still rejects 2026-12-09 at deploy time.

## Sample CSV and prompts to try (prompt 7)
Sample file: `samples/orders-import-sample.csv` (12 rows: 6 good rows making 4 orders, and 6 bad rows: unknown customer, impossible date `2025-04-31`, unknown product, quantity `zero`, an existing order ID and a missing column).

In Claude and ChatGPT (signed in as a company **admin**):
1. "Import these past orders for my company: (paste the CSV)". Expect an import ID straight away.
2. "Check on that import." Repeat until it says finished.
3. "Which rows failed and why? Give me a corrected CSV for just the failed rows I can fix."
4. "Show my recent imports."
5. "List orders from 2025 for CUST-101." (the imported order appears)

Import the same file again to see every row come back as `DUPLICATE_ORDER_ID`: nothing is imported twice.

## Where to see the queues
Cloudflare dashboard → **Storage & databases** → **Queues** (or **Workers & Pages** → **Queues**):
- `order-imports`: **Metrics** shows messages sent, delivered, retried and the backlog; **Settings** shows the consumer (`learn-mcp-step-12`) with its batch size, retries and DLQ. **Messages** → **List messages** previews waiting messages (normally empty, because they're consumed within seconds).
- `order-imports-dlq`: should stay empty. Anything here is a batch that failed every retry; the DLQ consumer marks its rows failed and acks it.
- Consumer logs: **Workers & Pages** → `learn-mcp-step-12` → **Logs**, or `npx wrangler tail learn-mcp-step-12`. Each message logs one JSON line (`import.processed`, `import.refused`, `import.ignored`, `import.retry`, `import.dead_lettered`) with `orgId`, `requestId` and `importId`.
