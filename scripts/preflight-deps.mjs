#!/usr/bin/env node
/**
 * Dependency check for the release preflight (#2340): run it before any phase.
 * A fresh git worktree has no node_modules, and the preflight's phases then fail for a reason
 * that has nothing to do with the release. This names each missing install and the command that
 * fixes it, and exits 1 so the preflight reports a setup problem, not a release blocker.
 * It only reads; it never installs.
 *
 * Usage: node scripts/preflight-deps.mjs
 * Exit 0: everything the phases need is there (notes may still print). Exit 1: setup needed.
 */
import { existsSync } from "fs";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import path from "path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const installs = [
  { dir: ".", marker: "ajv", needs: "phases 2-4 (`npx tsx`, `build:spec`)" },
  {
    dir: "cli",
    marker: "typescript",
    needs: "phases 3-5 (`npm run build`, unit, integration, smoke)"
  },
  {
    dir: "cli-validation/test-suite",
    marker: null,
    needs: "phase 5 (`npm run test:fs-compatibility`)"
  }
];

const onPath = (cmd) =>
  spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0;

const missing = [];
for (const { dir, marker, needs } of installs) {
  const nm = path.join(root, dir, "node_modules");
  if (!existsSync(marker ? path.join(nm, marker) : nm)) {
    missing.push({
      what: `${dir}/node_modules`,
      fix: dir === "." ? "npm ci" : `(cd ${dir} && npm ci)`,
      needs
    });
  }
}

// bun runs the cli scripts and tests: the cli install provides it, a global one also works.
const cliBun = path.join(root, "cli", "node_modules", ".bin", "bun");
if (
  !existsSync(cliBun) &&
  !onPath("bun") &&
  existsSync(path.join(root, "cli", "node_modules"))
) {
  missing.push({
    what: "bun",
    fix: "(cd cli && npm ci)",
    needs: "phases 4-5 (the cli scripts and tests)"
  });
}
if (!onPath("git"))
  missing.push({ what: "git", fix: "install git", needs: "every phase" });
if (!onPath("gh"))
  missing.push({
    what: "gh",
    fix: "install the GitHub CLI and `gh auth login`",
    needs: "phases 2 and 8"
  });

if (missing.length === 0) {
  console.log("preflight-deps: ok");
} else {
  console.log(
    "preflight-deps: SETUP NEEDED (not a release blocker; nothing was installed)"
  );
  for (const m of missing)
    console.log(
      `  missing ${m.what}: run \`${m.fix}\` (needed for ${m.needs})`
    );
}
if (!onPath("docker")) {
  console.log('  note: docker not available; phase 6 will report "not run"');
}
process.exit(missing.length ? 1 : 0);
