import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { type Note, getNoteKey, getNotesPrefix } from "./tools.js";
import { getTenantContext } from "./index.js";

/**
 * Register note resources and the note://{id} URI template on the McpServer instance.
 *
 * Scoped per tenant and authenticated user:
 * - Dynamic resource template: `note://{id}`
 * - List callback: exposes only the current user's notes
 * - Read callback: reads full note text by URI for the authenticated user only
 */
export function registerResources(server: McpServer, env: Env): void {
  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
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

        return {
          resources: allNotes.map((note) => ({
            uri: `note://${note.id}`,
            name: note.title,
            description: `Account note [${note.category}] - Updated: ${note.updatedAt}`,
            mimeType: "text/plain",
          })),
        };
      } catch {
        return {
          resources: [],
        };
      }
    },
    complete: {
      id: async (value) => {
        try {
          const { userId, orgId } = getTenantContext();
          const prefix = getNotesPrefix(orgId, userId);
          const listResult = await env.NOTES.list({ prefix, limit: 100 });
          return listResult.keys
            .map((k) => k.name.replace(prefix, ""))
            .filter((id) => id.includes(value));
        } catch {
          return [];
        }
      },
    },
  });

  server.registerResource(
    "note",
    noteTemplate,
    {
      description:
        "Read a specific Stockroom account note by its unique identifier (e.g. 'note://note_m8x9y0_abc123').",
      mimeType: "text/plain",
    },
    async (uri: URL, { id }: Record<string, string | string[]>) => {
      const { userId, orgId } = getTenantContext();
      const noteId = Array.isArray(id) ? id[0] : id;
      const key = getNoteKey(orgId, userId, noteId);
      const raw = await env.NOTES.get(key);

      if (!raw) {
        throw new Error(
          `Resource '${uri.href}' not found: note '${noteId}' does not exist or was deleted.`
        );
      }

      let note: Note;
      try {
        note = JSON.parse(raw) as Note;
      } catch {
        throw new Error(`Corrupted note data for ID '${noteId}'`);
      }

      const noteText = [
        `Title: ${note.title}`,
        `ID: ${note.id}`,
        `Category: ${note.category}`,
        `Created: ${note.createdAt}`,
        `Updated: ${note.updatedAt}`,
        "",
        note.content,
      ].join("\n");

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: noteText,
          },
        ],
      };
    }
  );
}
