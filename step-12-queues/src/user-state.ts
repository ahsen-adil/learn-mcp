/**
 * UserState: one Durable Object per signed-in user, per company.
 *
 * Why a Durable Object (and not KV, Neon or Worker memory)?
 * - The MCP handler is stateless (createMcpHandler): any Worker copy may answer the
 *   next tool call, so nothing can live in Worker memory (book lesson 17.4).
 * - KV can be up to a minute stale, so two parallel calls could both read an old
 *   rate-limit count and both slip through.
 * - Neon is the source of truth for business records; short-lived drafts and
 *   per-minute counters don't belong there.
 * A Durable Object is a single named instance with its own storage. Every request
 * for the same name reaches the same object, so reads and writes are strongly
 * consistent, and the runtime runs its methods one at a time per object.
 *
 * Naming rule (tenant isolation): the object's name is built ONLY from the verified
 * company and user IDs with tenantObjectName() -> `org:<orgId>:user:<userId>`.
 * No tool input is ever used to pick an object, so one user can never open
 * another user's (or another company's) draft.
 *
 * This is deliberately NOT the old McpAgent pattern (one Durable Object per MCP
 * session that holds the whole protocol connection). The MCP layer here stays
 * stateless; the object holds only application state behind the verified identity.
 */
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant.js";

/** Writes allowed per user in one sliding window. */
export const WRITE_RATE_LIMIT = 20;
/** Sliding window length for the write rate limit. */
export const WRITE_RATE_WINDOW_MS = 60_000;
/** A draft left untouched this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** Limits that mirror create_order's input schema, so a draft can always be submitted. */
export const MAX_DRAFT_LINES = 50;
export const MAX_LINE_QUANTITY = 10_000;

export interface DraftLine {
  product_id: string;
  quantity: number;
}

export interface DraftOrder {
  customer_id: string | null;
  order_date: string | null;
  lines: DraftLine[];
  /** Bumped on every change, so submit_draft clears only the draft it actually saved. */
  version: number;
  created_at: number;
  updated_at: number;
}

export interface DraftChange {
  customer_id?: string;
  order_date?: string;
  lines?: DraftLine[];
}

export type DraftUpdateResult =
  | { ok: true; draft: DraftOrder; expires_at: number }
  | { ok: false; code: "TOO_MANY_LINES" | "QUANTITY_TOO_LARGE"; message: string };

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the oldest call leaves the window (0 when allowed). */
  retry_after_seconds: number;
  /** Epoch ms when the next write will be accepted (now when allowed). */
  retry_at: number;
}

const DRAFT_KEY = "draft";
const RATE_KEY = "write_calls";

export class UserState extends DurableObject<Env> {
  // ---------------------------------------------------------------------------
  // Rate limit: exact sliding window of the last N write timestamps.
  //
  // Storage calls inside a Durable Object are protected by input/output gates:
  // no other request can run in between our read and our write, so two parallel
  // tool calls can't both see "19" and both pass.
  // ---------------------------------------------------------------------------
  async checkWriteRateLimit(
    now: number = Date.now(),
    limit: number = WRITE_RATE_LIMIT,
    windowMs: number = WRITE_RATE_WINDOW_MS
  ): Promise<RateLimitResult> {
    const calls = ((await this.ctx.storage.get<number[]>(RATE_KEY)) ?? []).filter(
      (t) => t > now - windowMs
    );

    if (calls.length >= limit) {
      // calls is sorted oldest-first; a slot frees when the oldest call ages out.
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
    return {
      allowed: true,
      limit,
      remaining: limit - calls.length,
      retry_after_seconds: 0,
      retry_at: now,
    };
  }

  // ---------------------------------------------------------------------------
  // Draft order built over several tool calls.
  // ---------------------------------------------------------------------------
  async getDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;
  }

  /**
   * Merges a change into the draft: sets customer/date if given, and adds line
   * quantities (adding a product already in the draft increases its quantity).
   */
  async addToDraft(change: DraftChange, now: number = Date.now()): Promise<DraftUpdateResult> {
    const existing = await this.getDraft();
    const draft: DraftOrder = existing
      ? { ...existing, lines: existing.lines.map((l) => ({ ...l })) }
      : { customer_id: null, order_date: null, lines: [], version: 0, created_at: now, updated_at: now };

    if (change.customer_id) draft.customer_id = change.customer_id;
    if (change.order_date) draft.order_date = change.order_date;

    for (const line of change.lines ?? []) {
      const current = draft.lines.find((l) => l.product_id === line.product_id);
      if (current) {
        current.quantity += line.quantity;
        if (current.quantity > MAX_LINE_QUANTITY) {
          return {
            ok: false,
            code: "QUANTITY_TOO_LARGE",
            message: `${line.product_id} would reach ${current.quantity} units; the maximum per line is ${MAX_LINE_QUANTITY}. Nothing was changed.`,
          };
        }
      } else {
        draft.lines.push({ product_id: line.product_id, quantity: line.quantity });
      }
    }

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

  /** Removes the draft. Returns whether there was one. */
  async clearDraft(): Promise<boolean> {
    const had = (await this.getDraft()) !== null;
    await this.ctx.storage.delete(DRAFT_KEY);
    return had;
  }

  /**
   * Clears the draft only if it is still the version that was submitted.
   * If the user added another line while the order was being saved, that newer
   * draft is kept instead of silently thrown away.
   */
  async clearDraftIfVersion(version: number): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft || draft.version !== version) return false;
    await this.ctx.storage.delete(DRAFT_KEY);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Alarm: clean-up of stale state.
  //
  // An object with no requests and no pending alarm is evicted from memory; its
  // storage stays on disk. The alarm wakes it once, even with no traffic, so a
  // draft abandoned for 24 hours is cleared without anyone calling a tool.
  // ---------------------------------------------------------------------------
  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = await this.getDraft();
    let nextWake: number | null = null;

    if (draft) {
      const expiresAt = draft.updated_at + DRAFT_TTL_MS;
      if (expiresAt <= now) {
        await this.ctx.storage.delete(DRAFT_KEY);
      } else {
        nextWake = expiresAt;
      }
    }

    const calls = ((await this.ctx.storage.get<number[]>(RATE_KEY)) ?? []).filter(
      (t) => t > now - WRITE_RATE_WINDOW_MS
    );
    if (calls.length > 0) {
      await this.ctx.storage.put(RATE_KEY, calls);
      const rateWake = calls[calls.length - 1]! + WRITE_RATE_WINDOW_MS;
      nextWake = nextWake === null ? rateWake : Math.min(nextWake, rateWake);
    } else {
      await this.ctx.storage.delete(RATE_KEY);
    }

    if (nextWake !== null) {
      await this.ctx.storage.setAlarm(nextWake);
    } else {
      // Nothing left: free the object's storage entirely.
      await this.ctx.storage.deleteAll();
    }
  }

  /**
   * Keeps exactly one alarm, set for the latest moment some state may expire.
   * The alarm handler re-checks everything and reschedules, so waking "late" is
   * fine; waking early is harmless too.
   */
  private async ensureAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current < at) {
      await this.ctx.storage.setAlarm(at);
    }
  }
}

/**
 * Returns the signed-in user's own UserState object.
 *
 * The name comes from the verified token's company and user (tenantObjectName),
 * never from tool input. Two users with the same user ID in different companies
 * get different names, so they never share an object.
 */
export function getUserState(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">
): DurableObjectStub<UserState> {
  const id = env.USER_STATE.idFromName(tenantObjectName(tenant, "user"));
  return env.USER_STATE.get(id);
}
