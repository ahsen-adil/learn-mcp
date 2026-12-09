/**
 * Step 12 unit tests: CSV parsing, batching and row validation (no database).
 */
import { describe, it, expect } from "vitest";
import {
  CsvImportError,
  MAX_IMPORT_ROWS,
  MAX_LINES_PER_ORDER,
  ROWS_PER_MESSAGE,
  importBatchMessageSchema,
  parseCsvRecords,
  parseOrdersCsv,
  retryDelaySeconds,
  splitIntoBatches,
  validateRowFields,
  type ImportRow,
} from "../src/imports.js";

const HEADER = "order_id,customer_id,order_date,product_id,quantity";

function row(n: number, overrides: Partial<ImportRow> = {}): ImportRow {
  return {
    row_number: n,
    order_id: `ORD-${n}`,
    customer_id: "CUST-1",
    order_date: "2025-03-14",
    product_id: "PROD-1",
    quantity: "2",
    ...overrides,
  };
}

describe("CSV parsing", () => {
  it("handles quotes, escaped quotes, CRLF and blank lines", () => {
    const recs = parseCsvRecords('a,"b,c","say ""hi"""\r\n\r\n1,2,3\n');
    expect(recs).toEqual([
      ["a", "b,c", 'say "hi"'],
      ["1", "2", "3"],
    ]);
  });

  it("rejects an unterminated quote", () => {
    expect(() => parseCsvRecords('a,"b\n1,2')).toThrow(CsvImportError);
  });

  it("accepts the columns in any order, case and with a BOM", () => {
    const rows = parseOrdersCsv(`﻿Quantity, Product_ID ,order_date,customer_id,order_id\n3,PROD-1,2025-01-02,CUST-1,ORD-9`);
    expect(rows).toEqual([
      { row_number: 1, order_id: "ORD-9", customer_id: "CUST-1", order_date: "2025-01-02", product_id: "PROD-1", quantity: "3" },
    ]);
  });

  it("explains a bad header", () => {
    try {
      parseOrdersCsv("order_id,customer,order_date,product_id,qty\nx,y,z,w,1");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CsvImportError);
      const e = err as CsvImportError;
      expect(e.code).toBe("CSV_BAD_HEADER");
      expect(e.message).toContain("missing column(s): customer_id, quantity");
      expect(e.message).toContain("unknown column(s): customer, qty");
    }
  });

  it("rejects an empty file, a header-only file and too many rows", () => {
    expect(() => parseOrdersCsv("   \n")).toThrow(/empty/);
    expect(() => parseOrdersCsv(HEADER)).toThrow(/no data rows/);
    const big = [HEADER, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `O-${i},C,2025-01-01,P,1`)].join("\n");
    expect(() => parseOrdersCsv(big)).toThrow(/limit per import/);
  });

  it("flags a row with the wrong number of columns instead of rejecting the file", () => {
    const rows = parseOrdersCsv(`${HEADER}\nORD-1,CUST-1,2025-01-01,PROD-1\nORD-2,CUST-1,2025-01-01,PROD-1,1`);
    expect(rows[0].parse_error).toMatch(/Expected 5 columns but found 4/);
    expect(rows[1].parse_error).toBeUndefined();
  });
});

describe("splitting into queue messages", () => {
  it("makes batches of at most 50 rows", () => {
    const rows = Array.from({ length: 120 }, (_, i) => row(i + 1));
    const batches = splitIntoBatches(rows);
    expect(batches.map((b) => b.length)).toEqual([ROWS_PER_MESSAGE, ROWS_PER_MESSAGE, 20]);
    expect(batches.flat().map((r) => r.row_number)).toEqual(rows.map((r) => r.row_number));
  });

  it("never splits one order across two messages, even when its rows are not adjacent", () => {
    const rows = [
      ...Array.from({ length: 48 }, (_, i) => row(i + 1)),
      row(49, { order_id: "BIG" }),
      row(50, { order_id: "BIG", product_id: "PROD-2" }),
      row(51, { order_id: "X" }),
      row(52, { order_id: "BIG", product_id: "PROD-3" }),
    ];
    const batches = splitIntoBatches(rows);
    const holder = batches.filter((b) => b.some((r) => r.order_id === "BIG"));
    expect(holder).toHaveLength(1);
    expect(holder[0].filter((r) => r.order_id === "BIG")).toHaveLength(3);
  });

  it("carries at most MAX_LINES_PER_ORDER + 1 lines of an oversized order", () => {
    const rows = Array.from({ length: 70 }, (_, i) => row(i + 1, { order_id: "HUGE", product_id: `P-${i}` }));
    const batches = splitIntoBatches(rows);
    expect(batches.flat()).toHaveLength(MAX_LINES_PER_ORDER + 1);
  });

  it("produces messages that pass the consumer's schema", () => {
    const [rows] = splitIntoBatches(Array.from({ length: 51 }, (_, i) => row(i + 1, { order_id: "ONE", product_id: `P${i}` })));
    const parsed = importBatchMessageSchema.safeParse({
      kind: "order-import-batch",
      version: 1,
      envelope: { orgId: "org_a", userId: "user_a", requestId: "req" },
      importId: "imp_x",
      batchNumber: 1,
      totalBatches: 1,
      rows,
    });
    expect(parsed.success).toBe(true);
  });
});

describe("row validation", () => {
  it("accepts a good row", () => {
    expect(validateRowFields(row(1))).toBeNull();
  });

  it.each([
    [{ parse_error: "Expected 5 columns but found 4." }, "BAD_COLUMN_COUNT"],
    [{ customer_id: "" }, "MISSING_FIELD"],
    [{ order_id: "ORD 1; DROP" }, "INVALID_ORDER_ID"],
    [{ order_date: "2025-02-30" }, "INVALID_DATE"],
    [{ order_date: "14/03/2025" }, "INVALID_DATE"],
    [{ quantity: "0" }, "INVALID_QUANTITY"],
    [{ quantity: "2.5" }, "INVALID_QUANTITY"],
    [{ quantity: "-3" }, "INVALID_QUANTITY"],
    [{ quantity: "10001" }, "INVALID_QUANTITY"],
  ] as const)("rejects %o with %s", (overrides, code) => {
    expect(validateRowFields(row(1, overrides as Partial<ImportRow>))?.code).toBe(code);
  });

  it("backs off retries and caps the wait", () => {
    expect([1, 2, 3, 4, 5, 9].map(retryDelaySeconds)).toEqual([10, 20, 40, 80, 160, 300]);
  });
});
