# Observability: where to look when something breaks

This server writes three kinds of signal to Cloudflare. Use them in this order: **logs** tell you *what* happened, **traces** tell you *where the time or failure went*, and **metrics** tell you *how often* it happens.

## 1. Logs: every tool call

Each tool call writes one JSON line (`src/security/audit.ts`). Open **Workers & Pages > learn-mcp-step-18 > Logs** (production) or **learn-mcp-step-18-staging** in the Cloudflare dashboard, or run `npm run tail:production` / `npm run tail:staging` from this folder. Step 18 adds `environment` and `version` to each line.

| Field | Meaning |
| --- | --- |
| `event` | Always `tool.call` for a tool call |
| `tool` | The tool name, such as `list_orders` |
| `orgId`, `userId`, `role` | The company, user and role resolved from the verified token (opaque IDs, not names or emails) |
| `requestId` | Unique per call. Use it to find related lines |
| `status` | `ok`, `error` (the tool returned a business error) or `exception` (the call threw) |
| `errorCode` | A business code such as `NOT_FOUND`, or the error's name for an exception. Never the message |
| `ms` | How long the call took, in milliseconds |

**Never logged:** the tool's arguments, its results, tokens, connection strings or any secret. Connection strings and tokens are also masked by `redactSecrets` if they ever reach a message.

Useful searches:

- Who did this? Filter `event = tool.call` and `tool = remove_member`, then read `userId` and `orgId`.
- What is failing? Filter `status != ok`, then group by `tool` and `errorCode`.
- What is slow? Sort by `ms` for one `tool`.

## 2. Traces: one request, every service it touched

Traces are on (`observability.traces` in `wrangler.jsonc`, sampling at 100%). Open **Traces** in the Worker's dashboard and pick a request. Besides Cloudflare's own spans, this server adds these custom spans (`src/observability.ts`):

| Span | Where it starts | Attributes to read |
| --- | --- | --- |
| `db.transaction` | Every tenant-scoped database transaction (`forTenant` in `src/db.ts`) | `tenant.org_id`, `db.tenant_scoped` |
| `queue.send` | Sending to the order-import or events queue | `queue.name`, `queue.batch_size` |
| `queue.consume` | A queue consumer invocation | `queue.name`, `queue.batch_size` |
| `workflow.create` | Starting a sales report run | `workflow.name`, `report.id` |

A failing span carries `error.type` (the error's name) and status `error`. The message is deliberately not recorded.

Example: a `generate_sales_report` call is slow. In the trace, a long `workflow.create` means the Workflow binding is slow to start, while a long `db.transaction` means the Neon query is the problem.

## 3. Metrics: how often and how bad

In the Worker's **Metrics** (Analytics) page, check:

- **Requests** and **errors**: a jump in 5xx responses after a deploy points to that deploy.
- **CPU time**: a rise for one route suggests a slow loop or a large response.
- **Queue** metrics for `order-imports-step-18-<env>` and `stockroom-events-step-18-<env>`, including the dead-letter queues. Messages in a dead-letter queue have failed every retry.

## 4. Tests and evals: did we break behaviour?

- `npm test` runs the unit, integration and cross-tenant isolation suites. CI runs the same on every push (`.github/workflows/step-18-ci.yml`), and the cross-tenant suite also runs against staging before each production release.
- `npm run evals` runs `evals/tool-evals.json` through the Claude API's MCP connector and writes `evals/results/automated-<date>.md`. Each row shows the tool the model called first. Repeat the same prompts by hand in claude.ai, Claude Desktop and ChatGPT, and record the results in `evals/results/manual-<client>-<date>.md`.

## Symptom to first check

| Symptom | First check | Then |
| --- | --- | --- |
| Client says a tool did nothing | Logs: filter by `tool` and the `requestId` the client shows | Trace of that request |
| "Sign in" or "not authorised" | Logs: `status = error` with `errorCode` from auth | `BETTER_AUTH_URL` in `wrangler.jsonc` and the token's resource |
| Model stopped choosing a tool | Eval run: the row for that tool | Compare the tool description with the last change |
| Import or events stopped | Queue metrics, dead-letter queue | `queue.consume` spans with `error.type` |
| Report stuck in `running` | Logs for `start_sales_report` and `get_report_status`, `workflow.create` span | Workflow instance status in the dashboard |
| Errors after a deploy | Requests and errors metrics | Roll back with `npx wrangler rollback` |

## Keep it safe

- Do not add arguments, result rows, emails or tokens to logs or spans. If you need more detail, add a count or an ID.
- Lower `head_sampling_rate` in `wrangler.jsonc` before real traffic arrives.
