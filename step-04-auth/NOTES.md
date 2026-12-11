# Step 04: Adding Authorization with Better Auth and D1

**Live MCP URL:** `https://learn-mcp-step-04.learn-mcp-ahsen.workers.dev/mcp`

**Project defence video:** _(add the unlisted link after recording; see SUBMITTING.md section 10)_

## Overview

In Step 04, the Stockroom Account Notes server was secured behind OAuth 2.1 authentication backed by Better Auth and Cloudflare D1. Every user belongs to a company (tenant) with a role (`member` or `admin`), personal workspaces are provisioned upon first sign-in, notes are strictly partitioned in Workers KV by tenant and user (`org:<orgId>:user:<userId>:note:<noteId>`), and tools enforce tenant isolation and role-based access control (RBAC).

---

## 1. How SSO and the Connector's OAuth Sign-In Fit Together

When an enterprise distributor or retailer connects Claude or ChatGPT to Stockroom's remote MCP server, two distinct authorization flows operate in harmony:

```
+-------------+         (1) OAuth 2.1 Connect          +------------------------+
|             | -------------------------------------> |                        |
|  Claude /   |                                        |  Stockroom MCP Server  |
|   ChatGPT   | <------------------------------------- | (Resource & Auth Srvr) |
|             |        (2) 401 + Discovery URL         +------------------------+
+-------------+                                                    |
       |                                                           | Redirects
       v                                                           v
+--------------------------------------------------------------------------------+
|  Human User in Browser                                                         |
|  (3) Opens /login?client_id=...&redirect_uri=...&code_challenge=...            |
|  (4) Clicks "Sign in with Company SSO" and enters work email (alice@acme.com)  |
+--------------------------------------------------------------------------------+
                                                                   |
                                                                   | (5) OIDC / SAML Authn
                                                                   v
                                                       +------------------------+
                                                       |    Enterprise IdP      |
                                                       | (Okta, Entra ID, etc.) |
                                                       +------------------------+
                                                                   |
                                                                   | (6) Identity Assertion
                                                                   v
+--------------------------------------------------------------------------------+
|  Stockroom MCP Server (Better Auth SSO Callback)                               |
|  (7) Maps enterprise identity to user & company; issues OAuth authorization    |
|      code back to Claude/ChatGPT callback URI                                  |
+--------------------------------------------------------------------------------+
       |
       | (8) Exchange Code for MCP Bearer Token
       v
+-------------+         (9) MCP Tool Calls with Token          +------------------------+
|  Claude /   | ---------------------------------------------> |  /mcp Protected EP     |
|   ChatGPT   |                                                |  Enforces Tenant & RBAC|
+-------------+                                                +------------------------+
```

### Flow 1: Host to Connector (OAuth 2.1)
- Claude and ChatGPT act as OAuth 2.1 clients connecting to our remote MCP server.
- Our server acts as the **OAuth Resource Server** (`/mcp`) and **Authorization Server** (`/api/auth/*`).
- When Claude discovers the server, it initiates an authorization code flow with PKCE (`S256`), redirecting the user to `/login`.

### Flow 2: Connector to Enterprise Identity Provider (SSO via `@better-auth/sso`)
- At the `/login` screen, rather than using a local password, the employee signs in with their company identity (OIDC or SAML 2.0).
- Our server acts as an OAuth/SAML client (Relying Party / Service Provider) to the customer's enterprise Identity Provider (Okta, Microsoft Entra ID, Google Workspace).
- The enterprise IdP verifies employee credentials and MFA, and returns a verified identity assertion to `/api/auth/sso/callback/:providerId`.

### Identity vs. Authorization: Keep Our Own Rules
- **SSO proves *who* the person is**: The company's IdP attests to employee identity, email, and company affiliation.
- **Our server decides *what* they may do**:
  - The server maps the verified identity to a `user` and `organization` record in Cloudflare D1.
  - On every single MCP request to `/mcp`, `authenticateMcpRequest` verifies the bearer token and queries the `member` table for the user's live role (`member` or `admin`).
  - Tools enforce Stockroom's business rules: members can only read and manage their own KV notes (`org:<orgId>:user:<userId>:note:<noteId>`), and administrative tools (`list_company_members`) reject non-admin users with clear 403-style errors regardless of what groups the IdP asserted.

---

## 2. Enterprise-Managed Authorization vs. SSO

While Single Sign-On (SSO) solves identity federation for interactive users, the Model Context Protocol defines **Enterprise-Managed Authorization** for enterprise agentic automation.

| Dimension | Single Sign-On (SSO) | Enterprise-Managed Authorization (EMA) |
| :--- | :--- | :--- |
| **Primary Use Case** | Interactive, human-driven sign-in in chat clients. | Autonomous AI Workers and enterprise cloud agents running without human presence. |
| **User Interaction** | **Interactive**: Human user clicks "Sign in", is redirected through browser screens, enters credentials, and confirms consent. | **Zero-touch / Headless**: No browser, no interactive redirects, no human clicking "Allow access". |
| **Authorization Scope** | Authorized by individual employee per session. | Pre-authorized once by the enterprise IT administrator for the entire organization or team. |
| **Token Grant Mechanism** | OAuth 2.1 Authorization Code Flow with PKCE + OIDC/SAML browser redirects. | Identity Assertion Grant using an **ID-JAG** (Identity Provider-signed JSON Web Token). |
| **Authority** | Individual consent. | Enterprise administrator policy configured in the corporate IdP (e.g. Okta). |

---

## 3. What our Auth Server Needs to Accept an ID-JAG

To support Enterprise-Managed Authorization, our authorization server would accept an Identity Assertion Grant (ID-JAG) directly from AI clients via the token endpoint (`/api/auth/oauth2/token`):

### 1. Cryptographic Signature Verification
- The ID-JAG is a JWT signed by the customer's enterprise IdP (e.g., Okta).
- Our server retrieves the IdP's published public keys from its JWKS endpoint (`{issuer}/.well-known/jwks.json`).
- Verifies the signature using the matching key ID (`kid`) with strict algorithm enforcement (e.g., `RS256`, `ES256`).

### 2. Standard Claims Validation
- **`iss` (Issuer):** Validates that the issuer matches a registered enterprise IdP domain.
- **`aud` (Audience):** Validates that the audience matches our MCP authorization server's canonical URL (`https://.../api/auth`).
- **`exp` & `nbf` (Validity Window):** Rejects expired tokens or tokens used before their valid window.
- **`jti` (Replay Prevention):** Caches and checks JWT IDs to prevent replay attacks.

### 3. Identity and Tenant Mapping
- Extracts the subject (`sub`) and profile claims (`email`, `org_id`, `groups`).
- Looks up or provisions the user in the D1 `user` table.
- Maps the enterprise identifier to the corresponding tenant `organization` in Stockroom.
- Checks the `member` table to confirm current organization membership and active role.

### 4. Local Token Issuance
- Exchanges the valid enterprise assertion for an internal Stockroom MCP access token.
- Issues a scoped OAuth access token bound to `${baseURL}/mcp`, the resolved `userId`, and `orgId`.

---

## 4. Better Auth Support Status for Enterprise-Managed Authorization

- **Current Status:** Better Auth (v1.7.x) has native support for:
  - Standard OAuth 2.1 authorization code grant with PKCE (`@better-auth/oauth-provider`).
  - Client ID Metadata Documents (`@better-auth/cimd`) and Dynamic Client Registration (DCR).
  - Runtime OpenID Connect and SAML 2.0 Single Sign-On (`@better-auth/sso`).
- **Enterprise-Managed Authorization Support:** Better Auth does **not** yet natively implement the draft MCP Enterprise-Managed Authorization ID-JAG assertion grant profile (`urn:ietf:params:oauth:grant-type:jwt-bearer` / ID-JAG exchange).
- **Decision:** In accordance with the bootcamp guidelines ("Check whether Better Auth supports it yet, and build it only if it does"), we do not introduce fragile monkey-patches or unstandardized custom endpoints. We have architected and documented the exact verification pipeline above, and will enable native support once it lands in the official `@better-auth/mcp` or `@better-auth/oauth-provider` packages.

---

<!-- Sections below drafted by Claude from the code; reread and rewrite in your own words. -->

## Tools

| Tool | Who | What it does |
| --- | --- | --- |
| `list_notes`, `get_note` | any member | read your own notes in your company |
| `create_note`, `delete_note` | any member | write or delete your own notes |
| `list_company_members` | admin only | list the members of your company |

Notes are stored in KV under `org:<orgId>:user:<userId>:note:<noteId>`. The company and user come from the verified token, never from tool input.

## Screenshots

- `claude.png`: a note created through the `step=04` connector after signing in.
- `claude-2-approval.png`: Claude asks for approval before the write tool `create_note` runs.
- `claude-3-connector.png`: the connector in claude.ai, with read-only and write/delete tools separated.
- `claude-4-consent.png`: the OAuth consent screen. `claude-5-signup.png`: the sign-up page (email covered).
- `chatgpt.png`: **still to take** (sign in and use your own notes in ChatGPT).

## How to run it

```bash
cd step-04-auth
npm install
cp .dev.vars.example .dev.vars   # BETTER_AUTH_SECRET and BETTER_AUTH_URL
npm run d1:migrate:local
npm run dev                      # http://localhost:8787/mcp
npm test
npm run d1:migrate:remote && npm run deploy
```
