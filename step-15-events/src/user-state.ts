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

// -----------------------------------------------------------------------------
// Step 15: event subscriptions and delivery state.
// -----------------------------------------------------------------------------

/** A webhook subscription made with events/subscribe. Lives only in its user's object. */
export interface WebhookSubscription {
  /** Derived from (company, user, url, event name, arguments): never accepted as input. */
  id: string;
  name: string;
  url: string;
  /** whsec_… secret the client chose; used to sign every POST. Never returned to clients. */
  secret: string;
  created_at: number;
  /** Epoch ms: the subscription lapses unless refreshed (events/subscribe again) before this. */
  refresh_before: number;
  last_delivery_at: number | null;
  last_error: string | null;
  failed_since: number | null;
}

/** Public view of a subscription (no secret). */
export type WebhookSubscriptionView = Omit<WebhookSubscription, "secret">;

export interface AcceptEventResult {
  status: "accepted" | "duplicate" | "not_subscribed";
  subscriptionIds: string[];
}

/** At most this many webhook subscriptions per user. */
export const MAX_WEBHOOK_SUBSCRIPTIONS = 10;
/** How many accepted event IDs and delivered webhook IDs each object remembers. */
const SEEN_LIMIT = 500;

const SUBS_KEY = "event_subscriptions";
const SEEN_EVENTS_KEY = "event_seen_ids";
const THRESHOLDS_KEY = "event_threshold_sent"; // { "YYYY-MM": highest threshold notified }
const DELIVERED_KEY = "event_delivered_webhooks";
const VERIFIED_KEY = "event_verified_urls"; // url -> verified at (challenge handshake cache)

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
  // Step 15: event subscriptions.
  //
  // This object is named org:<orgId>:user:<userId>, so a subscription made here can
  // only ever receive events that the consumer fans out to THIS company's members.
  // ---------------------------------------------------------------------------
  private async subs(now: number = Date.now()): Promise<WebhookSubscription[]> {
    const all = (await this.ctx.storage.get<WebhookSubscription[]>(SUBS_KEY)) ?? [];
    return all.filter((s) => s.refresh_before > now);
  }

  /** Creates or refreshes a subscription (events/subscribe is an idempotent upsert). */
  async upsertWebhookSubscription(
    sub: Pick<WebhookSubscription, "id" | "name" | "url" | "secret" | "refresh_before">,
    now: number = Date.now()
  ): Promise<{ ok: true; subscription: WebhookSubscriptionView } | { ok: false; code: "TOO_MANY_SUBSCRIPTIONS" }> {
    const current = await this.subs(now);
    const existing = current.find((s) => s.id === sub.id);
    if (!existing && current.length >= MAX_WEBHOOK_SUBSCRIPTIONS) return { ok: false, code: "TOO_MANY_SUBSCRIPTIONS" };
    const next: WebhookSubscription = existing
      ? { ...existing, secret: sub.secret, refresh_before: sub.refresh_before }
      : { ...sub, created_at: now, last_delivery_at: null, last_error: null, failed_since: null };
    const others = current.filter((s) => s.id !== sub.id);
    await this.ctx.storage.put(SUBS_KEY, [...others, next]);
    await this.ensureAlarm(next.refresh_before);
    const { secret: _secret, ...view } = next;
    return { ok: true, subscription: view };
  }

  async listWebhookSubscriptions(now: number = Date.now()): Promise<WebhookSubscriptionView[]> {
    return (await this.subs(now)).map(({ secret: _secret, ...view }) => view);
  }

  async removeSubscription(id: string): Promise<boolean> {
    const all = (await this.ctx.storage.get<WebhookSubscription[]>(SUBS_KEY)) ?? [];
    const rest = all.filter((s) => s.id !== id);
    await this.ctx.storage.put(SUBS_KEY, rest);
    return rest.length !== all.length;
  }

  /** Used when the user leaves the company: nothing more is delivered to them. */
  async removeAllSubscriptions(): Promise<number> {
    const all = (await this.ctx.storage.get<WebhookSubscription[]>(SUBS_KEY)) ?? [];
    await this.ctx.storage.delete(SUBS_KEY);
    return all.length;
  }

  /** The URL and secret to deliver to, or null if the subscription ended or lapsed. */
  async getWebhookTarget(id: string, now: number = Date.now()): Promise<{ url: string; secret: string; name: string } | null> {
    const sub = (await this.subs(now)).find((s) => s.id === id);
    return sub ? { url: sub.url, secret: sub.secret, name: sub.name } : null;
  }

  /** Challenge handshake cache, per URL, so refreshing a subscription doesn't re-challenge. */
  async isUrlVerified(url: string): Promise<boolean> {
    const verified = (await this.ctx.storage.get<Record<string, number>>(VERIFIED_KEY)) ?? {};
    return url in verified;
  }

  async markUrlVerified(url: string, now: number = Date.now()): Promise<void> {
    const verified = (await this.ctx.storage.get<Record<string, number>>(VERIFIED_KEY)) ?? {};
    verified[url] = now;
    await this.ctx.storage.put(VERIFIED_KEY, verified);
  }

  /**
   * Fan-out asks: "here is an event for your company; do you want it?" Runs one at a
   * time per object, so two copies of the same event can't both be accepted.
   * - not_subscribed: no live webhook subscription for this event name.
   * - duplicate: this event ID was already accepted, or (for a threshold) this month
   *   was already notified at this threshold or a higher one.
   * - accepted: returns the subscriptions to deliver to.
   */
  async acceptEvent(
    event: { eventId: string; name: string; data: Record<string, unknown> },
    now: number = Date.now()
  ): Promise<AcceptEventResult> {
    const matching = (await this.subs(now)).filter((s) => s.name === event.name);
    if (matching.length === 0) return { status: "not_subscribed", subscriptionIds: [] };

    const seen = (await this.ctx.storage.get<string[]>(SEEN_EVENTS_KEY)) ?? [];
    if (seen.includes(event.eventId)) return { status: "duplicate", subscriptionIds: [] };

    if (event.name === "sales.threshold_reached") {
      const month = String(event.data.month ?? "");
      const threshold = Number(event.data.threshold ?? 0);
      const sent = (await this.ctx.storage.get<Record<string, number>>(THRESHOLDS_KEY)) ?? {};
      if (month && (sent[month] ?? -1) >= threshold) return { status: "duplicate", subscriptionIds: [] };
      sent[month] = threshold;
      // Keep the last 24 months only.
      const months = Object.keys(sent).sort().slice(-24);
      await this.ctx.storage.put(THRESHOLDS_KEY, Object.fromEntries(months.map((m) => [m, sent[m]!])));
    }

    await this.ctx.storage.put(SEEN_EVENTS_KEY, [...seen, event.eventId].slice(-SEEN_LIMIT));
    return { status: "accepted", subscriptionIds: matching.map((s) => s.id) };
  }

  /** Undo acceptEvent when the webhook messages could not be queued (the batch retries). */
  async forgetEvent(eventId: string): Promise<void> {
    const seen = (await this.ctx.storage.get<string[]>(SEEN_EVENTS_KEY)) ?? [];
    await this.ctx.storage.put(SEEN_EVENTS_KEY, seen.filter((id) => id !== eventId));
    // A forgotten threshold event may be accepted again: clear the month's marker.
    const m = /^evt_threshold_(\d{4}-\d{2})_/.exec(eventId);
    if (m) {
      const sent = (await this.ctx.storage.get<Record<string, number>>(THRESHOLDS_KEY)) ?? {};
      delete sent[m[1]!];
      await this.ctx.storage.put(THRESHOLDS_KEY, sent);
    }
  }

  async wasWebhookDelivered(webhookId: string): Promise<boolean> {
    const delivered = (await this.ctx.storage.get<string[]>(DELIVERED_KEY)) ?? [];
    return delivered.includes(webhookId);
  }

  async markWebhookDelivered(webhookId: string, _now: number = Date.now()): Promise<void> {
    const delivered = (await this.ctx.storage.get<string[]>(DELIVERED_KEY)) ?? [];
    if (!delivered.includes(webhookId)) {
      await this.ctx.storage.put(DELIVERED_KEY, [...delivered, webhookId].slice(-SEEN_LIMIT));
    }
  }

  /** deliveryStatus for events/subscribe refreshes. error null = success. */
  async recordDeliveryResult(id: string, now: number, error: string | null): Promise<void> {
    const all = (await this.ctx.storage.get<WebhookSubscription[]>(SUBS_KEY)) ?? [];
    const sub = all.find((s) => s.id === id);
    if (!sub) return;
    if (error === null) {
      sub.last_delivery_at = now;
      sub.last_error = null;
      sub.failed_since = null;
    } else {
      sub.last_error = error;
      sub.failed_since = sub.failed_since ?? now;
    }
    await this.ctx.storage.put(SUBS_KEY, all);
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

    // Step 15: drop lapsed subscriptions; keep the object alive while any remain.
    const allSubs = (await this.ctx.storage.get<WebhookSubscription[]>(SUBS_KEY)) ?? [];
    const liveSubs = allSubs.filter((s) => s.refresh_before > now);
    if (liveSubs.length !== allSubs.length) await this.ctx.storage.put(SUBS_KEY, liveSubs);
    if (liveSubs.length > 0) {
      const subWake = Math.min(...liveSubs.map((s) => s.refresh_before));
      nextWake = nextWake === null ? subWake : Math.min(nextWake, subWake);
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
