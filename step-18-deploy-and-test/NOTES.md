**Live `/mcp` URL (production):** https://learn-mcp-step-18.learn-mcp-ahsen.workers.dev/mcp

Staging: https://learn-mcp-step-18-staging.learn-mcp-ahsen.workers.dev/mcp

**Project defence video:** _add the link here_

# Step 18 notes

## What changed from step 17

- **Three environments** in `wrangler.jsonc`: dev (top level, local only), `env.staging` (`learn-mcp-step-18-staging`) and `env.production` (`learn-mcp-step-18`). Each has its own D1 auth database, KV namespace, Durable Object namespace, two queues plus dead-letter queues, Workflow, Neon branch and secrets. See [DEPLOYMENT.md](DEPLOYMENT.md).
- **New Neon project `learn-mcp-step-18`** with branches `production`, `staging` and `step-18` (dev), because the `learn-mcp` project is at the 10-branch limit and its branches are still used by earlier steps. All have migrations `0000` to `0013` and the demo data. The test company `org_test_default` is seeded on dev and staging only, never production.
- **No Hyperdrive in staging and production**, because the account is at its 10-config limit. They connect with `DATABASE_URL` / `DATABASE_URL_ENTERPRISE` secrets (Neon pooled endpoint). `src/db.ts` now lets a dedicated (enterprise) tenant fall back only to its own `DATABASE_URL_ENTERPRISE`, never the shared database, so it still fails closed. Row-level security is unchanged.
- **Queue consumers** match queues by prefix and `-dlq` suffix (`src/events.ts`, `src/imports.ts`), so every environment's queues are handled.
- **Logs**: every `tool.call` line now has `environment` and `version` (from the `CF_VERSION_METADATA` binding), so you can compare releases and see a rollback in the logs.
- **Scripts**: `deploy:staging`, `deploy:production`, `release:upload` / `release:promote` (gradual rollout), `rollback:production`, `versions:production`, `tail:*`, `smoke:*`, `test:tenancy`, `d1:migrate:staging|production`, `evals:gate`. `npm run deploy` deploys staging, the safe default.
- **CI/CD**: `.github/workflows/step-18-ci.yml` runs test → deploy staging → staging checks (cross-tenant suite against the staging database, evals against the staging server, eval gate against `evals/baseline.json`) → manual approval → deploy production → smoke test.
- **Docs**: [DEPLOYMENT.md](DEPLOYMENT.md) (production plan), [TEST-PLAN.md](TEST-PLAN.md) (cross-client checklist), [RELEASE.md](RELEASE.md) (release checklist and rollback), [CHANGELOG.md](CHANGELOG.md).

## Test results (2026-12-10, dev branch `step-18`)

- `npm run typecheck`: passes.
- All 24 test files run one at a time: **238 tests, all pass**, including the cross-tenant suites in `tests/tenancy/` (bulk import 8, cross-tenant 4, draft orders 5, events 8, report tasks 10, sales report 9), `test/matrix.spec.ts` (37), `test/tenant.spec.ts` (12) and `test/tenant-router.spec.ts` (6).
- `test/index.spec.ts`: 24 of 24 pass, then the process exits 1 with the `ECONNRESET` teardown crash already recorded in steps 16 and 17. Two tenancy files print `uncaught exception` lines from workerd after their tests finish; both exit 0.
- The first run failed 5 tests in `index.spec.ts` and 2 in `matrix.spec.ts` because the new branch didn't have the seeded test company. Fixed by running `npm run db:seed` on the dev and staging branches.
- Running the whole suite in one `npm test` process hung after about 35 minutes (the same teardown problem), so run files one at a time locally. CI runs `npm test`.

## Deployments

| Environment | Version | Smoke test |
| --- | --- | --- |
| staging | `1aac7275-0d6d-45eb-8200-4a955c04142f` | 4 of 4 pass |
| production | `d4603ad2-f692-40d0-8874-98f071604bcb` (0.2.0) | 4 of 4 pass |

The smoke test (`scripts/smoke.mjs`) checks that `/mcp` refuses an unauthenticated call with a 401 that points to the sign-in metadata, that both OAuth metadata documents name **that** environment's URL, and that the Neon database answers.

## Practice rollback

On 2026-12-10, against production:

1. Production was on `d4603ad2` ("0.2.0: first production release").
2. Deployed a practice release: version `17e8e373-4f6c-4ffd-bb66-bfa1a20123c7`.
3. `npx wrangler rollback d4603ad2-f692-40d0-8874-98f071604bcb --env production --message "practice rollback to 0.2.0"` (`npm run rollback:production` does the same for the previous version): `SUCCESS ... deployed to 100% of traffic`.
4. `wrangler deployments status --env production` shows `d4603ad2` at 100%, and `npm run smoke:production` passes.

## Known limitations

- **No custom domain.** The Cloudflare account has no domain (zone). Production runs on `workers.dev`; DEPLOYMENT.md has the steps to move it.
- **No Hyperdrive in staging or production** (account limit), as above. Each request opens a direct connection to Neon's pooler, which is a little slower than Hyperdrive.
- **Top-level (dev) config still names the step 16 Hyperdrive IDs.** They are never contacted: `.dev.vars` sets local connection strings to the step-18 branch. Wrangler prints a warning that staging and production have no Hyperdrive; that's intentional.
- **Policy embeddings** (`npm run embed`) are generated per company once companies exist in an environment's D1. No company has signed up on staging or production yet, so policy search has nothing to search until you add a policy document or run `npm run embed` against that environment.
- **CI ran on push but failed at typecheck** (no `.dev.vars` in CI, so `wrangler types` dropped the secrets from `Env`). Fixed: `typecheck` now builds types from `.dev.vars.example`. The tests and the release jobs still need the GitHub environments and repository secrets listed in the workflow file.
- **Evals not run yet.** They need an Anthropic API key and a signed-in test user's token (see [evals/README.md](evals/README.md)).
- **Cross-client test plan only partly recorded.** `chatgpt.png` shows ChatGPT listing the production server's 30 tools. `claude.png` shows Claude listing its own built-in tools, not this server's, so it doesn't yet show the server passing TEST-PLAN.md: retake it.

## Next steps (manual)

1. Create test accounts on **production** (two companies, an admin and a member), connect the server in claude.ai, Claude Desktop and ChatGPT, and run [TEST-PLAN.md](TEST-PLAN.md). Save `claude.png` and `chatgpt.png` here.
2. In your fork, set up the GitHub `staging` and `production` environments (Required reviewers on production) and the repository secrets, then push to `main` to run the pipeline.
3. Record the project defence and add its link at the top of this file.
4. Commit in GitHub Desktop, tag `step-18-done`, push, and update the submission form.
