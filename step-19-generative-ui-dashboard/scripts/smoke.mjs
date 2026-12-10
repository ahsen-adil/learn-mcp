// Step 18: a post-deploy smoke test. It needs no sign-in, so CI runs it after every deploy.
//
//   node scripts/smoke.mjs https://learn-mcp-step-19-staging.<you>.workers.dev
//
// Checks that the Worker is up, that /mcp refuses an unauthenticated call with a 401 that
// points clients to the sign-in metadata, that the OAuth metadata names THIS environment's
// URL (a staging server must never advertise production's, or the reverse), and that the
// Neon database answers. Exits non-zero on the first failure.
const base = (process.argv[2] || "").replace(/\/$/, "");
if (!base.startsWith("https://") && !base.startsWith("http://")) {
  console.error("Usage: node scripts/smoke.mjs <base URL>");
  process.exit(1);
}

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`pass  ${name}`);
  } catch (err) {
    failures++;
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : err}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

await check("unauthenticated /mcp returns 401 with resource metadata", async () => {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert(res.status === 401, `expected 401, got ${res.status}`);
  const www = res.headers.get("www-authenticate") || "";
  assert(/resource_metadata=/i.test(www), "WWW-Authenticate has no resource_metadata");
});

await check("protected-resource metadata names this environment", async () => {
  const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  assert(res.ok, `HTTP ${res.status}`);
  const body = await res.json();
  assert(body.resource === `${base}/mcp`, `resource is ${body.resource}, expected ${base}/mcp`);
});

await check("authorization-server metadata names this environment", async () => {
  const res = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert(res.ok, `HTTP ${res.status}`);
  const body = await res.json();
  assert(String(body.issuer || "").startsWith(base), `issuer is ${body.issuer}`);
});

await check("database is reachable", async () => {
  const res = await fetch(`${base}/api/db-check`);
  assert(res.ok, `HTTP ${res.status}`);
  const body = await res.json();
  assert(body.success === true, "db-check did not report success");
});

if (failures > 0) {
  console.error(`\n${failures} smoke check(s) failed for ${base}`);
  process.exit(1);
}
console.log(`\nAll smoke checks passed for ${base}`);
