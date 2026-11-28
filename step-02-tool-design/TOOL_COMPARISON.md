# Tool Design Comparison: Good vs. Bad Design

This document compares the well-designed `create_note` tool from [src/tools.ts](./src/tools.ts) with the deliberately flawed `handle_data` anti-pattern from [src/bad-tool.ts](./src/bad-tool.ts).

---

## Side-by-Side Comparison

| Design Dimension | Good Design (`create_note`) | Bad Design (`handle_data`) | Why Good Gets Called Correctly |
| :--- | :--- | :--- | :--- |
| **Tool Name** | `create_note`<br>*(Specific verb_noun)* | `handle_data`<br>*(Vague, generic)* | Models match user intent to specific verbs and domain entities. "Take a note about Ali" maps directly to `create_note`. `handle_data` could mean save, fetch, parse, or delete, causing hesitation or hallucinated alternatives. |
| **Tool Description** | `"Create a new account note. Requires a concise title and body content. Generates and returns a unique note ID for future reference."` | `""`<br>*(Empty or absent)* | The description is a prompt instructing the model *when* and *how* to use the tool. Without a description, the model must guess the tool's purpose from its name and parameter names alone. |
| **Input Schema** | Strict Zod schema with `.trim()`, `.min()`, `.max()`, and `.describe()` on each field (`title`, `content`, `category`). | `{ input?: string, options?: record }`<br>*(Loose, unconstrained)* | Strict schemas act as guardrails. The model knows exactly which keys to generate (`title`, `content`), character limits (100 for title, 5000 for content), and accepted categories (`customer`, `sales`, etc.). With `handle_data`, the model frequently guesses wrong parameter names (`{ text: "..." }`, `{ note: "..." }`). |
| **Safety Annotations** | `readOnlyHint: false`<br>`destructiveHint: false`<br>`idempotentHint: false` | None | Hosts (Claude Desktop, claude.ai, ChatGPT) inspect annotations to determine whether to prompt the user for confirmation. Without annotations, hosts must assume the worst or make arbitrary permission decisions. |
| **Output Format** | Structured output via `outputSchema` + `structuredContent`, paired with a concise text summary. | Unstructured text dump (`"Processed successfully..."`) | The host and model can reliably extract `note.id`, `category`, and timestamps from `structuredContent` to chain into subsequent tool calls or render in generative UI widgets. |
| **Error Handling** | Returns `{ isError: true, content: [...] }` with actionable recovery instructions (e.g. call `list_notes`, shorten text). | `throw new Error(...)`<br>*(Unhandled runtime crash)* | Throwing unhandled exceptions results in JSON-RPC protocol errors, broken transport streams, or opaque HTTP 500s. Recoverable errors let the model inspect the failure message and self-correct on its next turn. |

---

## Detailed Breakdown of Why Good Design Wins

### 1. Descriptions are Prompts
In the Model Context Protocol, tool definitions are serialized and injected into the model's system prompt context. 
- When an agent sees `create_note` with a description stating *"Create a new account note. Requires a concise title and body content..."*, it recognizes a 100% semantic alignment with user prompts like *"Note down that Karachi Foods wants a discount on Friday"*.
- When an agent sees `handle_data` with no description, its embedding has negligible similarity to notes or sales account management. The model will either abstain from calling any tool or ask the user for clarification.

### 2. Schemas are Guardrails
Models generate JSON arguments token by token. 
- In `create_note`, the JSON Schema tells the model:
  - `title` is required (string, 1-100 characters).
  - `content` is required (string, 1-5000 characters).
  - `category` is an enum of `["customer", "sales", "meeting", "general"]`.
  This constraints the decoding space to valid parameters only.
- In `handle_data`, `input` and `options` are optional and undefined. The model might pass `{ "body": "note text" }`, which fails silently or gets ignored because the parameter name does not match `input`.

### 3. Recoverability vs. Crashing
When a model makes an imperfect call:
- Under good design, schema errors return the offending field and valid ranges, allowing the model to retry in the same turn.
- Under bad design, unhandled exceptions break the MCP execution loop, returning a generic failure that prevents the model from understanding what went wrong.
