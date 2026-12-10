/**
 * Purchase-order drafts built over several messages (Extra: consistent per-user state).
 *
 * "Start an order to BrightChem with 40 bleach" ... "add 10 degreaser" ... "actually 30 bleach"
 * ... "submit it". The draft lives in the caller's own UserState Durable Object
 * (org:<orgId>:user:<userId>), so it survives across turns and Worker copies, is exact,
 * and is private to that user. Submitting it goes through the same create_purchase_order
 * logic, so every business rule still applies.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";
import { getTenantDb } from "./db.js";
import { enforceWriteRateLimit } from "./rate-limit.js";
import { gateDestructiveAction } from "./security/confirm.js";
import { getCompanySettings } from "./settings.js";
import { createPurchaseOrder } from "./inventory.js";
import { getUserState, type PoDraft } from "./user-state.js";
import { guarded, ok, toolError } from "./results.js";
import { poText, sku, supplierId } from "./tools.js";

function draftText(draft: PoDraft | null): string {
  if (!draft || draft.lines.length === 0 && !draft.supplier_id) return "Your purchase-order draft is empty.";
  return (
    `Draft to ${draft.supplier_id ?? "(no supplier yet)"}: ` +
    (draft.lines.length ? draft.lines.map((l) => `${l.quantity} × ${l.sku}`).join(", ") : "no lines yet") +
    (draft.note ? ` · note set` : "")
  );
}

export function registerDraftTools(server: McpServer, env: Env, tenant: TenantContext): void {
  server.registerTool(
    "update_po_draft",
    {
      description:
        "Add to the user's purchase-order draft, kept across messages until submitted: set the supplier or note, and add quantities " +
        "(a positive quantity adds to a line, a negative one reduces it; a line at 0 is removed). Use it when the user builds an order " +
        "step by step in conversation. Nothing is ordered until submit_po_draft.",
      annotations: { title: "Update PO Draft", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        supplier_id: supplierId.optional(),
        note: z.string().trim().max(1000).optional(),
        lines: z.array(z.object({ sku, quantity: z.number().int().min(-100_000).max(100_000).refine((q) => q !== 0, "Quantity can't be 0.") })).max(50).optional(),
      },
    },
    async (change) =>
      guarded("update_po_draft", async () => {
        const limited = await enforceWriteRateLimit(env, tenant, "update_po_draft");
        if (limited) return limited;
        const res = await getUserState(env, tenant).updateDraft(change);
        if (!res.ok) return toolError(res.code, 400, res.message);
        return ok(`${draftText(res.draft)}. Say "submit the draft" to place it.`, { draft: res.draft, expires_at: new Date(res.expires_at).toISOString() });
      })
  );

  server.registerTool(
    "view_po_draft",
    {
      description: "Show the user's current purchase-order draft (supplier, lines, note).",
      annotations: { title: "View PO Draft", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () =>
      guarded("view_po_draft", async () => {
        const draft = await getUserState(env, tenant).getDraft();
        return ok(draftText(draft), { draft });
      })
  );

  server.registerTool(
    "submit_po_draft",
    {
      description: "Turn the user's draft into a real purchase order (same rules as create_purchase_order), then clear the draft.",
      annotations: { title: "Submit PO Draft", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {},
    },
    async () =>
      guarded("submit_po_draft", async () => {
        const limited = await enforceWriteRateLimit(env, tenant, "submit_po_draft");
        if (limited) return limited;
        const stub = getUserState(env, tenant);
        const draft = await stub.getDraft();
        if (!draft || !draft.supplier_id || draft.lines.length === 0) {
          return toolError("DRAFT_INCOMPLETE", 400, "The draft needs a supplier and at least one line. Use update_po_draft first.", { draft });
        }
        const settings = await getCompanySettings(env, tenant);
        const po = await getTenantDb(env, tenant).transaction((sql) =>
          createPurchaseOrder(sql, tenant, settings, { supplier_id: draft.supplier_id!, lines: draft.lines, note: draft.note })
        );
        // Only clear the draft that was saved; a change made meanwhile is kept.
        await stub.clearDraftIfVersion(draft.version);
        return ok(`Submitted the draft as ${po.po_id} (${po.status.replace("_", " ")}).\n\n${poText(po, settings.currency)}`, { purchase_order: po, currency: settings.currency });
      })
  );

  server.registerTool(
    "clear_po_draft",
    {
      description: "Throw away the user's purchase-order draft. The first call asks the user to confirm by typing CLEAR.",
      annotations: { title: "Clear PO Draft", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        confirmation_token: z.string().max(2048).optional().describe("Leave empty the first time; send back the token after the user confirms."),
        confirm_text: z.string().max(16).optional().describe("What the user typed: CLEAR."),
      },
    },
    async (confirmation) =>
      guarded("clear_po_draft", async () => {
        const limited = await enforceWriteRateLimit(env, tenant, "clear_po_draft");
        if (limited) return limited;
        const stub = getUserState(env, tenant);
        if (!(await stub.getDraft())) return ok("There is no draft to clear.", { cleared: false });
        const gate = await gateDestructiveAction(env, tenant, { tool: "clear_po_draft", args: {}, target: "CLEAR", consequence: "This throws away your purchase-order draft." }, confirmation);
        if (gate) return gate;
        await stub.clearDraft();
        return ok("Draft cleared.", { cleared: true });
      })
  );
}
