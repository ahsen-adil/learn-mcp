import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Register tools on the provided McpServer instance.
 * Called inside the per-request factory so each request has a clean, isolated server.
 */
export function registerTools(server: McpServer): void {
  // Tool 1: greet
  server.registerTool(
    "greet",
    {
      description: "Generate a friendly greeting for a person or company.",
      inputSchema: {
        name: z.string().min(1).describe("The name of the person or entity to greet"),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ name }) => {
      return {
        content: [
          {
            type: "text",
            text: `Hello, ${name}! Welcome to Stockroom.`,
          },
        ],
      };
    }
  );

  // Tool 2: get_time
  server.registerTool(
    "get_time",
    {
      description:
        "Get the current time, optionally formatted for a specific IANA timezone (defaults to UTC).",
      inputSchema: {
        timezone: z
          .string()
          .optional()
          .describe(
            "Optional IANA timezone name (e.g. 'America/New_York', 'Europe/London', 'Asia/Tokyo'). Defaults to 'UTC'."
          ),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ timezone = "UTC" }) => {
      try {
        const now = new Date();
        const formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
        const iso = now.toISOString();

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  timezone,
                  formatted,
                  iso,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone: "${timezone}". Please provide a valid timezone like 'America/New_York', 'Europe/London', or 'UTC'.`,
            },
          ],
        };
      }
    }
  );
}
