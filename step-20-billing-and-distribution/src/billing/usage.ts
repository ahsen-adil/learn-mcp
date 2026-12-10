/**
 * Step 20: CompanyUsage, one Durable Object per company, named `org:<orgId>`.
 *
 * Why a Durable Object: every tool call of every user of a company must be counted
 * against one shared monthly allowance, exactly, across every Worker copy. KV can be a
 * minute stale (two calls would both read 249 and both pass); Neon would need a row lock
 * on every call. A Durable Object runs its methods one at a time, so twenty parallel
 * calls are counted one after another and the twenty-first unit is never handed out.
 *
 * Naming rule (tenant isolation): the name comes only from the verified company ID
 * (tenantObjectName(tenant, "org")), so one company's usage never counts against
 * another's, and no tool input can choose the object.
 *
 * The object also caches the company's plan (source of truth: company_plans in Neon),
 * so a tool call doesn't need a database round trip. The Stripe webhook pushes every
 * change here with a version; the cache also expires after PLAN_CACHE_TTL_MS as a
 * safety net in case a push was lost.
 */
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "../tenant.js";
import { isPlanId, usagePeriod, type PlanId } from "./plans.js";

export const PLAN_CACHE_TTL_MS = 5 * 60_000;
/** Months of usage history kept (for get_my_plan and support questions). */
const HISTORY_MONTHS = 13;

interface CachedPlan {
  plan: PlanId;
  /** Monotonic version (Stripe event.created of the last applied change, 0 = default). */
  version: number;
  loadedAt: number;
}

export interface ConsumeResult {
  allowed: boolean;
  period: string;
  used: number;
  limit: number;
  remaining: number;
  requested: number;
}

const PLAN_KEY = "plan";
const usageKey = (period: string) => `usage:${period}`;

export class CompanyUsage extends DurableObject<Env> {
  /** The cached plan, or null when it is missing or older than the TTL. */
  async getCachedPlan(now: number = Date.now()): Promise<{ plan: PlanId; version: number } | null> {
    const cached = await this.ctx.storage.get<CachedPlan>(PLAN_KEY);
    if (!cached || now - cached.loadedAt > PLAN_CACHE_TTL_MS) return null;
    return { plan: cached.plan, version: cached.version };
  }

  /**
   * Stores the plan unless a newer version is already cached (an older push arriving
   * late never undoes a newer one). Returns the plan now in effect.
   */
  async setPlan(plan: PlanId, version: number, now: number = Date.now()): Promise<PlanId> {
    if (!isPlanId(plan)) throw new Error("Unknown plan");
    const cached = await this.ctx.storage.get<CachedPlan>(PLAN_KEY);
    if (cached && cached.version > version) {
      // Keep the newer plan, but note that it was confirmed just now.
      await this.ctx.storage.put(PLAN_KEY, { ...cached, loadedAt: now });
      return cached.plan;
    }
    await this.ctx.storage.put(PLAN_KEY, { plan, version, loadedAt: now });
    return plan;
  }

  /**
   * Checks and records `units` for the current month in one step. Nothing is recorded
   * when the call would go past the limit.
   */
  async consume(units: number, limit: number, now: number = Date.now()): Promise<ConsumeResult> {
    const period = usagePeriod(now);
    const used = (await this.ctx.storage.get<number>(usageKey(period))) ?? 0;
    if (used + units > limit) {
      return { allowed: false, period, used, limit, remaining: Math.max(0, limit - used), requested: units };
    }
    const next = used + units;
    await this.ctx.storage.put(usageKey(period), next);
    await this.pruneHistory(period);
    return { allowed: true, period, used: next, limit, remaining: limit - next, requested: units };
  }

  /** Gives units back when a call failed before doing its work (never below zero). */
  async release(units: number, period: string): Promise<number> {
    const used = (await this.ctx.storage.get<number>(usageKey(period))) ?? 0;
    const next = Math.max(0, used - units);
    await this.ctx.storage.put(usageKey(period), next);
    return next;
  }

  async getUsage(now: number = Date.now()): Promise<{ period: string; used: number }> {
    const period = usagePeriod(now);
    return { period, used: (await this.ctx.storage.get<number>(usageKey(period))) ?? 0 };
  }

  private async pruneHistory(current: string): Promise<void> {
    const keys = [...(await this.ctx.storage.list({ prefix: "usage:" })).keys()].sort();
    const stale = keys.slice(0, Math.max(0, keys.length - HISTORY_MONTHS)).filter((k) => k !== usageKey(current));
    if (stale.length) await this.ctx.storage.delete(stale);
  }
}

/** The company's own usage object. The name comes only from the verified company ID. */
export function getCompanyUsage(env: Env, tenant: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyUsage> {
  return env.COMPANY_USAGE.get(env.COMPANY_USAGE.idFromName(tenantObjectName({ orgId: tenant.orgId, userId: "-" }, "org")));
}
