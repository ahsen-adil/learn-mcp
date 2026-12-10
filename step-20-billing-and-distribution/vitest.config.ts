import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import fs from "node:fs";
import path from "node:path";

// Load .dev.vars if present for local test runner
const devVarsPath = path.resolve(__dirname, ".dev.vars");
let dbUrl = "";
let dbUrlEnterprise = "";
let stripeKey = "";
if (fs.existsSync(devVarsPath)) {
  const content = fs.readFileSync(devVarsPath, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_")) {
      process.env[key] = val;
    } else if (key === "DATABASE_URL") {
      dbUrl = val;
    } else if (key === "DATABASE_URL_ENTERPRISE") {
      dbUrlEnterprise = val;
    } else if (key === "STRIPE_SECRET_KEY" && val.startsWith("sk_test_")) {
      stripeKey = val;
    }
  }
}

export default defineConfig({
  resolve: {
    alias: {
      "pg-protocol": path.resolve(__dirname, "node_modules/pg-protocol/dist/index.js"),
      "pg-cloudflare": path.resolve(__dirname, "node_modules/pg-cloudflare/dist/index.js"),
    },
  },
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    fileParallelism: false,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        compatibilityDate: "2026-08-22",
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-at-least-32-chars-long-for-vitest-runner",
          USE_TEST_EMBEDDER: "1",
          // Step 15: keep events/stream (push) requests short in tests.
          EVENTS_STREAM_MAX_MS: "4000",
          // Step 20: companies with no plan row get this plan in tests (development only),
          // so the earlier steps' tests aren't stopped by the free plan's limit. The
          // billing tests give their companies explicit plans.
          TEST_DEFAULT_PLAN: "team",
          // A test-only webhook secret: the billing tests sign their own Stripe events.
          STRIPE_WEBHOOK_SECRET: "whsec_test_vitest_billing_secret_0123456789",
          // Test-mode key from .dev.vars (optional): only the real-Checkout test uses it.
          ...(stripeKey ? { STRIPE_SECRET_KEY: stripeKey } : {}),
          ...(dbUrl ? { DATABASE_URL: dbUrl } : {}),
          ...(dbUrlEnterprise ? { DATABASE_URL_ENTERPRISE: dbUrlEnterprise } : {}),
        },
      },
    }),
  ],
});
