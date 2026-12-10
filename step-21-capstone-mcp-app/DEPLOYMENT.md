# Stockroom Inventory: deployment and release

## Environments
| | Worker | URL | Neon branch | D1 |
| --- | --- | --- | --- | --- |
| dev | `learn-mcp-step-21-dev` (local only) | http://localhost:8787 | `dev` | local |
| staging | `learn-mcp-step-21-staging` | https://learn-mcp-step-21-staging.learn-mcp-ahsen.workers.dev/mcp | `staging` | `learn-mcp-auth-step-21-staging` |
| production | `learn-mcp-step-21` | https://learn-mcp-step-21.learn-mcp-ahsen.workers.dev/mcp | `production` | `learn-mcp-auth-step-21-production` |

Neon project: `stockroom-inventory-step-21`. Each environment has its own Worker secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` and `DATABASE_URL` (the least-privilege `stockroom_app` role's connection string). The owner connection string is never a Worker secret: it is used only by `db/migrate.ts` (locally from `.dev.vars`, in CI from a repository secret).

## First-time setup of an environment
1. Create the Neon branch and copy its owner connection string.
2. Pick a long random password for `stockroom_app`, then run the migrations, which also enable that role's login:
   `DATABASE_URL_OWNER=<owner url> APP_DB_PASSWORD=<password> npx tsx db/migrate.ts`
3. Create the D1 database and KV namespace (`npx wrangler d1 create …`, `npx wrangler kv namespace create …`), put their IDs in `wrangler.jsonc`, then `npm run d1:migrate:<env>`.
4. Set the secrets: `npx wrangler secret put BETTER_AUTH_SECRET --env <env>` (and `CONFIRMATION_SECRET`, `DATABASE_URL`).
5. `npm run deploy:<env>` then `npm run smoke:<env>`.

## CI/CD (`.github/workflows/step-21-ci.yml`)
Every push and pull request runs typecheck and the full test suite against the Neon `dev` branch. A push to `main` migrates and deploys staging, runs the smoke test and (when `ANTHROPIC_API_KEY` is set) the 25-prompt eval with its gate, then waits for a manual approval on the `production` GitHub environment before migrating and deploying production and smoke-testing it. Repository secrets are listed at the top of the workflow.

## Release checklist
- [ ] `npm run typecheck` and `npm test` pass locally (or CI is green).
- [ ] Migrations are additive and idempotent (no drop, rename or data rewrite without a plan); run them on staging first.
- [ ] Deploy to staging; `npm run smoke:staging` passes.
- [ ] Eval on staging (`npm run evals`) at or above `evals/baseline.json`; spot-check the four screens in claude.ai and ChatGPT.
- [ ] Note the current production version (`npm run versions:production`) so you can roll back to it.
- [ ] Approve the production job (or `npm run deploy:production`); `npm run smoke:production` passes.
- [ ] Watch `npm run tail:production` for a few minutes: no new `status: "exception"` lines.

## Rollback
- **Code:** `npm run rollback:production` (Wrangler rolls back to the previous version), or `npx wrangler rollback <version-id> --env production` for a specific one. Then run `npm run smoke:production`.
- **Database:** migrations are forward-only and additive, so the previous Worker version still works on the new schema. If data was damaged, restore the Neon `production` branch to a point in time before the release (Neon console → Branches → Restore), first into a new branch to check it.
- **Secrets:** rotating `CONFIRMATION_SECRET` only invalidates pending confirmations; rotating `BETTER_AUTH_SECRET` signs everyone out.
