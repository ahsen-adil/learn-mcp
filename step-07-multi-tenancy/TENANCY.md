# Tenancy Architecture Decision Record (`step-07-multi-tenancy`)

## Context

Stockroom serves two distinct customer segments from a single Cloudflare Workers MCP deployment:

1. **Small & mid-sized distributors (standard plan):** Many cost-sensitive companies with modest data volumes and standard compliance requirements.
2. **Large enterprise retailers (enterprise tier):** Customers that contractually require dedicated database isolation, independent backup/recovery, or their own identity provider (SSO).

Our goal is to choose a multi-tenancy data architecture on Neon Postgres + Cloudflare Hyperdrive, and establish a uniform tenant context & routing plan across every layer of the MCP server before implementing code changes.

---

## Comparison of Isolation Models

Following the [Neon Multitenancy Guide](https://neon.com/docs/guides/multitenancy) and *The AI Agent Factory* (Lessons [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), and [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/)):

| Dimension | Shared Schema + RLS (**Pool**) | Schema per Tenant (**Bridge**) | Database / Neon Project per Tenant (**Silo**) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation inside shared tables via `org_id` + `FORCE ROW LEVEL SECURITY` + `NOBYPASSRLS` role (`stockroom_app`) + transaction-local `set_config('app.tenant_id', $1, true)`. Requires strict discipline on `TRUNCATE`, views (`security_invoker`), materialized views, and `SECURITY DEFINER` functions. | Namespace isolation (`tenant_a.orders`, `tenant_b.orders`) inside one database. Relies on `search_path` or schema-qualified queries; a missed `SET LOCAL search_path` or connection-pool leak still reaches another schema in the same DB. | Physical/instance-level isolation. Each tenant has its own Postgres database (or dedicated Neon project with its own compute and storage). Zero risk of a missing `WHERE` clause or pool state leaking another tenant's rows. |
| **Cost** | **Lowest.** All shared tenants share one Neon database, one compute, and one Hyperdrive config. Near-zero marginal infrastructure cost per new distributor. | **Medium-low** at small scale (shared compute), but Postgres system catalog (`pg_class`, `pg_attribute`) bloats as table counts multiply by `N` tenants, driving up memory/compute overhead. | **Higher per active tenant**, though Neon's scale-to-zero keeps idle databases inexpensive compared to always-on RDS instances. Requires one Hyperdrive config and connection string secret/binding per dedicated database. |
| **Migrations** | **Simplest.** Run numbered SQL migrations once against the shared database. Zero schema drift between tenants. | **Complex & fragile.** Must loop DDL across `N` schemas in one DB. Partial failures leave schemas out of sync, and long DDL locks contend across tenants on the same instance. | **Automated fan-out.** Same numbered migrations run across the shared DB plus each dedicated DB via a tenant registry / migration script. Keeps identical schema across tiers, with per-DB rollout control. |
| **Noisy Neighbours** | **Shared blast radius.** One tenant running heavy queries or bulk writes shares CPU, IOPS, and Hyperdrive connection limits with everyone on the pool. Mitigated via query limits, pagination, and per-tenant rate limits. | **Shared blast radius.** Same underlying compute, memory, WAL, and connection pool. Heavy vacuuming or queries in one schema degrade all other schemas. | **Eliminated.** In a dedicated Neon project, each enterprise tenant gets its own compute autoscaling and its own Hyperdrive pool. One tenant's traffic spike cannot slow down others. |
| **Backups & Recovery** | **Fleet-wide only.** Neon PITR restores the whole branch/database; recovering one company's accidental delete requires restoring to a temporary branch and surgically copying that tenant's rows back. | **Fleet-wide only.** As Neon's multitenancy guide notes, schema-per-tenant does not unlock per-tenant PITR—restoring the database affects every schema. | **Independent per tenant.** Supports per-customer PITR, branch restores, or scheduled `pg_dump` exports without touching any other tenant. |
| **Compliance** | **Hardest for strict contracts.** Co-mingled storage in a single region makes HIPAA, strict data residency, or contractual "physically separate DB" clauses difficult to satisfy. | **Weak for compliance.** Data still coexists in one database, one region, and one backup stream; offboarding still requires per-schema cleanup inside a shared DB. | **Strongest.** Supports regional placement (separate Neon project per region), dedicated encryption/access boundaries, auditability, and clean offboarding (drop/archive the tenant's DB/project). |

---

## Decision

We adopt a **hybrid two-tier model** behind a unified **Tenant Router**:

1. **`shared` tier (default) — Shared Schema with Row-Level Security:**
   - Used for all standard distributor accounts.
   - All business tables (`categories`, `customers`, `products`, `orders`, `order_items`, `staging.flat_sales`, and upcoming `company_settings`) live in one Neon database with `org_id` keys, `FORCE ROW LEVEL SECURITY`, `stockroom_app` (`NOBYPASSRLS`), and transaction-local `set_config('app.tenant_id', $1, true)` via `forTenant()`.
   - Routed through the shared Hyperdrive config (`HYPERDRIVE`, caching disabled).

2. **`dedicated` / `enterprise` tier — Dedicated Neon Database per Tenant:**
   - Used for enterprise customers that contractually require physical isolation, dedicated compute/no noisy neighbours, regional placement, or independent PITR backups.
   - Each enterprise tenant gets its own Neon database (or Neon project) and its own Hyperdrive config (`caching.disabled = true`), registered in a `tenants` table (`org_id`, `tier`, `database_binding_name`).
   - **Important guardrail:** Even dedicated databases receive the **exact same numbered migrations** (including `org_id` columns, `FORCE ROW LEVEL SECURITY`, and `stockroom_app`), and all queries still run through `forTenant()`. That guarantees zero code divergence between tiers and defense-in-depth if a dedicated database ever hosts sub-units or is tested uniformly.

3. **Why we reject Schema-per-Tenant:**
   - As highlighted in Neon's multitenancy guide, schema-per-tenant gives neither the low operational overhead of shared-schema nor the independent PITR, regional compliance, and compute isolation of database/project-per-tenant, while introducing Postgres catalog bloat and brittle `search_path` management.

---

## Server Touchpoint Audit & Tenant Context Plan

Every touchpoint in `step-07-multi-tenancy/src/` has been audited to plan how `{ orgId, userId, role, tier }` flows into every code path without ever trusting `org_id` or `user_id` from model/tool inputs.

### 1. Auth, Request Boundary & Tenant Module (`src/auth.ts`, `src/index.ts`, `src/login.ts`)

| Location | Current Behaviour | Step 7 Plan |
| --- | --- | --- |
| `src/auth.ts` (`TenantContext`, `authenticateMcpRequest`) | Resolves `{ userId, orgId, role }` from JWT / `oauthAccessToken` / `session` in D1 (`env.DB`), then queries `member` joined with `"user"` on every request. | Extract into a dedicated `tenant` module (`src/tenant.ts`) resolving `{ orgId, userId, role, tier }` once per request. Look up `tier` from the `tenants` registry table (defaulting to `"shared"`). Enforce strict fail-closed behaviour when membership is removed or role is demoted mid-session. |
| `src/auth.ts` (lines 77–84, 275–316, 374–384) | `customAccessTokenClaims` picks the user's oldest org (`ORDER BY createdAt ASC LIMIT 1`); opaque `oauthAccessToken` lookup does not extract a token-bound `org_id` and falls back to the user's first org. | Bind the chosen `org_id` at OAuth login/consent time so every token speaks for **one company for its whole life**. Remove silent fallback to another org when a token carries an `org_id` the user no longer belongs to. |
| `src/index.ts` (`requestContext`, `getTenantContext`) | Stores `{ env, ctx, auth }` in `AsyncLocalStorage` for `/mcp` calls; `/api/db-check` hits `env.DATABASE_URL` (`SELECT version()` only, no company data). | Update `RequestContext.auth` to the new `TenantContext` (`{ orgId, userId, role, tier }`) and keep `getTenantContext()` as the single source of truth for all MCP handlers. |
| `src/login.ts` (`consentPage` / `loginPage`) | Single-step email/password, SSO, and OAuth consent without an explicit company picker when a user belongs to multiple organizations. | Keep token-company selection at connect/consent time (or active org selection prior to consent) and support Better Auth's organization + SSO plugins so users reconnect to switch companies. |

### 2. Database Layer & Tenant Router (`src/db.ts`, `src/queries.ts`)

| Location | Current Behaviour | Step 7 Plan |
| --- | --- | --- |
| `src/db.ts` (`forTenant`, `getDb`) | `forTenant` runs `SET LOCAL ROLE stockroom_app` + `set_config('app.tenant_id', orgId, true)` against `customDatabaseUrl` or `process.env.DATABASE_URL`. | Add a **tenant router** (`resolveTenantDatabaseUrl(ctx, env)` / `getTenantDb(ctx, env)`) that maps `ctx.tier === "dedicated"` -> the tenant's dedicated Hyperdrive binding / connection string from `tenants` (`database_binding_name`), and `ctx.tier === "shared"` -> `env.HYPERDRIVE` / `env.DATABASE_URL`. Tool handlers never check `ctx.tier`. |
| `src/queries.ts` (`queryListOrders` cursor) | Base64-encodes `{ date, id }` cursor and always predicates `o.org_id = $1` under RLS. | Route through the tenant router's `forTenant` transaction; RLS + `o.org_id = $1` guarantee a tampered or foreign cursor yields zero rows. |

### 3. MCP Tools (`src/tools.ts`)

All existing tools read `ctx = getTenantContext()` via `AsyncLocalStorage` and accept **no** `org_id` or `user_id` input parameter:

| Tool | Current State | Step 7 Plan |
| --- | --- | --- |
| `describe_schema` | Calls `forTenant({ ...ctx, databaseUrl: dbUrl() }, ...)` returning static 3NF schema metadata. | Pass `ctx` through the tenant router so membership/DB routing remain uniform. |
| `answer_business_question` | Queries `categories`, `customers`, `products`, `orders`, `order_items` via `forTenant` + `dbUrl()`. | Route `forTenant` through the tenant router (shared vs. dedicated Hyperdrive/Neon) without any tier awareness in the tool. |
| `compare_designs` | Queries `staging.flat_sales` and 3NF tables via `forTenant` + `dbUrl()`. | Route `forTenant` through the tenant router. |
| `list_orders` | Calls `queryListOrders(sql, ctx.orgId, ...)` inside `forTenant` + `dbUrl()`. | Route `forTenant` through the tenant router. |
| `get_sales_summary` | Calls `queryMonthlyRevenue`, `queryTopProducts`, `queryTopCustomers` inside `forTenant` + `dbUrl()`. | Route `forTenant` through the tenant router. |
| `create_order` | **Gap:** Hardcodes `const url = env.DATABASE_URL` (line 896) instead of routing per tenant. | Route `createOrder` through the tenant router (`resolveTenantWriteUrl(ctx, env)`) so dedicated-tier tenants write to their own Neon database via direct Neon HTTPS fetch (`neon()`), while still enforcing `forTenant` + RLS. |
| *(New)* `list_my_companies` | Not yet implemented. | Read `ctx.userId` from `getTenantContext()`; list organizations from D1 `member` + `organization` and instruct the user to reconnect to switch companies (no switch-company tool). |
| *(New)* `get_company_settings` | Not yet implemented. | Read `org:<orgId>:settings` via `tenantKey(ctx, "settings")` in Workers KV first, falling back to Neon `company_settings` inside `forTenant` (via tenant router), then populate KV. |
| *(New)* `update_company_settings` | Not yet implemented. | Require `ctx.role === "admin"` (return clear 403-style error for members), upsert `company_settings` in Neon via `forTenant`, and delete/invalidate `tenantKey(ctx, "settings")` in KV. |
| *(New)* `invite_member` / `remove_member` | Not yet implemented. | Require `ctx.role === "admin"`, delegate to Better Auth's `organization` plugin scoped strictly to `ctx.orgId`, and ensure removed members fail `authenticateMcpRequest` on their very next call. |

### 4. MCP Resources (`src/resources.ts`)

| Resource | URI | Current Behaviour & Gap | Step 7 Plan |
| --- | --- | --- | --- |
| `sales-schema` | `sales://schema` | Reads `{ orgId } = getTenantContext()`, returns static schema text with `orgId` header. | Continue reading `ctx = getTenantContext()`. |
| `sales-summary` | `sales://summary` | **Critical Gap (line 52):** Uses `const sql = getDb(env.DATABASE_URL)` directly, **bypassing `forTenant`, RLS, and Hyperdrive/dedicated routing**, relying only on `WHERE o.org_id = ${orgId}`. | Refactor to query inside `forTenant` via the tenant router so RLS is enforced and enterprise tenants read from their own Neon database. |

### 5. MCP Prompts (`src/prompts.ts`)

| Prompt | Current Behaviour | Step 7 Plan |
| --- | --- | --- |
| `analyze_sales` | Returns static instructions parameterized only by `focus` (`revenue`, `products`, `customers`, `overview`). Touches no DB or KV data directly. | Keep `argsSchema` free of `org_id` / `user_id`; if any future prompt text reads company settings (such as currency or fiscal year), obtain `ctx` from `getTenantContext()` and read via tenant-scoped helpers. |

### 6. Workers KV (`wrangler.jsonc` & Planned Settings Cache)

- **Current state:** No KV namespace is bound in `wrangler.jsonc` or used in `src/`.
- **Plan:** Bind a KV namespace (e.g., `KV`) in `wrangler.jsonc` for per-company settings (`currency`, `fiscal_year_start`, `sales_threshold`).
- Every KV key MUST be constructed via `tenantKey(ctx, ...parts)` producing `org:<orgId>:<parts...>`. Direct `env.KV.get/put/delete` calls with raw keys or model-supplied IDs are prohibited.
- `update_company_settings` deletes `tenantKey(ctx, "settings")` after committing to Neon so stale values never persist. Any per-caller cached responses must carry `cacheScope: "private"`.

### 7. Logs & Error Responses (`src/index.ts`, `src/tools.ts`, `src/db.ts`)

- **Current state:** No `console.log` calls in `src/`. `src/db.ts` (line 116) and `src/tools.ts` (lines 951–953) scrub connection credentials and Postgres `DETAIL:` strings from errors, and `src/queries.ts` returns identical `CUSTOMER_NOT_FOUND` / `PRODUCT_NOT_FOUND` errors across tenants.
- **Plan:**
  - Add a structured request logger that stamps every log line with `{ requestId, orgId, userId, role, tier }` from `TenantContext` (never logging tokens, DB passwords, or customer PII).
  - Preserve indistinguishable not-found responses across missing vs. cross-tenant IDs so attackers/models cannot enumerate another company's IDs.

### 8. Shared Helpers for Later Steps (`src/tenant.ts`)

To make steps 11–15 multi-tenant by default, the `tenant` module will also export:
- `tenantKey(ctx, ...parts)`: returns `org:${ctx.orgId}:${parts.join(":")}` for KV and cache keys.
- `tenantObjectName(ctx, scope?)`: returns `org:${ctx.orgId}:user:${ctx.userId}` (or `org:${ctx.orgId}` for company-wide Durable Objects).
- `TenantEnvelope`: `{ orgId: string; userId: string; requestId: string }` carried by every Queue message, Workflow run, MCP Task, and Event, and re-verified against D1 membership before executing consequential actions.

## Cross-Tenant Isolation Test Results

Executed `npm run typecheck` and `npm test` (`vitest run`) in `step-07-multi-tenancy/` against both the shared Neon database (`HYPERDRIVE` / `neondb`), the dedicated enterprise Neon database (`HYPERDRIVE_ENTERPRISE` / `stockroom_enterprise`), local D1, and local Workers KV (`SETTINGS_KV`).

### Suite Summary

- **`npm run typecheck`** (`wrangler types && tsc`): passed (exit code `0`).
- **`npm test`** (`vitest run`): **7 test files passed (7), 90 tests passed (90)** in `197.56s`:
  - `tests/tenancy/cross-tenant.spec.ts` (**4 passed**):
    - Acts as shared-tier Company A (`org_ct_shared_a`) and attempts to reach dedicated-tier Company B (`org_ct_dedicated_b`) and same-DB neighbor Company C (`org_ct_shared_c`) across all 12 MCP tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, `register_company_sso`) using guessed order/customer/product IDs and injected `org_id` arguments — all attempts stayed scoped to Company A or failed closed.
    - Reads `sales://schema`, `sales://summary`, guessed note/resource URIs (`notes://<companyB>/secret`, `sales://orders/<orderBId>`, `sales://summary?org_id=<companyB>`), and `analyze_sales` prompt — all cross-tenant URIs returned JSON-RPC errors and valid resources/prompts remained scoped to Company A.
    - Runs `SELECT org_id, order_id FROM orders` with its `WHERE` clause deliberately omitted via `getTenantDb` — Postgres RLS (`app.tenant_id` + `stockroom_app` with `NOBYPASSRLS`) blocked all cross-tenant rows.
    - Rejects a forged/switched token targeting Company B for a user without membership in B (`403 Forbidden`), and revokes access on the very next `/mcp` call (`403 Forbidden`) immediately after `remove_member`.
  - `test/index.spec.ts`: 24 passed
  - `test/company-tools.spec.ts`: 4 passed
  - `test/sso.spec.ts`: 3 passed
  - `test/tenant-router.spec.ts`: 6 passed
  - `test/tenant.spec.ts`: 12 passed
  - `test/matrix.spec.ts`: 37 passed

