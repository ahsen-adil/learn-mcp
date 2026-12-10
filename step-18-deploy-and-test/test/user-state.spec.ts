import { describe, it, expect } from "vitest";
import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { getUserState, UserState, DRAFT_TTL_MS, WRITE_RATE_LIMIT, WRITE_RATE_WINDOW_MS, type DraftOrder } from "../src/user-state.js";
import { tenantObjectName } from "../src/tenant.js";

describe("UserState Durable Object", () => {
  describe("naming (tenant isolation)", () => {
    it("uses org:<orgId>:user:<userId> as the object name", () => {
      expect(tenantObjectName({ orgId: "org_1", userId: "u_1" })).toBe("org:org_1:user:u_1");
    });

    it("gives the same user ID in two companies two different objects", async () => {
      const inA = { orgId: "org_do_name_a", userId: "same_user" };
      const inB = { orgId: "org_do_name_b", userId: "same_user" };

      const idA = env.USER_STATE.idFromName(tenantObjectName(inA));
      const idB = env.USER_STATE.idFromName(tenantObjectName(inB));
      expect(idA.equals(idB)).toBe(false);

      await getUserState(env, inA).addToDraft({ customer_id: "CUST-A", lines: [{ product_id: "PROD-A", quantity: 2 }] });

      const draftB = await getUserState(env, inB).getDraft();
      expect(draftB).toBeNull();

      const draftA = await getUserState(env, inA).getDraft();
      expect(draftA?.customer_id).toBe("CUST-A");
      expect(draftA?.lines).toEqual([{ product_id: "PROD-A", quantity: 2 }]);
    });

    it("gives two users in the same company two different objects", async () => {
      const u1 = { orgId: "org_do_same", userId: "user_1" };
      const u2 = { orgId: "org_do_same", userId: "user_2" };
      await getUserState(env, u1).addToDraft({ lines: [{ product_id: "P1", quantity: 1 }] });
      expect(await getUserState(env, u2).getDraft()).toBeNull();
    });
  });

  describe("draft order", () => {
    const who = { orgId: "org_do_draft", userId: "drafter" };

    it("merges quantities across calls and bumps the version", async () => {
      const state = getUserState(env, who);
      await state.clearDraft();
      const r1 = await state.addToDraft({ customer_id: "CUST-1", lines: [{ product_id: "P1", quantity: 2 }] });
      const r2 = await state.addToDraft({ lines: [{ product_id: "P1", quantity: 3 }, { product_id: "P2", quantity: 1 }] });
      expect(r1.ok && r2.ok).toBe(true);
      const draft = (await state.getDraft())!;
      expect(draft.customer_id).toBe("CUST-1");
      expect(draft.lines).toEqual([
        { product_id: "P1", quantity: 5 },
        { product_id: "P2", quantity: 1 },
      ]);
      expect(draft.version).toBe(2);
    });

    it("rejects a change that would exceed the per-line quantity and keeps the old draft", async () => {
      const state = getUserState(env, { orgId: "org_do_draft", userId: "big_qty" });
      await state.addToDraft({ lines: [{ product_id: "P1", quantity: 9_999 }] });
      const r = await state.addToDraft({ lines: [{ product_id: "P1", quantity: 5 }] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("QUANTITY_TOO_LARGE");
      expect((await state.getDraft())!.lines[0]!.quantity).toBe(9_999);
    });

    it("clearDraftIfVersion keeps a draft that changed after submit started", async () => {
      const state = getUserState(env, { orgId: "org_do_draft", userId: "racer" });
      const first = await state.addToDraft({ customer_id: "C", lines: [{ product_id: "P1", quantity: 1 }] });
      const submittedVersion = first.ok ? first.draft.version : -1;
      await state.addToDraft({ lines: [{ product_id: "P2", quantity: 1 }] });
      expect(await state.clearDraftIfVersion(submittedVersion)).toBe(false);
      expect(await state.getDraft()).not.toBeNull();
      const current = (await state.getDraft())!;
      expect(await state.clearDraftIfVersion(current.version)).toBe(true);
      expect(await state.getDraft()).toBeNull();
    });
  });

  describe("write rate limit", () => {
    it(`allows ${WRITE_RATE_LIMIT} writes per minute, then refuses with a retry time`, async () => {
      const state = getUserState(env, { orgId: "org_do_rl", userId: "rl_user" });
      const t0 = 1_800_000_000_000;
      for (let i = 0; i < WRITE_RATE_LIMIT; i++) {
        const r = await state.checkWriteRateLimit(t0 + i * 100);
        expect(r.allowed).toBe(true);
        expect(r.remaining).toBe(WRITE_RATE_LIMIT - 1 - i);
      }
      const blocked = await state.checkWriteRateLimit(t0 + 30_000);
      expect(blocked.allowed).toBe(false);
      expect(blocked.remaining).toBe(0);
      // The oldest call (t0) ages out at t0 + 60s, i.e. 30s after this call.
      expect(blocked.retry_after_seconds).toBe(30);
      expect(blocked.retry_at).toBe(t0 + WRITE_RATE_WINDOW_MS);

      // A refused call is not counted, and once the oldest call leaves the window one slot frees up.
      const later = await state.checkWriteRateLimit(t0 + WRITE_RATE_WINDOW_MS + 1);
      expect(later.allowed).toBe(true);
      expect((await state.checkWriteRateLimit(t0 + WRITE_RATE_WINDOW_MS + 2)).allowed).toBe(false);
    });

    it("is exact under parallel calls: 30 at once, exactly 20 pass", async () => {
      const state = getUserState(env, { orgId: "org_do_rl", userId: "parallel_user" });
      const results = await Promise.all(Array.from({ length: 30 }, () => state.checkWriteRateLimit()));
      expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_RATE_LIMIT);
      expect(results.filter((r) => !r.allowed)).toHaveLength(30 - WRITE_RATE_LIMIT);
    });

    it("counts each company's user separately", async () => {
      const a = getUserState(env, { orgId: "org_do_rl_a", userId: "shared_id" });
      const b = getUserState(env, { orgId: "org_do_rl_b", userId: "shared_id" });
      await Promise.all(Array.from({ length: WRITE_RATE_LIMIT }, () => a.checkWriteRateLimit()));
      expect((await a.checkWriteRateLimit()).allowed).toBe(false);
      expect((await b.checkWriteRateLimit()).allowed).toBe(true);
    });
  });

  describe("alarm clean-up", () => {
    it("sets an alarm when a draft is written", async () => {
      const stub = getUserState(env, { orgId: "org_do_alarm", userId: "alarm_set" });
      await stub.addToDraft({ lines: [{ product_id: "P1", quantity: 1 }] });
      const alarm = await runInDurableObject(stub, (_obj: UserState, state) => state.storage.getAlarm());
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
    });

    it("clears a draft untouched for 24 hours", async () => {
      const stub = getUserState(env, { orgId: "org_do_alarm", userId: "stale" });
      await stub.addToDraft({ customer_id: "C", lines: [{ product_id: "P1", quantity: 1 }] });

      // Pretend the last change was 25 hours ago.
      await runInDurableObject(stub, async (_obj: UserState, state) => {
        const d = (await state.storage.get<DraftOrder>("draft"))!;
        await state.storage.put("draft", { ...d, updated_at: Date.now() - 25 * 60 * 60 * 1000 });
      });

      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await stub.getDraft()).toBeNull();
    });

    it("keeps a fresh draft and re-arms the alarm", async () => {
      const stub = getUserState(env, { orgId: "org_do_alarm", userId: "fresh" });
      await stub.addToDraft({ customer_id: "C", lines: [{ product_id: "P1", quantity: 1 }] });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await stub.getDraft()).not.toBeNull();
      const alarm = await runInDurableObject(stub, (_obj: UserState, state) => state.storage.getAlarm());
      expect(alarm).not.toBeNull();
    });
  });
});
