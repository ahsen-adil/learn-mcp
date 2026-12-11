**Live `/mcp` URL:** https://learn-mcp-step-07.learn-mcp-ahsen.workers.dev/mcp

# Step 07 notes: multi-tenant architecture

<!-- Drafted by Claude from TENANCY.md, results.md and the code. Reread it and rewrite it in your own words before you commit. -->

## What I built

- **One tenant module** (`src/tenant.ts`) resolves `{ orgId, userId, role, tier }` once per request. The company comes only from the verified token. Membership and role are checked again in D1 on every call, so a removed or demoted user loses access on their next request.
- **A tenant router** (`src/db.ts`) sends shared-tier companies to the shared Neon database (`HYPERDRIVE`) and dedicated-tier companies to their own database (`HYPERDRIVE_ENTERPRISE`). Tools never know which tier they use: every query still runs inside `forTenant()`, which sets `app.tenant_id` per transaction under forced row-level security.
- **A `tenants` registry** (`migrations/0001_tenants.sql`) records each company's tier and database binding.
- **One company per token.** The company is chosen when the user connects (the OAuth consent screen). There is no switch-company tool: to change company, you reconnect. `list_my_companies` shows which companies you belong to and which one the token is bound to.
- **Company tools:** `get_company_settings` and `update_company_settings` (cached per company in KV under `org:<orgId>:…`), plus `invite_member`, `remove_member` and `register_company_sso` (admins only).
- **No tool, resource or prompt takes a company or user ID as input.**

## Choices I made

- **Hybrid model (decided in [TENANCY.md](TENANCY.md)):** shared tables with RLS by default, and a dedicated Neon database for enterprise companies. Schema-per-tenant was rejected: it gives neither the low running cost of shared tables nor the backup and compute isolation of a separate database.
- **Dedicated databases get the same migrations and RLS** as the shared one, so the code never differs between tiers.
- **Two gaps found in the audit and fixed:** `create_order` used `env.DATABASE_URL` directly, and the `sales://summary` resource bypassed `forTenant`. Both now go through the tenant router.

## Tests

- `npm test`: 7 test files and 90 tests passed (full results in TENANCY.md, "Cross-Tenant Isolation Test Results").
- `tests/tenancy/cross-tenant.spec.ts` signs in as shared-tier Company A and attacks dedicated-tier Company B and same-database Company C through all 12 tools, with guessed IDs and injected `org_id` arguments. Every attempt stayed in Company A or failed closed.
- Screenshots: `claude.png` (Ahsen Adil's Workspace, shared tier), `claude-2-company-b.png` (Company B, dedicated tier, only its own order) and `chatgpt.png`.
- `results.md` has the full transcripts of the client tests.

## How to run it

```bash
cd step-07-multi-tenancy
npm install
cp .dev.vars.example .dev.vars   # then fill in your own values
npm run db:migrate:all            # shared and dedicated databases
npm run db:seed
npm run dev                       # local Worker at http://localhost:8787/mcp
npm test
npm run deploy
```
