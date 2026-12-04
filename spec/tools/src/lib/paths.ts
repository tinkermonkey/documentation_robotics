import path from "node:path";

/** This package's directory (spec/tools). */
export function toolsDir(): string {
  const here = path.dirname(new URL(import.meta.url).pathname);
  return path.resolve(here, "..", "..");
}

/** The repository root, two levels above spec/tools. */
export function repoRoot(): string {
  return path.resolve(toolsDir(), "..", "..");
}
