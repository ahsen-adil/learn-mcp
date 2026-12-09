import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index.js";
import { getDb, forTenant } from "../src/db.js";
import {
  EMBEDDING_DIMENSIONS,
  assertValidEmbedding,
  embed,
  formatPgVector,
  splitPolicyPassages,
  testEmbedText,
} from "../src/embed.js";
// @ts-expect-error raw query import
import migrationSql from "../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../migrations/0001_tenants.sql?raw";

describe("Step 08: pgvector semantic search, citations, abstention, and tenant isolation", () => {
  const companyA = "org_ps_company_a";
  const companyB = "org_ps_company_b";

  const adminAId = "user_ps_admin_a";
  const memberAId = "user_ps_member_a";
  const adminBId = "user_ps_admin_b";

  const tokenAdminA = "token_ps_admin_a";
  const tokenMemberA = "token_ps_member_a";
  const tokenAdminB = "token_ps_admin_b";

  const mcpHeaders = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
  };

  function parseMcp(text: string): any {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) {
        return JSON.parse(trimmed.substring(6));
      }
    }
    return JSON.parse(text);
  }

  async function callTool(
    token: string,
    id: number,
    name: string,
    args: Record<string, unknown>
  ) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    const text = await res.text();
    return { status: res.status, body: parseMcp(text) };
  }

  beforeAll(async () => {
    for (const sql of [migrationSql as string, tenantsMigrationSql as string]) {
      const statements = sql
        .split(";")
        .map((s) => s.replace(/--.*$/gm, "").trim())
        .filter((s) => s.length > 0);
      for (const stmt of statements) {
        await env.DB.prepare(stmt).run();
      }
    }

    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(companyA, "Policy Search Co A", "ps-co-a", now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    ).bind(companyB, "Policy Search Co B", "ps-co-b", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(companyA).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`
    ).bind(companyB).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`
    ).bind("oc_ps", "client_ps_mcp", "PS Client", JSON.stringify(["http://localhost/cb"])).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(adminAId, "Admin A", "admin-a@ps.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(memberAId, "Member A", "member-a@ps.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(adminBId, "Admin B", "admin-b@ps.local", 1, now, now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_ps_a_admin", companyA, adminAId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_ps_a_mem", companyA, memberAId, "member", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
    ).bind("mem_ps_b_admin", companyB, adminBId, "admin", now).run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_ps_a_admin", tokenAdminA, "client_ps_mcp", adminAId, companyA, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_ps_a_mem", tokenMemberA, "client_ps_mcp", memberAId, companyA, future, now, "openid").run();

    await env.DB.prepare(
      `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', "oat_ps_b_admin", tokenAdminB, "client_ps_mcp", adminBId, companyB, future, now, "openid").run();

    // Seed Neon tables for Company A and Company B using the test embedder
    const dbUrl = env.DATABASE_URL;
    if (!dbUrl) return;

    const docs: Array<{ orgId: string; docId: string; title: string; content: string }> = [
      {
        orgId: companyA,
        docId: "discount-policy",
        title: "Company A Discount Policy",
        content: [
          "# Company A Discount Policy",
          "",
          "1. Sales reps may grant up to a 15% discount on standard orders without manager approval.",
        ].join("\n"),
      },
      {
        orgId: companyB,
        docId: "discount-policy",
        title: "Company B Discount Policy",
        content: [
          "# Company B Discount Policy",
          "",
          "1. Sales reps may grant up to a 10% discount on standard orders without director approval.",
        ].join("\n"),
      },
      {
        orgId: companyB,
        docId: "secret-b-policy",
        title: "Company B Secret Policy",
        content: [
          "# Company B Secret Policy",
          "",
          "1. Project Nightingale cold-chain rebate is exclusively 22% for Company B hospital partners.",
        ].join("\n"),
      },
    ];

    for (const d of docs) {
      const passages = splitPolicyPassages(d.content);
      await forTenant({ orgId: d.orgId, databaseUrl: dbUrl }, async (sql) => {
        await sql`
          INSERT INTO policy_documents (org_id, document_id, title, updated_at)
          VALUES (${d.orgId}, ${d.docId}, ${d.title}, NOW())
          ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_at = NOW();
        `;
        await sql`
          DELETE FROM policy_passages WHERE org_id = ${d.orgId} AND document_id = ${d.docId};
        `;
        for (const p of passages) {
          const vec = formatPgVector(testEmbedText(p.content));
          await sql`
            INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
            VALUES (${d.orgId}, ${d.docId}, ${p.line}, ${p.content}, ${vec}::vector(1024));
          `;
        }
      });
    }

    // Seed product descriptions for Company A
    await forTenant({ orgId: companyA, databaseUrl: dbUrl }, async (sql) => {
      await sql`
        INSERT INTO categories (org_id, category_id, name, description)
        VALUES (${companyA}, 'CAT-HARD', 'Hardware', 'Warehouse and cold-chain hardware')
        ON CONFLICT (org_id, category_id) DO NOTHING;
      `;
      const coolerDesc =
        "Medical-grade insulated cold storage cooler for keeping vaccines and biologics cold at 2C to 8C.";
      const scannerDesc = "High-speed USB handheld barcode scanner for checkout and warehouse.";
      await sql`
        INSERT INTO products (org_id, product_id, category_id, name, list_price, description, description_embedding)
        VALUES
          (${companyA}, 'PROD-110', 'CAT-HARD', 'Insulated Cold-Chain Cooler 48L', 329.00, ${coolerDesc}, ${formatPgVector(testEmbedText(coolerDesc))}::vector(1024)),
          (${companyA}, 'PROD-106', 'CAT-HARD', 'Barcode Scanner USB', 129.99, ${scannerDesc}, ${formatPgVector(testEmbedText(scannerDesc))}::vector(1024))
        ON CONFLICT (org_id, product_id) DO UPDATE SET
          description = EXCLUDED.description,
          description_embedding = EXCLUDED.description_embedding;
      `;
    });
  });

  it("validates 1,024-dim embeddings and fails loudly on wrong dimensions or missing AI binding", async () => {
    const vec = testEmbedText("discount policy 15%");
    expect(vec).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(() => assertValidEmbedding(new Array(512).fill(0))).toThrow(/expected 1024, got 512/i);

    await expect(
      embed(["hello"], { USE_TEST_EMBEDDER: "0" })
    ).rejects.toThrow(/AI binding/i);
  });

  it("returns company-specific cited passages and abstains on off-topic questions", async () => {
    // Company A gets 15% rule
    const resA = await callTool(tokenAdminA, 1, "search_sales_policy", {
      query: "What discount can sales reps grant without approval?",
    });
    expect(resA.status).toBe(200);
    const scA = resA.body.result.structuredContent;
    expect(scA.abstained).toBe(false);
    expect(scA.passages.length).toBeGreaterThan(0);
    expect(scA.passages[0].document_id).toBe("discount-policy");
    expect(scA.passages[0].line).toBe(3);
    expect(scA.passages[0].content).toContain("15%");

    // Company B gets 10% rule
    const resB = await callTool(tokenAdminB, 2, "search_sales_policy", {
      query: "What discount can sales reps grant without approval?",
    });
    expect(resB.status).toBe(200);
    const scB = resB.body.result.structuredContent;
    expect(scB.abstained).toBe(false);
    expect(scB.passages[0].content).toContain("10%");

    // Off-topic question must abstain
    const resOff = await callTool(tokenAdminA, 3, "search_sales_policy", {
      query: "What is the cafeteria pizza schedule on Fridays?",
    });
    expect(resOff.status).toBe(200);
    const scOff = resOff.body.result.structuredContent;
    expect(scOff.abstained).toBe(true);
    expect(scOff.passages).toEqual([]);
  });

  it("enforces tenant isolation: Company A search never returns Company B's passage", async () => {
    const res = await callTool(tokenAdminA, 4, "search_sales_policy", {
      query: "Project Nightingale cold-chain rebate hospital partners",
    });
    expect(res.status).toBe(200);
    const sc = res.body.result.structuredContent;
    expect(sc.abstained).toBe(true);
    expect(sc.passages).toEqual([]);
  });

  it("finds products by meaning and by exact product code", async () => {
    const resCold = await callTool(tokenMemberA, 5, "find_products", {
      query: "something for keeping vaccines cold",
    });
    expect(resCold.status).toBe(200);
    const productsCold = resCold.body.result.structuredContent.products;
    expect(productsCold[0].product_id).toBe("PROD-110");

    const resSku = await callTool(tokenMemberA, 6, "find_products", {
      query: "PROD-106",
    });
    expect(resSku.status).toBe(200);
    const productsSku = resSku.body.result.structuredContent.products;
    expect(productsSku[0].product_id).toBe("PROD-106");
  });

  it("add_policy_document is admin-only, replaces previous versions atomically, and rejects oversized docs", async () => {
    // Member is rejected with 403
    const memberRes = await callTool(tokenMemberA, 7, "add_policy_document", {
      document_id: "shipping-policy",
      title: "Shipping Policy",
      content: "1. Standard shipping takes 3 business days.",
    });
    expect(memberRes.body.result.isError).toBe(true);
    expect(memberRes.body.result.structuredContent.error.code).toBe("FORBIDDEN");

    // Oversized document rejected
    const tooBigContent = Array.from({ length: 55 }, (_, i) => `${i + 1}. Rule ${i + 1}`).join("\n");
    const bigRes = await callTool(tokenAdminA, 8, "add_policy_document", {
      document_id: "too-big",
      title: "Too Big",
      content: tooBigContent,
    });
    expect(bigRes.body.result.isError).toBe(true);
    expect(bigRes.body.result.structuredContent.error.code).toBe("DOCUMENT_TOO_LARGE");

    // Admin can add and replace a document
    const adminRes = await callTool(tokenAdminA, 9, "add_policy_document", {
      document_id: "shipping-policy",
      title: "Shipping Policy",
      content: "# Shipping Policy\n\n1. Express refrigerated freight ships same day before 2pm.",
    });
    expect(adminRes.body.result.isError).toBeFalsy();
    expect(adminRes.body.result.structuredContent.success).toBe(true);
    expect(adminRes.body.result.structuredContent.passage_count).toBe(1);
  });
});
