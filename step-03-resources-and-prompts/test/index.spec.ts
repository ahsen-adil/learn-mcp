import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";

describe("learn-mcp-step-03 notes tools", () => {
  const headers = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
  };

  it("returns 404 for non-/mcp routes", async () => {
    const req = new Request("http://localhost/", { method: "GET" });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(404);
  });

  it("lists available tools via /mcp including all 4 notes tools", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("list_notes");
    expect(body).toContain("get_note");
    expect(body).toContain("create_note");
    expect(body).toContain("delete_note");
  });

  it("creates, retrieves, lists, and deletes a note through tools/call with structuredContent", async () => {
    // 1. Create a note
    const createReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: {
            title: "Meeting with Karachi Foods",
            content: "Ali requested a wholesale discount quote by Friday.",
            category: "sales",
          },
        },
      }),
    });

    const createRes = await worker.fetch(createReq, env, {} as ExecutionContext);
    expect(createRes.status).toBe(200);
    const createBody = await createRes.text();
    expect(createBody).toContain("Meeting with Karachi Foods");
    expect(createBody).toContain("structuredContent");
    const match = createBody.match(/(note_[a-zA-Z0-9_-]+)/);
    expect(match).not.toBeNull();
    const noteId = match![1];

    // 2. Get the note
    const getReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: noteId },
        },
      }),
    });
    const getRes = await worker.fetch(getReq, env, {} as ExecutionContext);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.text();
    expect(getBody).toContain("Ali requested a wholesale discount quote");
    expect(getBody).toContain("structuredContent");

    // 3. List notes filtered by category
    const listReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "list_notes",
          arguments: { category: "sales" },
        },
      }),
    });
    const listRes = await worker.fetch(listReq, env, {} as ExecutionContext);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.text();
    expect(listBody).toContain(noteId);
    expect(listBody).toContain("structuredContent");

    // 4. Delete the note
    const delReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "delete_note",
          arguments: { id: noteId },
        },
      }),
    });
    const delRes = await worker.fetch(delReq, env, {} as ExecutionContext);
    expect(delRes.status).toBe(200);
    const delBody = await delRes.text();
    expect(delBody).toContain("Permanently deleted note");
    expect(delBody).toContain('"deleted":true');

    // 5. Confirm note is deleted
    const verifyReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: noteId },
        },
      }),
    });
    const getAgainRes = await worker.fetch(verifyReq, env, {} as ExecutionContext);
    const getAgainBody = await getAgainRes.text();
    expect(getAgainBody).toContain("not found");
  });

  it("handles 20 concurrent note creations in KV without collisions", async () => {
    const titles = Array.from(
      { length: 20 },
      (_, i) => `Concurrent Note ${i} - ${Math.random().toString(36).slice(2, 6)}`
    );

    const responses = await Promise.all(
      titles.map(async (title, idx) => {
        const req = new Request("http://localhost/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 100 + idx,
            method: "tools/call",
            params: {
              name: "create_note",
              arguments: {
                title,
                content: `Test content for ${title}`,
                category: "general",
              },
            },
          }),
        });

        const res = await worker.fetch(req, env, {} as ExecutionContext);
        const text = await res.text();
        return { title, text, status: res.status };
      })
    );

    for (const { title, text, status } of responses) {
      expect(status).toBe(200);
      expect(text).toContain(title);
      expect(text).toContain("structuredContent");
    }
  });

  it("returns clear and recoverable errors when a note is not found", async () => {
    // get_note with non-existent ID
    const getReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: "note_nonexistent_999" },
        },
      }),
    });
    const getRes = await worker.fetch(getReq, env, {} as ExecutionContext);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.text();
    expect(getBody).toContain("isError");
    expect(getBody).toContain("was not found");
    expect(getBody).toContain("list_notes");

    // delete_note with non-existent ID
    const delReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "delete_note",
          arguments: { id: "note_nonexistent_999" },
        },
      }),
    });
    const delRes = await worker.fetch(delReq, env, {} as ExecutionContext);
    expect(delRes.status).toBe(200);
    const delBody = await delRes.text();
    expect(delBody).toContain("isError");
    expect(delBody).toContain("does not exist or was already deleted");
    expect(delBody).toContain("list_notes");
  });

  it("returns clear, actionable validation error when input violates schema", async () => {
    // Missing required title
    const createReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: {
            content: "Missing title here",
          },
        },
      }),
    });
    const createRes = await worker.fetch(createReq, env, {} as ExecutionContext);
    expect(createRes.status).toBe(200);
    const createBody = await createRes.text();
    expect(createBody).toContain("isError");
    // Zod 4 no longer supports required_error on z.string(); the SDK surfaces Zod's
    // built-in message when a required field is absent ("expected string, received undefined").
    // We assert that the error mentions the offending field and that it is an error.
    expect(createBody).toContain("title");
    expect(createBody).toContain("expected string");

    // Invalid note ID pattern
    const badIdReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: "invalid-id-without-prefix" },
        },
      }),
    });
    const badIdRes = await worker.fetch(badIdReq, env, {} as ExecutionContext);
    expect(badIdRes.status).toBe(200);
    const badIdBody = await badIdRes.text();
    expect(badIdBody).toContain("isError");
    expect(badIdBody).toContain("Invalid note ID format");
  });

  it("lists resource templates and resources via /mcp", async () => {
    // 1. Create a note in KV for testing resources
    const testId = "note_res_test_101";
    await env.NOTES.put(
      `note:${testId}`,
      JSON.stringify({
        id: testId,
        title: "Resource Test Note",
        content: "Testing MCP resource read and list capabilities.",
        category: "customer",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    );

    // 2. Check resource templates
    const tmplReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "resources/templates/list",
        params: {},
      }),
    });
    const tmplRes = await worker.fetch(tmplReq, env, {} as ExecutionContext);
    expect(tmplRes.status).toBe(200);
    const tmplBody = await tmplRes.text();
    expect(tmplBody).toContain("note://{id}");

    // 3. Check resources list
    const listReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "resources/list",
        params: {},
      }),
    });
    const listRes = await worker.fetch(listReq, env, {} as ExecutionContext);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.text();
    expect(listBody).toContain(`note://${testId}`);
    expect(listBody).toContain("Resource Test Note");
  });

  it("reads a note resource by URI via resources/read", async () => {
    const testId = "note_res_read_202";
    await env.NOTES.put(
      `note:${testId}`,
      JSON.stringify({
        id: testId,
        title: "Account Agreement",
        content: "Customer agreed to Net-30 payment terms.",
        category: "sales",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    );

    // 1. Valid read
    const readReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "resources/read",
        params: {
          uri: `note://${testId}`,
        },
      }),
    });
    const readRes = await worker.fetch(readReq, env, {} as ExecutionContext);
    expect(readRes.status).toBe(200);
    const readBody = await readRes.text();
    expect(readBody).toContain("Account Agreement");
    expect(readBody).toContain("Net-30 payment terms");
    expect(readBody).toContain("text/plain");

    // 2. Non-existent note read returns error
    const nonExistentReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 23,
        method: "resources/read",
        params: {
          uri: "note://note_does_not_exist_999",
        },
      }),
    });
    const nonExistentRes = await worker.fetch(nonExistentReq, env, {} as ExecutionContext);
    const nonExistentBody = await nonExistentRes.text();
    expect(nonExistentBody).toContain("error");
  });

  it("lists and gets the summarize_notes prompt via /mcp", async () => {
    // 1. List prompts
    const listPromptsReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "prompts/list",
        params: {},
      }),
    });
    const listPromptsRes = await worker.fetch(listPromptsReq, env, {} as ExecutionContext);
    expect(listPromptsRes.status).toBe(200);
    const listPromptsBody = await listPromptsRes.text();
    expect(listPromptsBody).toContain("summarize_notes");
    expect(listPromptsBody).toContain("tag");

    // 2. Get prompt without arguments
    const getPromptReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "prompts/get",
        params: {
          name: "summarize_notes",
          arguments: {},
        },
      }),
    });
    const getPromptRes = await worker.fetch(getPromptReq, env, {} as ExecutionContext);
    expect(getPromptRes.status).toBe(200);
    const getPromptBody = await getPromptRes.text();
    expect(getPromptBody).toContain("recent Stockroom account notes");
    expect(getPromptBody).toContain("list_notes");

    // 3. Get prompt with tag filter
    const getPromptFilteredReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 32,
        method: "prompts/get",
        params: {
          name: "summarize_notes",
          arguments: { tag: "sales" },
        },
      }),
    });
    const getPromptFilteredRes = await worker.fetch(getPromptFilteredReq, env, {} as ExecutionContext);
    expect(getPromptFilteredRes.status).toBe(200);
    const getPromptFilteredBody = await getPromptFilteredRes.text();
    expect(getPromptFilteredBody).toContain("category 'sales'");
  });
});
