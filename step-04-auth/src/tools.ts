import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenantContext } from "./index.js";

export interface Note {
  id: string;
  title: string;
  content: string;
  category: "customer" | "sales" | "meeting" | "general";
  createdAt: string;
  updatedAt: string;
}

// Zod 4: z.enum() no longer accepts an errorMap constructor param.
const NoteCategoryEnum = z.enum(["customer", "sales", "meeting", "general"]).describe(
  "Must be one of: 'customer', 'sales', 'meeting', or 'general'."
);

/**
 * Tenant helper to generate per-company, per-user KV key for notes.
 * Format: org:<orgId>:user:<userId>:note:<noteId>
 */
export function getNoteKey(orgId: string, userId: string, noteId: string): string {
  return `org:${orgId}:user:${userId}:note:${noteId}`;
}

/**
 * Tenant helper to generate per-company, per-user KV prefix for listing notes.
 */
export function getNotesPrefix(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}:note:`;
}

/**
 * Register notes tools and tenant admin tools on the provided McpServer instance.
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
        const { userId, orgId } = getTenantContext();
        const prefix = getNotesPrefix(orgId, userId);
        const listResult = await env.NOTES.list({ prefix, limit: 100 });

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
        const { userId, orgId } = getTenantContext();
        const key = getNoteKey(orgId, userId, id);
        const raw = await env.NOTES.get(key);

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
        const { userId, orgId } = getTenantContext();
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

        const key = getNoteKey(orgId, userId, id);
        await env.NOTES.put(key, JSON.stringify(note));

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
        const { userId, orgId } = getTenantContext();
        const key = getNoteKey(orgId, userId, id);
        const raw = await env.NOTES.get(key);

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

        await env.NOTES.delete(key);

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

  // 5. list_company_members (Admin-only tool)
  server.registerTool(
    "list_company_members",
    {
      description:
        "List all members and their roles for the authenticated user's company. Admin-only operation.",
      inputSchema: {},
      outputSchema: {
        organizationId: z.string().describe("Company / organization identifier"),
        count: z.number().describe("Number of members returned"),
        members: z.array(
          z.object({
            id: z.string().describe("Membership ID"),
            userId: z.string().describe("User ID"),
            name: z.string().nullable().optional().describe("User full name"),
            email: z.string().nullable().optional().describe("User email address"),
            role: z.string().describe("Role within company ('admin' or 'member')"),
            createdAt: z.string().describe("When user joined the company"),
          })
        ),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async () => {
      const { orgId, role } = getTenantContext();

      if (role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Forbidden (403): Only company administrators can list company members. Your current role is 'member'.",
            },
          ],
        };
      }

      try {
        const result = await env.DB.prepare(
          `SELECT m.id, m.userId, m.role, m.createdAt, u.name, u.email
           FROM member m
           LEFT JOIN user u ON m.userId = u.id
           WHERE m.organizationId = ?
           ORDER BY m.createdAt ASC`
        ).bind(orgId).all<{
          id: string;
          userId: string;
          role: string;
          createdAt: string;
          name: string | null;
          email: string | null;
        }>();

        const members = result.results || [];
        const summaryText =
          `Company ${orgId} has ${members.length} member(s):\n` +
          members.map((m) => `• [${m.role}] ${m.name || "Unnamed"} (${m.email || m.userId})`).join("\n");

        return {
          content: [
            {
              type: "text" as const,
              text: summaryText,
            },
          ],
          structuredContent: {
            organizationId: orgId,
            count: members.length,
            members,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Failed to query company members: ${err instanceof Error ? err.message : String(err)}.`,
            },
          ],
        };
      }
    }
  );
}
