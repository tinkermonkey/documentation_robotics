#!/usr/bin/env node
/**
 * Preflight for cli/ scripts that need an installed and built tree. A fresh git
 * worktree has neither node_modules nor the git-ignored src/generated/, and
 * tsc then fails with "This is not the tsc command" or "Cannot find module
 * ../generated/layer-registry.js" (#1740). The repo root has its own node_modules
 * (the spec build and its tests, #1987): without it the build-spec tests fail with
 * errors that don't say why. Prints one line naming what to run.
 *
 * The root install is only checked with --root, for the scripts that run the repo's tests;
 * building the CLI needs only cli/ (CI builds it without a root install).
 *
 * `--suite` checks the install the fs-compatibility suite needs: cli-validation/test-suite has its
 * own node_modules (`yaml`), and a fresh worktree lacks it (#2153).
 *
 * `--dist` checks that dist/ was built, which the unit tests import (they fail with "Cannot find
 * module '../dist/core/...'" otherwise, #2236). `npm run build:dist` builds it without the viewer
 * download (the build's one network step), which is all those tests need.
 *
 * Usage: node scripts/check-setup.js [--deps-only] [--root] [--suite] [--dist]
 */
import { existsSync, realpathSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

/**
 * What to run to finish setting up this tree, or null when it is set up. The repo-root
 * install is only checked inside the repository (the spec build script is there); a cli/
 * outside it (an installed package) has no root to install.
 */
export function setupProblem(cliDir, { depsOnly = false, root = false, suite = false, dist = false } = {}) {
  const rootDir = path.join(cliDir, "..");
  const inRepo = existsSync(path.join(rootDir, "spec", "scripts", "build-spec.ts"));
  const missingCliDeps = !existsSync(path.join(cliDir, "node_modules", ".bin", "tsc"));
  const missingRootDeps = root && inRepo && !existsSync(path.join(rootDir, "node_modules", "ajv"));

  // The suite is a separate package, so it is only checked where it lives (inside the repository).
  const suiteDir = path.join(rootDir, "cli-validation", "test-suite");
  if (suite && existsSync(path.join(suiteDir, "package.json")) && !existsSync(path.join(suiteDir, "node_modules", "yaml"))) {
    return "run `npm ci` in cli-validation/test-suite";
  }
  if (missingCliDeps && missingRootDeps) {
    return "run `npm ci` at the repo root and in cli/, then `npm run build` in cli/";
  }
  if (missingRootDeps) {
    return "run `npm ci` at the repo root (its node_modules is missing, and the build-spec tests fail with unrelated errors without it)";
  }
  if (missingCliDeps) {
    return "run `npm ci` in cli/ (and at the repo root for `npm run build:spec`), then `npm run build` in cli/";
  }
  if (!depsOnly && !existsSync(path.join(cliDir, "src", "generated", "layer-registry.ts"))) {
    return "run `npm run build` in cli/ (src/generated/ is not built; `npm run build:dist` does the same without the viewer download, for an offline run)";
  }
  if (dist && !existsSync(path.join(cliDir, "dist", "cli.js"))) {
    return "run `npm run build:dist` in cli/ (dist/ is not built, and the tests import it; `npm run build` does the same and downloads the viewer bundle too)";
  }
  return null;
}

// Compare real paths: node resolves the module's URL through symlinks, argv[1] it does not.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const cliDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const problem = setupProblem(cliDir, {
    depsOnly: process.argv.includes("--deps-only"),
    root: process.argv.includes("--root"),
    suite: process.argv.includes("--suite"),
    dist: process.argv.includes("--dist"),
  });
  if (problem) {
    console.error(`Fresh worktree? ${problem}.`);
    process.exit(1);
  }
}
