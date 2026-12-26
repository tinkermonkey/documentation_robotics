/**
 * Which process answers a dr MCP session, and whether `dr mcp` serves in process or bridges (#2042).
 *
 * `dr mcp` started from the installed `dr` bridges to the shared central process, which every
 * session of the farm uses. Started from any other binary (`node <checkout>/cli/dist/cli.js mcp`)
 * it serves in process: the tools answer with that binary's own code and the session's own
 * environment (Tier 1 credentials included), and its tools register no root in the user farm. The
 * viewer tools (`review_open`, `viewer_link`) do register and may start the shared process, but only when
 * this build is not newer than the shared process, or than the installed `dr` when none runs (#2270):
 * a checkout build never starts or takes over the process the installed `dr` shares. The
 * installed `dr` is found from the `dr` the PATH names and from the global node_modules next to
 * the running node, each resolved through symlinks to a package named `@documentation-robotics/cli`:
 * this process is the installed one when its own package folder is one of them.
 * `DR_MCP_IN_PROCESS` overrides it either way (1 serves in process, 0 bridges).
 *
 * The process records what it serves as (`setServing`), so `project_status` says it (`server.serving`)
 * and the restart advice names the right way to restart. A process that records nothing is the
 * central process.
 * (`application.applicationfunction.decide-mcp-serving`, `application.applicationfunction.find-installed-cli-roots`,
 * `application.applicationfunction.serving-mode`)
 */

import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { getCliBundledSpecVersion, getCliVersion } from "./spec-version.js";

export const CLI_PACKAGE_NAME = "@documentation-robotics/cli";

/** The override: a true value serves in process, a false one bridges, anything else leaves it to the binary. */
export const MCP_IN_PROCESS_ENV = "DR_MCP_IN_PROCESS";

const TRUE_VALUE = /^(1|true|yes|on)$/i;
const FALSE_VALUE = /^(0|false|no|off)$/i;

/** Whether DR_MCP_IN_PROCESS is a true value. */
export function inProcessRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUE_VALUE.test(env[MCP_IN_PROCESS_ENV]?.trim() ?? "");
}

/** Why `dr mcp` serves the way it does. */
export type McpServingReason = "override-in-process" | "override-bridge" | "installed-dr" | "not-installed-dr";

/** What `dr mcp` decided: serve in process or bridge, why, and what it compared. */
export interface McpServingDecision {
  inProcess: boolean;
  reason: McpServingReason;
  /** The package folder this binary runs from. */
  packageRoot: string;
  /** The installed dr's package folders found (empty when the override decided or none was found). */
  installed: string[];
}

/** The package folder (with a package.json named for the CLI) at or above `file`, or null. */
async function cliPackageAbove(file: string): Promise<string | null> {
  let dir = path.dirname(file);
  for (let depth = 0; depth < 8; depth++) {
    try {
      const manifest = JSON.parse(await readFile(path.join(dir, "package.json"), "utf-8")) as { name?: unknown };
      if (manifest.name === CLI_PACKAGE_NAME) return dir;
    } catch {
      // No package.json here (or not readable): look one folder up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

export interface FindInstalledOptions {
  env?: NodeJS.ProcessEnv;
  /** The node running this process (default: process.execPath): its global node_modules is a candidate. */
  execPath?: string;
  platform?: NodeJS.Platform;
}

/**
 * The package folders of the installed `dr`: each `dr` the PATH names, and the global
 * node_modules beside the running node, resolved through symlinks (an `npm link` or an
 * `npm install -g .` therefore names the checkout it was run in). Empty when none is found.
 */
export async function findInstalledCliRoots(options: FindInstalledOptions = {}): Promise<string[]> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const found = new Set<string>();
  const candidates: string[] = [];
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, platform === "win32" ? "dr.cmd" : "dr"));
  }
  for (const file of candidates) {
    try {
      const root = await cliPackageAbove(await realpath(file));
      if (root) found.add(await realpath(root));
    } catch {
      // Not on this PATH entry.
    }
  }
  // Where a global install keeps the package next to the folder its `dr` is linked from, or next to node:
  // npm's prefix on Windows holds `dr.cmd` (a script, not a symlink) beside `node_modules`, a Unix prefix
  // keeps it under `lib/node_modules` beside `bin`. A shim that follows neither (Volta, pnpm) isn't found,
  // so its `dr mcp` serves in process: DR_MCP_IN_PROCESS=0 bridges it.
  const prefixes = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  prefixes.push(path.dirname(options.execPath ?? process.execPath));
  for (const dir of prefixes) {
    for (const globalPackage of [
      path.join(dir, "node_modules", CLI_PACKAGE_NAME),
      path.join(dir, "..", "lib", "node_modules", CLI_PACKAGE_NAME),
    ]) {
      try {
        const root = await cliPackageAbove(path.join(await realpath(globalPackage), "package.json"));
        if (root) found.add(await realpath(root));
      } catch {
        // No global install there.
      }
    }
  }
  return [...found];
}

export interface DecideServingOptions {
  env?: NodeJS.ProcessEnv;
  /** The package folder this binary runs from (running-code.ts's PACKAGE_ROOT). */
  packageRoot: string;
  /** The installed dr's package folders (default: findInstalledCliRoots). */
  findInstalled?: () => Promise<string[]>;
}

/** Whether `dr mcp` serves in process or bridges, from the override, else from which binary runs it. */
export async function decideMcpServing(options: DecideServingOptions): Promise<McpServingDecision> {
  const env = options.env ?? process.env;
  const value = env[MCP_IN_PROCESS_ENV]?.trim() ?? "";
  if (TRUE_VALUE.test(value)) return { inProcess: true, reason: "override-in-process", packageRoot: options.packageRoot, installed: [] };
  if (FALSE_VALUE.test(value)) return { inProcess: false, reason: "override-bridge", packageRoot: options.packageRoot, installed: [] };
  const installed = await (options.findInstalled ?? (() => findInstalledCliRoots({ env })))().catch((): string[] => []);
  const mine = await realpath(options.packageRoot).catch(() => path.resolve(options.packageRoot));
  const isInstalled = installed.includes(mine);
  return { inProcess: !isInstalled, reason: isInstalled ? "installed-dr" : "not-installed-dr", packageRoot: mine, installed };
}

/** The decision in a sentence: "serving in process: ..." or "bridging, as ...", and what changes it. */
export function describeMcpServing(decision: McpServingDecision, version: string = getCliVersion()): string {
  const spec = getCliBundledSpecVersion();
  const where = `CLI ${version} (spec ${spec}) from ${decision.packageRoot}`;
  switch (decision.reason) {
    case "override-in-process":
      return `serving in process: ${where}; ${MCP_IN_PROCESS_ENV}=1 asked for it. Its tools register no root in the user farm, and its viewer tools (review_open, viewer_link) leave the shared process alone when this build is newer than it.`;
    case "override-bridge":
      return `bridging, as ${MCP_IN_PROCESS_ENV}=0 asked, though this binary is not known to be the installed dr (${where}).`;
    case "installed-dr":
      return `bridging, as this binary is the installed dr (${where}); ${MCP_IN_PROCESS_ENV}=1 serves in process instead.`;
    default: {
      const installed = decision.installed.length > 0 ? `the installed dr is at ${decision.installed.join(", ")}` : "no installed dr was found";
      return (
        `serving in process: ${where}, started from a binary other than the installed dr (${installed}), so its tools answer ` +
        `with its own code and its tools register no root in the user farm. Its viewer tools (review_open, viewer_link) register a root and start the shared DR process only when this build is not newer than the shared process (or than the installed dr, when none runs); ` +
        `otherwise they say so and open nothing. ${MCP_IN_PROCESS_ENV}=0 bridges to the shared DR process instead.`
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// What this process serves as

/**
 * What answers a dr MCP session: this process (one `dr mcp` client), or the shared central process.
 * The version it runs is `server.version` and the spec it bundles `spec.bundledSpec`, beside it in project_status.
 */
export interface ServingInfo {
  mode: "in-process" | "central" | "cli";
  /** Why, and what changes it, in a sentence. */
  summary: string;
  /** In process: the package folder this binary runs from (project_status leaves it out when server.comparedWith names the same folder). */
  packageRoot?: string;
}

let serving: { inProcess: boolean; decision?: McpServingDecision; cli?: true } = { inProcess: false };

/**
 * Records that this process is a `dr` command answering for itself (`dr project status`), not a session of the shared DR process (#2329):
 * its pid and start time in the answer are the command's own, and it started no central process.
 */
export function setServingCli(): void {
  serving = { inProcess: false, cli: true };
}

/** Records that this process serves one `dr mcp` client in process, with why. */
export function setServingInProcess(decision: McpServingDecision): void {
  serving = { inProcess: true, decision };
}

/** Forgets what was recorded: this process is the central process again (tests). */
export function resetServing(): void {
  serving = { inProcess: false };
}

/** Whether this process serves one `dr mcp` client in process (no central process to stop). */
export function isServingInProcess(): boolean {
  return serving.inProcess;
}

/**
 * The CLI versions of the installed dr's package folders this process found when it decided to serve
 * in process (none when it bridges or found no installed dr). A folder whose package.json can't be
 * read is left out.
 */
export async function installedCliVersions(): Promise<string[]> {
  if (!serving.inProcess || !serving.decision) return [];
  const versions: string[] = [];
  for (const root of serving.decision.installed) {
    try {
      const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf-8")) as { version?: unknown };
      if (typeof manifest.version === "string") versions.push(manifest.version);
    } catch {
      // Not readable: it says nothing about the installed version.
    }
  }
  return versions;
}

/** What answers a session here, for project_status's `server.serving`. */
export function servingInfo(): ServingInfo {
  if (serving.cli) {
    return {
      mode: "cli",
      summary:
        "Answered by this dr command in its own process: the pid and startedAt here are the command's, which ends when it returns. " +
        "A status only reads: it started no central DR process and leaves none. Only review_open, viewer_link, dr mcp, dr visualize and dr serve start one; " +
        "dr serve --status shows whether one runs and dr serve --stop ends it (every session's tabs and DrBot turns with it).",
    };
  }
  if (serving.inProcess && serving.decision) {
    return {
      mode: "in-process",
      packageRoot: serving.decision.packageRoot,
      summary:
        "Serving in process, not through the shared DR process: " +
        (serving.decision.reason === "override-in-process"
          ? `${MCP_IN_PROCESS_ENV}=1 asked for it.`
          : `started from a binary other than the installed dr (${MCP_IN_PROCESS_ENV}=0 bridges).`) +
        " Its viewer tools start or register nothing on the shared DR process when this build is newer.",
    };
  }
  return {
    mode: "central",
    summary: "Answered by the shared DR process, which the installed dr's `dr mcp` bridges to.",
  };
}
