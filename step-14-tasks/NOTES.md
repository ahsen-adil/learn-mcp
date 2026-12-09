Live `/mcp` URL: https://learn-mcp-step-14.learn-mcp-ahsen.workers.dev/mcp

# Step 14 Notes: Long-Running Work with Tasks

## The task lifecycle (prompt 2)
Source: [MCP Tasks overview](https://modelcontextprotocol.io/extensions/tasks/overview) and SEP-2663 (`io.modelcontextprotocol/tasks`).

1. **Create.** The client declares the extension in every request's `_meta` (`io.modelcontextprotocol/clientCapabilities.extensions["io.modelcontextprotocol/tasks"]`). The **server** decides per call whether to answer with a task: instead of a `CallToolResult` it returns a `CreateTaskResult` with `resultType: "task"` and the Task fields (`taskId`, `status`, `statusMessage`, `createdAt`, `lastUpdatedAt`, `ttlMs`, `pollIntervalMs`). The task must already resolve in `tasks/get` when the handle is returned.
2. **Poll.** The client calls `tasks/get { taskId }` (every `pollIntervalMs`). Statuses: `working` → (`input_required` → `working`)* → `completed` | `failed` | `cancelled`. The last three are terminal. Progress travels in `statusMessage` (the extension has no progress notifications).
3. **Input.** In `input_required`, `tasks/get` carries `inputRequests` (for example an `elicitation/create` form). The client answers with `tasks/update { taskId, inputResponses }`, keyed the same way.
4. **Result.** In `completed`, `tasks/get` carries `result`: the `CallToolResult` the tool would have returned. In `failed`, it carries a JSON-RPC `error`.
5. **Cancel.** `tasks/cancel { taskId }` is cooperative; the task ends `cancelled`.
6. An unknown task ID is `-32602` ("Task not found"). There is no `tasks/list`, and `tasks/result` is gone.

## Plan: the step 13 Workflow behind a task
| MCP Tasks | This server |
| --- | --- |
| Task handle (`taskId`) | The Workflow **instance ID**, which is also the `report_id` and the `sales_reports` row key (`rpt_<32 hex>`). Any copy of the stateless Worker can answer for it: nothing is in memory. |
| `tools/call generate_sales_report` | Inserts the row, creates the instance, returns `resultType: "task"` with `status: "working"`. |
| `tasks/get` | Reads the row under the caller's company (row-level security) plus `instance.status()`, and maps them (below). |
| `tasks/update` | Sends a `report-confirmation` event to the waiting instance. |
| `tasks/cancel` | `instance.terminate()`, then the row is marked `cancelled` with who did it. |
| Progress | The Workflow writes `current_step`, `pages_read` and `orders_read` after each page; `statusMessage` shows them. |

**Status mapping** (`taskStatusOf` in `src/report-tasks.ts`): `queued`, `running` → `working`; `awaiting_confirmation` → `input_required` (or `working` once the answer is received and being checked); `awaiting_approval`, `published`, `rejected` → `completed` (the task is *building* the report; admin publication is the separate step 13 business step that follows); `refused`/`expired` → `completed` if the report was built, otherwise `failed`; `failed` or an errored instance → `failed`; `cancelled` or a terminated instance → `cancelled`.

**Fallback.** A client that does not declare the extension never gets a task. `generate_sales_report` then returns a `report_id`, and the step 13 tools stay: `start_sales_report`, `get_report_status`, `approve_report`, plus a new `cancel_sales_report` (the fallback for `tasks/cancel`). Without `input_required`, a report over 12 months uses a plain two-call confirmation: the first call starts nothing and returns `confirmation_required`; the model asks the user and calls again with `confirm_large: true`.

## What was built
- `src/report-tasks.ts`: advertises `io.modelcontextprotocol/tasks` (`server/discover` and `initialize`), registers `generate_sales_report` (any range of whole months, up to 36) and the `tasks/get`, `tasks/update` and `tasks/cancel` handlers.
- `src/sales-report-workflow.ts`: when a report is longer than 12 months, new steps run after `verify-starter`: `estimate-size` (counts the orders and writes the question), `wait-for-confirmation` (`step.waitForEvent("report-confirmation", 1 day)`), then `apply-confirmation`. A timeout cancels the report.
- `src/sales-report.ts`: periods of whole months, months keyed `YYYY-MM`, `countOrders`, `requestConfirmation`, `cancelReport`, Workflow params version 2 (version 1 runs still parse).
- `db/migrations/0012_report_tasks.sql` (additive): `period_from`/`period_to`, `estimated_orders`, `confirmation_key`/`confirmation_message`, `cancelled_by`, and the statuses `awaiting_confirmation` and `cancelled`.
- `widgets/task-status/`: the **TaskStatus** widget (`ui://stockroom/task-status.html`) on `generate_sales_report` and `get_report_status`. It polls `get_report_status` every 3 s while the report is building (a progress bar, the step, pages and orders read), has a Cancel button (`cancel_sales_report`), and then shows the totals, revenue by month, and top products and customers. It uses only the standard MCP Apps API, so it behaves the same with or without Tasks.

## Tenant isolation and authority at run time
- **Ownership check.** Every `tasks/get`, `tasks/update` and `tasks/cancel` loads the task through `getReport` under the caller's company, with row-level security. Another company's task ID gets **the same `-32602` "Task not found"** as an ID that never existed, so a guessed ID reveals nothing and changes nothing.
- **Who may act.** Only the user who started the task may answer `tasks/update`. Only that user or a company admin may cancel.
- **The answer is checked twice.** `tasks/update` checks the company and the user, and the auth layer has already re-read their membership in D1 for this request. Then the Workflow's `apply-confirmation` step checks again, **when the answer arrives**: the event must name this company, this report and the starter, and the starter must still be a member (`currentMember`, read from D1 right then). If the user was removed while the task waited, the task is **cancelled** with the reason "removed from the company while it waited for confirmation", and not one order is read.
- The Workflow params still carry the tenant envelope (`orgId`, `userId`, `requestId`). No tool or task method takes a company or user ID.

## Tests
- `test/sales-report.spec.ts` (unit, 13 tests): month periods, the 18-month summary, version 1 and 2 params, the confirmation payload, timestamps to ISO, the report → task status mapping, `inputRequests` and `result`.
- `tests/tenancy/report-tasks.spec.ts` (end to end, 10 tests, real Workflow in Miniflare and real Neon, protocol 2026-07-28 requests with the Tasks capability):
  - `server/discover` advertises the extension; tool annotations, the widget URI, and no company or user inputs;
  - task flow: an immediate handle, `tasks/get` while working, then `completed` with the report (205 orders, 2,050.00) as `result`;
  - **tenant isolation:** company B's `tasks/get`, `tasks/update` and `tasks/cancel` on A's task ID all return `-32602` "Task not found", with the same message as an unknown ID, and A's task is untouched;
  - **cancel terminates the run:** `tasks/cancel` → `instance.status()` is `terminated`, the row is `cancelled`, and `tasks/get` says `cancelled`. A plain member who is not the starter is refused. The `cancel_sales_report` fallback terminates the run too;
  - **input_required:** an 18-month report pauses with an `elicitation/create` form ("18 months … 206 orders"). Another user's answer is refused, a stray key is ignored, and the starter's accept continues it to 206 orders over 18 months. A decline cancels it;
  - **authority at run time:** the starter is removed while the task waits, their `tasks/update` is rejected, and a late answer in their name is re-checked by the Workflow, so the task is cancelled, not run;
  - a confirmation forged for another company is cancelled, and nothing is written in company B;
  - a client without Tasks gets the two-call confirmation and a `report_id`, plus period validation.
- Full suite (`npm test`, 2026-12-09): **19 test files, 191 tests, all passed** (about 29 minutes, most of it the Workflow tests against Neon). That includes every step 13 test and the cross-tenant suite.

Miniflare prints `Aborting engine: User called terminate` and a few "hung" warnings when a test terminates an instance or disposes an introspector. These are expected and don't fail any test.

## Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked 2026-12-09)
- The matrix page I fetched showed **no Tasks mark** for claude.ai, Claude Desktop, Claude Code or ChatGPT. The step README says Anthropic made Tasks generally available in Claude and Claude Code on Pro, Max and Ultra plans (November 24, 2026), still rolling out to Team and Enterprise. **Recheck the page in a browser** and record what you see here.
- **Where Tasks isn't available** (ChatGPT today), the server still works: `generate_sales_report` returns a `report_id`, the TaskStatus widget polls `get_report_status`, and `cancel_sales_report` stops a run.

## Test plan per client (prompt 6)
Connect `https://learn-mcp-step-14.learn-mcp-ahsen.workers.dev/mcp` and sign in.

**Claude (claude.ai / Desktop), with Tasks:**
1. "Generate my company's sales report for 2025-01 to 2025-12." → a task appears; Claude shows progress, then the report.
2. "Generate the sales report from 2024-07 to 2025-12." → the task asks you to confirm an 18-month report. Answer yes, and it finishes. Try again and answer no, and it is cancelled.
3. Start a report and cancel the task from the client (or say "cancel that report") → it ends cancelled.

**ChatGPT (custom MCP server), or Claude without Tasks:**
1. "Generate my sales report for 2025." → a `report_id` and the TaskStatus widget, which fills in by itself.
2. "Check on that report." → `get_report_status`.
3. "Generate the sales report from 2024-07 to 2025-12." → the model asks you to confirm, then calls again with `confirm_large: true`.
4. "Cancel that report." → `cancel_sales_report`.

**MCP Inspector** (where a client doesn't support Tasks yet): `npx @modelcontextprotocol/inspector`, connect to the `/mcp` URL (or `http://localhost:8787/mcp` with `npm run dev`), sign in, then:
1. Call `generate_sales_report` with `from_month: "2024-07"`, `to_month: "2025-12"`. If the Inspector sends the Tasks capability, you get `resultType: "task"`. If not, use the fallback tools.
2. Send raw requests: `tasks/get {"taskId": "rpt_…"}` and watch `working` → `input_required` (with `inputRequests.confirm_large_report`), then `tasks/update {"taskId": "rpt_…", "inputResponses": {"confirm_large_report": {"action": "accept", "content": {"confirm": true}}}}`. Then poll `tasks/get` until `completed` and read `result`.
3. `tasks/cancel {"taskId": "rpt_…"}` on another task → `tasks/get` says `cancelled`. In the Cloudflare dashboard (**Workers & Pages** → **Workflows** → `sales-report-step-14`) the instance is **Terminated**.

## Setup notes
- **Neon branch:** like step 13, this step **reuses the `step-12` branch and its Hyperdrive configs** instead of a new `step-14` branch. The Cloudflare account is at its 10-Hyperdrive limit, the Neon project was at its branch limit, and no Neon API access was available in this session. Migration 0012 is additive (new nullable columns and a widened status check), so steps 12 and 13 keep working. To split it later: free a Hyperdrive slot and a Neon branch, create `step-14` from `step-12`, create a Hyperdrive on it (caching disabled), update `wrangler.jsonc`, `.dev.vars` and the `DATABASE_URL*` secrets, and run `npm run db:migrate:all`.
- **Queues:** `order-imports-step-14` and `order-imports-step-14-dlq` (queue names are account-wide, and a queue has only one consumer Worker).
- **Workflow:** `sales-report-step-14` (binding `SALES_REPORT_WORKFLOW`, class `SalesReportWorkflow`).
- **Logs:** `npx wrangler tail learn-mcp-step-14` (JSON lines `report.started`, `report.awaiting_confirmation`, `report.confirmation_sent`, `report.cancelled`, …).
- `compatibility_date` is `2026-12-09`, the day this step was created.
