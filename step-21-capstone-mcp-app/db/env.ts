/**
 * Reads .dev.vars for the Node scripts in db/ (migrate, seed). Values already set in the
 * process environment win, so CI can pass DATABASE_URL_OWNER for staging or production.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function envValue(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  const file = path.join(PROJECT_ROOT, ".dev.vars");
  if (!fs.existsSync(file)) return undefined;
  for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0 && trimmed.slice(0, eq).trim() === key) return trimmed.slice(eq + 1).trim();
  }
  return undefined;
}

/** Hides the password in a connection string before it is printed. */
export function maskUrl(url: string): string {
  return url.replace(/:\/\/([^:]+):[^@]+@/, "://$1:****@");
}
