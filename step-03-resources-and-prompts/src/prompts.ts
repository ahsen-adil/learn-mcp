import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Register Stockroom prompt templates on the McpServer instance.
 *
 * Prompts are user-controlled message templates surfaced in host clients as slash commands.
 * - `summarize_notes`: Generates an executive briefing prompt, optionally filtered by tag/category.
 */
export function registerPrompts(server: McpServer, env: Env): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Account Notes",
      description:
        "Prepare an executive briefing of account notes, optionally filtered by category or tag. Instructs the model to discover notes using tools and resources, and synthesize findings.",
      argsSchema: {
        tag: z
          .string()
          .optional()
          .describe(
            "Optional category or tag filter ('customer', 'sales', 'meeting', 'general') to focus the summary."
          ),
      },
    },
    ({ tag }) => {
      const tagStr = typeof tag === "string" && tag.trim().length > 0 ? tag.trim() : undefined;
      const instruction = tagStr
        ? `Please review and summarize all Stockroom account notes under category '${tagStr}'. Use 'list_notes' with category='${tagStr}' or browse 'note://{id}' resources to discover relevant entries. Inspect the full details of key notes using 'get_note', and synthesize an executive briefing highlighting key customer requests, open sales opportunities, risks, and recommended next actions.`
        : `Please review and summarize all recent Stockroom account notes. Use 'list_notes' or browse 'note://{id}' resources to discover existing notes across all categories. Inspect key notes using 'get_note', and synthesize a concise executive briefing organized by category highlighting customer requests, sales pipeline updates, meeting commitments, and pending deadlines.`;

      return {
        description: `Executive briefing of account notes${tagStr ? ` for category '${tagStr}'` : ""}`,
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
