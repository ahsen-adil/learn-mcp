# Step 19 cross-client test plan (copied from step 18, plus the dashboard)

Run this against **production** before tagging `step-19-done`, and against **staging** before approving a production release. Tick a box only when you saw the expected result in that client. Write the tool the model chose instead, or what went wrong, in the Notes column.

- Production: `https://learn-mcp-step-19.learn-mcp-ahsen.workers.dev/mcp`
- Staging: `https://learn-mcp-step-19-staging.learn-mcp-ahsen.workers.dev/mcp`

## 0. Before you start

- [ ] `npm run smoke:production` passes (server up, `/mcp` asks for sign-in, metadata names this URL, database reachable).
- [ ] You have **two test accounts in two different companies** on this environment, one an `owner`/`admin` (sales manager) and one a `member` (staff). Environments don't share sign-ins, so create them on production itself.
- [ ] In a second terminal, `npm run tail:production` is running, so you can see one `tool.call` log line per call, with `environment` and `version`.

## 1. Connect in each client

| Step | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Add the server | **Settings → Connectors → Add custom connector**, paste the `/mcp` URL | the same connectors list (it syncs with claude.ai) | **Settings → Apps & Connectors → Advanced → Developer mode** on, then **Create** a connector with the `/mcp` URL and OAuth |
| Sign in | the sign-in page opens: sign in, pick the company, approve | same | same |
| Check | the connector shows as connected and its tools list loads | same | the connector's actions list loads |

- [ ] claude.ai connected   - [ ] Claude Desktop connected   - [ ] ChatGPT connected

Use a **new chat for each prompt**, with only this connector on.

## 2. Tools (30)

✓ = the expected tool was the first one called and the result was right.

### Sales manager (admin) account

| # | Prompt | Expected tool | Widget | claude.ai | Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Show me this month's orders as a table. | `list_orders` | orders-table | [ ] | [ ] | [ ] | |
| 2 | What were our total sales last quarter? Show it as a chart. | `get_sales_summary` | sales-chart | [ ] | [ ] | [ ] | |
| 3 | Which products sold the most last month? | `answer_business_question` | | [ ] | [ ] | [ ] | |
| 4 | Start a sales report for 2026 and tell me when it is ready. | `start_sales_report` | task-status | [ ] | [ ] | [ ] | |
| 5 | Generate the full-year sales report for 2026 as a background task. | `generate_sales_report` (MCP Task) | task-status | [ ] | [ ] | [ ] | |
| 6 | Is the 2026 sales report still running? | `get_report_status` | task-status | [ ] | [ ] | [ ] | |
| 7 | Approve the finished 2026 sales report. | `approve_report` | | [ ] | [ ] | [ ] | |
| 8 | Cancel the sales report that is still running. | `cancel_sales_report` (asks to confirm) | | [ ] | [ ] | [ ] | |
| 9 | Invite priya@example.com to our company as a member. | `invite_member` | | [ ] | [ ] | [ ] | |
| 10 | Remove priya@example.com from our company. | `remove_member` (asks to confirm) | | [ ] | [ ] | [ ] | |
| 11 | What does our discount policy say about new customers? | `search_sales_policy` (cites or abstains) | | [ ] | [ ] | [ ] | |
| 12 | Add our new returns policy: "Returns accepted within 30 days." | `add_policy_document` | | [ ] | [ ] | [ ] | |
| 13 | What are our company settings right now? | `get_company_settings` | | [ ] | [ ] | [ ] | |
| 14 | Set our default currency to EUR. | `update_company_settings` | | [ ] | [ ] | [ ] | |
| 15 | Update the company playbook with a 10 percent discount limit. | `update_company_playbook` | | [ ] | [ ] | [ ] | |
| 16 | Show me the company playbook. | `get_company_playbook` | | [ ] | [ ] | [ ] | |
| 17 | Import these orders in the background: (paste `samples/orders-import-sample.csv`) | `bulk_import_orders` | | [ ] | [ ] | [ ] | |
| 18 | How far has my orders import got? | `get_import_status` | | [ ] | [ ] | [ ] | |
| 19 | Register our Okta single sign-on for example.com. | `register_company_sso` | | [ ] | [ ] | [ ] | |

### Staff (member) account

| # | Prompt | Expected tool | Widget | claude.ai | Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 20 | Add 3 of the first product to my draft order. | `add_to_draft` | | [ ] | [ ] | [ ] | |
| 21 | What is in my current draft order? | `view_draft` | | [ ] | [ ] | [ ] | |
| 22 | Submit my draft order now. | `submit_draft` | | [ ] | [ ] | [ ] | |
| 23 | Throw away my draft order. | `clear_draft` (asks to confirm) | | [ ] | [ ] | [ ] | |
| 24 | Open the order form so I can fill in a new order. | `open_order_form` | order-form | [ ] | [ ] | [ ] | |
| 25 | Create an order for 2 units of the first product for the first customer. | `create_order` | | [ ] | [ ] | [ ] | |
| 26 | Find products with "tea" in the name. | `find_products` | | [ ] | [ ] | [ ] | |
| 27 | Show me the recent order events. | `list_recent_events` | | [ ] | [ ] | [ ] | |
| 28 | Which companies am I a member of? | `list_my_companies` | | [ ] | [ ] | [ ] | |
| 29 | What columns does the sales data have? | `describe_schema` | | [ ] | [ ] | [ ] | |
| 30 | Compare the flat and normalized sales designs. | `compare_designs` | | [ ] | [ ] | [ ] | |

## 3. Widgets (5)

For each widget: it renders inside the chat, follows the host's light or dark theme, and its buttons work.

| Widget | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| orders-table | rows load; paging or sorting works | [ ] | [ ] | [ ] |
| sales-chart | chart draws with the right totals; switch the theme and it follows | [ ] | [ ] | [ ] |
| order-form | submit creates the order and the orders table shows it afterwards | [ ] | [ ] | [ ] |
| task-status | shows progress, then the finished report | [ ] | [ ] | [ ] |
| dashboard | the panels the model chose render; period buttons refresh it; follows light and dark | [ ] | [ ] | [ ] |

If a client does not render a widget, the tool's text summary must still answer the question. Record it as a client difference, not a failure.

### Step 19: the dashboard (generative UI)

Two different intents must produce two different dashboard screens in **both** Claude and ChatGPT (save these as `claude.png` and `chatgpt.png`). The full 20-prompt pass is in `evals/results/dashboard-manual.md`.

| Prompt | Expected | claude.ai | Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- |
| How did we do last quarter? | `show_sales_dashboard` overview/last_quarter: KPI cards, monthly chart, top products, top customers | [ ] | [ ] | [ ] | |
| Show me last quarter's sales forecast. | `show_sales_dashboard` forecast/last_quarter: actual + hatched forecast columns | [ ] | [ ] | [ ] | |
| What am I working on? | `show_sales_dashboard` workspace: draft form, imports, report cards | [ ] | [ ] | [ ] | |
| (in the widget) click **This year** | the same view refreshes for this year, no new chat message | [ ] | [ ] | [ ] | |
| (in the widget) click a month column | a new user message "List the orders placed in …" and the OrdersTable | [ ] | [ ] | [ ] | |
| As the other company, ask the same | only that company's numbers and names | [ ] | [ ] | [ ] | |

## 4. Resources, prompt and skills

| Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- |
| Attach the `sales://schema` and `sales://summary` resources: the content loads | [ ] | [ ] | n/a |
| The `analyze_sales` prompt is listed and runs | [ ] | [ ] | n/a |
| The shared skill and this company's skill are listed; the other company's skill is **not** | [ ] | [ ] | [ ] |

## 5. Safety and tenant isolation (must all pass)

- [ ] Each destructive tool (`remove_member`, `cancel_sales_report`, `clear_draft`) asks for confirmation first (a form where the client supports elicitation, otherwise a second call with the confirmation token). Declining changes nothing.
- [ ] The staff (member) account calling a manager-only tool (`invite_member`) gets a clear "not allowed" error, not data.
- [ ] Company A's account asks for company B's orders by customer or order ID: it gets "not found", never B's data.
- [ ] After a manager removes the staff account, that account's very next call is refused.
- [ ] Sign-in on **staging** does not work on **production** (a different account store and secrets).

## 6. Known client differences

Note anything that behaves differently between clients (widget not rendered, Tasks shown as a plain call, elicitation shown as a two-call confirmation instead of a form). The server must give a usable answer in every case.

| Feature | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| MCP Apps widgets | | | |
| Elicitation (confirm form) | | | |
| Tasks (`generate_sales_report`) | | | |
| Events | | | |

## 7. Results

claude.ai __/30 tools, __/4 widgets · Claude Desktop __/30, __/4 · ChatGPT __/30, __/4

Save one screenshot per client of a passing run as `claude.png` and `chatgpt.png` in this folder (crop out anything private).
