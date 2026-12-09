import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { extractPayload, useMcpApp } from "../shared/useMcpApp";

interface CustomerOption {
  customer_id: string;
  name: string;
  city: string;
}

interface ProductOption {
  product_id: string;
  name: string;
  category_name: string;
  list_price: number;
}

interface OrderFormData {
  customers: CustomerOption[];
  products: ProductOption[];
  suggested_order_id: string;
  default_order_date: string;
  prefill?: {
    customer_id?: string;
    product_id?: string;
    order_date?: string;
  };
}

interface OrderLineInput {
  product_id: string;
  quantity: number;
}

interface CreateOrderResult {
  success: boolean;
  order: {
    order_id: string;
    customer_id: string;
    order_date: string;
    line_count: number;
    order_total: number;
    lines: Array<{
      line_number: number;
      product_id: string;
      product_name: string;
      unit_price: number;
      quantity: number;
      line_total: number;
    }>;
  } | null;
  error: {
    error_code: string;
    message: string;
  } | null;
}

const APP_INFO = { name: "StockroomOrderForm", version: "1.0.0" };

function formatCurrency(value: number): string {
  return `$${Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function OrderFormApp() {
  const { app, data, error } = useMcpApp<OrderFormData>(APP_INFO);

  const [orderId, setOrderId] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<OrderLineInput[]>([{ product_id: "", quantity: 1 }]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<CreateOrderResult["order"]>(null);

  useEffect(() => {
    if (!data) return;
    setOrderId((prev) => prev || data.suggested_order_id);
    setOrderDate((prev) => prev || data.prefill?.order_date || data.default_order_date);
    setCustomerId((prev) => prev || data.prefill?.customer_id || data.customers[0]?.customer_id || "");
    setLines((prev) => {
      if (prev.length === 1 && !prev[0].product_id) {
        const defaultProd = data.prefill?.product_id || data.products[0]?.product_id || "";
        return [{ product_id: defaultProd, quantity: 1 }];
      }
      return prev;
    });
  }, [data]);

  const productMap = useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const p of data?.products ?? []) {
      map.set(p.product_id, p);
    }
    return map;
  }, [data]);

  const estimatedTotal = useMemo(() => {
    return lines.reduce((sum, l) => {
      const prod = productMap.get(l.product_id);
      return sum + (prod ? prod.list_price * (l.quantity || 0) : 0);
    }, 0);
  }, [lines, productMap]);

  function addLine() {
    const used = new Set(lines.map((l) => l.product_id));
    const nextProd = data?.products.find((p) => !used.has(p.product_id)) ?? data?.products[0];
    setLines((prev) => [...prev, { product_id: nextProd?.product_id ?? "", quantity: 1 }]);
  }

  function removeLine(index: number) {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== index)));
  }

  function updateLine(index: number, patch: Partial<OrderLineInput>) {
    setLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!app || submitting) return;

    setSubmitError(null);

    const seen = new Set<string>();
    for (const l of lines) {
      if (!l.product_id) {
        setSubmitError("Every line item must select a product.");
        return;
      }
      if (seen.has(l.product_id)) {
        setSubmitError(`Duplicate product ${l.product_id}. Combine quantities into one line.`);
        return;
      }
      seen.add(l.product_id);
    }

    setSubmitting(true);
    try {
      const res = await app.callServerTool({
        name: "create_order",
        arguments: {
          order_id: orderId.trim(),
          customer_id: customerId,
          order_date: orderDate,
          lines: lines.map((l) => ({
            product_id: l.product_id,
            quantity: Math.max(1, Math.floor(Number(l.quantity) || 1)),
          })),
        },
      });

      const parsed = extractPayload<CreateOrderResult>(res);
      if (parsed.parseError || !parsed.data) {
        setSubmitError(parsed.parseError ?? "Unexpected response from create_order.");
        return;
      }

      if (!parsed.data.success || !parsed.data.order) {
        setSubmitError(
          parsed.data.error
            ? `${parsed.data.error.error_code}: ${parsed.data.error.message}`
            : "Order could not be created."
        );
        return;
      }

      setCreatedOrder(parsed.data.order);
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text: `Order ${parsed.data.order.order_id} was created via OrderForm for customer ${parsed.data.order.customer_id} totaling ${formatCurrency(parsed.data.order.order_total)}.`,
          },
        ],
      });
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Failed to submit order.");
    } finally {
      setSubmitting(false);
    }
  }

  function handleResetForNewOrder() {
    setCreatedOrder(null);
    setSubmitError(null);
    const rand = Math.floor(1000 + Math.random() * 9000);
    const year = new Date().getFullYear();
    setOrderId(`ORD-${year}-${rand}`);
  }

  return (
    <main className="widget-shell">
      <style>{`
        .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
        .field { display: flex; flex-direction: column; gap: 4px; }
        .field label { font-size: 11.5px; font-weight: 600; color: var(--sub); }
        .lines-wrap { display: flex; flex-direction: column; gap: 8px; }
        .line-row {
          display: grid;
          grid-template-columns: 1fr 84px auto;
          gap: 8px;
          align-items: center;
        }
        .form-footer {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding-top: 8px;
          border-top: 1px solid var(--line);
        }
      `}</style>

      <header className="widget-header">
        <div>
          <h1 className="widget-title">New Sales Order</h1>
          <p className="widget-subtitle">
            Catalog prices are snapshotted server-side when the order is created.
          </p>
        </div>
      </header>

      {error && (
        <div role="alert" className="banner banner-error">
          {error}
        </div>
      )}

      {!data ? (
        <div className="card empty-state">Loading customers and catalog…</div>
      ) : createdOrder ? (
        <section className="card" style={{ padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
          <div className="banner banner-success" role="status">
            Order <strong>{createdOrder.order_id}</strong> created for{" "}
            <strong>{createdOrder.customer_id}</strong> on {createdOrder.order_date}.
          </div>
          <ul style={{ margin: 0, paddingLeft: "18px" }}>
            {createdOrder.lines.map((l) => (
              <li key={l.line_number}>
                {l.product_name} ({l.product_id}) × {l.quantity} @ {formatCurrency(l.unit_price)} ={" "}
                <strong>{formatCurrency(l.line_total)}</strong>
              </li>
            ))}
          </ul>
          <div className="form-footer">
            <strong>Order total: {formatCurrency(createdOrder.order_total)}</strong>
            <div className="toolbar">
              <button type="button" className="btn" onClick={handleResetForNewOrder}>
                Create another
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  app?.sendMessage({
                    role: "user",
                    content: [{ type: "text", text: `Show updated orders list including ${createdOrder.order_id}.` }],
                  })
                }
              >
                View in Orders Table
              </button>
            </div>
          </div>
        </section>
      ) : (
        <form className="card" style={{ padding: "14px", display: "flex", flexDirection: "column", gap: "12px" }} onSubmit={handleSubmit}>
          {submitError && (
            <div role="alert" className="banner banner-error">
              {submitError}
            </div>
          )}

          <div className="form-grid">
            <div className="field">
              <label htmlFor="order-id">Order ID</label>
              <input
                id="order-id"
                className="input mono"
                required
                pattern="[A-Za-z0-9\-]+"
                maxLength={32}
                value={orderId}
                onChange={(e) => setOrderId(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="customer-id">Customer</label>
              <select
                id="customer-id"
                className="select"
                required
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
              >
                {data.customers.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {c.name} ({c.city})
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="order-date">Order Date</label>
              <input
                id="order-date"
                className="input"
                type="date"
                required
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
              />
            </div>
          </div>

          <div className="lines-wrap">
            <div className="widget-header">
              <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--sub)" }}>Line Items</span>
              <button type="button" className="btn btn-sm" onClick={addLine}>
                + Add line
              </button>
            </div>

            {lines.map((line, idx) => (
              <div key={idx} className="line-row">
                <select
                  aria-label={`Product for line ${idx + 1}`}
                  className="select"
                  value={line.product_id}
                  onChange={(e) => updateLine(idx, { product_id: e.target.value })}
                >
                  {data.products.map((p) => (
                    <option key={p.product_id} value={p.product_id}>
                      {p.name} ({formatCurrency(p.list_price)})
                    </option>
                  ))}
                </select>

                <input
                  aria-label={`Quantity for line ${idx + 1}`}
                  className="input num"
                  type="number"
                  min={1}
                  max={10000}
                  required
                  value={line.quantity}
                  onChange={(e) => updateLine(idx, { quantity: Number(e.target.value) })}
                />

                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => removeLine(idx)}
                  disabled={lines.length <= 1}
                  aria-label={`Remove line ${idx + 1}`}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>

          <div className="form-footer">
            <span>
              Estimated total: <strong>{formatCurrency(estimatedTotal)}</strong>
            </span>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "Creating order…" : "Create Order"}
            </button>
          </div>
        </form>
      )}
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <OrderFormApp />
    </React.StrictMode>
  );
}
