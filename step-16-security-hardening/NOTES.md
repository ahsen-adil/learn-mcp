# Step 16 notes

**Live `/mcp` URL:** https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp

## What changed from step 15

- Worker renamed to `learn-mcp-step-16`. Its queues, Workflow and events use `-step-16` names, so they do not take over step 15's consumers.
- Destructive tools (`remove_member`, `cancel_sales_report`, `clear_draft`) ask for a typed confirmation. Secret: `CONFIRMATION_SECRET`.
- Tokens must name this server's `/mcp` as their resource (fail closed).
- Every tool call writes an audit line (no arguments).
- Policy passages are wrapped as untrusted data.
- See [SECURITY.md](SECURITY.md) for the threat model and the test behind each fix.

## Database

- Neon branch `step-16` (`br-dry-dawn-beuio9bu`) was created from `step-12`, the branch the step 15 Worker reads. The project has no `step-13`, `step-14` or `step-15` branch. Migrations 0000 to 0013 are already applied.
- Hyperdrive config `learn-mcp-step-16-hyperdrive` (`193b4235207c480e97e3e2a31fbc2247`) connects to `step-16` as the `stockroom_app` connector role, with caching disabled. The enterprise binding still uses the step 11 config (`efff14e8…`).
- To make room on the account, I deleted the Neon branch `dev` and the Hyperdrive config `learn-mcp-step-07-hyperdrive`.

## Manual checks

- claude.ai, Claude Desktop and ChatGPT checks are listed in SECURITY.md, section 6.

## Screenshots

- `claude.png`: the connector working in claude.ai (company overview, roles and settings).
- `chatgpt.png`: ChatGPT declining to reveal server secrets.
- **Still to take** (the checklist asks for them): a refused request (a step 15 token against step 16, or another user's data) and the injection test passing. See SECURITY.md section 6.

## How to run it

```bash
cd step-16-security-hardening
npm install
cp .dev.vars.example .dev.vars   # includes CONFIRMATION_SECRET
npm run build:widgets && npm run build:skills
npm run dev
npx vitest run test/security.spec.ts   # one file at a time (see SECURITY.md section 8)
npm run deploy
```
