import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export interface Note {
  id: string;
  title: string;
  content: string;
  category: "customer" | "sales" | "meeting" | "general";
  createdAt: string;
  updatedAt: string;
}

// Zod 4: z.enum() no longer accepts an errorMap constructor param.
// The enum values themselves are the validation — schema-level error messages
// are added via .describe() so the model knows exactly what is accepted.
const NoteCategoryEnum = z.enum(["customer", "sales", "meeting", "general"]).describe(
  "Must be one of: 'customer', 'sales', 'meeting', or 'general'."
);

/**
 * Register notes tools on the provided McpServer instance.
 * All tools return structured content alongside a short human-readable text summary,
 * with explicit safety annotations and clear, actionable errors the model can recover from.
 */
export function registerTools(server: McpServer, env: Env): void {
  // 1. list_notes
  server.registerTool(
    "list_notes",
    {
      description:
        "List account notes with optional filtering by category and pagination limit. Returns summary metadata (IDs, titles, categories, timestamps) but NOT full body text — use get_note with a specific ID to inspect the full note.",
      inputSchema: {
        category: NoteCategoryEnum.optional().describe(
          "Filter notes by category ('customer', 'sales', 'meeting', 'general'). Omit to list notes across all categories."
        ),
        // Zod 4: invalid_type_error is not a constructor param; express intent via chained validators
        limit: z
          .number()
          .int("Limit must be an integer.")
          .min(1, "Limit must be at least 1.")
          .max(50, "Limit cannot exceed 50. Narrow your query or paginate.")
          .default(20)
          .optional()
          .describe("Maximum number of notes to return (1-50, default 20)."),
      },
      outputSchema: {
        count: z.number().describe("Number of notes returned in this response"),
        totalAvailable: z.number().describe("Total number of notes matching the filter"),
        notes: z.array(
          z.object({
            id: z.string().describe("Unique identifier of the note"),
            title: z.string().describe("Title of the note"),
            category: NoteCategoryEnum.describe("Category of the note"),
            updatedAt: z.string().describe("Last updated timestamp in ISO 8601 format"),
          })
        ),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ category, limit = 20 }) => {
      try {
        const listResult = await env.NOTES.list({ prefix: "note:", limit: 100 });
        const notePromises = listResult.keys.map(async (key) => {
          const raw = await env.NOTES.get(key.name);
          if (!raw) return null;
          try {
            return JSON.parse(raw) as Note;
          } catch {
            return null;
          }
        });

        const allNotes = (await Promise.all(notePromises)).filter((n): n is Note => n !== null);
        const filtered = category ? allNotes.filter((n) => n.category === category) : allNotes;
        const sliced = filtered.slice(0, limit);

        const summaries = sliced.map(({ id, title, category, updatedAt }) => ({
          id,
          title,
          category,
          updatedAt,
        }));

        const structuredData = {
          count: summaries.length,
          totalAvailable: filtered.length,
          notes: summaries,
        };

        const summaryText =
          filtered.length === 0
            ? category
              ? `No notes found in category '${category}'. Call 'list_notes' without a category filter to see all notes, or use 'create_note' to create one.`
              : "No notes found in storage. Use 'create_note' to create your first note."
            : `Found ${summaries.length} note(s)${category ? ` in category '${category}'` : ""} (of ${filtered.length} total):\n` +
              summaries.map((n) => `• [${n.id}] ${n.title} (${n.category})`).join("\n");

        return {
          content: [
            {
              type: "text",
              text: summaryText,
            },
          ],
          structuredContent: structuredData,
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to list notes from storage: ${err instanceof Error ? err.message : String(err)}. Please retry or check database availability.`,
            },
          ],
        };
      }
    }
  );

  // 2. get_note
  server.registerTool(
    "get_note",
    {
      description:
        "Retrieve the full details and body content of a specific note by its ID. If you do not know the ID, call list_notes first to discover existing note IDs.",
      inputSchema: {
        // Zod 4: required_error / invalid_type_error are not constructor params on z.string().
        // The regex validator already rejects anything that isn't a 'note_…' string.
        id: z
          .string()
          .regex(
            /^note_[a-zA-Z0-9_-]+$/,
            "Invalid note ID format. IDs must start with 'note_' (e.g. 'note_m8x9y0_abc123'). Call list_notes to find valid IDs."
          )
          .describe("Unique identifier of the note (e.g. 'note_m8x9y0_abc123'). Required."),
      },
      outputSchema: {
        id: z.string().describe("Unique identifier of the note"),
        title: z.string().describe("Title of the note"),
        content: z.string().describe("Full body text of the note"),
        category: NoteCategoryEnum.describe("Category of the note"),
        createdAt: z.string().describe("Creation timestamp in ISO 8601 format"),
        updatedAt: z.string().describe("Last updated timestamp in ISO 8601 format"),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ id }) => {
      try {
        const raw = await env.NOTES.get(`note:${id}`);
        if (!raw) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Note '${id}' was not found. Please call 'list_notes' to discover valid note IDs.`,
              },
            ],
          };
        }

        const note = JSON.parse(raw) as Note;
        const summaryText = `Note: ${note.title} (${note.id})\nCategory: ${note.category} | Updated: ${note.updatedAt}\n\n${note.content}`;

        return {
          content: [
            {
              type: "text",
              text: summaryText,
            },
          ],
          structuredContent: note,
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to retrieve note '${id}': ${err instanceof Error ? err.message : String(err)}. Please verify the ID and retry.`,
            },
          ],
        };
      }
    }
  );

  // 3. create_note
  server.registerTool(
    "create_note",
    {
      description:
        "Create a new account note. Requires a concise title and body content. Generates and returns a unique note ID for future reference.",
      inputSchema: {
        // Zod 4: required_error is not a constructor param on z.string().
        // .min(1) already enforces non-empty; 'Required' is communicated via .describe().
        title: z
          .string()
          .trim()
          .min(1, "Title cannot be empty. Please provide a concise summary.")
          .max(100, "Title cannot exceed 100 characters. Please shorten the title.")
          .describe("Concise title or summary of the note (1 to 100 characters). Required."),
        content: z
          .string()
          .trim()
          .min(1, "Content body cannot be empty. Please provide the note details.")
          .max(5000, "Content cannot exceed 5000 characters. Please summarize or break into multiple notes.")
          .describe("Full body text of the note (1 to 5000 characters). Required."),
        category: NoteCategoryEnum.default("general")
          .optional()
          .describe(
            "Category for organizing notes ('customer', 'sales', 'meeting', 'general'). Defaults to 'general'."
          ),
      },
      outputSchema: {
        id: z.string().describe("Generated unique identifier of the note"),
        title: z.string().describe("Title of the note"),
        content: z.string().describe("Full body text of the note"),
        category: NoteCategoryEnum.describe("Category of the note"),
        createdAt: z.string().describe("Creation timestamp in ISO 8601 format"),
        updatedAt: z.string().describe("Last updated timestamp in ISO 8601 format"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ title, content, category = "general" }) => {
      try {
        const id = `note_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
        const now = new Date().toISOString();
        const note: Note = {
          id,
          title,
          content,
          category,
          createdAt: now,
          updatedAt: now,
        };

        await env.NOTES.put(`note:${id}`, JSON.stringify(note));

        // Notify clients that the resource list has changed
        try {
          await server.sendResourceListChanged();
        } catch {
          // Ignore notification failures when no active listener stream exists
        }

        const summaryText = `Created note '${note.title}' with ID ${note.id} in category '${note.category}'.`;

        return {
          content: [
            {
              type: "text",
              text: summaryText,
            },
          ],
          structuredContent: note,
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to create note: ${err instanceof Error ? err.message : String(err)}. Please retry.`,
            },
          ],
        };
      }
    }
  );

  // 4. delete_note
  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete an account note by its unique ID. This operation is irreversible and cannot be undone.",
      inputSchema: {
        // Zod 4: required_error is not a constructor param on z.string().
        // The regex validator already rejects anything that isn't a 'note_…' string.
        id: z
          .string()
          .regex(
            /^note_[a-zA-Z0-9_-]+$/,
            "Invalid note ID format. IDs must start with 'note_' (e.g. 'note_m8x9y0_abc123'). Call list_notes to check valid IDs."
          )
          .describe("Unique identifier of the note to permanently delete. Required."),
      },
      outputSchema: {
        deleted: z.boolean().describe("Whether the note was successfully deleted"),
        id: z.string().describe("ID of the deleted note"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ id }) => {
      try {
        const raw = await env.NOTES.get(`note:${id}`);
        if (!raw) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Cannot delete note '${id}': note does not exist or was already deleted. Call 'list_notes' to view existing notes.`,
              },
            ],
          };
        }

        await env.NOTES.delete(`note:${id}`);

        // Notify clients that the resource list has changed
        try {
          await server.sendResourceListChanged();
        } catch {
          // Ignore notification failures when no active listener stream exists
        }
        const summaryText = `Permanently deleted note '${id}'.`;

        return {
          content: [
            {
              type: "text",
              text: summaryText,
            },
          ],
          structuredContent: {
            deleted: true,
            id,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to delete note '${id}': ${err instanceof Error ? err.message : String(err)}. Please retry.`,
            },
          ],
        };
      }
    }
  );
}
