Live `/mcp` URL: https://learn-mcp-step-11.learn-mcp-ahsen.workers.dev/mcp

# Step 11 Notes: Per-User State with Durable Objects

## Durable Objects in plain words (prompt 2)
- **Naming.** A Durable Object class (here `UserState`) can have any number of instances, each picked by a name. `env.USER_STATE.idFromName(name)` always turns the same name into the same ID, anywhere in the world, so every request for `org:<orgId>:user:<userId>` reaches the same single object.
- **Storage.** Each object has its own private, durable storage (SQLite-backed, declared with `new_sqlite_classes` in `wrangler.jsonc`). It survives restarts and evictions; Worker memory does not.
- **Consistency.** One object runs in one place and handles its requests one at a time. Its storage calls are protected by input/output gates, so a read-then-write of the rate-limit counter can't be interleaved with another call. That is why 30 parallel writes let exactly 20 through (see `test/user-state.spec.ts`). KV can't do this: it can be up to a minute stale.
- **Alarms.** An object can set one timer for itself (`storage.setAlarm`). The runtime wakes the object at that time and calls `alarm()`, even if no request ever arrives, and retries it if it throws.

## Plan: `UserState`, one object per signed-in user
- **What it holds:** the draft order (`customer_id`, `order_date`, merged `lines`, a `version`, timestamps) and the write-call log for the rate limit (timestamps from the last minute).
- **Who picks the object:** `getUserState(env, tenant)` in `src/user-state.ts`, which calls the step 7 helper `tenantObjectName(tenant)` → `org:<orgId>:user:<userId>`. `orgId` and `userId` come only from the verified token (resolved and re-checked against D1 on every request in `authenticateMcpRequest`). No tool takes a company, user or object ID, so a user can't open someone else's draft by guessing a name, and the same user ID in two companies gets two separate objects.
- **The `/mcp` handler stays stateless.** `createMcpHandler` is still created once at module level and builds a fresh `McpServer` per request. There is no MCP session.
- **How this differs from `McpAgent`.** The old `McpAgent` pattern ran one Durable Object per *MCP session*: the protocol connection itself lived in the object, so state was tied to a session ID, lost when the client reconnected, and the spec has since removed protocol sessions. Here the object holds *application state* keyed by the *verified identity*, so a user's draft follows them across reconnects, clients (Claude and ChatGPT) and Worker copies, while the MCP layer stays stateless.

## What was built
| File | What it does |
| --- | --- |
| `src/user-state.ts` | `UserState` Durable Object (draft, sliding-window rate limit, alarm) and `getUserState()` |
| `src/rate-limit.ts` | `enforceWriteRateLimit()`: returns a recoverable `RATE_LIMITED` (429) error with `retry_after_seconds` and `retry_at`; fails closed (`RATE_LIMIT_UNAVAILABLE`) if the object can't be reached |
| `src/draft-tools.ts` | `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` |
| `src/index.ts` | exports `UserState` from the main module |
| `wrangler.jsonc` | `USER_STATE` binding + `v1` migration (`new_sqlite_classes`) |

- **Tool annotations:** `view_draft` is read-only and idempotent; `add_to_draft` writes (not idempotent, quantities add up); `clear_draft` is destructive but idempotent; `submit_draft` is destructive and not idempotent (it creates a permanent order).
- **`submit_draft`** checks the draft has a customer and lines, then calls the same `createOrder()` used by `create_order` (same validation, RLS transaction and price snapshot). It clears the draft only after the order is saved, and only if the draft is still the version it submitted (`clearDraftIfVersion`), so a line added mid-submit isn't lost. A validation error (for example `PRODUCT_NOT_FOUND`) keeps the draft.
- **Rate limit:** at most 20 write-tool calls per user per minute (sliding window), checked first in every write tool: `create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `invite_member`, `remove_member`, `register_company_sso`, `update_company_playbook`, `add_policy_document`. A refused call isn't counted and writes nothing; read-only tools keep working.

## Alarm clean-up (prompt 6)
Every draft change sets the object's alarm to `updated_at + 24h` (rate-limit calls set it to one minute ahead). When the alarm fires, `alarm()` deletes a draft untouched for 24 hours, trims old rate-limit entries, re-arms itself if anything is still live, and otherwise calls `deleteAll()` so the object keeps no storage at all.

**When no requests arrive:** after a short idle period the runtime evicts the object from memory (it isn't billed for duration while idle). Its storage stays on disk. The next request, or the alarm, starts it again with its storage intact, which is why nothing is kept in class fields: everything lives in `ctx.storage`.

**When Durable Objects are the wrong choice:** business records (orders belong in Neon with RLS), data many users read at once from anywhere (KV), or simple limits where an approximate count is fine (Cloudflare's rate-limiting binding is simpler but per-location and approximate, not an exact per-user count).

## Tests
- `test/user-state.spec.ts`: naming (`org:<orgId>:user:<userId>`; same user ID in two companies → different objects and drafts), draft merging, the version-checked clear, the 20/min limit with its retry time, exact limiting under 30 parallel calls, per-company counters, and the alarm (stale draft cleared, fresh draft kept and re-armed).
- `tests/tenancy/draft-orders.spec.ts` (through `/mcp`): tool annotations, a draft built over three calls then viewed and submitted to Neon, a failed submit keeping the draft, the same user in two companies never sharing a draft (injected `org_id`/`user_id` ignored), and the 21st write getting `RATE_LIMITED` with nothing written.
- The existing cross-tenant suite (`tests/tenancy/cross-tenant.spec.ts`) still runs unchanged.

## Prompts to try in Claude and ChatGPT
Build a draft over several messages:
1. "Start a draft order for customer CUST-101."
2. "Add 3 of PROD-101 to my draft."
3. "Also add 2 of PROD-102, and one more PROD-101."
4. "Show me my draft with the estimated total."
5. "Looks good, submit it."
6. "Show my draft again." (expect: no draft)

Trigger the rate limit:
- "Call add_to_draft 21 times in a row, each time adding 1 of PROD-101, and tell me exactly what the last call returned." (expect `RATE_LIMITED` with a wait time; then "Wait the time it said and try once more.")
- Afterwards: "Clear my draft."

## Setup notes
- **Neon branch:** created `step-11` (`br-rapid-voice-be3paf5v`) from `step-10` (`br-sweet-field-be0nv8lo`) in Neon project `learn-mcp` (`calm-poetry-02640881`). Endpoint host: `ep-solitary-union-be8j3t70.c-9.us-east-2.aws.neon.tech` (pooler: `ep-solitary-union-be8j3t70-pooler.c-9.us-east-2.aws.neon.tech`).
- **Hyperdrive configurations:**
  - `HYPERDRIVE` (`learn-mcp-step-11-hyperdrive`): `a3e5cb5724874ba1a80a1f2aad47c42e` → `neondb` as `stockroom_app` (`--caching-disabled=true`)
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-11-enterprise-hyperdrive`): `efff14e872d9432a87c1ecdac7550e97` → `stockroom_enterprise` as `stockroom_app` (`--caching-disabled=true`)
- **Setup commands (run in `step-11-durable-objects/`):**
  ```bash
  npx wrangler hyperdrive create learn-mcp-step-11-hyperdrive --connection-string="postgresql://stockroom_app:<password>@ep-solitary-union-be8j3t70.c-9.us-east-2.aws.neon.tech/neondb?sslmode=require" --caching-disabled=true
  npx wrangler hyperdrive create learn-mcp-step-11-enterprise-hyperdrive --connection-string="postgresql://stockroom_app:<password>@ep-solitary-union-be8j3t70.c-9.us-east-2.aws.neon.tech/stockroom_enterprise?sslmode=require" --caching-disabled=true
  npx wrangler secret put DATABASE_URL
  npx wrangler secret put DATABASE_URL_ENTERPRISE
  npm run db:migrate:all
  npm run deploy
  ```
- **Migrations & verification:**
  - `npm run db:migrate:all`: both `HYPERDRIVE` (`neondb`) and `HYPERDRIVE_ENTERPRISE` (`stockroom_enterprise`) on `ep-solitary-union-be8j3t70-pooler.c-9.us-east-2.aws.neon.tech` are up to date (10 migrations on record).
  - `npm run deploy`: deployed `learn-mcp-step-11` (`https://learn-mcp-step-11.learn-mcp-ahsen.workers.dev`, Version ID `9b06d1a6-9320-4f07-968f-7e46b45c8923`) bound to `HYPERDRIVE` (`a3e5cb5724874ba1a80a1f2aad47c42e`) and `HYPERDRIVE_ENTERPRISE` (`efff14e872d9432a87c1ecdac7550e97`).
  - `GET https://learn-mcp-step-11.learn-mcp-ahsen.workers.dev/api/db-check`: returned `200 OK` with `{"success": true, "version": "PostgreSQL 18.7 ..."}`.
  - `npm test`: 14 test files passed, 130 tests passed against the `step-11` branch.
- `compatibility_date` is `2026-12-08`, because Cloudflare (on UTC) rejected 2026-12-09 as a future date at deploy time.
- `scripts/build-skills.mjs` now reads `src/skills/monthly-sales-review/SKILL.md`. The step 10 script still pointed at a `v1/` path that no longer exists.

## Where to see the Durable Object
Cloudflare dashboard → **Storage & databases** → **Durable Objects** (or **Workers & Pages** → `learn-mcp-step-11` → **Bindings** → `USER_STATE`). The `UserState` namespace lists objects that have stored data; metrics show requests and storage. Object names are hashed into IDs, so you see IDs, not `org:...:user:...` names.
