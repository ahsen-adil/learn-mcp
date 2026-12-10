import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { registerTools } from "../src/tools.js";
import { registerReportTasks } from "../src/report-tasks.js";
import { registerEvents } from "../src/event-tools.js";
import type { TenantContext } from "../src/tenant.js";
// @ts-expect-error raw JSON import
import evalSetRaw from "../evals/tool-evals.json?raw";

// Step 17: the eval set is only useful if every tool it expects really exists. This test
// registers the server's tools exactly as src/index.ts does, collects their names, and
// checks the eval set against them. A renamed tool fails here before any model is called.

type EvalCase = {
  id: string;
  persona: string;
  prompt: string;
  expected_tool: string;
  expected_widget: string | null;
};
const evalSet = JSON.parse(evalSetRaw as string) as { widgets: string[]; cases: EvalCase[] };

/** A stand-in McpServer that records tool names and ignores everything else. */
function recordingServer() {
  const names = new Set<string>();
  const nop: any = new Proxy(function () {}, {
    get: (_target, prop) =>
      prop === "registerTool" ? (name: string) => (names.add(name), {}) : nop,
    apply: () => nop,
  });
  return { server: nop, names };
}

const tenant = { userId: "user_catalog", orgId: "org_catalog", role: "admin" } as unknown as TenantContext;

describe("Tool catalog and eval set", () => {
  const { server, names } = recordingServer();
  registerTools(server, env, tenant);
  registerReportTasks(server, env, tenant);
  registerEvents(server, env, tenant);

  it("registers the tools the bootcamp server is expected to have", () => {
    expect(names.size).toBeGreaterThanOrEqual(28);
    for (const required of ["list_orders", "get_sales_summary", "create_order", "submit_draft", "generate_sales_report"]) {
      expect(names.has(required), `missing tool ${required}`).toBe(true);
    }
  });

  it("has 30 cases, 15 for a sales manager and 15 for staff, with unique IDs", () => {
    expect(evalSet.cases).toHaveLength(30);
    expect(evalSet.cases.filter((c) => c.persona === "sales-manager")).toHaveLength(15);
    expect(evalSet.cases.filter((c) => c.persona === "staff")).toHaveLength(15);
    expect(new Set(evalSet.cases.map((c) => c.id)).size).toBe(30);
  });

  it("expects only tools that the server registers", () => {
    const missing = evalSet.cases.filter((c) => !names.has(c.expected_tool)).map((c) => `${c.id}:${c.expected_tool}`);
    expect(missing).toEqual([]);
  });

  it("expects only widgets that exist (or none)", () => {
    for (const c of evalSet.cases) {
      if (c.expected_widget !== null) {
        expect(evalSet.widgets, `case ${c.id}`).toContain(c.expected_widget);
      }
    }
  });
});
