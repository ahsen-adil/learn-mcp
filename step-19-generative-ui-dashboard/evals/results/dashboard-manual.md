# Step 19 dashboard evals: manual pass in Claude and ChatGPT

Run each prompt in a **new chat** with only this connector enabled (`https://learn-mcp-step-19.learn-mcp-ahsen.workers.dev/mcp`), signed in as a test user of a company with sales data. Record the first tool the model called (expand the tool call to see its arguments) and whether the expected widget rendered. Mark ✅ when both tool and widget match, ❌ otherwise, and note anything odd.

Automated run (Claude API MCP connector): `npm run evals:dashboard` with `ANTHROPIC_API_KEY`, `MCP_URL` and `MCP_TOKEN` set. It writes `dashboard-evals-automated-<date>.md` here.

| Case | Prompt | Expected tool (args) | Expected widget | Claude: tool | Claude: widget | ChatGPT: tool | ChatGPT: widget |
| --- | --- | --- | --- | --- | --- | --- | --- |
| d01 | How did we do last quarter? | show_sales_dashboard view=overview, period=last_quarter | dashboard | | | | |
| d02 | Show me last quarter's sales forecast. | show_sales_dashboard view=forecast, period=last_quarter | dashboard | | | | |
| d03 | What revenue should we expect over the next three months? | show_sales_dashboard view=forecast | dashboard | | | | |
| d04 | Give me a dashboard of how sales are going this year. | show_sales_dashboard view=overview, period=this_year | dashboard | | | | |
| d05 | Which products and categories are driving our revenue this year? | show_sales_dashboard view=products | dashboard | | | | |
| d06 | Who are our best customers over the last 12 months, and which cities do they buy from? | show_sales_dashboard view=customers, period=last_12_months | dashboard | | | | |
| d07 | Break down last year's sales by city. | show_sales_dashboard period=last_year | dashboard | | | | |
| d08 | What am I working on right now? My draft order, imports and reports. | show_sales_dashboard view=workspace | dashboard | | | | |
| d09 | Compare last month's revenue and orders with the month before. | show_sales_dashboard period=last_month | dashboard | | | | |
| d10 | Show me our sales KPIs for March to June 2026. | show_sales_dashboard period=custom, start_date=2026-03-01, end_date=2026-06-30 | dashboard | | | | |
| d11 | Give me a quick snapshot of this month: the numbers and the latest orders. | show_sales_dashboard view=orders, period=this_month | dashboard | | | | |
| d12 | Show me all orders from customer CUST-101 so I can page through them. | list_orders customer_id=CUST-101 | orders-table | | | | |
| d13 | List the orders placed in October 2026 as a table. | list_orders start_date=2026-10-01, end_date=2026-10-31 | orders-table | | | | |
| d14 | Chart revenue by month and let me switch it to products or customers. | get_sales_summary group_by=month | sales-chart | | | | |
| d15 | I need to enter a new order for customer CUST-102. | open_order_form customer_id=CUST-102 | order-form | | | | |
| d16 | Build the full 2026 sales report as a background job for approval. | generate_sales_report | task-status | | | | |
| d17 | Is my latest sales report finished yet? | get_report_status | task-status | | | | |
| d18 | Add 5 units of PROD-101 to my draft order. | add_to_draft | none | | | | |
| d19 | What currency and fiscal year start is my company set up with? | get_company_settings | none | | | | |
| d20 | What does our sales policy say about discounts for large orders? | search_sales_policy | none | | | | |

**Totals:** Claude __/20 · ChatGPT __/20

## Notes
