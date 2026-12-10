/**
 * Step 20: the browser side of billing, outside the chat.
 *
 *   GET /billing/upgrade?o=&u=&plan=&t=   a signed upgrade link (from a limit message or
 *                                         the Plan widget). Re-checks the user is still an
 *                                         owner/admin, creates the Checkout session on the
 *                                         server, then redirects to Stripe.
 *   GET /billing/success                  Stripe's return page after payment
 *   GET /billing/cancel                   Stripe's return page when the user backs out
 */
import { isConfirmationSecretValid, openConfirmation } from "../security/confirm.js";
import { resolveTenantMembership } from "../tenant.js";
import { UPGRADE_LINK_TOOL } from "./gate.js";
import { CheckoutRefused, startCheckout } from "./checkout.js";
import { BillingConfigError } from "./stripe.js";

function page(title: string, body: string, status = 200): Response {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Stockroom</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#1f2937}h1{font-size:1.4rem}p{color:#374151}.muted{color:#6b7280;font-size:.9rem}</style>
</head><body><h1>${title}</h1>${body}<p class="muted">Stockroom · payments are processed by Stripe (test mode).</p></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" },
  });
}

export async function handleBillingPage(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (request.method !== "GET") return null;

  if (url.pathname === "/billing/success") {
    return page(
      "Thank you, payment received",
      "<p>Stripe is confirming your payment with Stockroom. Your plan changes as soon as that confirmation arrives, usually within a few seconds.</p><p>Go back to your chat and ask <strong>“what plan are we on?”</strong> to see it.</p>"
    );
  }
  if (url.pathname === "/billing/cancel") {
    return page("Checkout cancelled", "<p>Nothing was charged and your plan is unchanged. You can close this tab and go back to your chat.</p>");
  }
  if (url.pathname !== "/billing/upgrade") return null;

  const orgId = url.searchParams.get("o") ?? "";
  const userId = url.searchParams.get("u") ?? "";
  const plan = url.searchParams.get("plan");
  const token = url.searchParams.get("t") ?? "";
  const secret = (env as { CONFIRMATION_SECRET?: string }).CONFIRMATION_SECRET;
  if (!orgId || !userId || (plan !== "pro" && plan !== "team") || !token || !isConfirmationSecretValid(secret)) {
    return page("This upgrade link is not valid", "<p>Ask for a new link in your chat (for example “upgrade our plan”).</p>", 400);
  }
  const opened = await openConfirmation(secret, token, { orgId, userId }, UPGRADE_LINK_TOOL, { plan });
  if (!opened.ok) {
    return page(
      opened.reason === "expired" ? "This upgrade link has expired" : "This upgrade link is not valid",
      "<p>Upgrade links last one hour. Ask for a new one in your chat (for example “what plan are we on?”).</p>",
      opened.reason === "expired" ? 410 : 403
    );
  }
  // Authority at click time: still a member, and still an owner or admin, right now.
  const member = await resolveTenantMembership(env.DB, userId, orgId);
  if (!member) return page("You are no longer a member of this company", "<p>Nothing was started.</p>", 403);
  try {
    const checkout = await startCheckout(env, member, plan);
    return Response.redirect(checkout.url, 303);
  } catch (err) {
    if (err instanceof CheckoutRefused) return page("Upgrade not started", `<p>${err.message}</p>`, err.code === "FORBIDDEN" ? 403 : 409);
    if (err instanceof BillingConfigError) return page("Payments are not available", "<p>Payments are not configured on this server yet.</p>", 503);
    return page("Stripe is not reachable", "<p>Checkout could not be started right now. Nothing was charged; try the link again in a minute.</p>", 502);
  }
}
