Live `/mcp` URL: https://learn-mcp-step-13.learn-mcp-ahsen.workers.dev/mcp

# Step 13 Notes: Durable Jobs with Cloudflare Workflows

## Durable execution in plain words (prompt 2)
- **Durable execution.** A job is written as named steps. When a step finishes, Cloudflare saves its result. If the Worker crashes, is redeployed or a step throws, the job resumes from the last saved step instead of starting over.
- **Steps (`step.do`).** A named unit of work. A step that already finished is never run again: on a resume, its saved result is replayed. Step names must be deterministic (`read-orders-page-3`), and every side effect belongs inside a step.
- **Retries.** A step that throws is retried with the delay and backoff in its config (here 5 tries, 5 s exponential, 2-minute timeout). So every step must give the same result if it runs twice: it must be *idempotent*.
- **`step.sleep`.** Pauses the job for a time ("1 hour"). The paused instance uses no CPU.
- **`step.waitForEvent`.** Pauses the job until an outside event of a given type arrives (sent with `instance.sendEvent`), or until a timeout, which makes the step throw. The instance is stored, not running, while it waits.

## Plan: generate_sales_report
| Step | What it does | What it saves | Why it is idempotent |
| --- | --- | --- | --- |
| `verify-starter` | Re-reads the starter's membership in D1; marks the report `running` | `{ ok, tier }` | Only moves `queued/running` → `running` |
| `read-orders-page-N` | Reads up to 200 orders of the year (keyset on `order_date, order_id`) with their lines | That page's totals by month, product and customer (not raw rows) | A pure read of one cursor range; the progress update writes absolute values |
| `compute-totals` | Adds the pages together and builds the summary | The report summary | A pure function of saved page results |
| `save-report` | Re-checks the starter; writes the summary to `sales_reports`, status `awaiting_approval` | `true/false` | `UPDATE` of absolute values, only while unfinished |
| `wait-for-approval` | `step.waitForEvent("report-approval", 3 days)` | The approval event | Events are matched once by the engine |
| `publish-report` | Re-checks approver is admin and starter is member; publishes or refuses | The outcome | Only moves `awaiting_approval` → `published/rejected/refused` once |

Timeout of the wait → `mark-expired` (status `expired`).

**Tools**
- `start_sales_report(year)`: inserts the `sales_reports` row, then creates an instance whose ID is the report ID (`rpt_<32 hex>`), and returns at once. Any member can start one.
- `get_report_status(report_id?)`: the row (status, current step, pages and orders read, reason, short summary) plus `instance.status()`. A Workflow that errored after its retries is shown as `failed` with the error. Without an ID it lists the company's 5 most recent reports.
- `approve_report(report_id, decision = approve|reject, note?)`: admins only; the report must be `awaiting_approval`; sends the `report-approval` event.

**Table** (`db/migrations/0011_sales_reports.sql`): `sales_reports`, keyed `(org_id, report_id)`, with forced row-level security like every other business table. `created_by` is the user who owns the report.

## Tenant isolation and authority at run time
- The Workflow params are `{ kind, version, envelope: { orgId, userId, requestId }, reportId, year }`, validated with Zod in `run()`. No tool takes a company or user ID.
- Every query runs through the step 7 tenant router (`getTenantDb`), in a transaction with `app.tenant_id` set, so row-level security applies inside the Workflow too.
- Reports are visible to the whole company (an admin has to see a report to approve it), and invisible to every other company: another company's `report_id` gives `REPORT_NOT_FOUND` from both tools.
- The publish step checks the event names this company and this report, then re-reads in D1 that the **approver is still an admin** and the **starter is still a member**. If not, the report ends `refused` with a clear reason and nothing is published.
- While it waits, the instance is paused: no CPU, no Worker running, only its saved state. It can wait up to the 3-day timeout across any number of deploys.

## Tests
- `test/sales-report.spec.ts` (unit): merging page totals, the 12-month summary, rankings, empty years, params and approval validation.
- `tests/tenancy/sales-report.spec.ts` (end to end, real Workflow in Miniflare, real Neon):
  - annotations, and no company or user inputs;
  - 205 orders read in 2 pages, saved, approved by an admin and published; correct totals; company B's 2025 order and A's 2024 order are not counted;
  - a member gets `FORBIDDEN` from `approve_report`; company B gets `REPORT_NOT_FOUND` from status and approve and doesn't see it in its list;
  - **retry**: `read-orders-page-1` fails twice and the job still finishes with the same totals;
  - **demotion between approval and publish**: the approver is admin when calling `approve_report`, the first publish attempt fails, the approver is demoted during the retry delay, and the report is `refused`, not published;
  - starter removed before publish → `refused`;
  - a forged event naming company B → `refused`, nothing written in B;
  - reject → `rejected`; no approval in time → `expired`; approving a running report → `REPORT_NOT_AWAITING_APPROVAL`.

## Limits and pricing
- Workflows is included in the Workers Free plan. A Workflow is billed like Workers: CPU time while steps run, plus storage of the saved state. A waiting or sleeping instance uses no CPU.
- One report uses about 6 + (orders ÷ 200) steps; `MAX_PAGES = 200` (40,000 orders) keeps it well under the per-instance step limit. Step results are kept small (page totals, not rows) because each saved result is size-limited.
- See https://developers.cloudflare.com/workflows/reference/limits/ and https://developers.cloudflare.com/workflows/reference/pricing/.

## Prompts to try in Claude and ChatGPT (prompt 6)
Connect `https://learn-mcp-step-13.learn-mcp-ahsen.workers.dev/mcp` and sign in as a company admin.
1. "Start the 2025 year-end sales report for my company." → a `report_id`.
2. "Check on that report." Repeat until it says `awaiting_approval` and shows the summary.
3. "Approve the report." (or "Reject it, the Q4 numbers look off.")
4. "Check the report again." → `published`, with who approved it.
5. "Show my company's recent reports."

As a **member**, step 3 is refused with `FORBIDDEN`.

## Watching runs in the Cloudflare dashboard
**Workers & Pages** → **Workflows** → `sales-report-step-13`: each instance (ID = report ID) with its status (Running, Waiting, Complete, Errored), and each step with its result, attempts, retries and errors. Logs: **Workers & Pages** → `learn-mcp-step-13` → **Logs**, or `npx wrangler tail learn-mcp-step-13` (JSON lines `report.started`, `report.awaiting_approval`, `report.decision_sent`, `report.published`, `report.refused`, `report.expired`). CLI: `npx wrangler workflows instances list sales-report-step-13` and `npx wrangler workflows instances describe sales-report-step-13 <report_id>`.

**Testing a retry:** locally, `tests/tenancy/sales-report.spec.ts` uses `mockStepError` to fail a step twice and checks the job still finishes. Live, pause the Neon compute (or break the Hyperdrive password briefly) while a report is reading pages: the dashboard shows the step's failed attempts, and once Neon is back the step succeeds and the job carries on from that page.

## Setup notes
- **Neon branch:** this step **reuses the `step-12` branch** (and its Hyperdrive configs) instead of a new `step-13` branch. The Cloudflare account is at its 10-Hyperdrive limit, the Neon project was at its 10-branch limit in step 12, and no Neon credentials were available to create one. Migration 0011 is additive (one new table), so step 12 keeps working. To split it later: free a Hyperdrive slot and a Neon branch, create `step-13` from `step-12`, create `learn-mcp-step-13-hyperdrive` on it (caching disabled), update `wrangler.jsonc` and `.dev.vars`, and run `npm run db:migrate:all`.
- **Queues:** step 13 has its own `order-imports-step-13` and `order-imports-step-13-dlq`, because queue names are account-wide and a queue has only one consumer Worker.
- **Workflow:** `sales-report-step-13` (binding `SALES_REPORT_WORKFLOW`, class `SalesReportWorkflow`), defined in the same Worker that serves `/mcp`.
- `compatibility_date` stays `2026-12-08`, as in step 12.
