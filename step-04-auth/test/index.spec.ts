import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { getNoteKey } from "../src/tools.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";

describe("learn-mcp-step-04 notes tools and auth protection", () => {
  const adminToken = "test_auth_token_admin_123";
  const adminUserId = "user_test_admin";
  const testOrgId = "org_test_default";

  const memberToken = "test_auth_token_member_456";
  const memberUserId = "user_test_member";

  const otherUserToken = "test_auth_token_other_789";
  const otherUserId = "user_other_tenant";
  const otherOrgId = "org_other_tenant";

  const headers = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
  };

  const adminHeaders = {
    ...headers,
    authorization: `Bearer ${adminToken}`,
  };

  const memberHeaders = {
    ...headers,
    authorization: `Bearer ${memberToken}`,
  };

  const otherHeaders = {
    ...headers,
    authorization: `Bearer ${otherUserToken}`,
  };

  beforeAll(async () => {
    // Run schema migrations on test D1 database instance
    const statements = (migrationSql as string)
      .split(";")
      .map((s) => s.replace(/--.*$/gm, "").trim())
      .filter((s) => s.length > 0);

    for (const stmt of statements) {
      await env.DB.prepare(stmt).run();
    }

    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();

    // 1. Company 1 (testOrgId) with Admin and Member
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(testOrgId, "Stockroom Test Tenant", "stockroom-test", now).run();

    // Admin user
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(adminUserId, "Admin User", "admin@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_test_admin", testOrgId, adminUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_test_admin", adminToken, adminUserId, testOrgId, future, now, now).run();

    // Member user in same company
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(memberUserId, "Member User", "member@stockroom.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_test_member", testOrgId, memberUserId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_test_member", memberToken, memberUserId, testOrgId, future, now, now).run();

    // 2. Company 2 (otherOrgId) with separate user
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(otherOrgId, "Other Company", "other-company", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(otherUserId, "Other User", "other@other.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_other_user", otherOrgId, otherUserId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO session (id, token, userId, activeOrganizationId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind("sess_other_user", otherUserToken, otherUserId, otherOrgId, future, now, now).run();
  });

  it("returns 404 for non-/mcp routes", async () => {
    const req = new Request("http://localhost/", { method: "GET" });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(404);
  });

  it("rejects unauthenticated requests on /mcp with 401 and WWW-Authenticate discovery header", async () => {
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
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate");
    expect(wwwAuth).not.toBeNull();
    const expectedBaseUrl = env.BETTER_AUTH_URL || "http://localhost:8787";
    expect(wwwAuth).toContain(`resource_metadata="${expectedBaseUrl}/.well-known/oauth-protected-resource"`);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain("Unauthorized");
  });

  it("rejects invalid bearer tokens on /mcp with 401 invalid_token", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...headers,
        authorization: "Bearer invalid_nonexistent_token_999",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });

    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate");
    expect(wwwAuth).toContain("invalid_token");
  });

  it("lists available tools via /mcp with a valid bearer token including list_company_members", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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
    expect(body).toContain("list_company_members");
  });

  it("creates, retrieves, lists, and deletes a note through tools/call with structuredContent", async () => {
    // 1. Create a note
    const createReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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
      headers: adminHeaders,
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
      headers: adminHeaders,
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
      headers: adminHeaders,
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
      headers: adminHeaders,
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

  it("enforces cross-user isolation: one user cannot read, list, or delete another user's note", async () => {
    // 1. Admin creates a confidential note
    const createReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: {
            title: "Confidential Admin Strategy",
            content: "Q4 enterprise expansion plans.",
            category: "general",
          },
        },
      }),
    });
    const createRes = await worker.fetch(createReq, env, {} as ExecutionContext);
    expect(createRes.status).toBe(200);
    const createText = await createRes.text();
    const match = createText.match(/(note_[a-zA-Z0-9_-]+)/);
    expect(match).not.toBeNull();
    const adminNoteId = match![1];

    // 2. Member tries to get Admin's note -> must fail with not found
    const memberGetReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: adminNoteId },
        },
      }),
    });
    const memberGetRes = await worker.fetch(memberGetReq, env, {} as ExecutionContext);
    expect(memberGetRes.status).toBe(200);
    const memberGetText = await memberGetRes.text();
    expect(memberGetText).toContain("isError");
    expect(memberGetText).toContain("was not found");

    // 3. Member lists notes -> must not contain Admin's note
    const memberListReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 52,
        method: "tools/call",
        params: {
          name: "list_notes",
          arguments: {},
        },
      }),
    });
    const memberListRes = await worker.fetch(memberListReq, env, {} as ExecutionContext);
    expect(memberListRes.status).toBe(200);
    const memberListText = await memberListRes.text();
    expect(memberListText).not.toContain(adminNoteId);
    expect(memberListText).not.toContain("Confidential Admin Strategy");

    // 4. Member tries to delete Admin's note -> must fail
    const memberDelReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 53,
        method: "tools/call",
        params: {
          name: "delete_note",
          arguments: { id: adminNoteId },
        },
      }),
    });
    const memberDelRes = await worker.fetch(memberDelReq, env, {} as ExecutionContext);
    expect(memberDelRes.status).toBe(200);
    const memberDelText = await memberDelRes.text();
    expect(memberDelText).toContain("isError");
    expect(memberDelText).toContain("does not exist or was already deleted");

    // 5. User from a completely different company also cannot access the note
    const otherGetReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: otherHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 54,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: adminNoteId },
        },
      }),
    });
    const otherGetRes = await worker.fetch(otherGetReq, env, {} as ExecutionContext);
    expect(otherGetRes.status).toBe(200);
    const otherGetText = await otherGetRes.text();
    expect(otherGetText).toContain("isError");
    expect(otherGetText).toContain("was not found");

    // 6. Admin can still read their note safely
    const adminGetReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 55,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: adminNoteId },
        },
      }),
    });
    const adminGetRes = await worker.fetch(adminGetReq, env, {} as ExecutionContext);
    expect(adminGetRes.status).toBe(200);
    const adminGetText = await adminGetRes.text();
    expect(adminGetText).toContain("Confidential Admin Strategy");
  });

  it("enforces role-based access control: admin can list members, member receives 403-style error", async () => {
    // 1. Admin calls list_company_members -> succeeds with list of members
    const adminReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 60,
        method: "tools/call",
        params: {
          name: "list_company_members",
          arguments: {},
        },
      }),
    });
    const adminRes = await worker.fetch(adminReq, env, {} as ExecutionContext);
    expect(adminRes.status).toBe(200);
    const adminText = await adminRes.text();
    expect(adminText).not.toContain("Forbidden");
    expect(adminText).toContain("Admin User");
    expect(adminText).toContain("Member User");
    expect(adminText).toContain(testOrgId);

    // 2. Member calls list_company_members -> fails with clear 403-style error
    const memberReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: {
          name: "list_company_members",
          arguments: {},
        },
      }),
    });
    const memberRes = await worker.fetch(memberReq, env, {} as ExecutionContext);
    expect(memberRes.status).toBe(200);
    const memberText = await memberRes.text();
    expect(memberText).toContain("isError");
    expect(memberText).toContain("Forbidden (403)");
    expect(memberText).toContain("Only company administrators can list company members");
    expect(memberText).toContain("Your current role is 'member'");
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
          headers: adminHeaders,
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
    const getReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

    const delReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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
    const createReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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
    expect(createBody).toContain("title");
    expect(createBody).toContain("expected string");

    const badIdReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

  it("lists resource templates and resources via /mcp with auth", async () => {
    const testId = "note_res_test_101";
    const key = getNoteKey(testOrgId, adminUserId, testId);
    await env.NOTES.put(
      key,
      JSON.stringify({
        id: testId,
        title: "Resource Test Note",
        content: "Testing MCP resource read and list capabilities.",
        category: "customer",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    );

    const tmplReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

    const listReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

  it("reads a note resource by URI via resources/read with auth", async () => {
    const testId = "note_res_read_202";
    const key = getNoteKey(testOrgId, adminUserId, testId);
    await env.NOTES.put(
      key,
      JSON.stringify({
        id: testId,
        title: "Account Agreement",
        content: "Customer agreed to Net-30 payment terms.",
        category: "sales",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    );

    const readReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

    const nonExistentReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

  it("lists and gets the summarize_notes prompt via /mcp with auth", async () => {
    const listPromptsReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

    const getPromptReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

    const getPromptFilteredReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: adminHeaders,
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

  it("fails safely with 500 when BETTER_AUTH_SECRET is not configured, without exposing working auth", async () => {
    const unconfiguredEnv = {
      ...env,
      BETTER_AUTH_SECRET: undefined,
    } as unknown as Env;

    // 1. /mcp endpoint fails safely with 500
    const mcpReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/list",
        params: {},
      }),
    });
    const mcpRes = await worker.fetch(mcpReq, unconfiguredEnv, {} as ExecutionContext);
    expect(mcpRes.status).toBe(500);
    const mcpBody = (await mcpRes.json()) as any;
    expect(mcpBody.error.message).toContain("Authentication is not configured");

    // 2. /api/auth endpoints fail safely with 500
    const authReq = new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers,
    });
    const authRes = await worker.fetch(authReq, unconfiguredEnv, {} as ExecutionContext);
    expect(authRes.status).toBe(500);
    const authBody = (await authRes.json()) as any;
    expect(authBody.error).toBe("server_error");
    expect(authBody.error_description).toContain("Authentication service is not configured");

    // 3. Metadata discovery endpoints fail safely with 500
    const discoveryReq = new Request("http://localhost/.well-known/oauth-protected-resource", {
      method: "GET",
    });
    const discoveryRes = await worker.fetch(discoveryReq, unconfiguredEnv, {} as ExecutionContext);
    expect(discoveryRes.status).toBe(500);
  });

  it("resolves Claude CIMD client metadata and redirects to login", async () => {
    const req = new Request(
      "http://localhost/api/auth/oauth2/authorize?client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fmcp-oauth-client-metadata&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&response_type=code&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256",
      { method: "GET" }
    );
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(302);
    const location = res.headers.get("location");
    expect(location).toContain("/login");
  });

  it("supports CORS preflight OPTIONS requests on /mcp, exposing required headers", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "OPTIONS",
      headers: {
        Origin: "https://claude.ai",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("includes CORS and WWW-Authenticate expose headers on /mcp 401 response", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...headers,
        Origin: "https://claude.ai",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("accepts lowercase bearer authorization scheme", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...headers,
        authorization: `bearer ${adminToken}`,
      },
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
  });

  it("fails safely when BETTER_AUTH_SECRET is too short (< 32 chars) or default placeholder", async () => {
    const shortSecretEnv = {
      ...env,
      BETTER_AUTH_SECRET: "too-short",
    } as unknown as Env;

    const mcpReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/list",
        params: {},
      }),
    });
    const mcpRes = await worker.fetch(mcpReq, shortSecretEnv, {} as ExecutionContext);
    expect(mcpRes.status).toBe(500);

    const placeholderSecretEnv = {
      ...env,
      BETTER_AUTH_SECRET: "your_32_character_random_secret_here_replace_me",
    } as unknown as Env;
    const placeholderRes = await worker.fetch(mcpReq, placeholderSecretEnv, {} as ExecutionContext);
    expect(placeholderRes.status).toBe(500);
  });

  it("includes clickjacking defense and CSP headers on /login and /consent pages", async () => {
    const loginReq = new Request("http://localhost/login", { method: "GET" });
    const loginRes = await worker.fetch(loginReq, env, {} as ExecutionContext);
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
    expect(loginRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(loginRes.headers.get("x-content-type-options")).toBe("nosniff");

    const consentReq = new Request("http://localhost/consent?client_id=test", { method: "GET" });
    const consentRes = await worker.fetch(consentReq, env, {} as ExecutionContext);
    expect(consentRes.status).toBe(200);
    expect(consentRes.headers.get("x-frame-options")).toBe("DENY");
    expect(consentRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("renders company SSO sign-in option and controls on /login page", async () => {
    const req = new Request("http://localhost/login", { method: "GET" });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in with Company SSO");
    expect(html).toContain("signInSSO");
    expect(html).toContain("sso-email");
  });

  it("handles SSO sign-in initiation endpoint via /api/auth/sign-in/sso", async () => {
    const req = new Request("http://localhost/api/auth/sign-in/sso", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "alice@unregistered-company.com",
        callbackURL: "/api/auth/oauth2/authorize",
      }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBeGreaterThanOrEqual(400);
    const body = (await res.json()) as any;
    expect(body).toBeDefined();
  });
});
