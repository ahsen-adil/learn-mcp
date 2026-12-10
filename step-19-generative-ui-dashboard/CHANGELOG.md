# Changelog

Versions of the Stockroom sales server (`learn-mcp-step-19`). See [RELEASE.md](RELEASE.md) for how a version is released and rolled back.

## 0.3.0 (2026-12-10) — Step 19

Intent-driven sales dashboard (generative UI).

### Added
- `show_sales_dashboard` (read-only): the model picks a view (overview, forecast, products, customers, orders, workspace), a period (fiscal-year aware) and optionally its own sections; the server returns a JSON dashboard spec filled with live Neon data, the user's draft order (Durable Object), their imports (Queue) and report runs (Workflow).
- `ui://stockroom/dashboard.html`: the Dashboard widget, built only from the widget library.
- Widget library `widgets/shared/library.tsx` (KPI card, chart, table, form, report) with consistent props and theming; SalesChart and TaskStatus now use it.
- Shared contract `src/dashboard-spec.ts` (types used by the server and the widgets).
- 20-case dashboard eval set (`evals/dashboard-evals.json`, `npm run evals:dashboard`), checks of expected arguments in the eval runner, and a manual results sheet.
- Tests: `test/dashboard.spec.ts` (periods, forecast, eval set against the catalog) and `tests/tenancy/dashboard.spec.ts` (every view, both directions, canary data).

### Changed
- `monthly-sales-review` skill 2.0.0: opens the dashboard first and has an intent → tool → widget table.
- Server instructions point open "how are we doing" questions to `show_sales_dashboard`.
- Widgets pin `color-scheme` to the host's theme (fixes unreadable text when the browser is dark and the host is light).

### Migrations
- None. New Neon branches `step-19`, `step-19-staging`, `step-19-production` (project `learn-mcp-step-18`); new D1, KV, queues and Workflow names per environment.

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
