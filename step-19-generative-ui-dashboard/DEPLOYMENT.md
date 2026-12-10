# Step 18 production setup

How the Stockroom sales server runs in three environments, where each one keeps its data and secrets, and how a change gets from a laptop to production.

## Environments

| | dev | staging | production |
| --- | --- | --- | --- |
| Where it runs | your laptop (`npm run dev`, `npm test`) | Cloudflare | Cloudflare |
| Wrangler config | top level of `wrangler.jsonc` | `env.staging` | `env.production` |
| Worker | `learn-mcp-step-19-dev` (never deployed) | `learn-mcp-step-19-staging` | `learn-mcp-step-19` |
| URL | `http://localhost:8787/mcp` | https://learn-mcp-step-19-staging.learn-mcp-ahsen.workers.dev/mcp | https://learn-mcp-step-19.learn-mcp-ahsen.workers.dev/mcp |
| Neon project `learn-mcp-step-18` | branch `step-19` (from `step-18`) | branch `step-19-staging` (from `staging`) | branch `step-19-production` (from `production`) |
| Neon databases | `neondb` (shared tier) and `stockroom_enterprise` (dedicated tier) | same two | same two |
| D1 (auth only) | local Miniflare copy | `learn-mcp-auth-step-19-staging` | `learn-mcp-auth-step-19-production` |
| KV (settings cache) | local | own namespace | own namespace |
| Durable Object `UserState` | local | own namespace (per Worker) | own namespace (per Worker) |
| Queues | `order-imports-step-19`, `stockroom-events-step-19` (+ `-dlq`) | `…-step-19-staging` (+ `-dlq`) | `…-step-19-production` (+ `-dlq`) |
| Workflow | `sales-report-step-19` | `sales-report-step-19-staging` | `sales-report-step-19-production` |
| Traces sampled | 100% | 100% | 20% (logs stay at 100%) |
| `ENVIRONMENT` var | `development` | `staging` | `production` |

Wrangler does **not** inherit bindings into an environment, so each environment in `wrangler.jsonc` declares its full set. That is the point: staging and production share no database, auth store, KV namespace, queue, Workflow or Durable Object, so no company's data, settings or sign-ins cross between them. A company that signs up on staging does not exist on production.

The top-level Worker name (`learn-mcp-step-19-dev`) differs from production's on purpose: a bare `wrangler deploy` without `--env` can never overwrite production. Always deploy with an npm script.

### Why there is no Hyperdrive in staging and production

The Cloudflare account is at its limit of 10 Hyperdrive configs (steps 6 to 16 each have one and are still being graded), so staging and production connect to Neon directly with a `DATABASE_URL` secret through Neon's pooled endpoint (`-pooler` in the host name). `src/db.ts` already fell back to `DATABASE_URL` for shared-tier companies. Step 18 adds the same fallback for the dedicated (enterprise) tier: it looks only for the secret named after that company's binding (`HYPERDRIVE_ENTERPRISE` → `DATABASE_URL_ENTERPRISE`) and never uses the shared database, so a dedicated tenant still fails closed. Row-level security is unchanged: every transaction still runs `SET LOCAL ROLE stockroom_app` (no `BYPASSRLS`) and sets `app.tenant_id` with `set_config(..., true)`.

With a paid Workers plan (25 Hyperdrive configs), create one config per environment and database (`npx wrangler hyperdrive create learn-mcp-step-19-production --connection-string=...` with the `stockroom_app` login), add `"hyperdrive": [...]` to that environment and redeploy. No code change is needed.

### Why a new Neon project

The `learn-mcp` Neon project is at the Free plan's 10-branch limit, and its branches form one chain that the earlier steps still use. Step 18 created its own project, `learn-mcp-step-18`. Step 19 adds three branches to it, one per environment: `step-19` (dev, from `step-18`), `step-19-staging` (from `staging`) and `step-19-production` (from `production`), so the step 18 servers keep their own data while they are graded. All three have the full schema (migrations `0000` to `0013`) and the demo company's sample data, in both `neondb` and `stockroom_enterprise`.

## Secrets

Never in `wrangler.jsonc` and never committed. Each environment has its own values, set once with Wrangler:

```powershell
npx wrangler secret put BETTER_AUTH_SECRET --env staging
```

| Secret | What it is | Different per environment? |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | signs sessions and tokens (32+ random characters) | yes, so a staging token can never be used on production |
| `CONFIRMATION_SECRET` | seals the step 16 confirmation `requestState` | yes |
| `DATABASE_URL` | owner connection string for that environment's Neon branch, `neondb` | yes, its own branch |
| `DATABASE_URL_ENTERPRISE` | the same branch, `stockroom_enterprise` | yes |

To set all four at once, put them in a JSON file **outside the repository** and run `npx wrangler secret bulk <file> --env production`, then delete the file. `npx wrangler secret list --env production` shows the names (never the values). Local development uses `.dev.vars` (gitignored); `.dev.vars.example` shows the keys.

## First-time setup for a new environment

1. Create the Neon branch and copy its owner connection strings (pooled) for `neondb` and `stockroom_enterprise`.
2. `npx wrangler d1 create <name>`, `npx wrangler kv namespace create <name>`, and `npx wrangler queues create` for the two queues and their `-dlq` queues. Put the IDs in that environment's block in `wrangler.jsonc`.
3. Set the four secrets (above).
4. `npm run d1:migrate:<env>` (auth tables), then migrate Neon: `DATABASE_URL=<owner string> npx tsx db/migrate.ts`, once for each database.
5. `npm run deploy:<env>`, then `npm run smoke:<env>`.

## Custom domain (manual)

The Cloudflare account has no domain (zone) yet, so production runs on its `workers.dev` URL. To move it to a custom domain:

1. Add a domain you own to Cloudflare (**Add a domain** in the dashboard) and wait until it is active.
2. In `env.production`, uncomment `"routes": [{ "pattern": "mcp.<your-domain>", "custom_domain": true }]` and set `BETTER_AUTH_URL` to `https://mcp.<your-domain>`.
3. `npm run deploy:production`, then `node scripts/smoke.mjs https://mcp.<your-domain>`.
4. Reconnect the connector in Claude and ChatGPT with the new `/mcp` URL. Tokens issued for the old URL name the old audience and are refused (step 16), so everyone signs in again once.

## Deploy commands

| Command | What it does |
| --- | --- |
| `npm run deploy` | the same as `deploy:staging` (the safe default) |
| `npm run deploy:staging` | build widgets and skills, deploy to staging |
| `npm run deploy:production` | build, deploy to production (CI runs this after the manual approval) |
| `npm run release:upload` / `npm run release:promote` | gradual rollout: upload a version, then split traffic (see [RELEASE.md](RELEASE.md)) |
| `npm run rollback:production` | return production to the previous version |
| `npm run smoke:staging` / `npm run smoke:production` | post-deploy checks that need no sign-in |
| `npm run test:tenancy` | the cross-tenant suite only |

## CI/CD

`.github/workflows/step-19-ci.yml` (at the repository root, because GitHub reads workflows only from there):

1. **test**, on every push and pull request: typecheck, then all tests, including the cross-tenant suites, against the `step-19` dev branch.
2. **deploy-staging**, on a push to `main` after `test` passes: migrate the staging Neon databases (idempotent), deploy staging, then run the smoke test.
3. **staging-checks**: the cross-tenant suite against the **staging** database, then the step 17 automated evals against the **staging** server through the Claude API's MCP connector. `scripts/eval-gate.mjs` blocks the release if the pass rate drops below `evals/baseline.json` (90%, with 5 points of tolerance).
4. **deploy-production**: waits for **manual approval** (the `production` GitHub environment has Required reviewers), migrates production, deploys, then runs the smoke test.

One-time setup in your fork: under **Settings → Environments**, create `staging` and `production`, and on `production` turn on **Required reviewers** with yourself as the reviewer. Then add the repository secrets listed at the top of the workflow file. `STEP19_STAGING_MCP_TOKEN` is a staging sign-in token for a test user (see OBSERVABILITY.md). Tokens expire, so refresh it before a release.
