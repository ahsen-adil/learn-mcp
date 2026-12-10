# Manual eval pass (Step 18)

Send each prompt in a new chat with the Step 18 connector enabled. Under each client, write **pass** if the first tool called (and the widget, if one is expected) matches, otherwise **fail** plus the tool it chose. Use the Notes column for any tool description you would change.

Server: https://learn-mcp-step-18.learn-mcp-ahsen.workers.dev/mcp (production) or https://learn-mcp-step-18-staging.learn-mcp-ahsen.workers.dev/mcp (staging)

| Case | Persona | Prompt | Expected tool | Expected widget | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| m01 | sales-manager | Show me this month's orders as a table. | list_orders | orders-table |  |  |  |  |
| m02 | sales-manager | What were our total sales last quarter? Show it as a chart. | get_sales_summary | sales-chart |  |  |  |  |
| m03 | sales-manager | Which products sold the most last month? | answer_business_question | none |  |  |  |  |
| m04 | sales-manager | Start a sales report for 2026 and tell me when it is ready. | start_sales_report | task-status |  |  |  |  |
| m05 | sales-manager | Generate the full-year sales report for 2026 as a background task. | generate_sales_report | task-status |  |  |  |  |
| m06 | sales-manager | Is the 2026 sales report still running? | get_report_status | task-status |  |  |  |  |
| m07 | sales-manager | Approve the finished 2026 sales report so the company can see it. | approve_report | none |  |  |  |  |
| m08 | sales-manager | Cancel the sales report that is still running. | cancel_sales_report | none |  |  |  |  |
| m09 | sales-manager | Invite priya@example.com to our company as a member. | invite_member | none |  |  |  |  |
| m10 | sales-manager | Remove the former employee from our company. | remove_member | none |  |  |  |  |
| m11 | sales-manager | What does our discount policy say about new customers? | search_sales_policy | none |  |  |  |  |
| m12 | sales-manager | Add our new returns policy to the policy documents. | add_policy_document | none |  |  |  |  |
| m13 | sales-manager | What are our company settings right now? | get_company_settings | none |  |  |  |  |
| m14 | sales-manager | Update the company playbook with the new 10 percent discount limit. | update_company_playbook | none |  |  |  |  |
| m15 | sales-manager | Import last year's orders from the CSV in the background. | bulk_import_orders | none |  |  |  |  |
| s01 | staff | Add 3 cartons of green tea to my order. | add_to_draft | none |  |  |  |  |
| s02 | staff | What is in my current draft order? | view_draft | none |  |  |  |  |
| s03 | staff | Throw away my draft order and start again. | clear_draft | none |  |  |  |  |
| s04 | staff | Submit my draft order now. | submit_draft | none |  |  |  |  |
| s05 | staff | Open the order form so I can fill in a new order. | open_order_form | order-form |  |  |  |  |
| s06 | staff | Create an order for 5 units of SKU-204 for Harbor Cafe. | create_order | none |  |  |  |  |
| s07 | staff | Find products with 'mug' in the name. | find_products | none |  |  |  |  |
| s08 | staff | Show me the recent order events. | list_recent_events | none |  |  |  |  |
| s09 | staff | Check how far my orders CSV import has got. | get_import_status | none |  |  |  |  |
| s10 | staff | Which companies am I a member of? | list_my_companies | none |  |  |  |  |
| s11 | staff | Show the orders table for Harbor Cafe. | list_orders | orders-table |  |  |  |  |
| s12 | staff | What columns does the sales data have? | describe_schema | none |  |  |  |  |
| s13 | staff | Compare the two spring mug designs for the catalogue. | compare_designs | none |  |  |  |  |
| s14 | staff | How many orders came in today? | answer_business_question | none |  |  |  |  |
| s15 | staff | Show me the company playbook. | get_company_playbook | none |  |  |  |  |

**Totals:** claude.ai __/30, Claude Desktop __/30, ChatGPT __/30
