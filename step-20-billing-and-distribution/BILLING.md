# Step 20: plans, usage limits and payment

This is the plan-mode design from prompt 2, kept up to date with what was built.

## What we charge for (book lessons 17.9 and 20.15)

The value is on the server: the company's data, the tools and the governance. So the server, not the model or a widget, decides on **every tool call** whether the company's plan allows it. Payment happens on **Stripe's own page**, reached by a link, never in the chat and never inside a widget.

## The three plans

| Plan | Price (Stripe test mode) | Units per month | For |
| --- | --- | --- | --- |
| Free | $0 | 250 | Trying every tool with a small team |
| Pro | $29/month | 5,000 | Daily use by a sales team, with reports and imports |
| Team | $99/month | 25,000 | Heavy use, large reports, frequent bulk imports |

**Units.** Most tool calls cost 1 unit. Work that costs us more costs more:

| Tool | Units |
| --- | --- |
| `start_sales_report` (one year) | 24 (2 per month read) |
| `generate_sales_report` | 2 per month in the range |
| `bulk_import_orders` | 1 + 1 per 50 rows |
| `get_my_plan`, `upgrade_plan` | 0 (a company at its limit must still see its plan and upgrade) |
| everything else | 1 |

A failed or refused call gives its units back. Usage resets on the first day of each month (UTC).

**Why these numbers cover the costs.** A tool call is one Worker request, one or two Durable Object calls and usually one Neon transaction. On Workers Paid ($5/month including 10M requests and 1M Durable Object requests) and Neon Launch (pay per compute-hour, scale to zero), 5,000 calls cost a few cents; the dominant cost is Neon compute while a company is active, roughly $1 to $5 a month for a Pro company. Reports and imports read or write many rows, so they cost more units. $29 and $99 leave a healthy margin after Stripe's fee (2.9% + 30¢). Free is capped low enough (250 units) that a free company costs well under $0.10 a month.

## Where things happen

```
tools/call ──► audit wrapper (step 16) ──► meterToolCalls (step 20) ──► the tool
                                            │
                                            ├─ units = unitsForCall(tool, args)
                                            ├─ plan  = CompanyUsage DO cache (5 min) ◄── Neon company_plans
                                            ├─ large share (≥ 5% of the month)? → input_required, form elicitation
                                            └─ CompanyUsage.consume(units, limit)  (one at a time per company)
                                                 ├─ refused → USAGE_LIMIT_REACHED + upgrade link
                                                 └─ allowed → run the tool (refund on error)

upgrade_plan / signed /billing/upgrade link (owner or admin only)
   └─ Stripe Checkout session created on the server, recorded against the company in Neon
      (billing_checkout_sessions + billing_routes), then:
        · upgrade_plan → input_required with a URL-mode elicitation (and the plain link as fallback)
        · the link     → 303 redirect to Stripe

Stripe ──► POST /billing/webhook
   ├─ verify Stripe-Signature (HMAC-SHA256, 5-minute tolerance)
   ├─ company = billing_routes lookup of OUR session / subscription record (never metadata)
   ├─ once per event ID (billing_events), ignore events older than last_event_created
   ├─ update company_plans in one transaction, row locked FOR UPDATE
   └─ push the new plan to the company's CompanyUsage object
```

- **Usage is counted** in a Durable Object per company, named `org:<orgId>` from the verified company ID (`tenantObjectName(tenant, "org")`). A Durable Object runs its methods one at a time, so 20 parallel calls are counted one after another and never pass the limit. One company's usage never touches another's object.
- **The plan's source of truth** is `company_plans` in Neon, in the shared (platform) database for every company, under forced row-level security. The webhook can't know the company in advance, so it looks it up in `billing_routes` as its own service role, `stockroom_billing` (no login, no BYPASSRLS, SELECT on that one table only). There are no `SECURITY DEFINER` functions (lesson 19.10). The app role sees and inserts only its own company's routes under forced row-level security, and the primary key means a route can never be re-pointed to another company.
- **Background work** (sales reports, bulk imports) records the plan it was started on. The Workflow (at `verify-starter`, after the size confirmation and before `save-report`) and the import consumer (before each batch) re-check it, and stop with a clear reason if the company has dropped below that plan.
- **Cost confirmation.** A call using at least 5% of the monthly limit (for example a one-year report on Free: 24 of 250 units) returns `input_required` with a form-mode elicitation stating the share, plus a sealed `requestState` from the step 16 HMAC helper, bound to company, user, tool, arguments and expiry and usable once. Clients without elicitation retry with `usage_confirmation_token` and `approve_usage: true`.
- **Test mode only.** The server refuses any Stripe key that isn't `sk_test_`/`rk_test_`, and ignores live-mode events.

## Known simplifications

- Upgrading from Pro to Team starts a second subscription; a real product would change the existing subscription through Stripe's Customer Portal and cancel the old one. The webhook already ignores events of a company's older subscription.
- Usage periods are calendar months, not the subscription's billing period.
- There is no downgrade or cancel tool; owners cancel in Stripe (Customer Portal or dashboard), and the webhook brings the company back to Free.
