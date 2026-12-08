#!/usr/bin/env node
/**
 * Preflight for root npm scripts: a fresh git worktree has no node_modules,
 * and `npx tsx` then fails with a bare "Cannot find package 'ajv'" (#1740).
 * Prints one line naming what to run and exits non-zero.
 */
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(path.join(root, "node_modules", "ajv"))) {
  console.error("Dependencies are not installed here (fresh worktree?): run `npm ci` at the repo root.");
  process.exit(1);
}
