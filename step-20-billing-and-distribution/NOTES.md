**Live `/mcp` URL (production):** https://learn-mcp-step-20.learn-mcp-ahsen.workers.dev/mcp

Staging: https://learn-mcp-step-20-staging.learn-mcp-ahsen.workers.dev/mcp

# Step 20 notes: billing and distribution

## What I built

- **Three plans** (design and cost reasoning in [BILLING.md](BILLING.md)): Free (250 units a month), Pro ($29, 5,000), Team ($99, 25,000). Most tool calls cost 1 unit; reports cost 2 per month read, imports 1 + 1 per 50 rows; `get_my_plan` and `upgrade_plan` are free.
- **Plan check on every tool call.** `meterToolCalls` wraps `registerTool` (after the step 16 audit wrapper), so every tool is checked by the server before it runs. Usage is counted in a **`CompanyUsage` Durable Object named `org:<orgId>`** from the verified company. It runs one call at a time, so parallel calls can't overshoot. The company's plan is cached there too, pushed by the webhook and re-read from Neon every 5 minutes. At the limit the tool returns a recoverable `USAGE_LIMIT_REACHED` (402) error with a **signed upgrade link** that opens in the browser (admins only; members are told to ask an owner or admin).
- **Stripe in test mode.** Products and prices were created by `scripts/stripe-setup.mjs prices` (Pro `price_1UlBwBDhNkqQ1umvdOFwtp3q`, Team `price_1UlBwCDhNkqQ1umvMaAQ62jJ`). Checkout sessions are created **on the server, only for an owner or admin**, and recorded against the company in Neon (`billing_checkout_sessions` + `billing_routes`) before the URL is shown. The server refuses any non-test key.
- **Webhook `POST /billing/webhook`**: verifies `Stripe-Signature`, finds the company **only from our own record** of the session or subscription (read as the least-privilege `stockroom_billing` role; never from metadata), processes each event ID once, ignores events older than the last applied change, and pushes the new plan to the Durable Object. One endpoint per environment, created by `scripts/stripe-setup.mjs webhook`, with its secret piped straight into `wrangler secret put`.
- **`get_my_plan` + Plan widget** (`ui://stockroom/plan-usage.html`): plan, usage bar, remaining units, reset date, and upgrade buttons that call `openLink` (no checkout in the widget).
- **`upgrade_plan`**: returns `input_required` with a **URL-mode elicitation** to Stripe Checkout, plus the plain link as the fallback. The plan changes only when the webhook says so.
- **Cost confirmation**: a call using at least 5% of the monthly limit (for example a one-year report on Free: 24 of 250 units) first returns a **form-mode elicitation** stating the share, sealed with the step 16 HMAC `requestState` (bound to company, user, tool, arguments and expiry, usable once).
- **Cancellation stops queued work**: reports and imports record the plan they started on. The Workflow (`verify-starter`, after the size confirmation, before `save-report`) and the import consumer (each batch) stop if the company has dropped below it.
- **Directory material**: [DISTRIBUTION.md](DISTRIBUTION.md) (completed checklist, listing text, reviewer account plan, screenshots, ChatGPT test cases, what's still missing), with draft `/privacy` and `/terms` pages served by the Worker. Every tool now has an annotation `title` (15 lacked one).

## Tenant isolation

Plans and usage are per company. The usage object's name comes only from the verified company ID (`org:<orgId>`), and no tool takes a company or user ID. `company_plans`, `billing_checkout_sessions`, `billing_events` and `billing_routes` all have forced row-level security. A Stripe ID, once routed to a company, can never be re-pointed to another one. The billing tests prove that a webhook for company A's session can't change company B's plan, even when its metadata names B, and that one company's usage never counts against another's.

## Neon and Cloudflare

| | dev (local) | staging | production |
| --- | --- | --- | --- |
| Worker | `learn-mcp-step-20-dev` (not deployed) | `learn-mcp-step-20-staging` | `learn-mcp-step-20` |
| Neon branch (project `learn-mcp-step-18`) | `step-20` (from `step-19`) | `step-20-staging` (from `step-19-staging`) | `step-20-production` (from `step-19-production`) |
| D1 auth | local | `learn-mcp-auth-step-20-staging` | `learn-mcp-auth-step-20-production` |
| Queues | `…-step-20` | `…-step-20-staging` (+ `-dlq`) | `…-step-20-production` (+ `-dlq`) |
| Stripe webhook | none (tests sign their own events) | endpoint for `/billing/webhook` | endpoint `we_1UlCIPDhNkqQ1umvvx8RuVfM` |

Neon migrations 0014 (billing tables) and 0015 (lookup role, replacing two `SECURITY DEFINER` functions that the step 19 matrix test rightly rejected) are applied on all three branches, in both `neondb` and `stockroom_enterprise`. Each environment has its own `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, `DATABASE_URL`, `DATABASE_URL_ENTERPRISE`, `STRIPE_SECRET_KEY` (test) and `STRIPE_WEBHOOK_SECRET`.

## Test results (2026-12-10, dev branch `step-20`)

- `npm run typecheck`: passes (server, widgets and all six widget bundles, including the new Plan widget).
- All 27 test files, run one at a time: **269 tests, all pass, 0 fail.**
- New in step 20: `tests/tenancy/billing.spec.ts` (**13 of 13 pass**, `npm run test:billing`). It covers:
  - a member's upgrade is refused;
  - forged and tampered upgrade links are refused;
  - an admin's upgrade gives a URL-mode elicitation to a real Stripe test Checkout, recorded against the company;
  - a webhook with a bad signature is rejected;
  - company A's session can't change company B's plan, even when its metadata names B;
  - a duplicate event (also delivered concurrently) is applied once;
  - an older event can't undo a newer cancellation;
  - 20 concurrent calls can't pass the limit, and other companies' usage is untouched;
  - the large-share confirmation is bound to the user and arguments, can be declined and is used once;
  - a cancellation stops a queued import and a waiting report.
  It also checks that every tool has a `title`, read-only or destructive hints and no company or user input.
- `test/matrix.spec.ts`: 37 of 37. Its "no SECURITY DEFINER reachable by the connector role" check caught my first billing design, and migration 0015 fixed it.
- `test/index.spec.ts`: 24 of 24 pass, then the process exits 1 with the `ECONNRESET` teardown crash already recorded in steps 16 to 19.

## Deployments

| Environment | Version | Checks |
| --- | --- | --- |
| staging | `2b7aa0eb-32fb-4d09-9bb5-db2d73bab935` | smoke 4/4 pass; `/privacy`, `/terms`, `/billing/*` respond; a real Stripe test event was delivered and accepted (`pending_webhooks: 0`) |
| production | `0de194fc-f415-4633-9979-43e65ef1f227` (0.4.0) | smoke 4/4 pass; same checks; real Stripe test event delivered and accepted |

## Test-mode walkthrough (prompt 7), in Claude and ChatGPT

1. **Connect.** Add `https://learn-mcp-step-20.learn-mcp-ahsen.workers.dev/mcp` as a custom connector in claude.ai (Settings → Connectors) and in ChatGPT (custom MCP server). Sign up on the sign-in page, create a company (you become its admin), and seed demo data if you want sales numbers: `npm run db:seed -- <orgId>` with `DATABASE_URL` set to the `step-20-production` branch for that one command.
2. **Check the plan.** Ask "What plan are we on?": the Plan widget shows **Free, 0 of 250**.
3. **Hit the limit.** Ask three times for a long report, e.g. "Generate a sales report from 2023-01 to 2025-12". Each one first asks you to confirm **72 of 250 units (28.8%)**; say yes. After three (216 units), a fourth asks for 72 with only 34 left and answers **"Plan limit reached … NOT run"** with an upgrade link. Screenshot it.
4. **Upgrade.** Click the link (or ask "upgrade us to Pro": Claude shows the URL-mode request or the link). On Stripe's test page pay with card `4242 4242 4242 4242`, any future date, any CVC, any postcode. You land on `/billing/success`.
5. **See the new plan.** Ask "What plan are we on now?" (or press **Refresh** in the widget): **Pro, 5,000 units**, paid until next month. Screenshot it in Claude and in ChatGPT.
6. **Cancel (optional).** In the Stripe dashboard (test mode) → Subscriptions → cancel immediately. The webhook moves the company back to Free within seconds.

## Known limitations

- **Not yet done in a real client:** the purchase, limit and widget walkthrough above in claude.ai and ChatGPT (needs your account and browser), and the screenshots `claude.png` and `chatgpt.png`.
- Upgrading Pro → Team creates a second subscription (a real product would use Stripe's Customer Portal); the webhook ignores the old subscription's events.
- Usage periods are calendar months (UTC), not Stripe billing periods.
- `test/index.spec.ts` still ends with the `ECONNRESET` teardown crash recorded in steps 16 to 19, after all of its tests pass.
