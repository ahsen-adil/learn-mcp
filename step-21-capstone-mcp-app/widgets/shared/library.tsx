/**
 * The Stockroom Inventory widget library: small parts shared by the four screens.
 *
 * Colours come only from the host's theme variables (theme.css), so the widgets look
 * native in Claude and ChatGPT, light or dark. All text is rendered by React as text,
 * never as HTML, so a product name or note containing markup can't run.
 */
import React from "react";
import "./theme.css";
import "./library.css";

export function money(value: number, currency = "USD"): string {
  try {
    return value.toLocaleString("en-US", { style: "currency", currency, maximumFractionDigits: 2 });
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}

export function num(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function WidgetHeader(props: { title: string; subtitle?: string; children?: React.ReactNode }) {
  return (
    <header className="widget-header">
      <div>
        <h1 className="widget-title">{props.title}</h1>
        {props.subtitle && <p className="widget-subtitle">{props.subtitle}</p>}
      </div>
      {props.children && <div className="toolbar">{props.children}</div>}
    </header>
  );
}

export function Banner(props: { tone: "error" | "warn" | "success"; children: React.ReactNode }) {
  return (
    <div role={props.tone === "error" ? "alert" : "status"} className={`banner banner-${props.tone}`}>
      {props.children}
    </div>
  );
}

export function Kpi(props: { label: string; value: string; tone?: "good" | "warn" | "bad" }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{props.label}</div>
      <div className={`kpi-value${props.tone ? ` lib-tone-${props.tone}` : ""}`}>{props.value}</div>
    </div>
  );
}

const PILL: Record<string, string> = {
  ok: "good",
  received: "good",
  approved: "good",
  low: "warn",
  pending_approval: "warn",
  out: "bad",
  cancelled: "neutral",
};

export function StatusPill(props: { status: string }) {
  return <span className={`lib-pill lib-pill-${PILL[props.status] ?? "neutral"}`}>{props.status.replace("_", " ")}</span>;
}

export function Panel(props: { title: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <section className={`card lib-panel${props.wide ? " lib-span" : ""}`}>
      <div className="lib-panel-head">
        <h2 className="lib-panel-title">{props.title}</h2>
      </div>
      <div className="lib-panel-body">{props.children}</div>
    </section>
  );
}

/** Paired weekly columns (stock in vs stock out). */
export function FlowChart(props: { points: { label: string; a: number; b: number }[]; aLabel: string; bLabel: string }) {
  const max = Math.max(1, ...props.points.flatMap((p) => [p.a, p.b]));
  return (
    <div className="lib-columns" role="img" aria-label={`${props.aLabel} and ${props.bLabel} by week`}>
      <div className="lib-columns-plot">
        {props.points.map((p) => (
          <div className="lib-col" key={p.label} title={`${p.label}: ${props.aLabel} ${p.a}, ${props.bLabel} ${p.b}`}>
            <div className="lib-col-bar-wrap lib-pair">
              <div className="lib-col-bar" style={{ height: `${(p.a / max) * 100}%` }} />
              <div className="lib-col-bar lib-col-bar-b" style={{ height: `${(p.b / max) * 100}%` }} />
            </div>
            <div className="lib-col-label">{p.label.slice(5)}</div>
          </div>
        ))}
      </div>
      <div className="lib-legend">
        <span className="lib-swatch" /> {props.aLabel} <span className="lib-swatch lib-swatch-b" /> {props.bLabel}
      </div>
    </div>
  );
}

export function Bars(props: { items: { label: string; value: number; display: string }[] }) {
  const max = Math.max(1, ...props.items.map((i) => i.value));
  return (
    <div className="lib-bars">
      {props.items.map((i) => (
        <div className="lib-bar-row" key={i.label}>
          <div className="lib-bar-meta">
            <span className="lib-bar-label">{i.label}</span>
            <span className="lib-bar-val">{i.display}</span>
          </div>
          <div className="lib-track">
            <div className="lib-fill" style={{ width: `${(i.value / max) * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function Empty(props: { children: React.ReactNode }) {
  return <div className="empty-state">{props.children}</div>;
}
