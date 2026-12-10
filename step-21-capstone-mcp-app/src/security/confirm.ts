/**
 * Confirmations for actions that spend money or destroy data.
 *
 * A gated tool (approve_purchase_order, cancel_purchase_order, clear_po_draft, remove_staff) does not run on
 * the first call. The first call returns an `input_required` result with a form-mode
 * elicitation that says exactly what will happen and asks the user to type the target
 * (an email, a report ID, or CLEAR). It also returns a sealed `requestState`, which is
 * the confirmation token. The retry must send that token back with the typed text.
 *
 * The server is stateless, so nothing is stored for a pending confirmation. Instead the
 * token carries its own proof: an HMAC-SHA256 over the company, the user, the tool name,
 * a digest of the arguments and an expiry. Any change to those fields makes the token
 * fail verification. Each token is accepted once: its nonce is recorded in KV for as
 * long as the token could still be valid.
 *
 * The HMAC key is the Wrangler secret CONFIRMATION_SECRET. It is separate from
 * BETTER_AUTH_SECRET, so a leaked auth-signing key cannot forge confirmations. If the
 * secret is missing or too short, confirmations are refused (fail closed).
 */
import type { TenantContext } from "../tenant.js";
import { tenantKey } from "../tenant.js";

export const CONFIRMATION_TTL_MS = 5 * 60_000;
const MIN_SECRET_LENGTH = 32;
/** KV keeps used nonces a little longer than the token's lifetime, so a replay is always caught. */
const USED_NONCE_TTL_SECONDS = 15 * 60;

const encoder = new TextEncoder();

/** The text a tool returns in place of running; the confirmation happens in the retry. */
export interface ConfirmationSpec {
  tool: string;
  /** The validated arguments the confirmation is bound to (never the confirmation fields). */
  args: Record<string, unknown>;
  /** What the user must type to confirm, e.g. the member's email or a report ID. */
  target: string;
  /** One plain sentence on what will happen if the user confirms. */
  consequence: string;
  /** Extra structuredContent fields the tool's output schema requires (e.g. cleared: false). */
  pending?: Record<string, unknown>;
}

export interface ConfirmationInput {
  confirmation_token?: string;
  confirm_text?: string;
}

/** A tool result the gate can return. Matches the shape the other tools in this server return. */
// A type alias (not an interface) so it has an implicit index signature, as the SDK requires.
export type GateResult = {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};

interface Payload {
  v: 1;
  /** company (orgId) */
  o: string;
  /** user */
  u: string;
  /** tool name */
  t: string;
  /** digest of the arguments */
  a: string;
  /** expiry, epoch milliseconds */
  x: number;
  /** random nonce, recorded once the confirmation is used */
  n: string;
}

export type OpenResult =
  | { ok: true; payload: Payload }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "not_for_this_request" };

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** True when the secret is strong enough to sign confirmations. */
export function isConfirmationSecretValid(secret?: string): secret is string {
  return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/**
 * A stable digest of the arguments. Keys are sorted, so the same arguments always give
 * the same digest, whatever order the client sent them in.
 */
export async function argsDigest(args: Record<string, unknown>): Promise<string> {
  const sorted = Object.keys(args)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = args[key];
      return acc;
    }, {});
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(sorted)));
  return toBase64Url(new Uint8Array(digest));
}

/** Seals a confirmation for this company, user, tool and argument set. */
export async function sealConfirmation(
  secret: string,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  tool: string,
  args: Record<string, unknown>,
  now: number = Date.now()
): Promise<string> {
  const payload: Payload = {
    v: 1,
    o: tenant.orgId,
    u: tenant.userId,
    t: tool,
    a: await argsDigest(args),
    x: now + CONFIRMATION_TTL_MS,
    n: crypto.randomUUID(),
  };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(body));
  return `${body}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Checks a token's signature, expiry and binding. It does not record the nonce: the
 * caller does that once everything else has passed.
 */
export async function openConfirmation(
  secret: string,
  token: string,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  tool: string,
  args: Record<string, unknown>,
  now: number = Date.now()
): Promise<OpenResult> {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "malformed" };
  }
  const [body, signature] = parts;

  let signatureBytes: Uint8Array;
  try {
    signatureBytes = fromBase64Url(signature);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  // crypto.subtle.verify compares in constant time, so a forged token cannot be guessed byte by byte.
  const signatureOk = await crypto.subtle.verify("HMAC", await hmacKey(secret), signatureBytes, encoder.encode(body));
  if (!signatureOk) {
    return { ok: false, reason: "bad_signature" };
  }

  let payload: Payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as Payload;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (payload?.v !== 1 || typeof payload.n !== "string" || typeof payload.x !== "number") {
    return { ok: false, reason: "malformed" };
  }
  if (payload.x <= now) {
    return { ok: false, reason: "expired" };
  }
  // Company, user, tool and arguments must all match this request. A confirmation for
  // another company, another user, another tool or other arguments is refused.
  if (
    payload.o !== tenant.orgId ||
    payload.u !== tenant.userId ||
    payload.t !== tool ||
    payload.a !== (await argsDigest(args))
  ) {
    return { ok: false, reason: "not_for_this_request" };
  }
  return { ok: true, payload };
}

function gateError(code: string, status: number, message: string): GateResult {
  return {
    isError: true,
    content: [{ type: "text", text: `### ⛔ ${code}\n\n${message}` }],
    structuredContent: { success: false, error: { code, status, message } },
  };
}

/**
 * The gate every destructive tool calls before doing anything.
 *
 * Returns null when the confirmed action may run. Otherwise returns the result the tool
 * must send back: the confirmation request (first call) or a refusal (a bad retry).
 */
export async function gateDestructiveAction(
  env: Env,
  tenant: TenantContext,
  spec: ConfirmationSpec,
  input: ConfirmationInput
): Promise<GateResult | null> {
  const secret = (env as { CONFIRMATION_SECRET?: string }).CONFIRMATION_SECRET;
  if (!isConfirmationSecretValid(secret)) {
    return gateError(
      "CONFIRMATION_UNAVAILABLE",
      503,
      "Confirmations are not configured on this server, so this action is refused. The operator must set the CONFIRMATION_SECRET secret (at least 32 characters)."
    );
  }

  // First call: nothing has run. Ask the user, and hand back a sealed token for the retry.
  if (!input.confirmation_token) {
    const token = await sealConfirmation(secret, tenant, spec.tool, spec.args);
    const seconds = Math.round(CONFIRMATION_TTL_MS / 1000);
    return {
      content: [
        {
          type: "text",
          text:
            `### ❓ Please confirm\n\n${spec.consequence}\n\n` +
            `Nothing has changed yet. Ask the user to type **${spec.target}** to confirm. ` +
            `If they do, call ${spec.tool} again with the same arguments, confirmation_token set to the token below, and confirm_text set to what they typed. ` +
            `The confirmation expires in ${seconds} seconds.\n\n` +
            `Confirmation token: ${token}`,
        },
      ],
      structuredContent: {
        ...(spec.pending ?? {}),
        success: false,
        resultType: "input_required",
        confirmation_required: true,
        requestState: token,
        expires_in_seconds: seconds,
        inputRequests: {
          confirm: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `${spec.consequence} Type ${spec.target} to confirm.`,
              requestedSchema: {
                type: "object",
                properties: {
                  confirm_text: {
                    type: "string",
                    title: `Type ${spec.target} to confirm`,
                    description: "Only the text above, typed exactly. Nothing else is asked for.",
                  },
                },
                required: ["confirm_text"],
              },
            },
          },
        },
      },
    };
  }

  // Retry: the token must be genuine, unexpired and bound to this exact request.
  const opened = await openConfirmation(secret, input.confirmation_token, tenant, spec.tool, spec.args);
  if (!opened.ok) {
    if (opened.reason === "expired") {
      return gateError("CONFIRMATION_EXPIRED", 410, "The confirmation has expired. Start again, so the user can confirm a fresh request.");
    }
    return gateError(
      "CONFIRMATION_REJECTED",
      403,
      "The confirmation does not match this request (it was changed, forged, or issued for another company, user, tool or set of arguments). Nothing was done."
    );
  }

  // The typed text must match the target exactly. Emails are compared without case.
  const typed = (input.confirm_text ?? "").trim();
  const matches = spec.target.includes("@") ? typed.toLowerCase() === spec.target.toLowerCase() : typed === spec.target;
  if (!matches) {
    return gateError("CONFIRMATION_MISMATCH", 400, `The typed text does not match. The user must type ${spec.target} exactly. Nothing was done.`);
  }

  // One use only: a token that already ran is refused, even inside its lifetime.
  const usedKey = tenantKey(tenant, "confirm-used", opened.payload.n);
  if (await env.SETTINGS_KV.get(usedKey)) {
    return gateError("CONFIRMATION_REUSED", 409, "This confirmation was already used. Ask the user again to start a new request.");
  }
  await env.SETTINGS_KV.put(usedKey, "1", { expirationTtl: USED_NONCE_TTL_SECONDS });
  return null;
}
