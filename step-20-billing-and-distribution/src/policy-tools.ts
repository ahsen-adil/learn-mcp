import { McpServer } from "@modelcontextprotocol/server";
import { enforceWriteRateLimit } from "./rate-limit.js";
import { z } from "zod";
import { getTenantDb, type TenantTxn } from "./db.js";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  embed,
  embedOne,
  formatPgVector,
  getDefaultSimilarityThreshold,
  splitPolicyPassages,
} from "./embed.js";
import { requireAdmin, TenantPermissionError, type TenantContext } from "./tenant.js";
import { fenceUntrusted, UNTRUSTED_NOTICE } from "./security/untrusted.js";

export const MAX_POLICY_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_PASSAGES = 50;

export interface PolicyPassageMatch {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductSemanticMatch {
  product_id: string;
  name: string;
  category_name: string;
  list_price: number;
  description: string;
  similarity: number;
}

export async function searchSalesPolicy(
  sql: TenantTxn,
  orgId: string,
  queryVector: number[],
  options: { limit?: number; threshold?: number } = {}
): Promise<{
  abstained: boolean;
  threshold: number;
  passages: PolicyPassageMatch[];
  topSimilarity: number | null;
}> {
  const limit = options.limit ?? 3;
  const threshold = options.threshold ?? DEFAULT_SIMILARITY_THRESHOLD;
  const vecLiteral = formatPgVector(queryVector);

  const rows = await sql<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>`
    SELECT
      pp.document_id,
      pd.title,
      pp.line,
      pp.content,
      (1 - (pp.embedding <=> ${vecLiteral}::vector(1024)))::float8 AS similarity
    FROM policy_passages pp
    JOIN policy_documents pd
      ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
    WHERE pp.org_id = ${orgId}
    ORDER BY pp.embedding <=> ${vecLiteral}::vector(1024) ASC
    LIMIT ${limit};
  `;

  const topSimilarity = rows.length > 0 ? Number(rows[0].similarity) : null;
  const qualifying = rows
    .map((r) => ({
      document_id: r.document_id,
      title: r.title,
      line: Number(r.line),
      content: r.content,
      similarity: Math.round(Number(r.similarity) * 10000) / 10000,
    }))
    .filter((r) => r.similarity >= threshold);

  if (qualifying.length === 0) {
    return {
      abstained: true,
      threshold,
      passages: [],
      topSimilarity,
    };
  }

  return {
    abstained: false,
    threshold,
    passages: qualifying,
    topSimilarity,
  };
}

export async function findProductsByMeaning(
  sql: TenantTxn,
  orgId: string,
  queryVector: number[],
  options: { limit?: number; queryText?: string } = {}
): Promise<ProductSemanticMatch[]> {
  const limit = options.limit ?? 5;
  const queryText = (options.queryText ?? "").trim();
  const vecLiteral = formatPgVector(queryVector);

  // Hybrid ranking: semantic cosine similarity + exact SKU / Postgres FTS lexical boost
  // (added after evals/retrieval.json showed semantic-only missed 'PROD-106').
  const rows = await sql<{
    product_id: string;
    name: string;
    category_name: string;
    list_price: number;
    description: string;
    similarity: number;
  }>`
    SELECT
      p.product_id,
      p.name,
      c.name AS category_name,
      p.list_price::float8 AS list_price,
      COALESCE(p.description, '') AS description,
      (1 - (p.description_embedding <=> ${vecLiteral}::vector(1024)))::float8 AS similarity
    FROM products p
    JOIN categories c
      ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = ${orgId}
      AND p.description_embedding IS NOT NULL
    ORDER BY (
      (1 - (p.description_embedding <=> ${vecLiteral}::vector(1024)))
      + CASE WHEN LOWER(p.product_id) = LOWER(${queryText}) THEN 1.0 ELSE 0.0 END
      + LEAST(
          0.5,
          ts_rank_cd(
            to_tsvector('simple', p.product_id || ' ' || p.name || ' ' || COALESCE(p.description, '')),
            plainto_tsquery('simple', ${queryText})
          ) * 0.5
        )
    ) DESC
    LIMIT ${limit};
  `;

  return rows.map((r) => ({
    product_id: r.product_id,
    name: r.name,
    category_name: r.category_name,
    list_price: Number(r.list_price),
    description: r.description,
    similarity: Math.round(Number(r.similarity) * 10000) / 10000,
  }));
}

function policyErrorResult(code: string, status: number, message: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: `### ❌ ${code} (${status})\n\n${message}`,
      },
    ],
    structuredContent: {
      success: false,
      error: {
        code,
        status,
        message,
      },
    },
  };
}

export function registerPolicyTools(
  server: McpServer,
  env: Env,
  tenant: TenantContext
): void {
  // 1. search_sales_policy (read-only)
  server.registerTool(
    "search_sales_policy",
    {
      description:
        "Search the signed-in company's sales policies (discounts, returns, credit terms) by meaning using pgvector. Returns up to 3 passages with document_id, line number, content, and cosine similarity. ALWAYS cite the document_id and line number for every rule you use. If abstained is true, tell the user plainly that the company's sales policies do not cover the question.",
      annotations: {
        title: "Search Sales Policy",
        readOnlyHint: true,
      },
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("Plain-language question about sales policies, discounts, returns, or credit terms."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(3)
          .default(3)
          .optional()
          .describe("Maximum number of passages to return (1-3, default 3)."),
      },
      outputSchema: {
        abstained: z.boolean(),
        threshold: z.number(),
        message: z.string(),
        passages: z.array(
          z.object({
            document_id: z.string(),
            title: z.string(),
            line: z.number(),
            content: z.string(),
            similarity: z.number(),
          })
        ),
      },
    },
    async ({ query, limit = 3 }) => {
      const embedEnv = env as unknown as { AI?: Ai; USE_TEST_EMBEDDER?: string };
      const queryVector = await embedOne(query, embedEnv);
      const threshold = getDefaultSimilarityThreshold(embedEnv);
      const db = await getTenantDb(env, tenant);
      const result = await db.transaction(async (sql) => {
        return await searchSalesPolicy(sql, tenant.orgId, queryVector, { limit, threshold });
      });

      if (result.abstained) {
        const message =
          "The company's sales policies do not cover this question (no passage met the similarity threshold). Tell the user plainly that the policies don't cover it and do not guess.";
        return {
          content: [
            {
              type: "text" as const,
              text: `### Policy Search — Abstained\n\n${message}`,
            },
          ],
          structuredContent: {
            abstained: true,
            threshold: result.threshold,
            message,
            passages: [],
          },
        };
      }

      const message =
        "Found matching policy passages. Cite the document_id and line number for every rule you use. " + UNTRUSTED_NOTICE;
      const lines = result.passages.map(
        (p) =>
          `- **[${p.document_id}:${p.line}]** (similarity ${p.similarity.toFixed(3)}): ${fenceUntrusted("policy-document", p.content)}`
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `### Policy Search Results\n\n${lines.join("\n")}\n\n*${message}*`,
          },
        ],
        structuredContent: {
          abstained: false,
          threshold: result.threshold,
          message,
          passages: result.passages,
        },
      };
    }
  );

  // 2. find_products (read-only)
  server.registerTool(
    "find_products",
    {
      description:
        "Find products in the signed-in company's catalog by meaning from their descriptions (e.g. 'something for keeping vaccines cold') or product codes. Always cite the product_id and name of every product you mention.",
      annotations: {
        title: "Find Products",
        readOnlyHint: true,
      },
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("Natural-language description of the product need, or a product code/SKU."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(5)
          .optional()
          .describe("Maximum number of products to return (1-10, default 5)."),
      },
      outputSchema: {
        products: z.array(
          z.object({
            product_id: z.string(),
            name: z.string(),
            category_name: z.string(),
            list_price: z.number(),
            description: z.string(),
            similarity: z.number(),
          })
        ),
      },
    },
    async ({ query, limit = 5 }) => {
      const queryVector = await embedOne(query, env as unknown as { AI?: Ai; USE_TEST_EMBEDDER?: string });
      const db = await getTenantDb(env, tenant);
      const products = await db.transaction(async (sql) => {
        return await findProductsByMeaning(sql, tenant.orgId, queryVector, {
          limit,
          queryText: query,
        });
      });

      const lines = products.map(
        (p) =>
          `- **${p.product_id} — ${p.name}** (${p.category_name}, $${p.list_price.toFixed(2)}, similarity ${p.similarity.toFixed(3)}): ${p.description}`
      );

      return {
        content: [
          {
            type: "text" as const,
            text:
              products.length > 0
                ? `### Matching Products (${products.length})\n\n${lines.join("\n")}\n\n*Cite the product_id and name for every product you recommend.*`
                : "No products with descriptions found for this company.",
          },
        ],
        structuredContent: {
          products,
        },
      };
    }
  );

  // 3. add_policy_document (admin only)
  server.registerTool(
    "add_policy_document",
    {
      description:
        "Add or replace a sales policy document for the signed-in company. Splits the document into one passage per rule (preserving line numbers), embeds each passage with Workers AI, and replaces the previous version of that document in one transaction. Requires the 'admin' role.",
      annotations: {
        title: "Add Policy Document",
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: false,
      },
      inputSchema: {
        document_id: z
          .string()
          .trim()
          .min(2)
          .max(128)
          .regex(/^[a-z0-9-]+$/, "Use lowercase letters, digits, and hyphens only.")
          .describe("Document identifier slug, e.g. 'discount-policy' or 'shipping-rules'."),
        title: z
          .string()
          .trim()
          .min(2)
          .max(255)
          .describe("Human-readable title for the policy document."),
        content: z
          .string()
          .trim()
          .min(5)
          .max(MAX_POLICY_DOCUMENT_CHARS + 1)
          .describe("Policy text with one rule per line (e.g. numbered rules). Max 20,000 characters and 50 passages."),
      },
      outputSchema: {
        success: z.boolean(),
        document_id: z.string().optional(),
        title: z.string().optional(),
        passage_count: z.number().optional(),
        error: z
          .object({
            code: z.string(),
            status: z.number(),
            message: z.string(),
          })
          .optional(),
      },
    },
    async ({ document_id, title, content }) => {
      // Step 11: per-user write rate limit, checked before anything else runs.
      const limited = await enforceWriteRateLimit(env, tenant, "add_policy_document");
      if (limited) return limited;

      try {
        requireAdmin(tenant);
      } catch (err) {
        if (err instanceof TenantPermissionError) {
          return policyErrorResult(
            "FORBIDDEN",
            403,
            `403 Forbidden: ${err.message} (add_policy_document).`
          );
        }
        throw err;
      }

      if (content.length > MAX_POLICY_DOCUMENT_CHARS) {
        return policyErrorResult(
          "DOCUMENT_TOO_LARGE",
          400,
          `Document exceeds the maximum length of ${MAX_POLICY_DOCUMENT_CHARS.toLocaleString()} characters (got ${content.length.toLocaleString()}). Split it into smaller policy documents.`
        );
      }

      const passages = splitPolicyPassages(content);
      if (passages.length === 0) {
        return policyErrorResult(
          "EMPTY_DOCUMENT",
          400,
          "Document contains no rule passages after splitting (blank lines and '#' headings are skipped)."
        );
      }
      if (passages.length > MAX_POLICY_PASSAGES) {
        return policyErrorResult(
          "DOCUMENT_TOO_LARGE",
          400,
          `Document has ${passages.length} passages, exceeding the maximum of ${MAX_POLICY_PASSAGES} passages per document.`
        );
      }

      const vectors = await embed(
        passages.map((p) => p.content),
        env as unknown as { AI?: Ai; USE_TEST_EMBEDDER?: string }
      );

      const db = await getTenantDb(env, tenant);
      await db.transaction(async (sql) => {
        await sql`
          INSERT INTO policy_documents (org_id, document_id, title, updated_at)
          VALUES (${tenant.orgId}, ${document_id}, ${title}, NOW())
          ON CONFLICT (org_id, document_id) DO UPDATE SET
            title = EXCLUDED.title,
            updated_at = NOW();
        `;

        await sql`
          DELETE FROM policy_passages
          WHERE org_id = ${tenant.orgId} AND document_id = ${document_id};
        `;

        for (let i = 0; i < passages.length; i++) {
          const p = passages[i];
          const vecLiteral = formatPgVector(vectors[i]);
          await sql`
            INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
            VALUES (${tenant.orgId}, ${document_id}, ${p.line}, ${p.content}, ${vecLiteral}::vector(1024));
          `;
        }
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `### ✅ Policy Document Saved\n\n- **Document:** \`${document_id}\` (${title})\n- **Company:** \`${tenant.orgId}\`\n- **Passages embedded:** ${passages.length}`,
          },
        ],
        structuredContent: {
          success: true,
          document_id,
          title,
          passage_count: passages.length,
        },
      };
    }
  );
}
