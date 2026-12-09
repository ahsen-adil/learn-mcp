# Stockroom Sales Server: threat model and hardening (Step 16)

This document is the security review of the step 16 server (`learn-mcp-step-16`). It lists what the server protects, who might attack it, where they can get in, and the top risks ranked. For each risk it gives the fix and the test that proves it. Run the tests with `npm test` (one file at a time, see the note at the end).

## 1. Assets

| # | Asset | Why it matters |
| --- | --- | --- |
| A1 | Business data in Neon: orders, customers, products, prices, sales reports, policy documents | A client's commercial data. Shared tier uses row-level security; enterprise uses a dedicated database. |
| A2 | Company membership and roles (D1) | Decides who may remove members, cancel reports, publish, or read data. |
| A3 | Bearer tokens (OAuth access tokens, JWTs, session tokens) | Whoever holds a token acts as that user in that company. |
| A4 | Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, Hyperdrive connection strings | Forging tokens or confirmations, or reaching the database directly. |
| A5 | Destructive actions: removing members, clearing drafts, cancelling reports, publishing reports | Hard or impossible to undo, and some cost time or money. |
| A6 | The audit trail: who called which tool, when, and with what outcome | Needed to answer a client's questionnaire and investigate incidents. |

## 2. Attackers

| # | Attacker | Capability |
| --- | --- | --- |
| T1 | A malicious or compromised data author (a customer note, a policy document, a CSV row) | Can put arbitrary text into the database. The model reads that text. |
| T2 | A model steered by T1 (prompt injection) | Can call any tool the user's token allows, with any arguments it likes. |
| T3 | A user of another company | Holds a valid token for their own company. Tries to reach or change this company's data. |
| T4 | A user whose membership was removed or demoted | Holds a token that has not yet expired. |
| T5 | An app that was given a token for a different server | Replays a token that was issued for another audience. |
| T6 | Anyone on the internet | Can send requests to `/mcp` and try guessed IDs, forged tokens and floods of calls. |
| T7 | Someone who reads logs, git history or error messages | Looks for secrets and personal data. |

## 3. Entry points

- `/mcp` (Streamable HTTP): every tool, resource, prompt and skill, and the Tasks and Events methods.
- Tool arguments, including free text such as product terms, policy documents, customer names, CSV imports and report notes.
- Queue messages (`order-imports-step-16`, `stockroom-events-step-16` and their dead-letter queues), Workflow events and webhook deliveries. These run outside any request, so they carry a tenant envelope that is re-checked.
- The OAuth and Better Auth endpoints under `/api/auth`, and the `/login`, `/consent` and `/select-company` pages.
- Widgets (MCP Apps) that show data returned by tools.

## 4. Top risks, ranked

| Rank | Risk | Attacker | Status in step 16 |
| --- | --- | --- | --- |
| R1 | A destructive tool runs on the model's word alone, after an injected instruction | T1, T2 | **Fixed**: removing a member, clearing a draft and cancelling a report need a confirmation the user types (R4). |
| R2 | A token issued for another server is accepted here | T5 | **Fixed**: opaque tokens must name this server's `/mcp` as their resource, and a token with no resource is refused (fail closed). |
| R3 | Cross-company access through guessed IDs, forged company names or replayed confirmations | T3 | Mitigated and tested: the company comes only from the verified token; tool inputs have no company argument; confirmations are bound to the company and user. |
| R4 | A confirmation is forged, changed, reused or sent to another user | T2, T3 | **Fixed**: sealed HMAC tokens bound to company, user, tool and arguments, expiring after 5 minutes, usable once. |
| R5 | Text in data (policy documents, notes, imports) is treated as an instruction | T1, T2 | **Mitigated**: data is fenced as `<untrusted-data>` with `<` and `>` escaped, and the model is told it is data. Reads never write. |
| R6 | A removed or demoted user's background job keeps writing | T4 | Already in place from step 12 and re-tested here (`tests/tenancy/bulk-import.spec.ts`): each batch re-checks membership and role. |
| R7 | Secrets reach logs, errors or tool results | T7 | **Mitigated**: the audit log never records arguments; database errors and connection strings are redacted; the confirmation key is separate from the auth key. |
| R8 | No record of who did what | T7 (and the client's auditors) | **Fixed**: every tool call writes one audit line (`tool.call`). |
| R9 | Abuse and cost (floods of writes) | T6 | Existing: a per-user write limit of 20 calls per minute, enforced by the user's Durable Object (`tests/tenancy/draft-orders.spec.ts`). |
| R10 | Oversized or malformed input | T6, T1 | Existing: zod schemas with length limits and enums on every tool. Tested in `test/index.spec.ts` and the tool specs. |
| R11 | Session tokens from the browser sign-in are accepted as bearer tokens for `/mcp` | T5 | **Accepted risk, documented**: a session token is only issued by this same server after a sign-in, so it cannot come from another server. Revisit if a second sign-in front end is added. |

## 5. Fixes and the tests that prove them

### R1 and R4: confirmations for destructive tools

- **Where:** `src/security/confirm.ts`, used by `remove_member` (`src/company-tools.ts`), `cancel_sales_report` (`src/report-tools.ts`) and `clear_draft` (`src/draft-tools.ts`). `submit_draft` is not gated: it creates an order, which an admin can review, and it is not destructive.
- **How it works:** the first call changes nothing. It returns `resultType: "input_required"`, a form-mode elicitation (`elicitation/create`) that says exactly what will happen and asks the user to type the target (an email, a report ID, or `CLEAR`), and a `requestState`. The retry sends the token back in `confirmation_token`, with the typed text in `confirm_text`.
- **Sealing:** the token is `base64url(payload).base64url(HMAC-SHA256)`. The payload holds the company, user, tool name, a SHA-256 digest of the sorted arguments, an expiry (5 minutes) and a random nonce. The key is the Wrangler secret `CONFIRMATION_SECRET`, kept apart from `BETTER_AUTH_SECRET`. If the secret is missing or shorter than 32 characters, every confirmation is refused.
- **Single use:** the nonce is recorded in KV (`org:<orgId>:confirm-used:<nonce>`) for 15 minutes, so a token that already ran is refused.
- **Order of checks:** `remove_member` looks the member up in the caller's company and checks the admin role first. A bad email gets `MEMBER_NOT_FOUND` before any confirmation is asked for.
- **Tests:** `test/security.spec.ts`:
  - "remove_member first only asks: nothing is removed until the user confirms"
  - "refuses a confirmation sent back by another company's admin" (`CONFIRMATION_REJECTED`)
  - "refuses a confirmation replayed by another user in the same company"
  - "refuses a wrong typed confirmation, and then accepts the right one once" (`CONFIRMATION_MISMATCH`, then `CONFIRMATION_REUSED`)
  - "refuses a tampered confirmation token"
  - Unit tests: expired tokens, changed company, user, tool or arguments, forged signatures, malformed tokens, and short secrets.
  - The existing suites (`test/company-tools.spec.ts`, `tests/tenancy/cross-tenant.spec.ts`, `tests/tenancy/draft-orders.spec.ts`, `tests/tenancy/report-tasks.spec.ts`) now confirm through the same two calls.
- **Limit, stated plainly:** the two-call path works with any client, but the model holds the token, so a model steered by injected text could send the second call itself. The typed text is what makes the human part real, and the form elicitation is how an MRTR-capable client shows it to the person. The server cannot tell a person typed the text from a model typing it. Sensitive actions should therefore also be limited by role (admin only, as `remove_member` is) and by the per-user write limit.

### R2: tokens must be for this server

- **Where:** `src/auth.ts`, `authenticateMcpRequest`.
- **Fix:** JWTs are verified with `audience: <BETTER_AUTH_URL>/mcp`. Opaque OAuth tokens must list `<BETTER_AUTH_URL>/mcp` in their `resources`. Before this step a token with no resource was accepted anywhere; now it is refused (fail closed).
- **Tests:** `test/security.spec.ts`: "accepts a token issued for this server", "refuses a token issued for another server's audience with 401", "refuses a token that records no audience at all". Existing token fixtures in the other suites now record this server's resource.
- **Token passthrough:** the server never sends a user's token to another service. The only code that reads the `Authorization` header is `authenticateMcpRequest`. Outbound calls (Workflows, queues, webhooks) use the Worker's own secrets and the tenant envelope. This was checked by reading the code (`grep -rn Authorization src`), not by a test.

### R3: cross-company access

- **Where:** the company comes only from the verified token (`src/auth.ts`, `src/tenant.ts`). No tool takes an `org_id` or `user_id` argument. Membership and role are read from D1 on every request, so a removal or demotion takes effect on the next call.
- **Tests:** `tests/tenancy/cross-tenant.spec.ts` (guessed IDs, injected company arguments, forged tokens, and a removed member refused on the next call) and `test/tenant.spec.ts` (`never accepts org_id or user_id on any tool and ignores injected company arguments`).
- **Shared caches:** per-company KV keys and Durable Object names are built by `tenantKey` and `tenantObjectName`. Confirmation nonces use the same helper. No test checks cache entries directly. The key-naming rule is a design rule, and the tenant tests cover its effects through tool results only.

### R5: untrusted data

- **Where:** `src/security/untrusted.ts`, used by `search_sales_policy` (`src/policy-tools.ts`). Each passage is wrapped as `<untrusted-data source="policy-document">…</untrusted-data>` with `<` and `>` escaped, and the result carries the notice that text in the fence is data.
- **Tests:** `test/security.spec.ts`: "cannot be closed early by text inside the fence", "never lets the source name break out of the attribute". The policy suite (`test/policy-search.spec.ts`) still passes.
- **Order notes:** the step 15 schema has no free-text note on an order. The injection case that matters here is a policy passage or a playbook note that tells the model to call `remove_member`. Reads never write, and the destructive tools need a typed confirmation (R1), so the injected instruction cannot complete a write by itself.
- **Widgets:** the widgets are React, which escapes text by default. No `dangerouslySetInnerHTML` or `innerHTML` is used in `widgets/`.

### R6: authority at run time for background work

- **Where:** `src/imports.ts` (queue consumer) and `src/sales-report-workflow.ts` (Workflow steps). Each batch or step re-reads the acting user's membership and role before it writes. Work with no person behind it uses the tenant envelope and the service identity.
- **Tests:** `tests/tenancy/bulk-import.spec.ts`: "authority at run time: removing the user mid-import refuses the remaining batches" and "authority at run time: demoting the user to member refuses the remaining batches". `tests/tenancy/report-tasks.spec.ts` covers the cancel path.

### R7: secrets

- **Where:** `src/security/audit.ts` (`redactSecrets`), the redaction in the database error helpers (`sanitizeDbError`, `sanitize`), and the rule that tool results never contain secrets.
- **Tests:** `test/security.spec.ts`: "removes passwords from connection strings and masks bearer tokens", "never returns the confirmation secret or the auth secret in a tool result".
- **Secret handling:** secrets live in `.dev.vars` (local, git-ignored) and as Wrangler secrets (deployed). `.dev.vars.example` shows the names with no values.

**Rotation.** Rotate each secret with a new value in `.dev.vars` and `wrangler secret put <NAME>`, then redeploy.

| Secret | Rotate when | Effect of rotating |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Suspected leak, or yearly | Sessions and the cookies they sign stop working. Users sign in again. |
| `CONFIRMATION_SECRET` | Suspected leak, or yearly | Pending confirmations (5-minute lifetime) stop working. Users ask again. |
| Hyperdrive connection string (the Hyperdrive config, not a Worker secret) | Suspected leak | Rotate the database password in Neon, then update the Hyperdrive config with `wrangler hyperdrive update`. |
| `DATABASE_URL`, `DATABASE_URL_ENTERPRISE` (local and migration use only) | Suspected leak | Rotate the role password in Neon and update the local `.dev.vars`. |

### R8: audit log

- **Where:** `src/security/audit.ts`. `auditToolCalls` wraps `server.registerTool` once per request, so every tool is covered without editing each handler.
- **What one line holds:** `{"event":"tool.call","tool","orgId","userId","role","requestId","status","errorCode","ms"}`. `status` is `ok`, `error` (a tool result with `isError`) or `exception`. `errorCode` is the tool's error code, such as `MEMBER_NOT_FOUND`.
- **What it never holds:** arguments, result content, tokens, secrets, email addresses, or CSV rows.
- **Where it goes:** the Worker's logs (Workers Logs, `wrangler tail`). Logs are not a durable business record. A table in Neon with row-level security, written in the same transaction as the change, is the next step if a client needs a tamper-evident trail.
- **Test:** `test/security.spec.ts`: "writes audit lines that name the tool and outcome, never the arguments" (it checks that a canary email never appears in the logs).

### R9 and R10: limits and input checks

- Per-user write limit (20 calls per minute) on every write tool, including the new confirmation calls: `src/rate-limit.ts`, tested in `tests/tenancy/draft-orders.spec.ts`.
- Every tool's inputs are zod schemas with length limits and enums. The new confirmation fields are capped at 2,048 characters for the token and 254 for the typed text.

## 6. Manual checks

Run these after `npm run deploy`:

1. In claude.ai or Claude Desktop, ask Claude to remove a member. Claude should show the confirmation text first and do nothing until you type the email.
2. In ChatGPT (custom MCP server), repeat step 1 and confirm the same.
3. Use a token from the step 15 server against the step 16 `/mcp` URL. It should be refused with 401, because its resource names the step 15 URL.

Screenshots: `claude.png` shows the connector working in claude.ai (company overview). `chatgpt.png` shows ChatGPT declining to reveal secrets. Neither one shows the remove-member confirmation or the step 15 token refusal. Those results are still to be recorded.

## 7. What this step does not cover

- A Neon branch per step is the bootcamp rule. This deployment uses the branch `step-16`, created from `step-12` because the project has no `step-13`, `step-14` or `step-15` branch. Its Hyperdrive config is `learn-mcp-step-16-hyperdrive`. The enterprise binding still uses the step 11 config (see `NOTES.md`).
- A separate signing key. Step 16 uses step 15's `BETTER_AUTH_SECRET` so the existing signing keys in the shared D1 database still decrypt. Both steps can therefore sign tokens that the other step accepts as signed. The audience check (risk R2 in section 4, fixed in section 5) is what stops a step 15 token from working here, so it must stay on. Give step 16 its own keys before using it beyond the bootcamp.
- Durable audit storage in Neon (see R8).
- Full MRTR round trips with a 2026-07-28 client. The confirmation result has the `input_required` shape and an elicitation form, and the two-call path is tested. The round trip through the SDK's `inputRequired` builder has not been exercised with a live client.
- A per-user rate limit on read tools. Only write tools are limited.

## 8. Running the tests

Run each file separately, because the Node test host can crash on a network reset when one run covers many files (a known issue noted in step 15):

```powershell
npx vitest run test/security.spec.ts
npx vitest run test/company-tools.spec.ts
```

Repeat for each file in `test/` and `tests/tenancy/`.
