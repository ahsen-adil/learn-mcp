/**
 * PlanUsage widget (step 20): the company's plan and this month's usage, from get_my_plan.
 *
 * Deliberately NO checkout in here: no card fields, no payment form, no embedded Stripe.
 * An upgrade button asks the host to open a signed /billing/upgrade link in the user's
 * browser (standard MCP Apps openLink), where the server re-checks the user's role and
 * sends them to Stripe's own page. The plan changes only when Stripe's webhook says so;
 * "Refresh" calls get_my_plan again to show it.
 */
import React, { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { extractPayload, useMcpApp } from "../shared/useMcpApp";
import { Banner, KpiRow, Panel, WidgetHeader } from "../shared/library";

interface PlanPayload {
  success: boolean;
  plan?: { id: string; name: string; price: string; status: string; paid_until: string | null };
  usage?: { period: string; used: number; limit: number; remaining: number; percent: number; resets_at: string };
  can_manage_billing?: boolean;
  upgrades?: Array<{ plan: string; name: string; price: string; monthly_units: number; upgrade_url: string | null }>;
  recent_checkouts?: Array<{ plan: string; status: string; created_at: string }>;
  error?: { code: string; message: string };
}

const APP_INFO = { name: "StockroomPlanUsage", version: "1.0.0" };

function UsageBar(props: { percent: number }) {
  const pct = Math.min(100, Math.max(0, props.percent));
  const color = pct >= 90 ? "var(--color-text-danger, #b91c1c)" : pct >= 70 ? "var(--color-text-warning, #b45309)" : "var(--color-text-success, #15803d)";
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-label="Share of this month's plan used"
      style={{ height: 10, borderRadius: 6, background: "var(--color-background-secondary, #e5e7eb)", overflow: "hidden", margin: "8px 0" }}
    >
      <div style={{ width: `${pct}%`, height: "100%", background: color, transition: "width .3s" }} />
    </div>
  );
}

function PlanUsageApp() {
  const { app, data, setData, error } = useMcpApp<PlanPayload>(APP_INFO);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!app) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await app.callServerTool({ name: "get_my_plan", arguments: {} });
      const parsed = extractPayload<PlanPayload>(res);
      if (parsed.data) setData(parsed.data);
      if (parsed.isError) setNotice(parsed.data?.error?.message ?? "Could not refresh the plan.");
    } catch {
      setNotice("Could not refresh the plan.");
    } finally {
      setBusy(false);
    }
  }, [app, setData]);

  const openUpgrade = useCallback(
    async (url: string) => {
      if (!app) return;
      const res = await app.openLink({ url });
      setNotice(
        res?.isError
          ? `Your app could not open the link. Copy it into your browser: ${url}`
          : "Stripe's checkout opened in your browser. When you have paid, press Refresh."
      );
    },
    [app]
  );

  if (error && !data) return <Banner tone="error">{error}</Banner>;
  if (!data) return <p className="muted">Loading your plan…</p>;
  if (!data.success || !data.plan || !data.usage) {
    return <Banner tone="error">{data.error?.message ?? "The plan could not be loaded."}</Banner>;
  }

  const { plan, usage } = data;
  return (
    <div className="widget">
      <WidgetHeader title={`${plan.name} plan`} subtitle={`${plan.price}${plan.paid_until ? ` · paid until ${plan.paid_until.slice(0, 10)}` : ""}`}>
        <button type="button" className="btn btn-sm" onClick={refresh} disabled={busy}>
          {busy ? "Refreshing…" : "Refresh"}
        </button>
      </WidgetHeader>

      {plan.status !== "active" && <Banner tone="warn">Subscription status: {plan.status}</Banner>}
      {usage.percent >= 100 && <Banner tone="error">This month's limit is used up. Tools that use units are paused until {usage.resets_at.slice(0, 10)} or an upgrade.</Banner>}

      <Panel title={`Usage in ${usage.period}`} subtitle={`Resets on ${usage.resets_at.slice(0, 10)}`}>
        <UsageBar percent={usage.percent} />
        <KpiRow
          items={[
            { label: "Units used", value: usage.used, format: "number" },
            { label: "Monthly limit", value: usage.limit, format: "number" },
            { label: "Remaining", value: usage.remaining, format: "number" },
          ]}
        />
      </Panel>

      {(data.upgrades?.length ?? 0) > 0 && (
        <Panel
          title="Upgrade"
          subtitle={data.can_manage_billing ? "Payment happens on Stripe's page in your browser, never in this chat." : "Only an owner or admin of your company can upgrade."}
        >
          <div className="toolbar" role="group" aria-label="Upgrade options">
            {data.upgrades!.map((u) => (
              <button
                key={u.plan}
                type="button"
                className="btn btn-primary"
                disabled={!u.upgrade_url}
                onClick={() => u.upgrade_url && openUpgrade(u.upgrade_url)}
                title={u.upgrade_url ? "Opens Stripe Checkout in your browser" : "Ask an owner or admin"}
              >
                {u.name}: {u.price} · {u.monthly_units.toLocaleString("en-US")} units
              </button>
            ))}
          </div>
        </Panel>
      )}

      {notice && <Banner tone="success">{notice}</Banner>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsageApp />);
