/**
 * The dr Claude Code plugin, installed from the copy bundled with this CLI.
 *
 * `dr claude install` installs the plugin itself, so a user doesn't have to add the GitHub
 * marketplace first. The CLI ships a marketplace (`integrations/.claude-plugin/marketplace.json`,
 * named `documentation-robotics-bundled`) next to the plugin it lists, and this module adds that
 * directory as a local marketplace and installs `dr` from it, through the `claude plugin` CLI.
 *
 * Installing from the GitHub marketplace (`dr@documentation-robotics`) keeps working on its own:
 * when any `dr` plugin is already installed, from either marketplace, nothing is added.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** The marketplace bundled with the CLI. */
export const BUNDLED_MARKETPLACE = "documentation-robotics-bundled";
/** The name of the plugin, in every marketplace that carries it. */
export const PLUGIN_NAME = "dr";
/** The marketplace the plugin is published in on GitHub. */
export const GITHUB_MARKETPLACE = "documentation-robotics";

/** Runs `claude <args>`. Injectable so tests don't touch the user's Claude Code settings. */
export type ClaudeRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runClaude: ClaudeRunner = (args) =>
  new Promise((resolvePromise) => {
    execFile("claude", args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : error.code === "ENOENT" ? 127 : 1) : 0;
      resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

export type PluginInstallOutcome =
  | { status: "installed"; id: string }
  | { status: "already-installed"; id: string; bundled: boolean }
  | { status: "updated"; id: string }
  | { status: "removed"; id: string }
  | { status: "no-claude" }
  | { status: "failed"; step: string; message: string };

interface InstalledPlugin {
  id: string;
  scope?: string;
}

function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** The marketplace directory: the parent of the bundled plugin folder (`claude_code`). */
export function bundledMarketplaceDir(pluginSourceRoot: string): string {
  return dirname(resolve(pluginSourceRoot));
}

async function listInstalled(run: ClaudeRunner): Promise<InstalledPlugin[] | null> {
  const result = await run(["plugin", "list", "--json"]);
  if (result.code !== 0) return null;
  return parseJson<InstalledPlugin[]>(result.stdout);
}

/** The installed `dr` plugin, from whichever marketplace it came from. */
export async function findInstalledPlugin(run: ClaudeRunner = runClaude): Promise<string | null | undefined> {
  const installed = await listInstalled(run);
  if (!installed) return undefined; // claude is missing or can't list
  return installed.find((p) => p.id.split("@")[0] === PLUGIN_NAME)?.id ?? null;
}

function failure(step: string, result: { stdout: string; stderr: string }): PluginInstallOutcome {
  return { status: "failed", step, message: (result.stderr || result.stdout).trim() || "no output" };
}

/**
 * Install the dr plugin from the CLI's bundled marketplace, unless a dr plugin is already
 * installed. `pluginSourceRoot` is the bundled `claude_code` folder.
 */
export async function installBundledPlugin(
  pluginSourceRoot: string,
  run: ClaudeRunner = runClaude
): Promise<PluginInstallOutcome> {
  const existing = await findInstalledPlugin(run);
  if (existing === undefined) return { status: "no-claude" };
  if (existing) return { status: "already-installed", id: existing, bundled: existing.endsWith(`@${BUNDLED_MARKETPLACE}`) };

  const dir = bundledMarketplaceDir(pluginSourceRoot);
  if (!existsSync(resolve(dir, ".claude-plugin", "marketplace.json"))) {
    return { status: "failed", step: "find the bundled marketplace", message: `${dir} has no .claude-plugin/marketplace.json` };
  }

  const marketplaces = parseJson<Array<{ name: string; path?: string }>>(
    (await run(["plugin", "marketplace", "list", "--json"])).stdout
  );
  const known = marketplaces?.find((m) => m.name === BUNDLED_MARKETPLACE);
  if (known && known.path !== dir) {
    // The CLI moved (a different npm prefix or version manager): point the marketplace at this copy.
    // Nothing is installed from it (no dr plugin is installed), so removing it loses nothing.
    await run(["plugin", "marketplace", "remove", BUNDLED_MARKETPLACE]);
  }
  if (!known || known.path !== dir) {
    const added = await run(["plugin", "marketplace", "add", dir]);
    if (added.code !== 0) return failure("add the bundled marketplace", added);
  }

  const id = `${PLUGIN_NAME}@${BUNDLED_MARKETPLACE}`;
  const installed = await run(["plugin", "install", id]);
  if (installed.code !== 0) return failure(`install ${id}`, installed);
  return { status: "installed", id };
}

/** Bring a plugin installed from the bundled marketplace up to this CLI's copy. */
export async function updateBundledPlugin(run: ClaudeRunner = runClaude): Promise<PluginInstallOutcome> {
  const existing = await findInstalledPlugin(run);
  if (existing === undefined) return { status: "no-claude" };
  if (!existing || !existing.endsWith(`@${BUNDLED_MARKETPLACE}`)) {
    return { status: "already-installed", id: existing ?? "", bundled: false };
  }
  const refreshed = await run(["plugin", "marketplace", "update", BUNDLED_MARKETPLACE]);
  if (refreshed.code !== 0) return failure("update the bundled marketplace", refreshed);
  const updated = await run(["plugin", "update", existing]);
  if (updated.code !== 0) return failure(`update ${existing}`, updated);
  return { status: "updated", id: existing };
}

/** Uninstall a plugin installed from the bundled marketplace; one from GitHub is left alone. */
export async function removeBundledPlugin(run: ClaudeRunner = runClaude): Promise<PluginInstallOutcome> {
  const existing = await findInstalledPlugin(run);
  if (existing === undefined) return { status: "no-claude" };
  if (!existing || !existing.endsWith(`@${BUNDLED_MARKETPLACE}`)) {
    return { status: "already-installed", id: existing ?? "", bundled: false };
  }
  const removed = await run(["plugin", "uninstall", existing]);
  if (removed.code !== 0) return failure(`uninstall ${existing}`, removed);
  await run(["plugin", "marketplace", "remove", BUNDLED_MARKETPLACE]);
  return { status: "removed", id: existing };
}

/** One line for the CLI to print about an outcome. */
export function describeOutcome(outcome: PluginInstallOutcome): string {
  switch (outcome.status) {
    case "installed":
      return `Claude Code plugin ${outcome.id} installed (restart Claude Code to load it)`;
    case "updated":
      return `Claude Code plugin ${outcome.id} updated`;
    case "removed":
      return `Claude Code plugin ${outcome.id} removed`;
    case "already-installed":
      return outcome.id
        ? `Claude Code plugin ${outcome.id} is already installed${outcome.bundled ? "" : " (from the GitHub marketplace); left as it is"}`
        : "No dr Claude Code plugin is installed from the bundled marketplace";
    case "no-claude":
      return "Claude Code (the claude command) was not found, so the plugin was not installed. Install Claude Code, then run: dr claude install";
    case "failed":
      return `Could not ${outcome.step}: ${outcome.message}`;
  }
}
