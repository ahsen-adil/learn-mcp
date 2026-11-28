import { describe, it, expect } from "vitest";
import worker from "../src/index.js";

describe("learn-mcp-step-01 worker", () => {
  it("returns 404 for non-/mcp routes", async () => {
    const req = new Request("http://localhost/", { method: "GET" });
    const res = await worker.fetch(req, {} as Env, {} as ExecutionContext);
    expect(res.status).toBe(404);
  });

  it("lists available tools via /mcp", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await worker.fetch(req, {} as Env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("greet");
    expect(body).toContain("get_time");
  });

  it("executes get_time tool with default UTC", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "get_time",
          arguments: {},
        },
      }),
    });

    const res = await worker.fetch(req, {} as Env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("UTC");
  });

  it("handles 20 concurrent greet calls without cross-request state contamination", async () => {
    const names = Array.from(
      { length: 20 },
      (_, i) => `User_${i}_${Math.random().toString(36).substring(2, 7)}`
    );

    const responses = await Promise.all(
      names.map(async (name, index) => {
        const req = new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "localhost",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: index + 100,
            method: "tools/call",
            params: {
              name: "greet",
              arguments: { name },
            },
          }),
        });

        const res = await worker.fetch(req, {} as Env, {} as ExecutionContext);
        const text = await res.text();
        return { name, text, status: res.status };
      })
    );

    for (const { name, text, status } of responses) {
      expect(status).toBe(200);
      expect(text).toContain(`Hello, ${name}! Welcome to Stockroom.`);
    }
  });
});
