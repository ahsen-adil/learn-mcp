/**
 * ANTI-PATTERN EXAMPLE: Deliberately Bad Tool Design
 *
 * This file demonstrates an anti-pattern tool implementation for comparison purposes.
 * It exhibits common tool-design flaws:
 * 1. Vague name ("handle_data" instead of specific verb_noun like "create_note")
 * 2. No description (or completely unhelpful description, leaving the model guessing)
 * 3. Loose schema (optional string / unconstrained record, no bounds, no enums, no field descriptions)
 * 4. Missing annotations (host cannot know if it is destructive or read-only)
 * 5. Missing structured output (untyped text dump without outputSchema or structuredContent)
 * 6. Opaque error handling (throws unhandled exceptions instead of returning recoverable messages)
 */

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer, env: Env): void {
  // Bad Tool: "handle_data"
  // The model cannot know whether this creates, reads, updates, or deletes.
  // The schema has no validation, bounds, or field descriptions.
  server.registerTool(
    "handle_data",
    {
      description: "", // FLAW 1: Empty description leaves the model guessing when or why to invoke it
      inputSchema: {
        // FLAW 2: Unconstrained optional string without field-level guidance or length limits
        input: z.string().optional(),
        // FLAW 3: Loose, arbitrary record with no types or validation
        options: z.record(z.string(), z.unknown()).optional(),
      },
      // FLAW 4: Missing outputSchema and missing annotations (readOnlyHint, destructiveHint)
    },
    async ({ input, options }) => {
      // FLAW 5: Throws unhandled exceptions instead of returning clear, recoverable error messages
      if (!input && !options) {
        throw new Error("Invalid request: input or options required");
      }

      const id = String(Date.now());
      await env.NOTES.put(`raw:${id}`, JSON.stringify({ input, options }));

      // FLAW 6: Raw unstructured string; no structuredContent for hosts or widgets
      return {
        content: [
          {
            type: "text",
            text: `Processed successfully. Data: ${input ?? JSON.stringify(options)}`,
          },
        ],
      };
    }
  );
}
