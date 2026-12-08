#!/usr/bin/env node
/**
 * Preflight for cli/ scripts that need an installed and built tree. A fresh git
 * worktree has neither node_modules nor the git-ignored src/generated/, and
 * tsc then fails with "This is not the tsc command" or "Cannot find module
 * ../generated/layer-registry.js" (#1740). Prints one line naming what to run.
 *
 * Usage: node scripts/check-setup.js [--deps-only]
 */
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

const cliDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const depsOnly = process.argv.includes("--deps-only");

let problem = null;
if (!existsSync(path.join(cliDir, "node_modules", ".bin", "tsc"))) {
  problem = "run `npm ci` in cli/ (and at the repo root for `npm run build:spec`), then `npm run build` in cli/";
} else if (!depsOnly && !existsSync(path.join(cliDir, "src", "generated", "layer-registry.ts"))) {
  problem = "run `npm run build` in cli/ (src/generated/ is not built)";
}
if (problem) {
  console.error(`Fresh worktree? ${problem}.`);
  process.exit(1);
}
