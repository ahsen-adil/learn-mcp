Live `/mcp` URL: https://learn-mcp-step-09.learn-mcp-ahsen.workers.dev/mcp

# Step 09 Notes: Generative UI with MCP Apps

## Plain-Words Concepts
- **UI Resources (`ui://`):** Self-contained HTML/JS/CSS bundles registered on the MCP server with MIME type `text/html;profile=mcp-app` (`RESOURCE_MIME_TYPE`). The host fetches the bundle and renders it inside a sandboxed iframe in the chat.
- **Tool-to-UI Linkage:** A tool points to its widget via `_meta.ui.resourceUri` (registered with `registerAppTool`), while the tool handler still returns structured data and a plain-text fallback so non-UI hosts degrade gracefully.
- **Two-Way Messaging (`App`):** Inside the iframe, React widgets connect via `@modelcontextprotocol/ext-apps`'s `App` class:
  - Host → Widget: `ontoolresult`, `ontoolinput`, `onhostcontextchanged` (theme + host CSS variables).
  - Widget → Host/Server: `callServerTool` (pagination in `OrdersTable`, grouping switches in `SalesChart`, and submitting `create_order` from `OrderForm`), `sendMessage` (follow-up prompts), and `updateModelContext` (silent context updates after creating an order).
- **Fixed Screens vs Approved Parts:** This step implements fixed, focused widgets (`OrdersTable`, `SalesChart`, `OrderForm`) where the model selects the right tool/widget for the user's intent.

## Prompts That Produce Each Widget
1. **OrdersTable (`list_orders` → `ui://stockroom/orders-table.html`):**
   - *"Show me our recent customer orders as a table."*
   - *"List orders from 2026-01-01 to 2026-12-31."*
2. **SalesChart (`get_sales_summary` → `ui://stockroom/sales-chart.html`):**
   - *"Chart our monthly sales revenue."*
   - *"Show a breakdown of our top products by revenue."*
3. **OrderForm (`open_order_form` → `ui://stockroom/order-form.html`, calls `create_order`):**
   - *"I want to place a new sales order."*
   - *"Open the order form for customer CUST-101."*

## Cross-Client Portability Checklist (Claude & ChatGPT)
1. **Rendering & Self-Contained Bundles:** Confirm each widget renders without blank iframes or CSP console errors (`orders-table`, `sales-chart`, `order-form`).
2. **Theming:** Toggle Light and Dark mode in claude.ai, Claude Desktop, and ChatGPT; verify transparent background and CSS custom property contrast (`--color-text-primary`, `--color-background-secondary`, `--color-border-primary`).
3. **Tool Callbacks (`callServerTool`):**
   - In `OrdersTable`, click **Load next page** (when `has_more` is true) and **Ask** on a row.
   - In `SalesChart`, switch between **Monthly / Products / Customers** and **Revenue / Orders**, and click a bar to drill down.
   - In `OrderForm`, submit a valid order (calls `create_order`), then submit a duplicate `order_id` to verify inline `DUPLICATE_ORDER_ID` error handling.
4. **Tenant Isolation:** Sign in as Company A and Company B in separate sessions; verify `open_order_form`, `list_orders`, and `get_sales_summary` only show that company's customers, products, and orders.
5. **Known Client Differences:**
   - **Claude Desktop:** Caches `ui://` resources aggressively; fully quit (`Alt+F4` / `⌘Q`) and relaunch after deploying widget changes.
   - **ChatGPT (Plugins / developer mode):** Uses the same standard MCP Apps `ui://` + `text/html;profile=mcp-app` surface; verify `autoResize` height updates and button focus states in both clients.
   - **Non-UI Hosts (e.g. MCP Inspector text view):** Confirm the markdown text fallback in `content[0].text` remains readable without the iframe.

## How to run it

```bash
cd step-09-generative-ui-mcp-apps
npm install
cp .dev.vars.example .dev.vars
npm run build:widgets   # bundles the React widgets into self-contained ui:// resources
npm run dev
npm test
npm run deploy
```

Screenshots: `claude.png` shows the `OrdersTable` widget from `list_orders`, and `chatgpt.png` shows the `SalesChart` widget from `get_sales_summary`.
