/**
 * Staff management: a company's managers add and remove its people (roles: staff, manager).
 *
 * A person first creates an account on the sign-in page (which gives them their own empty
 * company). A manager then adds them by email to this company. On their next connection
 * they choose which company the connection is for. Removal takes effect on the removed
 * person's next call, because membership is re-checked on every request.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createAuth } from "./auth.js";
import { requireManager, toTenantRole, type TenantContext } from "./tenant.js";
import { enforceWriteRateLimit } from "./rate-limit.js";
import { gateDestructiveAction } from "./security/confirm.js";
import { guarded, ok, sanitize, toolError } from "./results.js";

const email = z.string().trim().toLowerCase().email().max(254);

export function registerStaffTools(server: McpServer, env: Env, tenant: TenantContext): void {
  server.registerTool(
    "list_staff",
    {
      description: "List the people in the signed-in user's company with their role (staff or manager).",
      annotations: { title: "List Staff", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () =>
      guarded("list_staff", async () => {
        const rows = await env.DB.prepare(
          `SELECT u.name, u.email, m.role FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY u.email LIMIT 200`
        ).bind(tenant.orgId).all<{ name: string; email: string; role: string }>();
        const people = (rows.results ?? []).map((r) => ({ name: r.name, email: r.email, role: toTenantRole(r.role) }));
        return ok(people.map((p) => `- ${p.name} <${p.email}>: ${p.role}`).join("\n") || "No members.", { staff: people });
      })
  );

  server.registerTool(
    "add_staff",
    {
      description: "Manager only. Add a person who already has a Stockroom Inventory account to this company, as staff or manager. If they have no account yet, ask them to sign up first.",
      annotations: { title: "Add Staff", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { email, role: z.enum(["staff", "manager"]).default("staff") },
    },
    async ({ email: addr, role }) =>
      guarded("add_staff", async () => {
        const limited = await enforceWriteRateLimit(env, tenant, "add_staff");
        if (limited) return limited;
        requireManager(tenant);
        const user = await env.DB.prepare(`SELECT id FROM "user" WHERE lower(email) = ?`).bind(addr).first<{ id: string }>();
        if (!user) return toolError("USER_NOT_FOUND", 404, `${addr} has no account yet. Ask them to sign up at the sign-in page, then try again.`);
        const existing = await env.DB.prepare(`SELECT id FROM member WHERE organizationId = ? AND userId = ?`).bind(tenant.orgId, user.id).first();
        if (existing) return toolError("ALREADY_MEMBER", 409, `${addr} is already in this company. Remove and re-add them to change their role.`);
        try {
          await createAuth(env).api.addMember({
            body: { userId: user.id, role: role === "manager" ? "admin" : "member", organizationId: tenant.orgId },
          });
        } catch (err) {
          return toolError("ADD_FAILED", 400, `Could not add ${addr}: ${sanitize(err)}`);
        }
        return ok(`Added ${addr} as ${role}. They choose this company the next time they connect.`, { added: { email: addr, role } });
      })
  );

  server.registerTool(
    "remove_staff",
    {
      description: "Manager only. Remove a person from this company; they lose access on their next call. The first call asks the user to confirm by typing the email.",
      annotations: { title: "Remove Staff", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        email,
        confirmation_token: z.string().max(2048).optional().describe("Leave empty the first time; send back the token after the user confirms."),
        confirm_text: z.string().max(254).optional().describe("What the user typed: the person's email."),
      },
    },
    async ({ email: addr, ...confirmation }) =>
      guarded("remove_staff", async () => {
        const limited = await enforceWriteRateLimit(env, tenant, "remove_staff");
        if (limited) return limited;
        requireManager(tenant);
        const target = await env.DB.prepare(
          `SELECT m.id, m.userId FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?`
        ).bind(tenant.orgId, addr).first<{ id: string; userId: string }>();
        if (!target) return toolError("MEMBER_NOT_FOUND", 404, `${addr} is not in this company.`);
        if (target.userId === tenant.userId) return toolError("CANNOT_REMOVE_SELF", 400, "You can't remove yourself; ask another manager.");
        const gate = await gateDestructiveAction(env, tenant, { tool: "remove_staff", args: { email: addr }, target: addr, consequence: `This removes ${addr} from your company. They lose access on their next call.` }, confirmation);
        if (gate) return gate;
        await env.DB.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`).bind(target.id, tenant.orgId).run();
        return ok(`Removed ${addr}.`, { removed: addr });
      })
  );
}
