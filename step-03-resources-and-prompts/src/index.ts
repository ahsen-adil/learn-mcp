import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";
import { registerPrompts } from "./prompts.js";

/**
 * Scoped per-request context to safely supply `Env` to the per-request factory
 * without persisting request state across calls in mutable module variables.
 */
export const requestContext = new AsyncLocalStorage<{ env: Env; ctx: ExecutionContext }>();

export function getRequestContext(): { env: Env; ctx: ExecutionContext } {
  const store = requestContext.getStore();
  if (!store) {
    throw new Error("Request context not available");
  }
  return store;
}

/**
 * Cloudflare stateless MCP handler created ONCE at module level.
 */
const mcpHandler = createMcpHandler(
  async () => {
    const { env } = getRequestContext();
    const server = new McpServer(
      {
        name: "learn-mcp-step-03",
        version: "0.1.0",
      },
      {
        capabilities: {
          resources: {
            listChanged: true,
          },
          prompts: {
            listChanged: true,
          },
        },
        instructions:
          "Stockroom Account Notes Server with Tools, Resources, and Prompts. Use list_notes and get_note to inspect notes, create_note and delete_note to modify them, note://{id} resources to attach notes as read-only context, and summarize_notes to generate executive briefings.",
      }
    );

    registerTools(server, env);
    registerResources(server, env);
    registerPrompts(server, env);
    return server;
  },
  {
    route: "/mcp",
  }
);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return requestContext.run({ env, ctx }, () => mcpHandler(request, env, ctx));
    }

    return new Response("Not Found", { status: 404 });
  },
};
