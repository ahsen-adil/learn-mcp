# Running the live evals (Step 19)

`npm run evals; npm run evals:dashboard` sends each prompt in `evals/tool-evals.json` (30 prompts; `npm run evals:dashboard` uses `evals/dashboard-evals.json`, 20 prompts) to Claude through the Claude API's MCP connector, with this step's deployed server attached, and checks which tool the model calls first. Results are written to `evals/results/` automatically. **Each run spends real API credit**, so run the free preflight first.

## 1. Use a test account on staging

Sign up at `https://learn-mcp-step-19-staging.learn-mcp-ahsen.workers.dev` with a **test** account (not your real email or password), create a test company, and load the sample data the step's NOTES.md describes. Never point the evals at a real customer's company.

## 2. Get a token for that test user

The server accepts a Better Auth session token. In PowerShell, from this step's folder (type the test password yourself, and never commit it or paste it anywhere):

```powershell
$cred = Get-Credential -Message "Test account for evals"
$body = @{ email = $cred.UserName; password = $cred.GetNetworkCredential().Password } | ConvertTo-Json
$r = Invoke-RestMethod -Method Post -Uri "https://learn-mcp-step-19-staging.learn-mcp-ahsen.workers.dev/api/auth/sign-in/email" -ContentType "application/json" -Body $body
$env:MCP_TOKEN = $r.token
```

The token belongs to the test user's company. If the test user belongs to more than one company, use a user with only one.

## 3. Set the other two values (this PowerShell window only)

```powershell
$env:MCP_URL = "https://learn-mcp-step-19-staging.learn-mcp-ahsen.workers.dev/mcp"
$env:ANTHROPIC_API_KEY = Read-Host "Claude API key"
```

Get the key from the Claude Console (console.anthropic.com → API keys). The scripts default to `claude-sonnet-5-5`; set `$env:EVAL_MODEL` to try another model.

## 4. Free preflight, then the paid run

```powershell
npm run evals:preflight   # checks the token, the server and every expected tool; no API cost
npm run evals; npm run evals:dashboard
```

## 5. Record the result

- The run writes a Markdown results file per run and `evals/results/latest.json`. Commit them: they are your evidence.
- Copy the pass rate (for example "27 of 30") into NOTES.md.
- A miss is a signal to improve a tool's description, not to edit the eval set to match.
- Close the PowerShell window afterwards so the key and token are gone. Never put them in a committed file.
