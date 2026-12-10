/**
 * Starter prompts (part of the "reference data and starter prompts" extra): the jobs
 * staff and managers ask for every week, written once so they're asked the same way.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";

function userMessage(text: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

export function registerPrompts(server: McpServer, _env: Env, _tenant: TenantContext): void {
  server.registerPrompt(
    "weekly_stock_check",
    {
      title: "Weekly stock check",
      description: "Review stock levels, flag what is low or out, and propose purchase orders by supplier.",
    },
    () =>
      userMessage(
        "Run our weekly stock check. Show the inventory dashboard first. Then call suggest_reorders, read the supplier terms resource, " +
          "and for each supplier with items to reorder, explain what you'd order and why (stock on hand, already on order, lead time, minimum order value). " +
          "Don't create any purchase order until I say which ones to place; then open the reorder form for that supplier."
      )
  );

  server.registerPrompt(
    "receive_delivery",
    {
      title: "Receive a delivery",
      description: "Check a delivery against its purchase order and book it into stock.",
      argsSchema: { po_id: z.string().regex(/^PO-[A-Z0-9]{6,12}$/).describe("The purchase order the delivery belongs to, e.g. PO-7KQ2M9XA.") },
    },
    ({ po_id }) =>
      userMessage(
        `A delivery arrived for ${po_id}. Show the purchase order card, list the lines for me to check against the packing slip, ` +
          "and once I confirm everything is there, call receive_purchase_order. If something is missing or damaged, record it with record_stock_movement instead."
      )
  );

  server.registerPrompt(
    "approvals_queue",
    {
      title: "Orders waiting for approval",
      description: "For managers: review purchase orders pending approval, one by one.",
    },
    () =>
      userMessage(
        "List purchase orders pending approval. For each one, show the purchase order card and tell me whether stock levels justify it. " +
          "Approve only the ones I explicitly agree to."
      )
  );
}
