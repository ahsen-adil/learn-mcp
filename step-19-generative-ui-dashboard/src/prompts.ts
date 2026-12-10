import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";

/**
 * Register Stockroom sales analysis prompt templates on the McpServer instance.
 */
export function registerPrompts(server: McpServer, _env: Env, tenant: TenantContext): void {
  server.registerPrompt(
    "analyze_sales",
    {
      title: "Analyze Sales & Revenue Performance",
      description:
        "Instructs the model to explore the 3NF sales database, answer key business questions (monthly revenue, top products, best customers), and synthesize an executive sales briefing.",
      argsSchema: {
        focus: z
          .enum(["revenue", "products", "customers", "overview"])
          .optional()
          .default("overview")
          .describe("Focus area for the briefing: 'revenue', 'products', 'customers', or 'overview'."),
      },
    },
    ({ focus = "overview" }) => {
      const instruction = `Please review Stockroom sales performance focusing on '${focus}' for company '${tenant.orgId}' (role: ${tenant.role}, tier: ${tenant.tier}). 
Start by inspecting the schema using the 'describe_schema' tool to understand table relations.
Next, call 'answer_business_question' for 'monthly_revenue', 'top_products', and 'best_customers'.
Synthesize an executive briefing highlighting monthly growth trends, top revenue-generating products, key customer accounts, and strategic opportunities.`;

      return {
        description: `Executive sales briefing focusing on ${focus}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: instruction,
            },
          },
        ],
      };
    }
  );
}
