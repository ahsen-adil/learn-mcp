/**
 * Draft order tools (step 11): build an order over several tool calls, review it,
 * then submit it to Neon.
 *
 * The draft lives in the caller's own UserState Durable Object, picked by
 * getUserState(env, tenant) from the verified company and user. None of these
 * tools accept a company, user or object ID.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";
import { getTenantDb } from "./db.js";
import { createOrder, OrderValidationError, queryProductPrices } from "./queries.js";
import { publishOrderCreated } from "./events.js";
import { enforceWriteRateLimit } from "./rate-limit.js";
import { gateDestructiveAction, type ConfirmationInput } from "./security/confirm.js";
import {
  getUserState,
  DRAFT_TTL_MS,
  MAX_DRAFT_LINES,
  MAX_LINE_QUANTITY,
  type DraftOrder,
} from "./user-state.js";

const productIdSchema = z
  .string()
  .min(1)
  .max(32)
  .describe("Catalog product ID, e.g. 'PROD-101'. Use answer_business_question('product_price_list') or find_products to look up IDs.");

const customerIdSchema = z
  .string()
  .min(1)
  .max(32)
  .describe("Existing customer ID, e.g. 'CUST-101'.");

const orderDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
  .describe("Order date (YYYY-MM-DD).");

const draftLineOutput = z.object({ product_id: z.string(), quantity: z.number() });

const draftOutput = z
  .object({
    customer_id: z.string().nullable(),
    order_date: z.string().nullable(),
    lines: z.array(draftLineOutput),
    line_count: z.number(),
    version: z.number(),
    updated_at: z.string(),
    expires_at: z.string(),
  })
  .nullable();

function draftView(draft: DraftOrder | null) {
  if (!draft) return null;
  return {
    customer_id: draft.customer_id,
    order_date: draft.order_date,
    lines: draft.lines,
    line_count: draft.lines.length,
    version: draft.version,
    updated_at: new Date(draft.updated_at).toISOString(),
    expires_at: new Date(draft.updated_at + DRAFT_TTL_MS).toISOString(),
  };
}

function draftSummary(draft: DraftOrder): string {
  const lines = draft.lines.map((l, i) => `  ${i + 1}. ${l.product_id} × ${l.quantity}`).join("\n");
  return (
    `**Customer:** ${draft.customer_id ?? "_not set yet_"}  \n` +
    `**Order date:** ${draft.order_date ?? "_today, at submit_"}  \n` +
    `**Lines (${draft.lines.length}):**\n${lines || "  _none yet_"}`
  );
}

function toolError(code: string, message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `### ❌ ${code}\n\n${message}` }],
    structuredContent: { success: false, error: { code, message } },
  };
}

function sanitizeDbError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]:[REDACTED]@")
    .replace(/DETAIL:.*$/m, "")
    .replace(/\n+/g, " ")
    .trim();
}

function generateOrderId(now = new Date()): string {
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
  return `ORD-${ymd}-${suffix}`;
}

export function registerDraftTools(server: McpServer, env: Env, tenant: TenantContext): void {
  // ---------------------------------------------------------------------------
  // add_to_draft: write (to the user's Durable Object only, not Neon).
  // Not idempotent: adding the same product twice increases its quantity.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "add_to_draft",
    {
      description:
        "Add products to the signed-in user's draft order, and optionally set its customer and order date. " +
        "The draft is kept between messages (for 24 hours after the last change) so an order can be built over several turns. " +
        "Adding a product that is already in the draft increases its quantity. Nothing is saved to the sales database until submit_draft.",
      annotations: {
        title: "Add to Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        customer_id: customerIdSchema.optional().describe("Optional: set or change the draft's customer, e.g. 'CUST-101'."),
        order_date: orderDateSchema.optional().describe("Optional: set the order date (YYYY-MM-DD). Defaults to the submit day."),
        lines: z
          .array(
            z.object({
              product_id: productIdSchema,
              quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY).describe("Units to add (minimum 1)."),
            })
          )
          .max(MAX_DRAFT_LINES)
          .optional()
          .describe("Products to add. Omit to only set the customer or date."),
      },
      outputSchema: {
        success: z.boolean(),
        draft: draftOutput,
      },
    },
    async ({ customer_id, order_date, lines }) => {
      const limited = await enforceWriteRateLimit(env, tenant, "add_to_draft");
      if (limited) return limited;

      if (!customer_id && !order_date && (!lines || lines.length === 0)) {
        return toolError("EMPTY_CHANGE", "Provide at least one of customer_id, order_date or lines.");
      }

      const result = await getUserState(env, tenant).addToDraft({ customer_id, order_date, lines });
      if (!result.ok) return toolError(result.code, result.message);

      return {
        content: [
          {
            type: "text" as const,
            text: `### 📝 Draft updated\n\n${draftSummary(result.draft)}\n\nCall view_draft to review prices, then submit_draft to place the order.`,
          },
        ],
        structuredContent: { success: true, draft: draftView(result.draft) },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // view_draft: read-only. Shows the draft plus an estimate at today's prices.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "view_draft",
    {
      description:
        "Show the signed-in user's current draft order with an estimated total at today's list prices, and flag anything that would stop submit_draft (missing customer, unknown products).",
      annotations: {
        title: "View Draft Order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {},
      outputSchema: {
        success: z.boolean(),
        draft: draftOutput,
        estimate: z
          .object({
            lines: z.array(
              z.object({
                product_id: z.string(),
                product_name: z.string().nullable(),
                quantity: z.number(),
                list_price: z.number().nullable(),
                line_total: z.number().nullable(),
              })
            ),
            estimated_total: z.number(),
            unknown_products: z.array(z.string()),
            ready_to_submit: z.boolean(),
            problems: z.array(z.string()),
          })
          .nullable(),
      },
    },
    async () => {
      const draft = await getUserState(env, tenant).getDraft();
      if (!draft) {
        return {
          content: [{ type: "text" as const, text: "You have no draft order. Use add_to_draft to start one." }],
          structuredContent: { success: true, draft: null, estimate: null },
        };
      }

      let prices = new Map<string, { name: string; list_price: number }>();
      try {
        const db = await getTenantDb(env, tenant);
        prices = await db.transaction((sql) =>
          queryProductPrices(sql, tenant.orgId, draft.lines.map((l) => l.product_id))
        );
      } catch (err) {
        return toolError("INTERNAL_ERROR", `Could not price the draft: ${sanitizeDbError(err)}`);
      }

      const estimateLines = draft.lines.map((l) => {
        const p = prices.get(l.product_id);
        return {
          product_id: l.product_id,
          product_name: p?.name ?? null,
          quantity: l.quantity,
          list_price: p?.list_price ?? null,
          line_total: p ? Math.round(p.list_price * l.quantity * 100) / 100 : null,
        };
      });
      const unknown = estimateLines.filter((l) => l.list_price === null).map((l) => l.product_id);
      const total = Math.round(estimateLines.reduce((s, l) => s + (l.line_total ?? 0), 0) * 100) / 100;

      const problems: string[] = [];
      if (!draft.customer_id) problems.push("No customer set: call add_to_draft with customer_id.");
      if (draft.lines.length === 0) problems.push("No products yet: call add_to_draft with lines.");
      if (unknown.length > 0) problems.push(`Unknown product IDs: ${unknown.join(", ")}. Clear the draft and re-add valid IDs.`);

      const table = estimateLines
        .map(
          (l, i) =>
            `  ${i + 1}. ${l.product_name ?? "❓ unknown"} (${l.product_id}) × ${l.quantity}` +
            (l.list_price !== null ? ` @ $${l.list_price.toFixed(2)} = $${l.line_total!.toFixed(2)}` : "")
        )
        .join("\n");

      return {
        content: [
          {
            type: "text" as const,
            text:
              `### 🧾 Draft order\n\n**Customer:** ${draft.customer_id ?? "_not set_"}  \n` +
              `**Order date:** ${draft.order_date ?? "_today, at submit_"}  \n` +
              `**Lines:**\n${table || "  _none_"}\n\n**Estimated total:** $${total.toFixed(2)} (final prices are snapshotted at submit)\n\n` +
              (problems.length ? `**Before submitting:**\n- ${problems.join("\n- ")}` : "✅ Ready: call submit_draft to place the order."),
          },
        ],
        structuredContent: {
          success: true,
          draft: draftView(draft),
          estimate: {
            lines: estimateLines,
            estimated_total: total,
            unknown_products: unknown,
            ready_to_submit: problems.length === 0,
            problems,
          },
        },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // clear_draft: destructive for the draft (not for Neon). Idempotent.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "clear_draft",
    {
      description: "Discard the signed-in user's draft order. Orders already submitted are not affected.",
      annotations: {
        title: "Clear Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      // Step 16: destructive, so it needs a confirmation (see src/security/confirm.ts).
      inputSchema: {
        confirmation_token: z
          .string()
          .max(2048)
          .optional()
          .describe("Leave empty the first time. Send back the token from the confirmation request, after the user has agreed."),
        confirm_text: z
          .string()
          .max(20)
          .optional()
          .describe("What the user typed to confirm: CLEAR."),
      },
      outputSchema: { success: z.boolean(), cleared: z.boolean() },
    },
    async (input) => {
      const limited = await enforceWriteRateLimit(env, tenant, "clear_draft");
      if (limited) return limited;

      const gate = await gateDestructiveAction(
        env,
        tenant,
        {
          tool: "clear_draft",
          args: {},
          target: "CLEAR",
          consequence: "This discards your current draft order. Orders already submitted are not affected.",
          pending: { cleared: false },
        },
        input
      );
      if (gate) return gate;

      const cleared = await getUserState(env, tenant).clearDraft();
      return {
        content: [{ type: "text" as const, text: cleared ? "🗑️ Draft order cleared." : "There was no draft order to clear." }],
        structuredContent: { success: true, cleared },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // submit_draft: writes a permanent order to Neon via the shared createOrder
  // logic (same validation and price snapshot as create_order). The draft is
  // cleared only after the order is saved, so a failure keeps the user's work.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "submit_draft",
    {
      description:
        "Validate the signed-in user's draft order and create it as a real sales order (same rules as create_order: prices are snapshotted from the catalog). " +
        "The draft is cleared only after the order is saved. Show the user view_draft and get their go-ahead before calling this.",
      annotations: {
        title: "Submit Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        order_id: z
          .string()
          .min(1)
          .max(32)
          .regex(/^[A-Za-z0-9\-]+$/, "Only letters, digits and hyphens")
          .optional()
          .describe("Optional unique order reference, e.g. 'ORD-2026-9999'. If omitted, one is generated."),
      },
      outputSchema: {
        success: z.boolean(),
        order: z
          .object({
            order_id: z.string(),
            customer_id: z.string(),
            order_date: z.string(),
            line_count: z.number(),
            order_total: z.number(),
            lines: z.array(
              z.object({
                line_number: z.number(),
                product_id: z.string(),
                product_name: z.string(),
                unit_price: z.number(),
                quantity: z.number(),
                line_total: z.number(),
              })
            ),
          })
          .nullable(),
        draft_cleared: z.boolean(),
      },
    },
    async ({ order_id }) => {
      const limited = await enforceWriteRateLimit(env, tenant, "submit_draft");
      if (limited) return limited;

      const state = getUserState(env, tenant);
      const draft = await state.getDraft();
      if (!draft) return toolError("NO_DRAFT", "There is no draft order to submit. Use add_to_draft first.");
      if (!draft.customer_id) {
        return toolError("DRAFT_INCOMPLETE", "The draft has no customer. Call add_to_draft with customer_id, then submit again.");
      }
      if (draft.lines.length === 0) {
        return toolError("DRAFT_INCOMPLETE", "The draft has no products. Call add_to_draft with lines, then submit again.");
      }

      const finalOrderId = order_id ?? generateOrderId();
      try {
        const db = await getTenantDb(env, tenant);
        const order = await createOrder(db, tenant.orgId, {
          order_id: finalOrderId,
          customer_id: draft.customer_id,
          order_date: draft.order_date ?? new Date().toISOString().slice(0, 10),
          lines: draft.lines,
        });

        // Saved: now (and only now) clear the draft we submitted.
        const draftCleared = await state.clearDraftIfVersion(draft.version);
        // Step 15: same order.created event as create_order, through the events queue.
        await publishOrderCreated(env, tenant, order.order_id);

        const lineText = order.lines
          .map((l) => `  ${l.line_number}. ${l.product_name} (${l.product_id}) × ${l.quantity} @ $${l.unit_price.toFixed(2)} = $${l.line_total.toFixed(2)}`)
          .join("\n");
        return {
          content: [
            {
              type: "text" as const,
              text:
                `### ✅ Draft submitted as order ${order.order_id}\n\n**Customer:** ${order.customer_id}  \n**Date:** ${order.order_date}  \n` +
                `**Lines:**\n${lineText}\n\n**Order total:** $${order.order_total.toFixed(2)}` +
                (draftCleared ? "" : "\n\n_Note: the draft changed while this was saving, so the newer draft was kept._"),
            },
          ],
          structuredContent: { success: true, order, draft_cleared: draftCleared },
        };
      } catch (err) {
        if (err instanceof OrderValidationError) {
          // Recoverable: the draft is kept so the user can fix it.
          return toolError(err.code, `${err.message} The draft was kept; fix it and call submit_draft again.`);
        }
        return toolError("INTERNAL_ERROR", `Order not created, draft kept: ${sanitizeDbError(err)}`);
      }
    }
  );
}
