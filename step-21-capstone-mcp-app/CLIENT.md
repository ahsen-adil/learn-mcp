# Client validation: Stockroom Inventory

This file records validation with a real small business (or a classmate playing one). The **proposal, price and acceptance tests** below are ready to use. The **discovery notes, demo feedback and acceptance results** must come from the real conversation: they are left blank on purpose rather than invented.

**Client:** _(business name, what it sells, number of staff, number of products)_
**Contact:** _(name and role; keep personal details out of a public fork)_
**Dates:** discovery _(date)_ · demo _(date)_

## 1. Discovery interview (30 minutes)

Questions to ask:
1. How do you track stock today (spreadsheet, paper, a system)? Who updates it, and how often?
2. When did you last run out of something? What did it cost you?
3. How do you decide when and how much to reorder? Who decides?
4. Who is allowed to place an order, and is there a spending limit that needs approval?
5. How many suppliers do you use? Do they have minimum orders, lead times, delivery days?
6. What happens when a delivery arrives? How do you check it against the order?
7. How do you count stock (weekly, monthly, never)? How do you handle damage and returns?
8. Do your staff already use Claude or ChatGPT? On phones or computers?
9. What would make this not worth using?

Notes from the interview: _(fill in after the interview)_

## 2. Proposal (one page)

**Problem.** _(one or two sentences from the interview, in the client's words)_

**Solution.** Stockroom Inventory in the AI app your team already uses. Staff ask in plain language; the right screen appears: a dashboard of what needs attention, a stock table, a reorder form prefilled with suggested quantities, and purchase-order cards.

**In scope**
- Your products, suppliers and opening stock loaded with you in a 1-hour onboarding session.
- Stock movements: sales, damage, returns, counts, adjustments.
- Purchase orders with an approval limit you choose; managers approve over the limit.
- Booking deliveries into stock against the order.
- Accounts for your team with staff and manager roles.
- Works in Claude (web and desktop) and ChatGPT.

**Out of scope** (can be quoted separately)
- Sending orders to suppliers by e-mail or EDI, and supplier portals.
- Multiple warehouses or locations.
- Accounting integration (Xero, QuickBooks), invoices and payments.
- Barcode scanning, point-of-sale integration, bulk CSV import of large price lists.
- Single sign-on with a company identity provider.

**Timeline.** Onboarding in week 1; two weeks of use with a check-in call; acceptance at the end of week 3.

## 3. Price

**$79 per month** for up to 10 users (or $1,500 setup + $79/month for a bespoke version). Running costs behind it are about $1 per company per month at 20 companies (Cloudflare Workers Paid $5 base, Neon usage-based ≈ $10–20 for the whole product; see NOTES.md section 8). The client's own Claude or ChatGPT subscription is separate.

## 4. Live demo notes

Demo script: NOTES.md section 7.
Feedback: _(what they liked, what confused them, what they asked for; fill in after the demo)_

## 5. Acceptance tests (in the client's words)

Mark each **passed** or **failed** after the client tries it themselves.

| # | Test | Result |
| --- | --- | --- |
| 1 | "When I ask what's running low, I see every product below its reorder level, and what's already on order." | _not run yet_ |
| 2 | "I can prepare an order to one supplier, change the quantities, and place it without typing SKUs." | _not run yet_ |
| 3 | "An order over our limit can't go through until a manager approves it, and my staff can't approve it." | _not run yet_ |
| 4 | "When a delivery arrives I can book the whole order into stock in one step, and doing it twice doesn't double the stock." | _not run yet_ |
| 5 | "On Monday morning I can see the week's stock in and out and what needs my attention, on one screen." | _not run yet_ |
