# Step 18 release checklist

Use this for every production release of the Stockroom sales server. Copy the checklist into the release's entry in [CHANGELOG.md](CHANGELOG.md) notes, or tick it in the pull request.

## 1. Versioning and changelog

- [ ] Pick the version with semantic versioning: **patch** (`0.2.1`) for a fix, **minor** (`0.3.0`) for a new tool or widget, **major** (`1.0.0`) for a change that breaks connected clients (a tool renamed or removed, a required input added, an auth change that signs everyone out).
- [ ] Bump `version` in `package.json` and the server `version` in `src/index.ts` together (clients see the latter).
- [ ] Add an entry at the top of `CHANGELOG.md`: version, date, Added / Changed / Fixed, and any **migration** (Neon or D1) the release runs.
- [ ] A Neon migration must be **backward compatible** (add columns or tables; don't drop or rename in the same release), so the previous Worker version still works if you roll back.

## 2. Before production

- [ ] CI **test** job is green (typecheck, unit, integration, cross-tenant).
- [ ] Staging is deployed and `npm run smoke:staging` passes.
- [ ] **Tenant isolation:** the cross-tenant suite passed against the **staging** database in CI (`staging-checks`).
- [ ] The automated evals against staging pass the gate (`npm run evals:gate`, baseline in `evals/baseline.json`).
- [ ] The manual test plan ([TEST-PLAN.md](TEST-PLAN.md)) was run on staging for anything this release changes, in claude.ai and ChatGPT at least.
- [ ] Note the **current production version ID** (your rollback target): `npm run versions:production`.

## 3. Release

**Normal release.** Approve the `deploy-production` job in GitHub Actions (or run `npm run deploy:production`). Then `npm run smoke:production`.

**Gradual rollout** (for risky changes, such as a new auth flow or a heavy query):

1. `npm run release:upload` uploads the new version **without** sending it traffic, and prints its version ID.
2. `npx wrangler versions deploy <new-id>@10% <current-id>@90% --env production` sends 10% of requests to the new version.
3. Watch the logs for 15 to 30 minutes (section 5). Filter by `version` to compare the two.
4. If it's healthy, move to 50%, then `npx wrangler versions deploy <new-id>@100% --env production`. If not, put 100% back on the old version.

Gradual deployments split **requests**, so one user can hit both versions within a few minutes. That's fine here, because every request is stateless (state lives in Neon, D1, KV and Durable Objects). Durable Object code always runs the newest version, though, so keep `UserState` changes backward compatible.

## 4. Rollback

When to roll back: the smoke test fails; the error rate or `status:"exception"` lines jump; a tenant-isolation test or report fails; sign-in breaks in any client.

```powershell
npm run rollback:production
```

This runs `wrangler rollback --env production`, which returns production to the **previous** version in one step (it asks for a reason; with a version ID argument it goes to that version instead). Then:

- [ ] `npm run smoke:production` passes.
- [ ] Logs show the old `version` again.
- [ ] Open an issue in your fork for the cause, fix it, and release again through staging.

What a rollback does **not** undo: Neon and D1 migrations, data written by the bad version, secrets and messages already in queues. That's why migrations must be backward compatible. Secret changes are their own versions, so roll them back by putting the old value back. Rollbacks reach only recent versions (see the Cloudflare docs).

## 5. What to watch after each release (first hour)

Open **Workers & Pages → learn-mcp-step-18 → Logs** (or `npm run tail:production`) and **Metrics**.

| Signal | Where | Healthy | Act if |
| --- | --- | --- | --- |
| Requests and errors | Metrics | error rate about where it was before the release | errors more than double |
| `tool.call` lines with `status:"exception"` | Logs, filter `status = exception` and `version = <new id>` | none, or the same as before | any new tool appears |
| `errorCode` counts | Logs, group by `errorCode` | mostly input errors (`INVALID_*`, `PRODUCT_NOT_FOUND`) | `FORBIDDEN` spikes (an auth or role regression), `INTERNAL_ERROR` or `RATE_LIMITED` jumps |
| Latency `ms` per tool | Logs | p95 similar to before | a tool doubles |
| Traces | Traces (20% sampled in production) | database spans in the tens of ms | slow `db.transaction` spans |
| Queues | Queues → metrics | backlog drains; DLQs empty | messages in `*-production-dlq` |
| Workflows | Workflows → `sales-report-step-18-production` | runs complete | failed or stuck runs |
| Sign-in | try one sign-in in Claude | works | any failure: roll back |

## 6. Practice rollback

Done on 2026-12-10 against production. The log is in [NOTES.md](NOTES.md#practice-rollback).
