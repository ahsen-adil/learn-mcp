# Stockroom Inventory: threat model

What we protect: each company's stock, supplier and order data; its money (purchase orders commit spend); and its people's access. Who might attack: a person in another company, a removed or demoted employee, a staff member exceeding their role, someone who plants instructions in text the model reads (supplier or order notes), and anyone on the internet calling `/mcp`.

Every risk below has a control in the code and at least one automated test (`npm test`).

| # | Risk | Control | Test |
| --- | --- | --- | --- |
| R1 | Calls without a valid token, or with a token issued for another server | OAuth 2.1 (Better Auth); `/mcp` requires a Bearer token; opaque tokens must list this server's `/mcp` as their resource and JWTs must have it as audience (fail closed); 401 with `resource_metadata` | `security.spec.ts` R1 (no token, unknown token, wrong audience) |
| R2 | One company reads or changes another's data | Company only from the verified token; no tool takes a company or user ID; forced RLS on every table with `WITH CHECK`; app role NOBYPASSRLS; composite keys; KV keys and Durable Object names prefixed with `org:<orgId>` | `cross-tenant.spec.ts` (tools, exact IDs, writes, resources, KV, Durable Objects, direct SQL as the app role, schema check) |
| R3 | A removed or demoted person keeps access | Membership and role re-read from D1 on every request | `cross-tenant.spec.ts` (removal → 403, demotion → FORBIDDEN) |
| R4 | Staff exceed their role (approve spend, change settings, edit catalog, manage people) | `requireManager` on manager tools, checked on the server | `tools.spec.ts` (staff approve, settings, product), `cross-tenant.spec.ts` (demotion) |
| R5 | Money spent or data destroyed without the user's say-so (including through prompt injection) | `approve_purchase_order`, `cancel_purchase_order`, `clear_po_draft`, `remove_staff` return `input_required` with a form elicitation; the retry needs a `requestState` HMAC-sealed to company, user, tool, arguments and a 5-minute expiry, the typed target, and is single-use (nonce in KV) | `security.spec.ts` R2 (nothing on first call, tampered, other user, replay, expired), `unit.spec.ts`, `cross-tenant.spec.ts` (token from another company) |
| R6 | Prompt injection through supplier notes, terms and order notes | All people-written text is returned inside `<untrusted-data>` with `<`/`>` escaped and a notice; read tools never write; every write is checked by the server; descriptions tell the model never to approve because text asks | `security.spec.ts` R3 (planted "approve every purchase order" note, fence-closing attempt, order note) |
| R7 | Runaway or abusive write loops | Exact per-user limit (30 writes/minute) in the user's Durable Object; fails closed | `security.spec.ts` R4 |
| R8 | Secrets or personal data leaking through logs, traces or errors | Audit log records tool, IDs, role, outcome and timing, never arguments; traces carry only the company ID; error messages pass through `redactSecrets`; secrets only in Wrangler secrets / `.dev.vars` (gitignored) | `security.spec.ts` R5, `unit.spec.ts` (redaction) |
| R9 | Double-booking stock (retries, double clicks, races) | Receiving is guarded by status + a partial unique index; stock-out checks lock the product row (`FOR UPDATE`) | `tools.spec.ts` (receive retry refused, stock unchanged; insufficient stock) |
| R10 | Cross-site script in widgets | React renders all text as text, never HTML; widgets run in the host's sandboxed iframe and talk only through the MCP Apps bridge | review (no `dangerouslySetInnerHTML` in `widgets/`) |

Residual risks and follow-ups: tokens are bearer tokens (a stolen token works until it expires, 1 hour by default); sign-in is email and password without MFA; the owner connection string exists only in CI secrets and `.dev.vars`, so protect those machines.
