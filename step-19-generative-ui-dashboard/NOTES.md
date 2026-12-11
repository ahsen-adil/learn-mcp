**Live `/mcp` URL (production):** https://learn-mcp-step-19.learn-mcp-ahsen.workers.dev/mcp

Staging: https://learn-mcp-step-19-staging.learn-mcp-ahsen.workers.dev/mcp

# Step 19 notes: generative UI, an intent-driven sales dashboard

## What I built

- **`show_sales_dashboard`**, one read-only tool behind the dashboard. The model turns the user's words into a `view` (overview, forecast, products, customers, orders, workspace), a `period` (this/last month, quarter, year, last 12 months, all time or custom dates, using the company's fiscal year) and, if it wants, its own list of `sections`. The server returns a JSON **dashboard spec**, never HTML.
- **A widget library** (`widgets/shared/library.tsx`): KPI cards, chart, table, form and report card, with consistent props (`currency`, typed formats, `onAction`) and theming from the host's CSS variables. The new **Dashboard** widget (`ui://stockroom/dashboard.html`) draws any mix of them; the SalesChart and TaskStatus widgets were refactored onto the same parts.
- **Everything the server already has feeds the dashboard**: KPIs, trends, forecast, products, categories, customers, cities and orders from Neon (one tenant transaction under row-level security); the draft order from the user's own Durable Object; their bulk imports (written by the Queue consumer); and the company's report runs (written by the Workflow).
- **Intent map and design**: [DASHBOARD.md](DASHBOARD.md) has the architecture and ten example intents mapped to tools, skills and widgets.
- **Skill**: `monthly-sales-review` 2.0.0 opens the dashboard first and carries an intent → tool → widget table, so follow-ups land on the right screen.
- **Evaluation**: 20 realistic prompts in [evals/dashboard-evals.json](evals/dashboard-evals.json), each with the expected tool, widget and the arguments that choose the screen. `npm run evals:dashboard` runs them through the Claude API's MCP connector and now checks arguments too. The manual sheet for Claude and ChatGPT is [evals/results/dashboard-manual.md](evals/results/dashboard-manual.md).

## Tenant isolation

Every dashboard intent and widget is scoped to the caller's company. The tool takes no company or user ID; the company comes only from the verified token. `tests/tenancy/dashboard.spec.ts` seeds two companies with canary names and calls every view as each one: the other company's names, IDs and cities never appear in the structured content or in the text the model reads, KPIs add up only the caller's orders, and the workspace's draft comes from the caller's own Durable Object (`org:<orgId>:user:<userId>`).

## Neon and Cloudflare

| | dev (local) | staging | production |
| --- | --- | --- | --- |
| Worker | `learn-mcp-step-19-dev` (not deployed) | `learn-mcp-step-19-staging` | `learn-mcp-step-19` |
| Neon branch (project `learn-mcp-step-18`) | `step-19` (from `step-18`) | `step-19-staging` (from `staging`) | `step-19-production` (from `production`) |
| D1 auth | local | `learn-mcp-auth-step-19-staging` | `learn-mcp-auth-step-19-production` |
| Queues | `…-step-19` | `…-step-19-staging` (+ `-dlq`) | `…-step-19-production` (+ `-dlq`) |

No Neon migration was needed: the dashboard reads the existing tables. Each environment has its own `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, `DATABASE_URL` and `DATABASE_URL_ENTERPRISE`.

## Test results (2026-12-10, dev branch `step-19`)

- `npm run typecheck`: passes (server, widgets and the five widget bundles build).
- All 26 test files, run one at a time: **256 tests, all pass, 0 fail.** New in step 19: `test/dashboard.spec.ts` (12: periods incl. fiscal years, forecast, text fallback, the 20-case eval set against the real tool catalog) and `tests/tenancy/dashboard.spec.ts` (6: every view as two companies with canary data, the forecast, the workspace's Durable Object draft, a bad period). `tests/mcp-apps-widgets.spec.ts` now also checks the dashboard's `ui://` link and bundle.
- `test/index.spec.ts`: 24 of 24 pass, then the process exits 1 with the `ECONNRESET` teardown crash already recorded in steps 16 to 18.
- Widget preview: the real `dashboard.html` was loaded in a local MCP Apps host (the SDK's `AppBridge`) with live dev-branch data for the overview, forecast, customers and workspace views, light and dark. It found and fixed a theming bug (unreadable text when the browser is dark but the host is light), now fixed in every widget.

## Deployments

| Environment | Version | Smoke test |
| --- | --- | --- |
| staging | `f2c884d5-aff5-4a7f-a71f-6be44699ca29` | 4 of 4 pass |
| production | `9c72a14c-e672-48bd-9bf3-35e458c7d4d3` (0.3.0) | 4 of 4 pass |

## Retrospective: where generative UI worked, and where a fixed UI is better

**Where it worked well**

- **Open questions about a period.** "How did we do last quarter?" and "show me last quarter's forecast" are the same data seen two ways. One tool with a `view` and a `period` let the model pick the screen from the words, instead of the user learning where a report lives. The period words map cleanly to an enum, and fiscal quarters are worked out on the server, so the model never does date arithmetic.
- **Composition beats one-widget-per-tool.** Step 9 had one widget per tool, so "how are we doing and who are our best customers?" meant two separate widgets. Now the model asks for `sections: ["kpis", "top_customers", "regions"]` and gets one screen.
- **Approved parts keep it safe.** The model chooses and the server fills, but nothing it writes becomes markup. A customer name containing HTML renders as text. The only clicks that call the server are read-only (changing the period); anything that writes goes back through the model and the write tool's own checks.
- **One place for "my work".** The workspace view joins the Durable Object, the Queue and the Workflow, which used to need three tools (`view_draft`, `get_import_status`, `get_report_status`).
- **The text summary still answers the question** in clients that don't render widgets, so the dashboard degrades to a short, accurate answer.

**Where a fixed UI is better**

- **Entering an order.** A form with validation, a customer picker and a submit button is a known, repeated task. The fixed OrderForm is faster and more predictable than letting the model compose a form; the dashboard only shows the draft and offers "submit" as a message.
- **Browsing and filtering many rows.** Paging, sorting and filtering orders is a classic table job. The fixed OrdersTable (with its cursor) does it better than regenerating a dashboard for each filter.
- **Following a long job.** The TaskStatus widget polls one report until it finishes; that is a fixed workflow, not an intent.
- **Things people compare week to week.** A manager who checks the same numbers every Monday wants them in the same place. Generative screens vary with wording, so a saved, fixed view (or a scheduled report) suits routine monitoring better. The quick period buttons help here: the layout stays put while only the period changes.
- **The forecast is deliberately simple** (a straight line through up to 12 months). It is easy to explain and to test, but it ignores seasonality; a real client would want a reviewed model before trusting it for buying decisions.
- **Choosing between overlapping tools** is the main risk: "show me this month's orders" could be the dashboard's `orders` view or `list_orders`. The tool descriptions now say when *not* to use the dashboard, and the eval set covers both sides of each boundary.

## Known limitations

- **Evals not run against a model yet** (how to run them: [evals/README.md](evals/README.md)). An Anthropic API key is needed, so `npm run evals:dashboard` (and the step 17 set) need `ANTHROPIC_API_KEY`, `MCP_URL` and `MCP_TOKEN`. The structure of all 20 cases (tools, widgets, argument schemas, valid periods) is checked by `test/dashboard.spec.ts`.
- **The Dashboard widget was previewed in a local MCP Apps host harness** (the SDK's `AppBridge`) with live data from the dev branch, in light and dark themes, including the period buttons and drill-downs. It has since been used in both clients: `claude.png` and `chatgpt.png` show "How did we do last quarter?" rendering the Sales overview dashboard with live data. The checklist asks for **two different intents producing two different widgets** in each client, so a second intent (for example the forecast) still needs to be captured as `claude-2.png` and `chatgpt-2.png`.
- **No CI workflow for step 19.** Step 18's `.github/workflows/step-18-ci.yml` still covers step 18 only.
- Widget bundles are about 0.9 MB each (React and the MCP Apps SDK are inlined, as in earlier steps).

## Next steps (manual)

1. Sign up on production (`https://learn-mcp-step-19.learn-mcp-ahsen.workers.dev`) and create a company, then connect the `/mcp` URL in claude.ai (or Claude Desktop) and in ChatGPT. A new company starts with no sales, so copy the demo data into it: find its ID (ask the server "which companies am I in?": the `list_my_companies` tool shows it), then run `npm run db:seed -- <orgId>` with `DATABASE_URL` set to the `step-19-production` branch's connection string (from the Neon console) for that one command.
2. Ask two different intents (for example "How did we do last quarter?" and "Show me last quarter's sales forecast") in each client and save the screenshots here as `claude.png` and `chatgpt.png`.
3. Fill in [evals/results/dashboard-manual.md](evals/results/dashboard-manual.md) (and optionally run `npm run evals:dashboard` with an API key).
4. Commit in GitHub Desktop, tag `step-19-done`, push, and update the submission form.
