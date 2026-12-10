/**
 * UserState: one Durable Object per signed-in user, per company (Extra: consistent per-user state).
 *
 * It holds two things that must be exact and per user:
 *   1. the purchase-order draft a user builds over several messages
 *      ("add 20 more of the 5 L bleach", "and 3 cases of gloves", "ok, submit it");
 *   2. the per-user write rate limit (an exact sliding window).
 *
 * Why not KV, Neon or Worker memory? The MCP handler is stateless, so any Worker copy can
 * answer the next call and memory is lost (book lesson 17.4). KV can be a minute stale, so
 * two parallel calls could both pass the rate limit. Neon is the source of truth for
 * business records, and half-built drafts and per-minute counters don't belong there.
 * A Durable Object runs one request at a time per name, with strongly consistent storage.
 *
 * Naming (tenant isolation): the name is built only from the verified company and user,
 * `org:<orgId>:user:<userId>`, never from tool input.
 */
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant.js";

/** Write-tool calls allowed per user per minute. */
export const WRITE_RATE_LIMIT = 30;
export const WRITE_RATE_WINDOW_MS = 60_000;
/** A draft untouched this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Mirrors create_purchase_order's input limits, so a draft can always be submitted. */
export const MAX_DRAFT_LINES = 50;
export const MAX_LINE_QUANTITY = 100_000;

export interface DraftLine {
  sku: string;
  quantity: number;
}

export interface PoDraft {
  supplier_id: string | null;
  note: string;
  lines: DraftLine[];
  /** Bumped on every change, so submit clears only the draft it actually saved. */
  version: number;
  created_at: number;
  updated_at: number;
}

export interface DraftChange {
  supplier_id?: string;
  note?: string;
  /** Quantities are added to lines already in the draft; a negative quantity reduces one. */
  lines?: DraftLine[];
}

export type DraftUpdateResult =
  | { ok: true; draft: PoDraft; expires_at: number }
  | { ok: false; code: "TOO_MANY_LINES" | "QUANTITY_TOO_LARGE"; message: string };

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retry_after_seconds: number;
  retry_at: number;
}

const DRAFT_KEY = "po_draft";
const RATE_KEY = "write_calls";

export class UserState extends DurableObject<Env> {
  /** Exact sliding-window rate limit. Storage calls run behind input gates, so no race. */
  async checkWriteRateLimit(
    now: number = Date.now(),
    limit: number = WRITE_RATE_LIMIT,
    windowMs: number = WRITE_RATE_WINDOW_MS
  ): Promise<RateLimitResult> {
    const calls = ((await this.ctx.storage.get<number[]>(RATE_KEY)) ?? []).filter((t) => t > now - windowMs);
    if (calls.length >= limit) {
      const retryAt = calls[0]! + windowMs;
      await this.ctx.storage.put(RATE_KEY, calls);
      return {
        allowed: false,
        limit,
        remaining: 0,
        retry_after_seconds: Math.max(1, Math.ceil((retryAt - now) / 1000)),
        retry_at: retryAt,
      };
    }
    calls.push(now);
    await this.ctx.storage.put(RATE_KEY, calls);
    await this.ensureAlarm(now + windowMs);
    return { allowed: true, limit, remaining: limit - calls.length, retry_after_seconds: 0, retry_at: now };
  }

  async getDraft(): Promise<PoDraft | null> {
    return (await this.ctx.storage.get<PoDraft>(DRAFT_KEY)) ?? null;
  }

  /** Merges a change into the draft. A line whose quantity reaches 0 or less is removed. */
  async updateDraft(change: DraftChange, now: number = Date.now()): Promise<DraftUpdateResult> {
    const existing = await this.getDraft();
    const draft: PoDraft = existing
      ? { ...existing, lines: existing.lines.map((l) => ({ ...l })) }
      : { supplier_id: null, note: "", lines: [], version: 0, created_at: now, updated_at: now };

    if (change.supplier_id) draft.supplier_id = change.supplier_id;
    if (change.note !== undefined) draft.note = change.note;

    for (const line of change.lines ?? []) {
      const current = draft.lines.find((l) => l.sku === line.sku);
      if (current) {
        current.quantity += line.quantity;
      } else if (line.quantity > 0) {
        draft.lines.push({ sku: line.sku, quantity: line.quantity });
      }
      const after = draft.lines.find((l) => l.sku === line.sku);
      if (after && after.quantity > MAX_LINE_QUANTITY) {
        return {
          ok: false,
          code: "QUANTITY_TOO_LARGE",
          message: `${line.sku} would reach ${after.quantity}; the maximum per line is ${MAX_LINE_QUANTITY}. Nothing was changed.`,
        };
      }
    }
    draft.lines = draft.lines.filter((l) => l.quantity > 0);

    if (draft.lines.length > MAX_DRAFT_LINES) {
      return {
        ok: false,
        code: "TOO_MANY_LINES",
        message: `A draft can hold at most ${MAX_DRAFT_LINES} products. Nothing was changed; submit or clear the draft first.`,
      };
    }

    draft.version += 1;
    draft.updated_at = now;
    await this.ctx.storage.put(DRAFT_KEY, draft);
    const expiresAt = now + DRAFT_TTL_MS;
    await this.ensureAlarm(expiresAt);
    return { ok: true, draft, expires_at: expiresAt };
  }

  async clearDraft(): Promise<boolean> {
    const had = (await this.getDraft()) !== null;
    await this.ctx.storage.delete(DRAFT_KEY);
    return had;
  }

  /** Clears the draft only if it is still the version that was submitted. */
  async clearDraftIfVersion(version: number): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft || draft.version !== version) return false;
    await this.ctx.storage.delete(DRAFT_KEY);
    return true;
  }

  /** Clears an abandoned draft and old rate-limit entries, then frees storage when empty. */
  async alarm(): Promise<void> {
    const now = Date.now();
    let nextWake: number | null = null;

    const draft = await this.getDraft();
    if (draft) {
      const expiresAt = draft.updated_at + DRAFT_TTL_MS;
      if (expiresAt <= now) await this.ctx.storage.delete(DRAFT_KEY);
      else nextWake = expiresAt;
    }

    const calls = ((await this.ctx.storage.get<number[]>(RATE_KEY)) ?? []).filter((t) => t > now - WRITE_RATE_WINDOW_MS);
    if (calls.length > 0) {
      await this.ctx.storage.put(RATE_KEY, calls);
      const rateWake = calls[calls.length - 1]! + WRITE_RATE_WINDOW_MS;
      nextWake = nextWake === null ? rateWake : Math.min(nextWake, rateWake);
    } else {
      await this.ctx.storage.delete(RATE_KEY);
    }

    if (nextWake !== null) await this.ctx.storage.setAlarm(nextWake);
    else await this.ctx.storage.deleteAll();
  }

  private async ensureAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current < at) await this.ctx.storage.setAlarm(at);
  }
}

/** The signed-in user's own UserState object, named only from verified identity. */
export function getUserState(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">
): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(tenant, "user")));
}
