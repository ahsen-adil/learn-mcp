/**
 * Step 20: the privacy policy and terms pages a directory listing links to.
 * DRAFTS for a bootcamp server: a real client's lawyer must review them before launch.
 * The same text is in DISTRIBUTION.md.
 */
const STYLE =
  "body{font-family:system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1rem;line-height:1.6;color:#1f2937}h1{font-size:1.6rem}h2{font-size:1.15rem;margin-top:1.8rem}li{margin:.3rem 0}.muted{color:#6b7280}";

function page(title: string, body: string): Response {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Stockroom</title><style>${STYLE}</style></head><body><h1>${title}</h1><p class="muted">Draft, last updated 2026-12-10. Stockroom is a fictional company used in a training bootcamp; this server runs Stripe in test mode only.</p>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } }
  );
}

const PRIVACY = `
<h2>What we collect</h2>
<ul>
<li><strong>Account data:</strong> your name and email address, and the companies you belong to and your role, so you can sign in and act for your company.</li>
<li><strong>Business data you put in:</strong> customers, products, orders, reports, imports and settings of your company. It is stored in our database separated by company (row-level security) and is only ever shown to members of that company.</li>
<li><strong>Usage data:</strong> for each tool call, which tool ran, when, for which company and user, and whether it succeeded, plus a monthly count of usage units for your company's plan. We never log tool arguments or results.</li>
<li><strong>Billing data:</strong> your plan, and the Stripe customer, subscription and Checkout session IDs. Card details are entered on Stripe's own page and never reach our servers.</li>
</ul>
<h2>What we don't collect</h2>
<p>We don't read your conversations with Claude or ChatGPT, your AI memory or chat history, or files you haven't sent to a tool. A tool only receives the arguments the AI client sends it.</p>
<h2>Who processes it</h2>
<ul><li>Cloudflare (hosting, Durable Objects, queues, logs)</li><li>Neon (database)</li><li>Stripe (payments)</li><li>Workers AI on Cloudflare (search embeddings of your company's policy documents)</li></ul>
<h2>Retention and deletion</h2>
<p>Business data is kept while your company has an account. Logs are kept for up to 30 days, usage counts for 13 months. An owner can ask us to delete the company's data at any time by contacting support; we delete it within 30 days, except billing records we must keep by law.</p>
<h2>Contact</h2><p>Support and privacy questions: see the support contact in the directory listing.</p>`;

const TERMS = `
<h2>The service</h2><p>Stockroom's sales assistant is an MCP server you connect to an AI client such as Claude or ChatGPT. It acts only for the company you chose when you connected, with your role in that company.</p>
<h2>Plans and payment</h2><ul>
<li>Free: 250 usage units a month. Pro: $29 a month, 5,000 units. Team: $99 a month, 25,000 units. Most tool calls use one unit; reports and imports use more, and a call that uses a large share of the plan asks you first.</li>
<li>Paid plans are monthly subscriptions billed by Stripe. Usage resets on the first day of each month (UTC). Unused units don't carry over.</li>
<li>Only an owner or admin can change the plan. A plan changes when Stripe confirms the payment. If a subscription ends, the company returns to Free, and background jobs started on the paid plan stop.</li></ul>
<h2>Your responsibilities</h2><p>Keep your account secure, only import data you are allowed to process, and review what the AI proposes before you confirm a write.</p>
<h2>AI output</h2><p>Answers and forecasts are generated from your data by an AI client and can be wrong. Check important numbers before you rely on them.</p>
<h2>Availability and liability</h2><p>The service is provided as is, without a guarantee of availability. To the extent the law allows, our liability is limited to the fees you paid in the last three months.</p>`;

export function legalPage(pathname: string): Response | null {
  if (pathname === "/privacy") return page("Privacy policy", PRIVACY);
  if (pathname === "/terms") return page("Terms of service", TERMS);
  return null;
}
