# Changelog

Versions of the Stockroom sales server (`learn-mcp-step-18`). See [RELEASE.md](RELEASE.md) for how a version is released and rolled back.

## 0.2.0 (2026-12-10)

First production release.

### Added
- Staging and production environments, each with its own Neon branch, D1 auth database, KV namespace, queues, Workflow, Durable Object namespace and secrets.
- `ENVIRONMENT` and `version` (the Worker version ID) in every `tool.call` log line.
- Post-deploy smoke test (`scripts/smoke.mjs`) and an eval release gate (`scripts/eval-gate.mjs`, `evals/baseline.json`).
- CI/CD: test on every push, deploy staging on `main`, cross-tenant suite and evals against staging, manual approval for production.

### Changed
- Staging and production connect to Neon through `DATABASE_URL` / `DATABASE_URL_ENTERPRISE` secrets instead of Hyperdrive (account limit). A dedicated tenant uses only its own secret and still fails closed.
- Queue consumers match their queues by prefix and suffix, so each environment's queues are handled.

### Migrations
- None new. Neon `0000` to `0013` and D1 `0000`, `0001` applied to the new staging and production databases.
