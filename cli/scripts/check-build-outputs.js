#!/usr/bin/env node
/**
 * The build's closing check (#2537): the files the build is meant to write into src/generated/
 * are all there. A step that stops early can still leave the build exiting 0 (an unzip waiting
 * on a prompt in a session with no terminal was one), and the bun tests then refuse to run as a
 * STALE BUILD with nothing saying why. This names what is missing and exits 1.
 *
 * Usage: node scripts/check-build-outputs.js
 */
import { existsSync, realpathSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

/** What generate-registry.ts, generate-validators.ts and the spec fingerprint write. */
export const GENERATED_FILES = [
  "layer-registry.ts",
  "layer-types.ts",
  "node-types.ts",
  "relationship-index.ts",
  "index.ts",
  "compiled-validators.ts",
  "spec-fingerprint.json"
];

/** The src/generated files, relative to cli/, the build did not write. */
export function missingBuildOutputs(cliDir) {
  return GENERATED_FILES.map((file) =>
    path.join("src", "generated", file)
  ).filter((relative) => !existsSync(path.join(cliDir, relative)));
}

// Compare real paths: node resolves the module's URL through symlinks, argv[1] it does not.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const cliDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const missing = missingBuildOutputs(cliDir);
  if (missing.length > 0) {
    console.error(
      `BUILD INCOMPLETE: the build did not write ${missing.join(", ")}.`
    );
    console.error(
      "A step before this one stopped without failing (see its output above). Run the build again."
    );
    process.exit(1);
  }
}
