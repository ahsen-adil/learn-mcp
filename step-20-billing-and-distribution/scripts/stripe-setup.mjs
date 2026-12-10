// Step 20: sets up Stripe (TEST MODE ONLY) for this server. Idempotent: run it again safely.
//
//   node scripts/stripe-setup.mjs prices
//       Creates the Stockroom Pro and Team products and monthly prices (found again by
//       their lookup keys on later runs) and prints the price IDs for wrangler.jsonc.
//
//   node scripts/stripe-setup.mjs webhook --env staging --url https://<worker>/billing/webhook
//       Creates a webhook endpoint for that URL with the events the server handles, and
//       stores its signing secret straight into the Worker with `wrangler secret put
//       STRIPE_WEBHOOK_SECRET --env <env>`. The secret is never printed. Stripe shows a
//       signing secret only when an endpoint is created, so if the endpoint already
//       exists, add --recreate to replace it.
//
// The key comes from STRIPE_SECRET_KEY in the environment or .dev.vars, and must be a
// test key (sk_test_...). A live key is refused.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readKey() {
  if (process.env.STRIPE_SECRET_KEY) return process.env.STRIPE_SECRET_KEY;
  const devVars = path.join(root, ".dev.vars");
  if (fs.existsSync(devVars)) {
    const m = /^STRIPE_SECRET_KEY=(.+)$/m.exec(fs.readFileSync(devVars, "utf8"));
    if (m) return m[1].trim();
  }
  throw new Error("STRIPE_SECRET_KEY is not set (environment or .dev.vars).");
}

const KEY = readKey();
if (!KEY.startsWith("sk_test_")) throw new Error("Refusing to run: STRIPE_SECRET_KEY is not a test-mode key (sk_test_...).");

async function stripe(method, pathname, params) {
  const url = new URL(`https://api.stripe.com/v1${pathname}`);
  const init = { method, headers: { authorization: `Bearer ${KEY}` } };
  if (params && method === "GET") for (const [k, v] of Object.entries(params)) url.searchParams.append(k, v);
  else if (params) {
    init.headers["content-type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(params).toString();
  }
  const res = await fetch(url, init);
  const body = await res.json();
  if (!res.ok) throw new Error(`Stripe ${method} ${pathname}: ${res.status} ${body.error?.message ?? ""}`);
  return body;
}

const PLANS = [
  { lookup: "stockroom_pro_monthly", name: "Stockroom Pro", cents: 2900, units: 5000 },
  { lookup: "stockroom_team_monthly", name: "Stockroom Team", cents: 9900, units: 25000 },
];

export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
];

async function prices() {
  const out = {};
  for (const plan of PLANS) {
    const found = await stripe("GET", "/prices", { "lookup_keys[]": plan.lookup, active: "true" });
    let price = found.data[0];
    if (!price) {
      const product = await stripe("POST", "/products", {
        name: plan.name,
        description: `${plan.units.toLocaleString("en-US")} usage units a month for the Stockroom sales assistant (MCP server).`,
        "metadata[app]": "stockroom",
      });
      price = await stripe("POST", "/prices", {
        product: product.id,
        currency: "usd",
        unit_amount: String(plan.cents),
        "recurring[interval]": "month",
        lookup_key: plan.lookup,
      });
      console.log(`Created ${plan.name}: ${price.id}`);
    } else {
      console.log(`Found ${plan.name}: ${price.id}`);
    }
    out[plan.lookup] = price.id;
  }
  console.log(JSON.stringify({ STRIPE_PRICE_PRO: out.stockroom_pro_monthly, STRIPE_PRICE_TEAM: out.stockroom_team_monthly }, null, 2));
}

async function webhook(args) {
  const env = args[args.indexOf("--env") + 1];
  const url = args[args.indexOf("--url") + 1];
  if (!args.includes("--env") || !args.includes("--url") || !/^https:\/\//.test(url ?? "")) {
    throw new Error("Usage: webhook --env <staging|production> --url https://.../billing/webhook [--recreate]");
  }
  const existing = (await stripe("GET", "/webhook_endpoints", { limit: "100" })).data.filter((e) => e.url === url);
  if (existing.length && !args.includes("--recreate")) {
    console.log(`An endpoint for ${url} already exists (${existing.map((e) => e.id).join(", ")}). Its secret can't be read again; pass --recreate to replace it.`);
    return;
  }
  for (const e of existing) await stripe("DELETE", `/webhook_endpoints/${e.id}`);
  const params = { url, description: `Stockroom MCP server (${env})` };
  WEBHOOK_EVENTS.forEach((ev, i) => (params[`enabled_events[${i}]`] = ev));
  const created = await stripe("POST", "/webhook_endpoints", params);
  console.log(`Created webhook endpoint ${created.id} for ${url}`);
  const put = spawnSync("npx", ["wrangler", "secret", "put", "STRIPE_WEBHOOK_SECRET", "--env", env], {
    cwd: root,
    input: created.secret,
    stdio: ["pipe", "inherit", "inherit"],
    shell: process.platform === "win32",
  });
  if (put.status !== 0) throw new Error("wrangler secret put failed; recreate the endpoint and try again.");
  console.log(`Stored STRIPE_WEBHOOK_SECRET for --env ${env}.`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "prices") await prices();
else if (cmd === "webhook") await webhook(rest);
else {
  console.log("Usage: node scripts/stripe-setup.mjs prices | webhook --env <env> --url <https url> [--recreate]");
  process.exit(1);
}
