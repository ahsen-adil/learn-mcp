import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { extractPayload, useMcpApp } from "../shared/useMcpApp";

interface OrderRow {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  customer_city: string;
  item_count: number;
  order_total: number;
}

interface ListOrdersData {
  orders: OrderRow[];
  next_cursor: string | null;
  has_more: boolean;
  total_returned: number;
  truncated?: boolean;
}

interface ListOrdersInput {
  start_date?: string;
  end_date?: string;
  customer_id?: string;
  product_id?: string;
  limit?: number;
}

type SortKey = "order_date" | "order_id" | "customer_name" | "item_count" | "order_total";

const APP_INFO = { name: "StockroomOrdersTable", version: "1.0.0" };

function formatCurrency(value: number): string {
  return `$${Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function OrdersTableApp() {
  const { app, data, setData, toolInput, error } = useMcpApp<ListOrdersData, ListOrdersInput>(
    APP_INFO
  );
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("order_date");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [loadingMore, setLoadingMore] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const orders = data?.orders ?? [];

  const filteredAndSorted = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? orders.filter(
          (o) =>
            o.order_id.toLowerCase().includes(q) ||
            o.customer_name.toLowerCase().includes(q) ||
            o.customer_city.toLowerCase().includes(q) ||
            o.customer_id.toLowerCase().includes(q)
        )
      : orders;

    return [...filtered].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      let cmp = 0;
      if (typeof av === "number" && typeof bv === "number") {
        cmp = av - bv;
      } else {
        cmp = String(av).localeCompare(String(bv));
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [orders, search, sortKey, sortDir]);

  const totalValueInView = useMemo(
    () => filteredAndSorted.reduce((sum, o) => sum + Number(o.order_total || 0), 0),
    [filteredAndSorted]
  );

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "order_date" || key === "order_total" ? "desc" : "asc");
    }
  }

  async function handleLoadMore() {
    if (!app || !data?.next_cursor || loadingMore) return;
    setLoadingMore(true);
    setActionError(null);
    try {
      const res = await app.callServerTool({
        name: "list_orders",
        arguments: {
          ...(toolInput ?? {}),
          cursor: data.next_cursor,
        },
      });
      const parsed = extractPayload<ListOrdersData>(res);
      if (parsed.parseError || !parsed.data) {
        setActionError(parsed.parseError ?? "Failed to load next page.");
        return;
      }
      const existingIds = new Set(data.orders.map((o) => o.order_id));
      const nextOrders = parsed.data.orders.filter((o) => !existingIds.has(o.order_id));
      setData({
        ...parsed.data,
        orders: [...data.orders, ...nextOrders],
        total_returned: data.orders.length + nextOrders.length,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to load next page.");
    } finally {
      setLoadingMore(false);
    }
  }

  function handleInspectOrder(order: OrderRow) {
    if (!app) return;
    app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Tell me more about order ${order.order_id} for ${order.customer_name} (${formatCurrency(order.order_total)} on ${order.order_date}).`,
        },
      ],
    });
  }

  const sortIndicator = (key: SortKey) => {
    if (sortKey !== key) return "";
    return sortDir === "asc" ? " ▲" : " ▼";
  };

  return (
    <main className="widget-shell">
      <style>{`
        .orders-table-wrap { overflow-x: auto; }
        table.orders-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
        .orders-table th, .orders-table td {
          padding: 8px 10px;
          border-bottom: 1px solid var(--line);
          text-align: left;
          white-space: nowrap;
        }
        .orders-table th {
          font-size: 11px;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.04em;
          color: var(--sub);
          background: var(--surface-alt);
        }
        .orders-table th button {
          all: unset;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .orders-table th button:focus-visible {
          outline: 2px solid var(--accent);
          border-radius: 3px;
        }
        .orders-table tbody tr:last-child td { border-bottom: none; }
        .orders-table tbody tr:hover { background: var(--surface-hover); }
        .orders-footer {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 12px;
          color: var(--sub);
        }
      `}</style>

      <header className="widget-header">
        <div>
          <h1 className="widget-title">Customer Orders</h1>
          <p className="widget-subtitle">
            {data
              ? `${filteredAndSorted.length} of ${orders.length} loaded · ${formatCurrency(totalValueInView)} total`
              : "Waiting for order results…"}
          </p>
        </div>
        <div className="toolbar">
          <label htmlFor="order-search" className="sr-only">
            Filter loaded orders
          </label>
          <input
            id="order-search"
            className="input"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by ID, customer, city…"
          />
        </div>
      </header>

      {error && (
        <div role="alert" className="banner banner-error">
          {error}
        </div>
      )}
      {actionError && (
        <div role="alert" className="banner banner-error">
          {actionError}
        </div>
      )}
      {data?.truncated && (
        <div role="status" className="banner banner-warn">
          Result was trimmed to stay within the host payload limit. Narrow your date or customer filter to see all rows.
        </div>
      )}

      <div className="card orders-table-wrap">
        {!data ? (
          <div className="empty-state">Loading orders…</div>
        ) : filteredAndSorted.length === 0 ? (
          <div className="empty-state">No orders match the current filter.</div>
        ) : (
          <table className="orders-table">
            <caption className="sr-only">Company sales orders</caption>
            <thead>
              <tr>
                <th
                  scope="col"
                  aria-sort={sortKey === "order_id" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                >
                  <button type="button" onClick={() => toggleSort("order_id")}>
                    Order ID{sortIndicator("order_id")}
                  </button>
                </th>
                <th
                  scope="col"
                  aria-sort={sortKey === "order_date" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                >
                  <button type="button" onClick={() => toggleSort("order_date")}>
                    Date{sortIndicator("order_date")}
                  </button>
                </th>
                <th
                  scope="col"
                  aria-sort={sortKey === "customer_name" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                >
                  <button type="button" onClick={() => toggleSort("customer_name")}>
                    Customer{sortIndicator("customer_name")}
                  </button>
                </th>
                <th scope="col">City</th>
                <th
                  scope="col"
                  className="num"
                  aria-sort={sortKey === "item_count" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                >
                  <button type="button" onClick={() => toggleSort("item_count")}>
                    Items{sortIndicator("item_count")}
                  </button>
                </th>
                <th
                  scope="col"
                  className="num"
                  aria-sort={sortKey === "order_total" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                >
                  <button type="button" onClick={() => toggleSort("order_total")}>
                    Total{sortIndicator("order_total")}
                  </button>
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredAndSorted.map((order) => (
                <tr key={order.order_id}>
                  <td className="mono">{order.order_id}</td>
                  <td>{order.order_date}</td>
                  <td>
                    <div>{order.customer_name}</div>
                    <div className="mono" style={{ color: "var(--sub)", fontSize: "11px" }}>
                      {order.customer_id}
                    </div>
                  </td>
                  <td>{order.customer_city}</td>
                  <td className="num">{order.item_count}</td>
                  <td className="num" style={{ fontWeight: 600 }}>
                    {formatCurrency(order.order_total)}
                  </td>
                  <td className="num">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => handleInspectOrder(order)}
                      aria-label={`Ask about order ${order.order_id}`}
                    >
                      Ask
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {data && (
        <footer className="orders-footer">
          <span>
            {data.has_more ? "More orders available on server." : "All matching orders loaded."}
          </span>
          {data.has_more && data.next_cursor && (
            <button
              type="button"
              className="btn"
              onClick={handleLoadMore}
              disabled={loadingMore}
            >
              {loadingMore ? "Loading…" : "Load next page"}
            </button>
          )}
        </footer>
      )}
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <OrdersTableApp />
    </React.StrictMode>
  );
}
