import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools.js";

/**
 * Cloudflare stateless MCP handler created ONCE at module level.
 *
 * For every incoming request, the handler invokes the factory function below,
 * which constructs a brand new McpServer instance and registers tools afresh.
 * No state is shared or persisted across requests in module scope.
 */
const mcpHandler = createMcpHandler(
  async () => {
    const server = new McpServer(
      {
        name: "learn-mcp-step-01",
        version: "0.1.0",
      },
      {
        instructions:
          "Stockroom Sales Assistant proof-of-concept server. Use greet to say hello and get_time to check the current time.",
      }
    );

    registerTools(server);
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
      return mcpHandler(request, env, ctx);
    }

    return new Response("Not Found", { status: 404 });
  },
};
