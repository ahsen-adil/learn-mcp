# Step 01: Hello World: A Minimal Remote MCP Server on Cloudflare

**Live MCP URL:** `https://learn-mcp-step-01.learn-mcp-ahsen.workers.dev/mcp`

## Overview

A minimal remote Model Context Protocol (MCP) server built with TypeScript and deployed to Cloudflare Workers using the Streamable HTTP transport at `/mcp`.

- **Client:** Stockroom (Sales Assistant PoC)
- **Framework:** Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`)
- **Tools exposed:**
  - `greet`: Takes a required `name` string and returns a friendly greeting.
  - `get_time`: Takes an optional IANA `timezone` string (defaults to UTC) and returns the current time.

## Architecture & Statelessness

- **Module Scope:** The handler is created once at module level via `createMcpHandler(...)`.
- **Per-Request Factory:** For every incoming request, the handler invokes the factory function which creates a fresh `McpServer` instance and registers tools afresh.
- **Zero Request State:** Nothing about any request or connection is stored in module variables or global memory, adhering to the 2026-07-28 stateless MCP specification.

## How to Run, Test, and Deploy

### 1. Typecheck
```bash
npm run typecheck
```
Runs `wrangler types && tsc` to verify TypeScript types against Cloudflare runtime bindings.

### 2. Run Tests
```bash
npm test
```
Executes unit tests with Vitest and the Workers test pool, including 20 concurrent requests proving statelessness and isolation.

### 3. Run Locally
```bash
npm run dev
```
Starts the local development server at `http://localhost:8787` with the MCP endpoint at `http://localhost:8787/mcp`.

### 4. Test with MCP Inspector
```bash
npx @modelcontextprotocol/inspector
```
Connect via Streamable HTTP to `http://localhost:8787/mcp` to list and call `greet` and `get_time`.

### 5. Deploy to Cloudflare
```bash
npm run deploy
```
Publishes the worker to Cloudflare Workers as `learn-mcp-step-01` and prints the live public URL.
