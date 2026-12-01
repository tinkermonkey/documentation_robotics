#!/usr/bin/env node

/**
 * ensure-bun.js
 *
 * Makes the local `bun` devDependency usable before a build or test run (#1517).
 *
 * `node_modules/.bin/bun` points at the `bun` npm package, whose real binary is
 * fetched by its postinstall script. A worktree installed with --ignore-scripts
 * (or by pnpm) never ran it, and because `node_modules/.bin` comes first on the
 * PATH inside npm scripts, the placeholder shadows a working global bun and
 * every `bun ...` call fails. When the local bun does not run, this runs the
 * package's own `install.js` once, which is the same step as `npm rebuild bun`.
 *
 * Usage (from cli/): node scripts/ensure-bun.js
 */

import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

/** Whether `node_modules/bun` is installed but its binary does not run. */
export function localBunBroken(cliDir) {
  const pkgDir = path.join(cliDir, "node_modules", "bun");
  if (!fs.existsSync(path.join(pkgDir, "install.js"))) return false;
  const bin = path.join(pkgDir, "bin", "bun.exe");
  if (!fs.existsSync(bin)) return true;
  const probe = spawnSync(bin, ["--version"], { stdio: "ignore" });
  return probe.status !== 0;
}

/** Runs the bun package's postinstall when its binary is missing. Returns true when it ran. */
export function ensureBun(cliDir) {
  if (!localBunBroken(cliDir)) return false;
  console.log("bun's postinstall was not run in node_modules: running it now (same as `npm rebuild bun`)");
  const result = spawnSync(process.execPath, ["install.js"], {
    cwd: path.join(cliDir, "node_modules", "bun"),
    stdio: "inherit"
  });
  if (result.status !== 0) {
    console.error("Could not set up bun. Run `npm rebuild bun` in cli/, then retry.");
    process.exit(result.status ?? 1);
  }
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureBun(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
}
