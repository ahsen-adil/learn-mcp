/**
 * Step 15 unit tests: event helpers that need no database.
 */
import { describe, it, expect } from "vitest";
import {
  cleanText,
  decodeCursor,
  encodeCursor,
  eventRetryDelaySeconds,
  nextActionsFor,
  orderEventId,
  parseWebhookSecret,
  thresholdEventId,
  webhookUrlProblem,
} from "../src/events.js";

const SECRET = "test-secret-at-least-32-chars-long-for-vitest-runner";

describe("Step 15: cursors", () => {
  it("round-trips within a company", async () => {
    const c = await encodeCursor(SECRET, "org_a", 42);
    expect(c).toMatch(/^c1\.42\.[A-Za-z0-9_-]{22}$/);
    expect(await decodeCursor(SECRET, "org_a", c)).toBe(42);
  });

  it("is rejected by another company, and when edited", async () => {
    const c = await encodeCursor(SECRET, "org_a", 42);
    expect(await decodeCursor(SECRET, "org_b", c)).toBeNull();
    expect(await decodeCursor(SECRET, "org_a", c.replace("c1.42.", "c1.41."))).toBeNull();
    expect(await decodeCursor(SECRET, "org_a", "garbage")).toBeNull();
  });
});

describe("Step 15: event IDs are deterministic (dedup)", () => {
  it("derives IDs from the order, and from month + threshold", () => {
    expect(orderEventId("ORD-1")).toBe("evt_order_created_ORD-1");
    expect(thresholdEventId("2026-11", 10000)).toBe("evt_threshold_2026-11_1000000");
    expect(thresholdEventId("2026-11", 10000)).toBe(thresholdEventId("2026-11", 10000));
    expect(thresholdEventId("2026-11", 12000)).not.toBe(thresholdEventId("2026-11", 10000));
  });
});

describe("Step 15: payload hygiene", () => {
  it("cleans user text before it reaches a model", () => {
    expect(cleanText("  Ayesha\n\u0000Traders‮ ")).toBe("Ayesha Traders");
    expect(cleanText("x".repeat(200))).toHaveLength(80);
  });

  it("suggests a report task and a widget for a threshold event", () => {
    const actions = nextActionsFor("sales.threshold_reached", { month: "2026-02" });
    expect(actions.map((a) => a.tool)).toEqual(["generate_sales_report", "get_sales_summary"]);
    expect(actions[1]!.arguments).toMatchObject({ start_date: "2026-02-01", end_date: "2026-02-28" });
    expect(nextActionsFor("order.created", { order_date: "2026-02-03" })[0]).toMatchObject({ tool: "list_orders" });
  });
});

describe("Step 15: webhook safety", () => {
  it("accepts only public https URLs", () => {
    expect(webhookUrlProblem("https://hooks.example.com/x")).toBeNull();
    for (const bad of [
      "http://hooks.example.com/x",
      "https://user:pw@hooks.example.com/x",
      "https://localhost/x",
      "https://printer.local/x",
      "https://127.0.0.1/x",
      "https://10.0.0.1/x",
      "https://172.20.1.1/x",
      "https://192.168.1.1/x",
      "https://169.254.169.254/latest",
      "https://[::1]/x",
      "https://hooks.example.com:8443/x",
      "not a url",
    ]) {
      expect(webhookUrlProblem(bad), bad).not.toBeNull();
    }
  });

  it("requires a whsec_ secret of 24 to 64 bytes", () => {
    const b64 = (n: number) => btoa("k".repeat(n));
    expect(parseWebhookSecret(`whsec_${b64(32)}`)).not.toBeNull();
    expect(parseWebhookSecret(`whsec_${b64(16)}`)).toBeNull();
    expect(parseWebhookSecret(`whsec_${b64(80)}`)).toBeNull();
    expect(parseWebhookSecret(b64(32))).toBeNull();
  });

  it("backs off over about 15 minutes", () => {
    expect([1, 2, 3, 4, 5, 6].map(eventRetryDelaySeconds)).toEqual([10, 30, 90, 270, 810, 900]);
  });
});
