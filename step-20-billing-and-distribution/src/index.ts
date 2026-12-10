import { z } from "zod";
// Force synchronous initialization of Zod schema constructors before downstream MCP SDK top-level schemas evaluate
z.string();
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools.js";
import { registerResources } from "./resources.js";
import { registerPrompts } from "./prompts.js";
import { registerSkills } from "./skills.js";
import { registerReportTasks } from "./report-tasks.js";
import { createAuth, authenticateMcpRequest, isValidAuthSecret, getCorsHeaders, type TenantContext } from "./auth.js";
import { loginPage, consentPage, selectCompanyPage } from "./login.js";
import { testDbConnection } from "./db.js";
import { handleQueueBatch } from "./imports.js";
import { registerEvents } from "./event-tools.js";
import { handleEventsBatch, isEventsQueue } from "./events.js";
import { auditToolCalls } from "./security/audit.js";
import { withSpan } from "./observability.js";
import { meterToolCalls } from "./billing/gate.js";
import { registerBillingTools } from "./billing/tools.js";
import { handleStripeWebhook } from "./billing/webhook.js";
import { handleBillingPage } from "./billing/pages.js";
import { legalPage } from "./legal.js";

export type { TenantContext };

// Durable Object classes must be exported from the Worker's main module so the
// runtime can find the class named in wrangler.jsonc (USER_STATE -> UserState).
export { UserState } from "./user-state.js";
// Step 13 (and step 14, where each run is also an MCP task): the Workflow class must be exported from the main module too
// (SALES_REPORT_WORKFLOW -> SalesReportWorkflow in wrangler.jsonc).
export { SalesReportWorkflow } from "./sales-report-workflow.js";
// Step 20: one CompanyUsage object per company (org:<orgId>) counts the monthly plan usage.
export { CompanyUsage } from "./billing/usage.js";

/**
 * Scoped per-request context to safely supply `Env` and authenticated `TenantContext`
 * to the per-request factory without persisting request state across calls in mutable module variables.
 */
export interface RequestContext {
  env: Env;
  ctx: ExecutionContext;
  auth: TenantContext;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext {
  const store = requestContext.getStore();
  if (!store) {
    throw new Error("Request context not available");
  }
  return store;
}

/**
 * Returns the verified tenant context (userId, orgId, role) for the active tool/resource call.
 * Tools and resources use this rather than taking company or user ID as arguments.
 */
export function getTenantContext(): TenantContext {
  return getRequestContext().auth;
}

/**
 * Cloudflare stateless MCP handler created ONCE at module level.
 */
const mcpHandler = createMcpHandler(
  async () => {
    const { env, auth: tenant } = getRequestContext();
    const server = new McpServer(
      {
        name: "learn-mcp-step-20",
        version: "0.4.0",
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
          "Stockroom Sales Server with Tools, Resources, Prompts, and Skills over MCP. For open questions about how the business is doing (a period's results, a forecast, best products, customers, categories or cities, or the user's own open work), call show_sales_dashboard and pick the view and period from the user's words; it renders the Dashboard widget. Use list_orders to browse individual orders, get_sales_summary for one switchable chart, open_order_form to enter an order and generate_sales_report for a full report. Authenticated per-tenant access to 3NF Neon Postgres business data. Build orders over several turns with add_to_draft, view_draft and submit_draft; write tools are limited to 20 calls per user per minute. Admins can import past orders from CSV in the background with bulk_import_orders and follow it with get_import_status. Sales reports run as durable background jobs. generate_sales_report builds a report over a range of months; clients that support MCP Tasks get a task (progress through tasks/get, a confirmation for reports over 12 months, cancellation with tasks/cancel). Without Tasks, start_sales_report or generate_sales_report return a report_id that get_report_status follows and cancel_sales_report stops. A company admin publishes a finished report with approve_report. Business events (order.created, sales.threshold_reached) are offered through the MCP Events extension (events/list, events/poll, events/stream, events/subscribe); clients without it can call list_recent_events, passing the returned cursor to see only newer events. When an event arrives, consider its next_actions: show list_orders for a new order, or start generate_sales_report for a month that crossed the threshold. Every company has a plan (free, pro or team) with a monthly allowance of usage units, checked by the server on every tool call. get_my_plan shows the plan and usage. When a call reports USAGE_LIMIT_REACHED, pass on its upgrade link; an owner or admin can also call upgrade_plan, which opens Stripe Checkout in the browser. Never ask for card details in the chat. A call that would use a large share of the plan returns a confirmation first: ask the user, then retry with usage_confirmation_token and approve_usage: true.",
      }
    );

    // Step 16: every tool call is audited (who, which tool, when, outcome; never the arguments).
    // This wraps registerTool, so it must run before the tools are registered.
    // Step 18: tag each tool-call log line with the environment and the deployed version.
    auditToolCalls(server, tenant, {
      environment: env.ENVIRONMENT ?? "development",
      version: env.CF_VERSION_METADATA?.id ?? "local",
    });
    // Step 20: the plan and usage check on every tool call. Wraps registerTool after the
    // audit wrapper, so refusals are audited too, and before any tool is registered.
    meterToolCalls(server, env, tenant);
    registerTools(server, env, tenant);
    registerBillingTools(server, env, tenant);
    registerResources(server, env, tenant);
    registerPrompts(server, env, tenant);
    registerSkills(server, env, tenant);
    // Step 14: the Tasks extension (generate_sales_report, tasks/get, tasks/update, tasks/cancel).
    registerReportTasks(server, env, tenant);
    // Step 15: the Events extension (events/*) and the list_recent_events fallback tool.
    registerEvents(server, env, tenant);
    return server;
  },
  {
    route: "/mcp",
    // /mcp enforces OAuth Bearer authentication in authenticateMcpRequest; allow browser/connector origins (claude.ai, chatgpt.com, Inspector)
    allowedOriginHostnames: "*",
  }
);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Preflight OPTIONS support for web clients (e.g. claude.ai, inspector, browser apps)
    if (request.method === "OPTIONS") {
      if (
        url.pathname === "/mcp" ||
        url.pathname.startsWith("/.well-known/") ||
        url.pathname.startsWith("/api/auth")
      ) {
        return new Response(null, {
          status: 204,
          headers: getCorsHeaders(request),
        });
      }
    }

    // Step 20: Stripe's webhook (verified by its own signature, not OAuth) and the billing
    // pages a user opens in the browser. Neither is part of /mcp.
    if (url.pathname === "/billing/webhook") {
      return handleStripeWebhook(request, env);
    }
    const legal = request.method === "GET" ? legalPage(url.pathname) : null;
    if (legal) return legal;
    if (url.pathname.startsWith("/billing/")) {
      const billingPage = await handleBillingPage(request, env);
      if (billingPage) return billingPage;
    }

    // Fail safely if BETTER_AUTH_SECRET is missing or does not meet security requirements.
    // Working authentication endpoints are not exposed with a predictable or weak secret.
    if (!isValidAuthSecret(env.BETTER_AUTH_SECRET)) {
      const corsHeaders = getCorsHeaders(request);
      if (url.pathname === "/mcp") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Server configuration error: Authentication is not configured",
            },
            id: null,
          }),
          {
            status: 500,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          }
        );
      }

      if (
        url.pathname.startsWith("/api/auth") ||
        url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-authorization-server"
      ) {
        return new Response(
          JSON.stringify({
            error: "server_error",
            error_description: "Authentication service is not configured",
          }),
          {
            status: 500,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          }
        );
      }

      return new Response("Not Found", { status: 404 });
    }

    const auth = createAuth(env, request.url);

    // 1. RFC 9728 Protected Resource Metadata & RFC 8414 / OIDC Discovery
    // Handles both root well-known paths and path-suffixed RFC paths (e.g. /.well-known/oauth-authorization-server/api/auth
    // and /.well-known/oauth-protected-resource/mcp) required by strict MCP clients like claude.ai.
    if (url.pathname.startsWith("/.well-known/")) {
      let discoveryReq = request;
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        const rewrittenUrl = new URL("/api/auth/.well-known/oauth-authorization-server", request.url);
        discoveryReq = new Request(rewrittenUrl.toString(), request);
      } else if (
        url.pathname === "/.well-known/openid-configuration" ||
        url.pathname === "/.well-known/openid-configuration/api/auth"
      ) {
        const rewrittenUrl = new URL("/api/auth/.well-known/openid-configuration", request.url);
        discoveryReq = new Request(rewrittenUrl.toString(), request);
      }

      const res = await auth.handler(discoveryReq);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(getCorsHeaders(request))) {
        headers.set(k, v);
      }
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    // 3. Sign-in and consent UI pages
    // Better Auth's mcp() plugin redirects unauthenticated OAuth requests to
    // loginPage ("/login") and consent requests to consentPage ("/consent").
    if (url.pathname === "/login") {
      return loginPage(url);
    }

    if (url.pathname === "/select-company") {
      return selectCompanyPage(url);
    }

    if (url.pathname === "/consent") {
      return consentPage(url);
    }

    // Health and Neon database connectivity check
    if (url.pathname === "/api/db-check") {
      const dbStatus = await testDbConnection(env.HYPERDRIVE?.connectionString || env.DATABASE_URL);
      return new Response(JSON.stringify(dbStatus, null, 2), {
        status: dbStatus.success ? 200 : 503,
        headers: {
          "Content-Type": "application/json",
          ...getCorsHeaders(request),
        },
      });
    }

    // 4. Better Auth endpoints (/api/auth/*)
    // Handles authorization, token issuance, JWKS, dynamic client registration (DCR), and session routes.
    if (url.pathname.startsWith("/api/auth")) {
      const res = await auth.handler(request);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(getCorsHeaders(request))) {
        headers.set(k, v);
      }
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    // 5. Protected MCP endpoint
    if (url.pathname === "/mcp") {
      const authResult = await authenticateMcpRequest(request, env);
      if (!authResult.success) {
        return authResult.response;
      }

      const mcpResponse = await requestContext.run(
        { env, ctx, auth: authResult.auth },
        () => mcpHandler(request, env, ctx)
      );

      const headers = new Headers(mcpResponse.headers);
      for (const [k, v] of Object.entries(getCorsHeaders(request))) {
        headers.set(k, v);
      }
      return new Response(mcpResponse.body, {
        status: mcpResponse.status,
        statusText: mcpResponse.statusText,
        headers,
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  /**
   * Step 12: queue consumer for order-imports and its dead-letter queue. It runs in
   * this same Worker, outside any MCP request, so it gets the company and user only
   * from each message's tenant envelope and re-checks them in the database.
   */
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    // Step 15: the events queue (and its dead-letter queue) has its own consumer.
    // Step 17: one span per consumer invocation, so a slow or failing batch is visible in its trace.
    return withSpan("queue.consume", { "queue.name": batch.queue, "queue.batch_size": batch.messages.length }, async () => {
      if (isEventsQueue(batch.queue)) {
        await handleEventsBatch(batch, env);
        return;
      }
      await handleQueueBatch(batch, env);
    });
  },
};
