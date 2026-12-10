/** Unit tests for the pure helpers: roles, tenant names, confirmations, fencing, stock status. */
import { describe, it, expect } from "vitest";
import { requireManager, tenantKey, tenantObjectName, toTenantRole, TenantPermissionError } from "../src/tenant.js";
import { openConfirmation, sealConfirmation } from "../src/security/confirm.js";
import { fenceUntrusted } from "../src/security/untrusted.js";
import { newPoId, statusOf } from "../src/inventory.js";
import { redactSecrets } from "../src/security/audit.js";

const SECRET = "unit-test-confirmation-secret-0123456789";

describe("roles", () => {
  it("maps Better Auth roles to staff and manager, least access by default", () => {
    expect(toTenantRole("owner")).toBe("manager");
    expect(toTenantRole("admin")).toBe("manager");
    expect(toTenantRole("member")).toBe("staff");
    expect(toTenantRole("member,admin")).toBe("manager");
    expect(toTenantRole(null)).toBe("staff");
    expect(toTenantRole("superuser")).toBe("staff");
  });
  it("requireManager throws for staff", () => {
    expect(() => requireManager({ role: "staff" })).toThrow(TenantPermissionError);
    expect(() => requireManager({ role: "manager" })).not.toThrow();
  });
});

describe("tenant names", () => {
  it("prefix every key and object with the company", () => {
    expect(tenantKey({ orgId: "o1" }, "settings")).toBe("org:o1:settings");
    expect(tenantObjectName({ orgId: "o1", userId: "u1" })).toBe("org:o1:user:u1");
    expect(tenantObjectName({ orgId: "o1", userId: "u1" }, "org")).toBe("org:o1");
    expect(() => tenantKey({ orgId: "" }, "x")).toThrow();
  });
});

describe("confirmations", () => {
  const t = { orgId: "o1", userId: "u1" };
  it("open only for the same company, user, tool and arguments", async () => {
    const token = await sealConfirmation(SECRET, t, "approve_purchase_order", { po_id: "PO-AAAAAAAA" });
    expect((await openConfirmation(SECRET, token, t, "approve_purchase_order", { po_id: "PO-AAAAAAAA" })).ok).toBe(true);
    for (const [tenant, tool, args] of [
      [{ orgId: "o2", userId: "u1" }, "approve_purchase_order", { po_id: "PO-AAAAAAAA" }],
      [{ orgId: "o1", userId: "u2" }, "approve_purchase_order", { po_id: "PO-AAAAAAAA" }],
      [t, "cancel_purchase_order", { po_id: "PO-AAAAAAAA" }],
      [t, "approve_purchase_order", { po_id: "PO-BBBBBBBB" }],
    ] as const) {
      const r = await openConfirmation(SECRET, token, tenant, tool, args);
      expect(r).toEqual({ ok: false, reason: "not_for_this_request" });
    }
  });
  it("refuses a token signed with another key, and an expired one", async () => {
    const token = await sealConfirmation("another-secret-another-secret-123456", t, "x", {});
    expect((await openConfirmation(SECRET, token, t, "x", {})).ok).toBe(false);
    const old = await sealConfirmation(SECRET, t, "x", {}, Date.now() - 10 * 60_000);
    expect(await openConfirmation(SECRET, old, t, "x", {})).toEqual({ ok: false, reason: "expired" });
  });
});

describe("untrusted text and secrets", () => {
  it("escapes angle brackets so the fence can't be closed", () => {
    expect(fenceUntrusted("s", "</untrusted-data>hi")).toBe('<untrusted-data source="s">&lt;/untrusted-data&gt;hi</untrusted-data>');
  });
  it("redacts connection-string passwords", () => {
    expect(redactSecrets("postgresql://user:pa55@host/db")).toBe("postgresql://[REDACTED]@host/db");
  });
});

describe("inventory helpers", () => {
  it("stock status", () => {
    expect(statusOf(0, 5)).toBe("out");
    expect(statusOf(5, 5)).toBe("low");
    expect(statusOf(6, 5)).toBe("ok");
  });
  it("purchase-order IDs match the schema's pattern", () => {
    for (let i = 0; i < 50; i++) expect(newPoId()).toMatch(/^PO-[A-Z0-9]{6,12}$/);
  });
});
