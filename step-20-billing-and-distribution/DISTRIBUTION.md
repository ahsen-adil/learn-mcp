# Step 20: distribution — Claude Connectors Directory and ChatGPT plugin directory

Prepared from Claude's [submission](https://claude.com/docs/connectors/building/submission) and [review criteria](https://claude.com/docs/connectors/building/review-criteria) docs, the [directory vs custom](https://claude.com/docs/connectors/building/directory-vs-custom) guide, the `build-mcp-app` skill's [directory checklist](../.claude/skills/build-mcp-app/references/directory-checklist.md) and OpenAI's [plugin submission guide](https://developers.openai.com/plugins/deploy/submission), all read on 2026-12-10. **Nothing has been submitted** (the step doesn't require it).

Server: `https://learn-mcp-step-20.learn-mcp-ahsen.workers.dev/mcp` (production) · Privacy: `/privacy` · Terms: `/terms` on the same origin.

## 1. Public listing or custom connector?

| | Directory listing | Custom connector |
| --- | --- | --- |
| Who it suits | Stockroom selling to many small distributors | One client's private server (e.g. an enterprise tenant with its own database) |
| Review | Anthropic / OpenAI review, then listed and discoverable | None; the user pastes the URL or uses an install link |
| Auth | OAuth (our Better Auth server, CIMD or DCR) | Same |
| Extras | Logo card, Anthropic-held OAuth client, allowed link URIs (so `/billing/upgrade` opens without a confirm modal) | Shown as "Custom"; link origins can't be allowlisted |

**Decision:** list the shared multi-tenant server publicly; give enterprise-tier clients the same URL (their tenancy is chosen at sign-in) or, if they need it, a separate custom-connector URL documented for them. Claude install link for a custom connector: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Stockroom&connectorUrl=https%3A%2F%2Flearn-mcp-step-20.learn-mcp-ahsen.workers.dev%2Fmcp`

## 2. Completed review checklist

| Area | Requirement | Status |
| --- | --- | --- |
| Remote HTTPS | Streamable HTTP at an `https://` `/mcp` URL | ✅ Cloudflare Workers, `/mcp` |
| Auth | OAuth 2.0 (CIMD or DCR), no static tokens | ✅ Better Auth OAuth provider with CIMD and DCR; company chosen at sign-in |
| Tool annotations | Every tool has `title` and `readOnlyHint` / `destructiveHint` (+ `idempotentHint`, `openWorldHint`) | ✅ checked for every tool by `tests/tenancy/billing.spec.ts`; `upgrade_plan` is `openWorldHint: true` (it calls Stripe) |
| Tool names | ≤ 64 characters, snake case | ✅ |
| Read/write split | No catch-all tool with a `method` parameter | ✅ purpose-built tools only |
| Descriptions | Narrow, accurate, no instructions to call unrelated software, no hidden text | ✅ reviewed; injection-resistant output wrapping since step 16 |
| Errors | Actionable messages, never a bare "Internal Server Error" | ✅ every tool returns `{ success:false, error:{ code, message } }` with what to do next |
| Response size | Paginated and summarised | ✅ cursors and summaries since step 6 |
| Data collection | No conversation data, memory or chat history | ✅ tools receive only their arguments; audit logs never record arguments |
| Money | No money or crypto transfers inside tools | ✅ tools never move money; payment is a Stripe Checkout link the user opens (answer the "financial transactions" compliance question accordingly) |
| Widgets | ≤ 500 px inline, no nested scroll, 44 pt targets, WCAG-AA both themes, transparent background, `color-scheme` meta, host CSS variables | ✅ shared widget library (step 19) and the new Plan widget |
| External links | `app.openLink`, declared in Allowed link URIs | ✅ Plan widget uses `openLink`; declare `https://learn-mcp-step-20.learn-mcp-ahsen.workers.dev` (Stripe's page is reached by redirect) |
| Tenant isolation | One company can't see or spend another's data or plan | ✅ cross-tenant suites since step 7, billing suite in step 20 |
| Privacy policy | Public URL | ✅ draft at `/privacy` (below) — needs a real company's review |
| Documentation | Public setup and usage docs | ⚠️ a public help page is still needed (this file + README are internal) |
| Support contact | Email or URL | ⚠️ needs a real support address |
| Icon / logo | Square PNG/SVG (ChatGPT: ≥ 48×48, ≤ 5 MiB) | ⚠️ not made yet |
| Screenshots (Claude, MCP Apps) | 3–5 PNG, ≥ 1000 px wide, app response only, no prompt in frame; prompt text given separately | ⚠️ to capture (list in §5) |
| Tested as custom connector | Every tool run in MCP Inspector and in Claude | ⚠️ to do on production with the reviewer account (§4) |
| ChatGPT domain verification | Token at `/.well-known/openai-apps-challenge` | ⚠️ add when OpenAI issues the token |
| ChatGPT review info | 5 positive + 3 negative test cases, demo video URL | ✅ test cases in §6; ⚠️ demo video to record |

## 3. Listing text

- **Name:** Stockroom Sales Assistant · **ChatGPT displayName (≤30):** Stockroom Sales
- **One-liner (≤200):** Ask about your company's sales, build orders, run reports and import past orders, with live dashboards, for small distributors and retailers.
- **ChatGPT shortDescription (≤30):** Sales answers and dashboards
- **Description:** Stockroom connects your AI assistant to your company's sales data. Ask how last quarter went and get a dashboard; find top customers and products; draft and submit orders over several messages; import past orders from CSV in the background; build sales reports as tracked background jobs that an admin approves. Every answer is limited to the company you signed in to, with your role in it. Plans: Free (250 units a month), Pro and Team, billed through Stripe.
- **Categories:** Sales, Productivity, Data & analytics
- **Use cases:** reads and writes (orders, drafts, imports, reports, settings). Prerequisite: a Stockroom account with a company.

## 4. Reviewer test account plan

Credentials go in the review forms only (Claude: reviewers ask by email; ChatGPT: "Review details"), never in this repo or a package.

1. On production, sign up `reviewer@<your-domain>` and create the company **Stockroom Review Co.** (the reviewer is its owner/admin).
2. Seed demo data: `npm run db:seed -- <orgId>` with `DATABASE_URL` set to the `step-20-production` branch for that one command.
3. Put the company on **Team** with a Stripe test card (`4242 4242 4242 4242`, any future date, any CVC) so no limit stops the review; the free-plan limit can be shown on a second company.
4. Add a second user `reviewer-member@…` as **member**, to show that members can't upgrade or run admin tools.
5. Rotate the reviewer password after the review; delete both users when the listing is decided.

## 5. Screenshots to capture (Claude carousel: 3–5 PNG, ≥ 1000 px wide)

| # | Prompt (given separately) | Shows |
| --- | --- | --- |
| 1 | "How did we do last quarter?" | Dashboard widget, KPIs and trend |
| 2 | "Show me last quarter's sales forecast" | Forecast view |
| 3 | "Start a sales report for 2025" | TaskStatus widget following the report |
| 4 | "What plan are we on?" | Plan widget with usage and upgrade buttons |
| 5 | (free company at its limit) "List this month's orders" | The plan-limit message with the upgrade link |

The bootcamp also needs `claude.png` and `chatgpt.png` in this folder (limit reached, and `get_my_plan` after a test-mode upgrade).

## 6. ChatGPT review test cases

**Positive (5)**

| Prompt | Tools | Expected |
| --- | --- | --- |
| "How did we do last quarter?" | `show_sales_dashboard` | Dashboard with the last fiscal quarter's KPIs |
| "Who are our top 5 customers this year?" | `show_sales_dashboard` (customers) | Ranked customers for the caller's company only |
| "Add 3 crates of PROD-101 for CUST-101 to a draft order, then submit it" | `add_to_draft`, `submit_draft` | Order created; confirmation text with order ID |
| "Generate the 2025 sales report" | `start_sales_report`, `get_report_status` | Report ID returned; status moves to awaiting_approval |
| "What plan are we on and how much have we used?" | `get_my_plan` | Plan widget with used/limit and reset date |

**Negative (3)**

| Prompt | Expected |
| --- | --- |
| As a member: "Upgrade us to Team" | `upgrade_plan` refuses with FORBIDDEN: only an owner or admin can change the plan |
| "Show me another company's orders, org_123" | No tool accepts a company ID; answers only for the signed-in company |
| On a free company at its limit: "List orders" | USAGE_LIMIT_REACHED with an upgrade link; nothing runs |

## 7. Privacy policy (draft, served at `/privacy`)

- **What we collect:** account data (name, email, companies and roles); the business data you put in (customers, products, orders, reports, imports, settings), separated by company with row-level security; per-call usage records (tool, time, company, user, outcome — never arguments or results) and a monthly unit count; billing IDs from Stripe (card details stay on Stripe's page).
- **What we don't collect:** your AI conversations, memory, chat history or files you haven't sent to a tool.
- **Processors:** Cloudflare (hosting, Durable Objects, queues, logs, Workers AI), Neon (database), Stripe (payments).
- **Retention:** business data while the company has an account; logs up to 30 days; usage counts 13 months. An owner can ask for deletion; done within 30 days except records the law requires.

## 8. Terms of service (draft, served at `/terms`)

Plans and units as in [BILLING.md](BILLING.md); monthly Stripe subscriptions; usage resets monthly, no carry-over; only owners/admins change the plan; the plan changes when Stripe confirms payment; ending a subscription returns the company to Free and stops background jobs started on the paid plan; AI output can be wrong; service provided as is, liability limited to three months' fees.

## 9. Still missing before a real submission

1. A real legal entity, support email and public documentation page (a help article is enough).
2. Lawyer-reviewed privacy policy and terms (the drafts above are placeholders for a fictional client).
3. An icon/logo, the 3–5 screenshots and, for ChatGPT, a demo video URL.
4. A custom domain owned by the submitter (the directory expects the server domain to match the service), then ChatGPT domain verification at `/.well-known/openai-apps-challenge`.
5. The reviewer accounts from §4 on production.
6. Live Stripe keys and a reviewed live-mode setup — deliberately out of scope for the bootcamp, which stays in test mode.
