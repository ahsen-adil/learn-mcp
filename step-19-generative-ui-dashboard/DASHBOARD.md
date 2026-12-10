# Step 19: the intent-driven sales dashboard

## The brief

Stockroom's customers' managers ask in plain language ("how did we do last quarter?") and get the right screen, filled with their own company's live data, in Claude and in ChatGPT. No menus and no fixed dashboard: the request drives the interface.

## Architecture

```
User's words ──► model ──► show_sales_dashboard { view, period, sections? }      (or another tool: see the map below)
                                  │
                                  ▼  src/dashboard.ts (one TenantContext, from the verified token)
             ┌──────────────── Neon (one tenant transaction, row-level security) ── KPIs, trend, forecast,
             │                                                                    products, customers,
             │                                                                    categories, cities, orders
             ├──────────────── UserState Durable Object (org:<orgId>:user:<userId>) ── draft order
             ├──────────────── imports table (written by the Queue consumer) ──────── my bulk imports
             └──────────────── sales_reports (written by the Workflow) ──────────────── report runs
                                  │
                                  ▼  DashboardSpec (JSON, src/dashboard-spec.ts): panels of 5 kinds
                      ui://stockroom/dashboard.html  ── widget library (widgets/shared/library.tsx)
                      KpiRow · BarChart · DataTable · FormCard · ReportCard
```

This is the **approved-parts** model from book lesson 20.10. The model chooses the screen (a view, a period and, if it wants, its own list of sections); the server fills it; the widget can only draw the five kinds of panel in the library. The model never writes HTML, so there is nothing to inject.

### The widget library

| Part | Component | Props (consistent across parts) | Used by |
| --- | --- | --- | --- |
| KPI card | `KpiRow` / `KpiCard` | `items: Kpi[]` (label, value, format, delta_pct), `currency` | Dashboard, SalesChart, TaskStatus, ReportCard |
| Chart | `BarChart` | `points`, `orientation` (columns = time, bars = ranking), `format`, `currency`, `onSelect` | Dashboard, SalesChart, TaskStatus |
| Table | `DataTable` | `columns` (key, label, format), `rows`, `emptyText`, `currency` | Dashboard, TaskStatus, FormCard |
| Form | `FormCard` | `form` (fields, lines, total, problems, actions), `currency`, `onAction` | Dashboard (draft order) |
| Report | `ReportCard` | `report` (period, status, metrics, highlights), `currency` | Dashboard (report runs) |

Theming comes only from the host's CSS variables (`theme.css`), with `color-scheme` pinned to the host's theme. All text is rendered by React as text, so a customer called `<img onerror=…>` is shown, not run (lesson 20.7).

### Who a click acts as (lesson 20.4)

- **Period buttons** re-run `show_sales_dashboard` (read-only) through the host: the call carries the signed-in user's token and is scoped to their company.
- **Drill-downs and action buttons** send a message *as the user*. Anything that writes (submit or clear a draft, start a report) goes back through the model and that tool's own checks (rate limits, roles, confirmations). The widget never calls a write tool directly.

### Governance

- `show_sales_dashboard` is `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: false`.
- It takes no company or user ID; tenant comes only from the verified token. `tests/tenancy/dashboard.spec.ts` checks every view in both directions with canary data.
- Payload is capped (8 rows per ranking, 24 months per trend, 60 KB in total).
- Bad periods return a recoverable `INVALID_PERIOD` error.

## Ten example intents → tools, skills and widgets

| # | The user says | Tool (and key arguments) | Skill | Widget and panels |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_sales_dashboard` view `overview`, period `last_quarter` | — | **Dashboard**: KPI cards (vs previous quarter), monthly chart, top products chart, top customers table |
| 2 | "Show me last quarter's sales forecast." | `show_sales_dashboard` view `forecast`, period `last_quarter` | — | **Dashboard**: KPI cards, actual + hatched forecast chart with a plain-language note |
| 3 | "Which products and categories drive revenue this year?" | `show_sales_dashboard` view `products`, period `this_year` | — | **Dashboard**: KPI cards, top products chart, categories chart |
| 4 | "Who are our best customers and where are they?" | `show_sales_dashboard` view `customers` | — | **Dashboard**: KPI cards, top customers table, sales by city table |
| 5 | "What am I working on?" | `show_sales_dashboard` view `workspace` | — | **Dashboard**: draft order form (Durable Object), my imports table (Queue), report cards (Workflow) |
| 6 | "Do my monthly sales review." | `get_company_playbook`, then `show_sales_dashboard` view `overview`, period `last_month`, then (if asked) `list_orders` | `monthly-sales-review` | **Dashboard**, then **OrdersTable** |
| 7 | "Show me CUST-101's orders so I can page through them." | `list_orders` customer_id | — | **OrdersTable** (filter, sort, page) |
| 8 | "Chart revenue by month and let me switch to products." | `get_sales_summary` group_by `month` | — | **SalesChart** (KPI row + switchable chart) |
| 9 | "Enter a new order for CUST-102." | `open_order_form` customer_id | — | **OrderForm** |
| 10 | "Build the full 2026 report for approval." | `generate_sales_report` (or `start_sales_report`) | — | **TaskStatus** (progress, then the report drawn with the library) |

The model can also compose its own dashboard, for example `sections: ["kpis", "categories", "regions"]` for "where did last month's revenue come from?".

## Evaluation

`evals/dashboard-evals.json` has 20 realistic prompts with the expected first tool, the widget it renders and the arguments that pick the right screen. `npm run evals:dashboard` runs them through the Claude API's MCP connector; `test/dashboard.spec.ts` checks that every expected tool, widget and argument exists. Manual results for Claude and ChatGPT go in `evals/results/dashboard-manual.md`.
