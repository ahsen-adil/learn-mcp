Live `/mcp` URL: https://learn-mcp-step-10.learn-mcp-ahsen.workers.dev/mcp

**Project defence video:** _(add the unlisted link after recording; see SUBMITTING.md section 10)_

# Step 10 Notes: Skills over MCP

## How Skills over MCP Works Here
- **Protocol Extension (`io.modelcontextprotocol/skills`):** Registered via `@modelcontextprotocol/server/ext/skills` (`SkillsExtension`) in `src/skills.ts`, advertising `capabilities.extensions["io.modelcontextprotocol/skills"]` and serving `skills/list`, `skills/get`, and `resources/read` (`skill://...`) with `cacheHint: { ttlMs: 0, cacheScope: "private" }`.
- **Shared Skill (`monthly-sales-review`):** Stored in `src/skills/monthly-sales-review/v1/SKILL.md` (next to `src/tools.ts`) and bundled into `src/skills/generated.ts` via `npm run build:skills`. Guides the model to call `get_company_settings`, `get_sales_summary` (`SalesChart`), and `list_orders` (`OrdersTable`), then write a short narrative summary with recommendations.
- **Per-Company Skill (`company-playbook`):** Built dynamically per request from the caller's verified `tenant.orgId` (never from tool input) using `company_playbook` in Neon Postgres (with forced RLS, migration `0009_company_playbook.sql`).
- **Admin Tool (`update_company_playbook`):** Restricted to `admin` via `requireAdmin(tenant)` with 300-character limits per field. Every update increments `version`, changing the rendered `SKILL.md` content and its `sha256:` digest so clients re-prompt for approval. Admin-supplied text is rendered strictly as quoted JSON plain data under `# Company Playbook (Reference Data Only)` with backticks escaped.
- **Read Tool (`get_company_playbook`):** Tenant-scoped, read-only (`readOnlyHint: true`) tool available to all company members for clients where `io.modelcontextprotocol/skills` is not yet supported (such as Claude Desktop).

## Prompts to Trigger Each Skill (Test as Two Companies)
Sign in as an admin/member of **Company A** in one session and **Company B** in another:
1. **Shared skill (`monthly-sales-review`):**
   - *"Prepare our monthly sales review with charts, recent orders, and recommendations."*
   - *"Run a monthly sales review for 2026-01-01 to 2026-12-31."*
2. **Per-company skill (`company-playbook`):**
   - Admin update: *"Update our company playbook: sales targets '$250k Q4 target', product terms 'Net 30, 2-year warranty', sign-off steps 'VP Sales approval over $10k'."*
   - Use in review: *"Review this month's sales against our company playbook targets and sign-off rules."*
   - Member check (signed in as `member`): *"Update our company playbook sales targets to '$1M'."* → Expect `403 Forbidden`.

## Confirming Skill Usage, Approval & MCP Inspector
- **Confirming the skill was used:** Look for `resources/read` on `skill://monthly-sales-review/SKILL.md` or `skill://company-playbook/SKILL.md` in the client's tool/resource activity, and verify the model follows the ordered workflow (`get_sales_summary` by `month`, `product`, `customer`, then `list_orders`, followed by a structured summary).
- **Approval prompt:** Before loading a skill's `SKILL.md` for the first time (or after `update_company_playbook` bumps the version and changes the `sha256:` digest), supporting clients show an approval dialog displaying the skill name, description, and source server.
- **MCP Inspector check (when a client doesn't support `io.modelcontextprotocol/skills` yet):**
  1. Connect MCP Inspector to `https://learn-mcp-step-10.learn-mcp-ahsen.workers.dev/mcp` (or `http://localhost:8787/mcp`).
  2. Check **Initialize** capabilities for `extensions["io.modelcontextprotocol/skills"]`.
  3. Send custom JSON-RPC requests for `skills/list` (`{}`) and `skills/get` (`{"uri": "skill://company-playbook/SKILL.md"}`), then read `skill://monthly-sales-review/SKILL.md` and `skill://company-playbook/SKILL.md` via **Resources → Read**.

## Client Support Status
- Per the [MCP Extensions Client Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix):
  - **Claude (web) (`claude.ai`) & Claude Code:** `io.modelcontextprotocol/skills` is supported (`skills/list`, `skills/get`, `resources/read`, and digest-based approval).
  - **Claude Desktop:** `io.modelcontextprotocol/skills` is **not supported yet** (tools such as `get_company_playbook`, `update_company_playbook`, `get_company_settings`, and MCP Apps widgets work normally).
  - **ChatGPT & MCP Inspector:** Partial support for `io.modelcontextprotocol/skills` (`mcp-inspector --cli --method skills/list --verify` verifies both skills and digests against the live `/mcp` endpoint).
