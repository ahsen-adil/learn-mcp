import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import fs from "node:fs";
import path from "node:path";

// Tests run inside the Workers runtime (Miniflare) against the Neon "dev" branch.
// .dev.vars supplies DATABASE_URL (the stockroom_app role) and DATABASE_URL_OWNER (setup only).
const vars: Record<string, string> = {};
const devVarsPath = path.resolve(import.meta.dirname, ".dev.vars");
if (fs.existsSync(devVarsPath)) {
  for (const line of fs.readFileSync(devVarsPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
}

export default defineConfig({
  resolve: {
    alias: {
      "pg-protocol": path.resolve(import.meta.dirname, "node_modules/pg-protocol/dist/index.js"),
      "pg-cloudflare": path.resolve(import.meta.dirname, "node_modules/pg-cloudflare/dist/index.js"),
    },
  },
  test: {
    testTimeout: 60000,
    hookTimeout: 120000,
    fileParallelism: false,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // The local workerd may not know the newest dates yet; tests pin one it supports.
        compatibilityDate: "2026-08-22",
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-at-least-32-chars-long-for-vitest-runner",
          CONFIRMATION_SECRET: "test-confirmation-secret-at-least-32-characters",
          ...(vars.DATABASE_URL ? { DATABASE_URL: vars.DATABASE_URL } : {}),
          ...(vars.DATABASE_URL_OWNER ? { DATABASE_URL_OWNER: vars.DATABASE_URL_OWNER } : {}),
        },
      },
    }),
  ],
});
