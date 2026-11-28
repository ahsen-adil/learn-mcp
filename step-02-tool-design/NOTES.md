# Step 02: Designing Good Tools

**Live MCP URL:** `https://learn-mcp-step-02.learn-mcp-ahsen.workers.dev/mcp`

## Overview

Refactored the step 1 minimal server into a complete, well-designed **Stockroom Account Notes** MCP toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) hosted on Cloudflare Workers using the Streamable HTTP transport at `/mcp` and backed by Cloudflare Workers KV.

- **Client:** Stockroom (Sales Assistant Account Notes)
- **Framework:** Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`)
- **Storage:** Cloudflare Workers KV namespace (`NOTES`)

---

## Tools Exposed

| Tool Name | Purpose | Annotations | Input Schema Highlights | Output |
| :--- | :--- | :--- | :--- | :--- |
| `list_notes` | Browse account notes with category filter and limit | `readOnlyHint: true` | `category?: enum`, `limit?: number (1-50)` | Summaries array + `structuredContent` |
| `get_note` | Retrieve full note body and metadata by ID | `readOnlyHint: true` | `id: string` (regex: `^note_[a-zA-Z0-9_-]+$`) | Full Note object + `structuredContent` |
| `create_note` | Create a new sales or account note | `readOnlyHint: false`<br>`destructiveHint: false` | `title` (1-100 chars), `content` (1-5000 chars), `category?: enum` | Created Note + `structuredContent` |
| `delete_note` | Permanently remove a note by ID | `readOnlyHint: false`<br>`destructiveHint: true` | `id: string` (regex: `^note_[a-zA-Z0-9_-]+$`) | `{ deleted: true, id }` + `structuredContent` |

---

## Good vs. Bad Tool Design Comparison

A deliberately flawed anti-pattern tool was implemented in [src/bad-tool.ts](./src/bad-tool.ts) (`handle_data`) to contrast with the production-ready `create_note` in [src/tools.ts](./src/tools.ts).

See [TOOL_COMPARISON.md](./TOOL_COMPARISON.md) for the full breakdown. Key findings:
1. **Descriptions are Prompts:** Models evaluate tool descriptions to determine relevance. Missing or vague descriptions result in tool under-utilization or wrong tool selection.
2. **Schemas are Guardrails:** Tight Zod schemas prevent malformed arguments before execution.
3. **Annotations Inform Hosts:** Host clients (Claude Desktop, claude.ai, ChatGPT) rely on `readOnlyHint` and `destructiveHint` to present appropriate user confirmation dialogs.
4. **Actionable Errors:** When an entity is missing (e.g. note not found in `get_note` or `delete_note`), returning `{ isError: true, content: [...] }` with explicit instructions to call `list_notes` allows the LLM to recover gracefully without crashing.

---

## Architecture & Statelessness

- **Stateless Handler:** Created once at module scope with `createMcpHandler`.
- **Per-Request Context:** `AsyncLocalStorage` provides access to request environment (`env.NOTES`) inside the per-request factory without storing state in module-level variables.
- **Shared Storage:** All persistent state resides in Cloudflare Workers KV (`NOTES`). No state is stored in memory between requests.

---

## How to Test

```bash
# 1. Typecheck
npm run typecheck

# 2. Run unit tests
npm test
```
