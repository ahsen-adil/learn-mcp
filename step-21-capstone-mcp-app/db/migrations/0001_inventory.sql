-- Stockroom Inventory: business schema (Neon Postgres), normalized to 3NF.
--
-- Every table carries org_id and every key starts with it, so a row can only ever
-- reference rows of the same company (composite foreign keys).
--
-- Stock on hand is NOT stored: it is the sum of stock_movements, exposed by the
-- stock_levels view. Storing it as well would be a derived value that can drift
-- (a 3NF violation in spirit), and the movement history is what auditors ask for.

CREATE TABLE IF NOT EXISTS company_settings (
  org_id              text PRIMARY KEY,
  currency            char(3)        NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  -- Purchase orders above this total wait for a manager's approval.
  approval_threshold  numeric(12, 2) NOT NULL DEFAULT 1000 CHECK (approval_threshold >= 0),
  updated_at          timestamptz    NOT NULL DEFAULT now(),
  updated_by          text
);

CREATE TABLE IF NOT EXISTS suppliers (
  org_id          text NOT NULL,
  supplier_id     text NOT NULL CHECK (supplier_id ~ '^[A-Z0-9-]{2,20}$'),
  name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  email           text CHECK (email IS NULL OR char_length(email) <= 254),
  lead_time_days  integer NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms   text NOT NULL DEFAULT 'Net 30' CHECK (char_length(payment_terms) <= 200),
  min_order_value numeric(12, 2) NOT NULL DEFAULT 0 CHECK (min_order_value >= 0),
  -- Free text written by people: always returned to the model fenced as untrusted data.
  notes           text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2000),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  org_id        text NOT NULL,
  sku           text NOT NULL CHECK (sku ~ '^[A-Z0-9-]{2,32}$'),
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  category      text NOT NULL DEFAULT 'General' CHECK (char_length(category) BETWEEN 1 AND 60),
  unit          text NOT NULL DEFAULT 'each' CHECK (char_length(unit) BETWEEN 1 AND 20),
  unit_cost     numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point integer NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty   integer NOT NULL DEFAULT 1 CHECK (reorder_qty > 0),
  supplier_id   text,
  active        boolean NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, sku),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  org_id       text NOT NULL,
  po_id        text NOT NULL CHECK (po_id ~ '^PO-[A-Z0-9]{6,12}$'),
  supplier_id  text NOT NULL,
  status       text NOT NULL CHECK (status IN ('pending_approval', 'approved', 'received', 'cancelled')),
  note         text NOT NULL DEFAULT '' CHECK (char_length(note) <= 1000),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  approved_by  text,
  approved_at  timestamptz,
  received_at  timestamptz,
  cancelled_at timestamptz,
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  org_id    text NOT NULL,
  po_id     text NOT NULL,
  line_no   integer NOT NULL CHECK (line_no > 0),
  sku       text NOT NULL,
  quantity  integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The price agreed on this order: a historical fact, not a copy of products.unit_cost.
  unit_cost numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, sku),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, sku) REFERENCES products (org_id, sku)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  org_id          text NOT NULL,
  movement_id     bigint GENERATED ALWAYS AS IDENTITY,
  sku             text NOT NULL,
  quantity_change integer NOT NULL CHECK (quantity_change BETWEEN -1000000 AND 1000000),
  reason          text NOT NULL CHECK (reason IN ('receipt', 'sale', 'adjustment', 'count', 'return', 'damage')),
  po_id           text,
  note            text NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, sku) REFERENCES products (org_id, sku),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  CHECK (quantity_change <> 0 OR reason = 'count')
);

-- Receiving a purchase order twice (a retry, a double click) can never double the stock.
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_one_receipt_per_po_line
  ON stock_movements (org_id, po_id, sku) WHERE reason = 'receipt' AND po_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_movements_sku_idx ON stock_movements (org_id, sku, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_created_idx ON stock_movements (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS purchase_orders_status_idx ON purchase_orders (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS products_supplier_idx ON products (org_id, supplier_id);

-- security_invoker: the view runs with the CALLER's rights, so row-level security on
-- products and stock_movements still applies through it.
CREATE OR REPLACE VIEW stock_levels WITH (security_invoker = true) AS
SELECT p.org_id, p.sku, p.name, p.category, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty,
       p.supplier_id, p.active,
       COALESCE(SUM(m.quantity_change), 0)::integer AS on_hand
FROM products p
LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.sku = p.sku
GROUP BY p.org_id, p.sku;
