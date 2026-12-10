**Live `/mcp` URL:** https://learn-mcp-step-17.learn-mcp-ahsen.workers.dev/mcp

# Step 17 notes

## What changed from step 16

- Worker renamed to `learn-mcp-step-17`. Its queues (`order-imports-step-17`, `stockroom-events-step-17`, and their dead-letter queues) and Workflow (`sales-report-step-17`) use step-17 names, so step 16's consumers keep their own queues.
- Structured tool-call logs and Workers Logs and traces are enabled. Custom spans wrap tenant database transactions, queue sends and consumers, and Workflow starts (`src/observability.ts`). See [OBSERVABILITY.md](OBSERVABILITY.md).
- Unit tests added: `test/observability.spec.ts` (secret redaction and the tool-call log) and `test/tool-catalog.spec.ts` (the eval set against the registered tools).
- Eval set: `evals/tool-evals.json`, 30 prompts (15 sales-manager, 15 staff). `npm run evals` runs them through the Claude API's MCP connector; it has not been run yet.
- CI workflow: `.github/workflows/step-17-ci.yml` at the repository root (GitHub reads workflows only from there). It runs typecheck and tests on push.

## Test results

- `npm run typecheck`: passes.
- Each test file run on its own: all pass. The per-file counts are in the test log for this step.
- `npm test` as one run: exits with code 1 after all tests pass (see Known limitations).

## Known limitations

- **Teardown crash in `test/index.spec.ts` (environment issue).** All 24 tests pass, then the process exits with `Error: read ECONNRESET` (an unhandled socket error). Step 16's `index.spec.ts` shows the same crash, so it is not caused by Step 17's changes. It is recorded here and not investigated further. Run files one at a time if you need a clean exit code.
- **Shared Neon branch (decided).** The `learn-mcp` project is at Neon's 10-branch limit, and no branch can be removed: the branches form one chain (`production → step-05 → … → step-12 → step-16`), Neon will not delete a branch that has children, and `step-16` is the live Step 16 database. So Step 17 deliberately reads and writes the **step-16 branch**. This is safe because Step 17 adds no migrations, but the two steps share data and test writes.
- **Shared resources with Step 16.** Step 17 uses the same Hyperdrive config, D1 auth database (`learn-mcp-auth`) and KV namespace as Step 16. Only its queues, Workflow and Worker name are its own.
- **Evals not run.** The automated run needs an Anthropic API key and a test user's bearer token. No results exist yet.
- **Manual client checks not done.** claude.ai, Claude Desktop and ChatGPT have not been tested for Step 17.
- **CI not run.** It needs the `CLOUDFLARE_API_TOKEN` and `STEP17_DEV_VARS` repository secrets.
- **Tracing sampling at 100%.** Fine for this course; lower `head_sampling_rate` in `wrangler.jsonc` before real traffic.

## Next steps

1. Run `npm run evals` and record the results in `evals/results/`.
2. Test in claude.ai, Claude Desktop and ChatGPT using the sheet in [evals/results/manual-pass.md](evals/results/manual-pass.md), and save `claude.png` and `chatgpt.png`.
3. Commit in GitHub Desktop and tag `step-17-done`.
