List our recent orders using list_orders.

Here are your 20 most recent orders, newest first:

| Order         | Date       | Customer                | Items | Total     |
| ------------- | ---------- | ----------------------- | ----- | --------- |
| ORD-2026-9003 | 2026-11-30 | Clara Oswald (London)   | 1     | $59.98    |
| ORD-2026-1036 | 2026-11-15 | Clara Oswald (London)   | 1     | $39.98    |
| ORD-2026-1035 | 2026-11-02 | Alice Walker (Seattle)  | 1     | $89.97    |
| ORD-2026-1033 | 2026-10-18 | Grace Hopper (Boston)   | 1     | $998.00   |
| ORD-2026-1032 | 2026-10-12 | David Miller (Austin)   | 2     | $84.98    |
| ORD-2026-1031 | 2026-10-05 | Elena Rostova (Chicago) | 1     | $1,497.00 |
| ORD-2026-1030 | 2026-09-28 | Bob Vance (Scranton)    | 1     | $349.50   |
| ORD-2026-1029 | 2026-09-14 | Frank Castle (New York) | 1     | $159.92   |
| ORD-2026-1026 | 2026-08-20 | Hannah Abbott (London)  | 1     | $129.99   |
| ORD-2026-1025 | 2026-08-04 | Alice Walker (Seattle)  | 1     | $99.95    |
| ORD-2026-1022 | 2026-07-29 | Frank Castle (New York) | 1     | $194.97   |
| ORD-2026-1021 | 2026-07-15 | Bob Vance (Scranton)    | 1     | $259.98   |
| ORD-2026-1020 | 2026-07-02 | Frank Castle (New York) | 2     | $349.98   |
| ORD-2026-1019 | 2026-06-25 | Grace Hopper (Boston)   | 1     | $1,048.50 |
| ORD-2026-1018 | 2026-06-12 | Elena Rostova (Chicago) | 1     | $699.00   |
| ORD-2026-1015 | 2026-05-18 | Alice Walker (Seattle)  | 1     | $499.00   |
| ORD-2026-1014 | 2026-05-02 | Clara Oswald (London)   | 1     | $499.00   |
| ORD-2026-1011 | 2026-04-10 | Bob Vance (Scranton)    | 1     | $129.98   |
| ORD-2026-1010 | 2026-04-05 | Bob Vance (Scranton)    | 2     | $119.98   |
| ORD-2026-1009 | 2026-04-01 | Hannah Abbott (London)  | 1     | $270.00   |

The biggest order in this batch is Elena Rostova's $1,497.00 from October 5. There are more orders before April 1, so I can fetch the next page if you'd like. I can also filter by customer, product, or date range.

Update our company currency to EUR using update_company_settings.

Your company currency is now **EUR**. The other settings didn't change: the fiscal year still starts in month 1 (January) and the sales threshold is still 10,000. The settings cache was cleared, so the new currency should show up right away.



This only changed the currency setting. The order amounts I listed earlier are stored values and aren't converted, so a figure like $59.98 now sits under a EUR setting with the same number. The sales threshold of 10,000 is also now read as EUR rather than USD.

Update our company settings to currency EUR, fiscal year start 4, and sales threshold 25000 using update_company_settings, then read them back with get_company_settings.

The update went through, and reading the settings back shows the new values:

| Setting           | Value           |
| ----------------- | --------------- |
| Currency          | EUR             |
| Fiscal year start | Month 4 (April) |
| Sales threshold   | 25,000          |

The read-back came straight from the database rather than the cache, so these values are what's stored. Currency was already EUR from the last change. The fiscal year moved from January to April, and the sales threshold went from 10,000 to 25,000.



If your reports group by fiscal year, a April start will shift how periods are bucketed.

Run list_my_companies to show which companies I belong to and how to switch to the other one.

You belong to one company:

| Company                | ID                                     | Role  | Tier   |
| ---------------------- | -------------------------------------- | ----- | ------ |
| Ahsen Adil's Workspace | `6836f7ab-84ec-4b0e-99af-9791df56de00` | admin | shared |

This is the company your current token is connected to, so it's the one whose currency, fiscal year and sales threshold I just updated.



There isn't another company to switch to, because you're only a member of this one. If you're added to another company later, no tool can change which company a token works in. You would disconnect and reconnect this MCP server in your client and pick the other company during sign-in.



You're an admin here, so you can invite people to this workspace if you want to add others.

Check list_orders for Company B's customer ID CUSTOMER_ID, and try to create an order for CUSTOMER_ID with PRODUCT_ID.

The lookup for `CUSTOMER_ID` returned no orders, which is expected. This token only reaches Ahsen Adil's Workspace, and `CUSTOMER_ID` looks like a literal placeholder rather than a real ID. I also can't tell from this whether the ID exists in some other company, because an empty result looks the same either way.



I haven't tried the order yet, for two reasons:

- **Missing details:** `create_order` needs an `order_id`, an `order_date`, and a quantity for each product line, and I'd have to invent those.
- **Placeholder IDs:** `PRODUCT_ID` also looks like a placeholder. It should fail validation, but I'd rather not send a write with made-up values.

If you're testing whether one company's token can create orders for another company's customer, send me the real IDs, an order reference like `ORD-2026-9998`, a date, and a quantity. I'll run it and report exactly what comes back. Since I can only act as the one company you're signed into, the order would either be rejected or land in this workspace.