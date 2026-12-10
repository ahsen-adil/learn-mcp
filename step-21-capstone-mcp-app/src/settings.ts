/**
 * Per-company settings and the supplier catalog, cached in Workers KV (Extra: fast, slightly stale data).
 *
 * Neon is the source of truth. KV keeps a copy for a few minutes, keyed by company
 * (org:<orgId>:settings, org:<orgId>:suppliers), so the settings every tool reads (currency,
 * approval threshold) and the supplier list don't cost a database round trip on each call.
 * Writes go to Neon first, then replace (or delete) the cached copy, so the writer sees
 * the change at once; other locations may see the old value for up to a minute, which
 * is fine for settings and supplier terms.
 */
import { getTenantDb, type TenantTxn } from "./db.js";
import { tenantKey, type TenantContext } from "./tenant.js";

export interface CompanySettings {
  currency: string;
  approval_threshold: number;
}

export interface Supplier {
  supplier_id: string;
  name: string;
  email: string | null;
  lead_time_days: number;
  payment_terms: string;
  min_order_value: number;
  notes: string;
  product_count: number;
}

export const DEFAULT_SETTINGS: CompanySettings = { currency: "USD", approval_threshold: 1000 };
export const SETTINGS_TTL_SECONDS = 300;
export const SUPPLIERS_TTL_SECONDS = 300;

export function settingsKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "settings");
}

export function suppliersKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "suppliers");
}

export async function readSettingsFromDb(sql: TenantTxn): Promise<CompanySettings> {
  const rows = await sql<{ currency: string; approval_threshold: string }>`
    SELECT currency, approval_threshold FROM company_settings`;
  const row = rows[0];
  return row ? { currency: row.currency, approval_threshold: Number(row.approval_threshold) } : { ...DEFAULT_SETTINGS };
}

export async function getCompanySettings(env: Env, tenant: TenantContext): Promise<CompanySettings & { cached: boolean }> {
  const key = settingsKey(tenant);
  try {
    const cached = await env.SETTINGS_KV.get<CompanySettings>(key, { type: "json", cacheTtl: 60 });
    if (cached) return { ...cached, cached: true };
  } catch {
    // KV is a cache: if it fails, read Neon.
  }
  const settings = await getTenantDb(env, tenant).transaction((sql) => readSettingsFromDb(sql));
  await env.SETTINGS_KV.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_TTL_SECONDS }).catch(() => {});
  return { ...settings, cached: false };
}

export async function updateCompanySettings(
  env: Env,
  tenant: TenantContext,
  change: Partial<CompanySettings>
): Promise<CompanySettings> {
  const settings = await getTenantDb(env, tenant).transaction(async (sql) => {
    const current = await readSettingsFromDb(sql);
    const next = { ...current, ...change };
    await sql`
      INSERT INTO company_settings (org_id, currency, approval_threshold, updated_at, updated_by)
      VALUES (${tenant.orgId}, ${next.currency}, ${next.approval_threshold}, now(), ${tenant.userId})
      ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency,
        approval_threshold = EXCLUDED.approval_threshold, updated_at = now(), updated_by = EXCLUDED.updated_by`;
    return next;
  });
  await env.SETTINGS_KV.put(settingsKey(tenant), JSON.stringify(settings), { expirationTtl: SETTINGS_TTL_SECONDS });
  return settings;
}

export async function readSuppliersFromDb(sql: TenantTxn): Promise<Supplier[]> {
  const rows = await sql<Record<string, unknown>>`
    SELECT s.supplier_id, s.name, s.email, s.lead_time_days, s.payment_terms, s.min_order_value, s.notes,
           count(p.sku)::int AS product_count
    FROM suppliers s
    LEFT JOIN products p ON p.org_id = s.org_id AND p.supplier_id = s.supplier_id AND p.active
    GROUP BY s.org_id, s.supplier_id
    ORDER BY s.name`;
  return rows.map((r) => ({
    supplier_id: String(r.supplier_id),
    name: String(r.name),
    email: r.email === null ? null : String(r.email),
    lead_time_days: Number(r.lead_time_days),
    payment_terms: String(r.payment_terms),
    min_order_value: Number(r.min_order_value),
    notes: String(r.notes ?? ""),
    product_count: Number(r.product_count),
  }));
}

/** The supplier catalog, from KV when fresh. */
export async function getSuppliers(env: Env, tenant: TenantContext): Promise<{ suppliers: Supplier[]; cached: boolean }> {
  const key = suppliersKey(tenant);
  try {
    const cached = await env.SETTINGS_KV.get<Supplier[]>(key, { type: "json", cacheTtl: 60 });
    if (cached) return { suppliers: cached, cached: true };
  } catch {
    // fall through to Neon
  }
  const suppliers = await getTenantDb(env, tenant).transaction((sql) => readSuppliersFromDb(sql));
  await env.SETTINGS_KV.put(key, JSON.stringify(suppliers), { expirationTtl: SUPPLIERS_TTL_SECONDS }).catch(() => {});
  return { suppliers, cached: false };
}

/** Called after any write that changes suppliers or their product counts. */
export async function invalidateSuppliers(env: Env, tenant: TenantContext): Promise<void> {
  await env.SETTINGS_KV.delete(suppliersKey(tenant)).catch(() => {});
}
