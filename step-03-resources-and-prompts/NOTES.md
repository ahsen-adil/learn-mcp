# Step 03: Resources and Prompts: The Other Two MCP Primitives

**Live MCP URL:** `https://learn-mcp-step-03.learn-mcp-ahsen.workers.dev/mcp`

## Overview

In Step 03, the Stockroom Account Notes server was expanded beyond tools to support all three Model Context Protocol (MCP) server-side primitives:
1. **Tools (`tools/call`):** Autonomous function execution for the model (`list_notes`, `get_note`, `create_note`, `delete_note`).
2. **Resources (`resources/read`, `resources/list`):** Read-only data identified by URI templates (`note://{id}`) that host applications and users can browse and attach to conversations.
3. **Prompts (`prompts/get`, `prompts/list`):** Parameterized workflow templates (`summarize_notes`) surfaced in client interfaces as slash commands.

---

## The Three MCP Primitives & Their Control Models

| Primitive | Who Controls It | Primary Transport / Methods | Lifecycle & Execution Semantics |
| :--- | :--- | :--- | :--- |
| **Tools** | **The Model** | `tools/list`<br>`tools/call` | The model autonomously determines during reasoning whether to call a tool, selecting parameters based on tool descriptions and schemas. Has side-effects and returns execution results or errors. |
| **Resources** | **The Host App / User** | `resources/list`<br>`resources/templates/list`<br>`resources/read` | Static or dynamic data with fixed URIs (`note://{id}`). Read-only; never executed. The user or client UI attaches them directly to conversation context to supply grounding data without model tool-calling roundtrips. |
| **Prompts** | **The User** | `prompts/list`<br>`prompts/get` | Parameterized message templates surfaced to humans via slash menus or command palettes. The user picks the prompt and fills arguments (string-only), producing starting messages for a chat thread. |

---

## How Stockroom Uses Each Primitive

- **Resources (`note://{id}`):**
  - **Why:** When a sales representative opens a customer account, they can attach the customer's previous meeting note (`note://note_123`) directly into chat as reference material.
  - **Implementation:** Defined dynamic template `note://{id}` with `@modelcontextprotocol/server`'s `ResourceTemplate`. Provides `list` callback for discovery and `complete` callback for ID autocompletion in host pickers.
- **Prompts (`summarize_notes`):**
  - **Why:** A sales manager wants a one-click executive digest of recent notes without retyping prompt instructions.
  - **Implementation:** Registered `summarize_notes` with an optional `tag` argument. Generates user messages guiding the model to discover notes across categories and synthesize action items and deadlines.
- **Tools (`create_note`, `get_note`, `list_notes`, `delete_note`):**
  - **Why:** The AI worker still needs autonomous CRUD capabilities to search notes, create follow-ups, and delete obsolete entries during conversation turns.

---

## Resource List-Changed Notifications & Limitations

### Implementation
- Declared server capabilities: `capabilities: { resources: { listChanged: true } }`.
- In `create_note` and `delete_note`, called `await server.sendResourceListChanged()` upon successful KV persistence using the same `McpServer` instance.

### Serverless & Stateless Notification Limitations
- In a serverless runtime (Cloudflare Workers), worker isolates are stateless and spun up on-demand.
- The `notifications/resources/list_changed` JSON-RPC message can only be delivered to clients maintaining an active, open Streamable HTTP / Server-Sent Events (SSE) listener connection to that specific Worker instance.
- If a client makes isolated, single-turn HTTP POST requests, or connects to a different edge location, notifications emitted on one isolate do not automatically broadcast across independent isolates without a distributed coordination layer.
- **Why this is fine for Step 03:** For learning MCP primitives and local/single-client testing, the client connects directly to the server's event stream. In later steps, distributed state and coordination are handled by Cloudflare Durable Objects (Step 11), Queues (Step 12), and Workflows (Step 13).

---

## Why Prompts Differ from Skills over MCP (Step 10)

While prompts remain in the official MCP specification, modern production deployments increasingly favor **Skills served over MCP**:

1. **Agency & Discovery:**
   - **Prompts** require the human user to remember slash commands, manually open menus, and select the prompt upfront.
   - **Skills** are model-driven: they travel with the MCP server as `skill://` resources. The model autonomously discovers and evaluates skills based on intent, loading procedure guidelines progressively when relevant.
2. **Client Support:**
   - Client support for MCP prompts is inconsistent across hosts (some UIs do not render prompt menus).
   - Skills over MCP use standard tool calling and resource reading (`resources/read`), which are supported universally by all major MCP clients.
3. **Execution Context:**
   - Prompts only build the initial conversation turn.
   - Skills provide multi-step instructions, constraints, and verification criteria that guide the model through complex workflows across multiple execution turns.

---

## Architectural Review: Primitive Assignments & Migration Recommendations

### Comprehensive Feature-by-Feature Review

| Feature / Endpoint | Current Primitive | Controller | Justification | Should It Move? |
| :--- | :--- | :--- | :--- | :--- |
| `create_note` | **Tool** | Model | Has persistent side-effects in Workers KV. Validates arguments against strict Zod bounds (`title` 1-100 chars, `content` 1-5000 chars, `category` enum). Returns generated note ID and structured JSON. | **No.** Mutation must remain a tool; resources and prompts cannot perform side-effects. |
| `delete_note` | **Tool** | Model | Permanent, irreversible destruction of KV state. Employs `destructiveHint: true` to trigger host confirmation dialogs. | **No.** Destructive actions must strictly remain tools with explicit safety annotations. |
| `list_notes` | **Tool** | Model | Parameter-driven querying (`category`, pagination `limit: 1-50`). Allows the model to filter dynamically during reasoning. | **No.** While `resources/list` provides host pickers with all keys, models require parameter-driven filtering and count limits to prevent context exhaustion. |
| `get_note` | **Tool** | Model | Point lookup by note ID returning formatted text and `structuredContent` for downstream chaining. | **Keep alongside resource.** Dual-exposure: `get_note` is for the model when it discovers an ID at runtime; `note://{id}` is for the user/host to attach upfront. |
| `note://{id}` | **Resource** | Host / User | Stable, addressable URI providing passive read-only context. Enables users to drag/attach specific customer notes into chat without tool-call execution rounds. | **No.** Perfectly fits the resource pattern (URI-addressable, passive data, read-only). |
| `summarize_notes` | **Prompt** | User | Slash-command template parameterized by `tag`. Injects predefined instructions into chat. | **Candidate to move to a Skill (Step 10).** Prompts require human manual invocation and have inconsistent client UI support. Reusable procedures work better as model-discovered skills. |

---

### Detailed Findings & Proposed Evolution

#### 1. The Duality of `get_note` (Tool) vs. `note://{id}` (Resource)
Our server exposes the same underlying note record through both a tool (`get_note`) and a resource (`note://{id}`). This is intentional and represents an MCP best practice:
- **`get_note` (Tool):** Necessary when the AI assistant acts autonomously. For example, the user asks *"Check what Karachi Foods wanted on Friday"*. The model calls `list_notes`, discovers `note_m8x9y0_abc123`, and calls `get_note` during its tool execution cycle.
- **`note://{id}` (Resource):** Necessary when the human sales rep already knows the context. Before typing, the rep selects `note://note_m8x9y0_abc123` from the paperclip/attachment menu. The note text is pre-loaded into the prompt, eliminating two tool-call roundtrips.

#### 2. Why `summarize_notes` Should Move to a Skill (`skill://notes-summary`) in Step 10
In production, `summarize_notes` as a prompt has two major drawbacks:
1. **User Discovery Barrier:** A human must manually discover and type `/summarize_notes`. If the user simply says *"Give me an overview of our sales notes"*, the prompt is never triggered.
2. **Lack of Multi-Step Guidance:** MCP prompts only supply an initial prompt string. They cannot enforce verification rules or progressive workflows.
In Step 10, this should be migrated to a **Skill served over MCP**. The model can autonomously inspect available skills, match user queries like *"summarize notes"* or *"give me an account briefing"*, and load the standardized guidelines into context dynamically.

#### 3. Potential Resource Enhancement: Categorized Resource Templates
Currently, the server exposes `note://{id}` for individual notes and `resources/list` for the entire catalog.
- For large deployments with hundreds of notes, `resources/list` can overwhelm client pickers.
- **Future refinement:** Expose categorized resource collections (e.g. `notes://category/{category}` or `notes://recent`) so host applications can offer organized sub-menus.

---

## Tool, Resource, or Prompt Decision Table

| Feature / Capability | Primitive | Rationale |
| :--- | :--- | :--- |
| Create a new note | **Tool** (`create_note`) | State modification with side-effects requiring input validation. |
| Delete an existing note | **Tool** (`delete_note`) | Irreversible destructive action requiring user confirmation (`destructiveHint`). |
| Query notes by category with limit | **Tool** (`list_notes`) | Dynamic querying with filtering parameters controlled by model reasoning. |
| Attach specific note to chat | **Resource** (`note://{id}`) | Read-only reference context selected by human or host application. |
| Auto-summarize notes digest | **Prompt** (`summarize_notes`) | Canned 1-click repetitive workflow initiated by human user. |
| Reusable multi-step distributor review | **Skill** (Step 10) | Multi-step autonomous business logic best suited for model-driven progressive disclosure. |

---

## Verification & Testing

```bash
# Typecheck
npm run typecheck

# Unit tests
npm test
```
All test suites pass, verifying tool calls, resource listing, resource reading, and prompt generation.
