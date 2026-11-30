import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import fs from "node:fs";
import path from "node:path";

// Load .dev.vars if present for local test runner
const devVarsPath = path.resolve(__dirname, ".dev.vars");
let localHyperdrive = "";
let dbUrl = "";
if (fs.existsSync(devVarsPath)) {
  const content = fs.readFileSync(devVarsPath, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=")) {
      localHyperdrive = trimmed.substring("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=".length).trim();
      process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = localHyperdrive;
    } else if (trimmed.startsWith("DATABASE_URL=")) {
      dbUrl = trimmed.substring("DATABASE_URL=".length).trim();
    }
  }
}

export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        compatibilityDate: "2026-08-22",
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-at-least-32-chars-long-for-vitest-runner",
          ...(dbUrl ? { DATABASE_URL: dbUrl } : {}),
        },
      },
    }),
  ],
});
