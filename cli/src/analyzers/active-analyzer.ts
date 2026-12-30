/**
 * Shared steps of the analyzer commands (`dr analyzer index`, `dr analyzer verify`) and the
 * codebase MCP tools (`codebase_index`, `codebase_verify`): which analyzer a project uses, its
 * backend, how to install it, which layers verify covers, and whether the index is fresh.
 */

import { spawnSync } from "node:child_process";
import { AnalyzerRegistry } from "./registry.js";
import { MappingLoader } from "./mapping-loader.js";
import { readIndexMeta, readSession } from "./session-state.js";
import { NO_INDEX_CAUSES } from "./cbm-responses.js";
import type { AnalyzerBackend, AnalyzerCodebaseOptions } from "./base-analyzer.js";
import type { DetectionResult, IndexMeta } from "./types.js";
import { VERIFIABLE_LAYERS } from "./types.js";
import { binaryVersion } from "./version.js";
import { startFailureSuggestions } from "./start-failure.js";
import { analyzerInstallGuide } from "./install-guide.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";

export const NO_ANALYZER_SELECTED = "No analyzer selected. Run `dr analyzer discover` first.";

// Layers `verify` can check, defined in types.ts so verify-engine.ts can read it without importing
// this module (which loads the analyzer registry, and through it cbm-analyzer.ts: a cycle).
export { VERIFIABLE_LAYERS } from "./types.js";

/** The analyzer to use: `explicit`, else the one selected for the project (session.json). */
export async function resolveAnalyzerName(projectRoot: string, explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const session = await readSession(projectRoot);
  if (!session) {
    throw new CLIError(NO_ANALYZER_SELECTED, ErrorCategory.USER);
  }
  return session.active_analyzer;
}

/** The registered backend for `name`. Throws a not-found CLIError, with `suggestions`, if none. */
export async function getAnalyzerBackend(name: string, suggestions?: string[]): Promise<AnalyzerBackend> {
  const registry = AnalyzerRegistry.getInstance();
  await registry.initialize();
  const backend = await registry.getAnalyzer(name);
  if (!backend) {
    throw new CLIError(`Analyzer not found: ${name}`, ErrorCategory.NOT_FOUND, suggestions);
  }
  return backend;
}

/** The analyzer's homepage, from its mapping metadata. */
export async function analyzerHomepage(name: string): Promise<string> {
  try {
    const mapper = await MappingLoader.load(name);
    return mapper.getAnalyzerMetadata()?.homepage || "https://github.com/search?q=codebase-memory";
  } catch {
    return "https://github.com/search?q=codebase-memory";
  }
}

/**
 * The error for `dr analyzer index` when detection could not use the analyzer. A binary
 * that was found but could not be started (`detection.error`) gets start-up advice, since
 * pointing at installation instructions would mean reinstalling what is installed.
 */
export async function analyzerUnavailableError(name: string, detection: DetectionResult): Promise<CLIError> {
  if (!detection.installed && detection.error) {
    return new CLIError(`Analyzer could not be started: ${detection.error}`, ErrorCategory.USER, [
      ...startFailureSuggestions(detection.error),
      "Then run `dr analyzer index` again",
    ]);
  }
  return new CLIError(`Analyzer not installed: ${name}`, ErrorCategory.USER, [
    analyzerInstallGuide(),
    "Then run `dr analyzer discover` to select it",
    `Visit: ${await analyzerHomepage(name)}`,
  ]);
}

/** Splits requested layers into the ones verify checks and the ones it has no check for. */
export function splitVerifyLayers(requested: readonly string[] | undefined): {
  verifiable: string[];
  unsupported: string[];
} {
  const layers = requested && requested.length > 0 ? [...requested] : ["api"];
  return {
    verifiable: layers.filter((layer) => VERIFIABLE_LAYERS.includes(layer)),
    unsupported: layers.filter((layer) => !VERIFIABLE_LAYERS.includes(layer)),
  };
}

/** The git HEAD of `dir`, or null when it isn't a git repository or git fails. */
export function currentGitHead(dir: string): string | null {
  try {
    const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: "pipe", encoding: "utf-8" });
    if (result.status !== 0) return null;
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The version of an analyzer's installed binary (`<binary> --version`), or null when none of its
 * binaries runs or prints a version. Reads the binary names from the analyzer's mapping metadata.
 */
export async function installedAnalyzerVersion(analyzerName: string): Promise<string | null> {
  return (await installedAnalyzerBinary(analyzerName))?.version ?? null;
}

/** The analyzer binary this process resolves, and the version it prints. */
export interface InstalledAnalyzerBinary {
  /** The binary's name (`codebase-memory-mcp`). */
  name: string;
  /** Where this process's PATH resolves it (`which`), or null when `which` can't say. */
  path: string | null;
  version: string;
}

/**
 * The analyzer binary this dr process runs: the first of the analyzer's binary names that prints a
 * version, with the path its own PATH resolves it to (#2396). The dr MCP server's PATH can differ
 * from the user's shell, so an old second install can be the one dr runs: naming the path makes
 * that visible. Null when none of its binaries runs or prints a version.
 */
export async function installedAnalyzerBinary(analyzerName: string): Promise<InstalledAnalyzerBinary | null> {
  let binaryNames: string[] = [];
  try {
    const mapper = await MappingLoader.load(analyzerName);
    binaryNames = (mapper.getAnalyzerMetadata()?.binary_names as string[] | undefined) ?? [];
  } catch {
    return null;
  }
  for (const binary of binaryNames) {
    try {
      const version = binaryVersion(binary);
      if (version) return { name: binary, path: resolveOnPath(binary), version };
    } catch {
      // not installed under this name
    }
  }
  return null;
}

/** Where this process's PATH finds `binary` (`which`), or null. */
function resolveOnPath(binary: string): string | null {
  try {
    const result = spawnSync("which", [binary], { stdio: "pipe", encoding: "utf-8", timeout: 5000 });
    return result.status === 0 ? result.stdout.trim().split("\n")[0] || null : null;
  } catch {
    return null;
  }
}

export type IndexFreshness =
  | { indexed: false; fresh: false }
  | {
      indexed: true;
      /** The index was taken at the code's current git HEAD. */
      fresh: boolean;
      meta: IndexMeta;
      /** The code's current git HEAD; null when it can't be read (the index then counts as stale). */
      currentGitHead: string | null;
    };

/**
 * Whether the project has an index from `analyzerName`, and whether it was taken at the code's
 * current git HEAD. Reads `.dr/analyzers/{analyzer}/index-meta.json` and runs git; it does not
 * start the analyzer. The same test as the analyzer's own `status()`.
 */
export async function readIndexFreshness(
  projectRoot: string,
  analyzerName: string,
  codebaseRoot: string,
  gitHead: (dir: string) => string | null = currentGitHead
): Promise<IndexFreshness> {
  const meta = await readIndexMeta(projectRoot, analyzerName);
  if (!meta) return { indexed: false, fresh: false };
  const head = gitHead(codebaseRoot);
  return { indexed: true, fresh: head !== null && head === meta.git_head, meta, currentGitHead: head };
}

/**
 * What an analyzer says against a recorded index (#2812): the record says a run indexed the code, not
 * that the analyzer still has it. Undefined when it holds it, or can't be asked. `held: false` when it
 * holds no index; `held: "unknown"` when asking it failed. One call.
 */
export async function indexDoubt(
  backend: Pick<AnalyzerBackend, "holdsIndex"> | undefined,
  projectRoot: string,
  options: AnalyzerCodebaseOptions
): Promise<{ held: false | "unknown"; reason: string } | undefined> {
  if (!backend?.holdsIndex) return undefined;
  try {
    if (await backend.holdsIndex(projectRoot, options)) return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { held: "unknown", reason: `couldn't ask the analyzer whether it still holds this index: ${message}` };
  }
  return { held: false, reason: `the analyzer holds no index of this project (${NO_INDEX_CAUSES})` };
}
