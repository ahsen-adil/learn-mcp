import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { Note } from "./tools.js";

/**
 * Register note resources and the note://{id} URI template on the McpServer instance.
 *
 * Resources are host/user-controlled data identified by stable URIs.
 * - Dynamic resource template: `note://{id}`
 * - List callback: exposes all stored notes for host resource pickers
 * - Read callback: reads full note text by URI without tool execution overhead
 */
export function registerResources(server: McpServer, env: Env): void {
  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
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
          const listResult = await env.NOTES.list({ prefix: "note:", limit: 100 });
          return listResult.keys
            .map((k) => k.name.replace(/^note:/, ""))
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
      const noteId = Array.isArray(id) ? id[0] : id;
      const raw = await env.NOTES.get(`note:${noteId}`);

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
