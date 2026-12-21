/**
 * The codebase-memory-mcp (CBM) version an experiment indexed with (#2410). Two runs of the same commit and
 * configuration on different CBM versions are different measurements, so the registry records it. Dependency-free.
 */
import { run } from "./exec.js";

/** `codebase-memory-mcp 0.13.0` (or just `0.13.0`) as the version it names, or null. */
export function parseCbmVersion(output: string): string | null {
  return /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(output)?.[1] ?? null;
}

/** The installed CBM's version, or null when it can't be run or says none. */
export function detectCbmVersion(
  command = "codebase-memory-mcp",
  runner: (cmd: string, args: string[]) => string = run
): string | null {
  try {
    return parseCbmVersion(runner(command, ["--version"]));
  } catch {
    return null;
  }
}
