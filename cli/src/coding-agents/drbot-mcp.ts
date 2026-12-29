/**
 * DrBot on MCP: connect the viewer's chat agent to the dr MCP server.
 *
 * `dr visualize` launches Claude Code as DrBot (server/server.ts). Rather than having the
 * agent shell out to `dr` through Bash, the launch hands Claude Code an MCP config that runs
 * this same dr installation's `dr mcp` over stdio, pointed at the served model, so DrBot plans
 * changes with the change-modeling tools (changeset_create, spec_type, model_add,
 * relationship_add, changeset_brief) the way any other agent does.
 *
 * `dr mcp` over stdio needs no API key (the client spawns it as the same user). The config goes
 * in a private temp file (0600, in a 0700 directory under the OS temp dir), never in the repo or
 * the model directory, and is removed when the agent process exits.
 *
 * Tolerance: if anything here fails (no temp dir), the caller launches DrBot without
 * MCP and it falls back to its mode's Bash rules; the failure is logged, not swallowed.
 */

import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { CHANGESET_ONLY_ENV } from "../core/changeset-only-guard.js";
import { CHANGESET_ORIGIN_ENV } from "../core/changeset-review.js";
import { CHAT_MODE_ENV, CHAT_PROJECT_ROOT_ENV, type ChatMode } from "./chat-guard.js";

/** Name the dr MCP server is registered under; Claude Code exposes its tools as mcp__dr__<tool>. */
export const DR_MCP_SERVER_NAME = "dr";

/** Env var `dr mcp` honours to serve a model from a directory other than its cwd. */
export const DR_MCP_ROOT_PATH_ENV = "DR_MCP_ROOT_PATH";

/** Env var that overrides the dr CLI entry script DrBot's MCP server runs (tests, custom installs). */
export const DR_CLI_ENTRY_ENV = "DR_CLI_ENTRY";

/**
 * Tools that only read: allowed in every DrBot mode. tier1_status is left out: its probe sends a
 * request to the Tier-1 provider and spends from the month's cap, which is the user's call.
 */
export const DR_MCP_READ_TOOLS: readonly string[] = Object.freeze([
  "model_list",
  "model_show",
  "model_search",
  "model_stats",
  "model_info",
  "model_trace",
  "model_validate",
  "model_export",
  "model_reload",
  "changeset_list",
  "changeset_show",
  "changeset_impact",
  "changeset_overlaps",
  "changeset_brief",
  // Its only write is the note of the verify on the plan, which it skips in a read-only chat (core/verify-note.ts).
  "changeset_verify",
  "spec_type",
  "annotation_list",
  "annotation_get",
  "chat_status",
  "project_status",
  // Asks the code graph through DR: read-only, answers paged with true totals (#1677).
  "codebase_query",
]);

/**
 * Tools added in changeset-only mode (`dr visualize --with-changesets`): open and work in a
 * changeset and stage element and relationship changes. The MCP server runs with
 * DR_CHANGESET_ONLY set, so any of these that would write the base model (no active changeset)
 * is refused there (mcp/changeset-only.ts). changeset_update and changeset_unstage revise the
 * plan. Left out on purpose:
 * - changeset_commit: landing is for the user to ask for in their own session, and the server
 *   refuses it in changeset-only mode anyway. Apply is not an MCP tool. changeset_commit_preview only serves it.
 * - changeset_discard: it deletes the staged changes, and abandoning a changeset is the user's call.
 * - project_init and project_upgrade: they create or migrate the model outside any changeset.
 * - review_open and viewer_link: DrBot already lives in the viewer they would open.
 * - codebase_extract: it writes a changeset from the code, a run the user starts from their own
 *   session. The server still allows it in changeset-only mode, since it only writes a changeset.
 * - chat_launch (an agent launching another agent) and the annotation writers.
 */
export const DR_MCP_CHANGESET_TOOLS: readonly string[] = Object.freeze([
  "changeset_create",
  "changeset_activate",
  "changeset_deactivate",
  "model_add",
  "model_update",
  "model_delete",
  "relationship_add",
  "relationship_delete",
  "changeset_update",
  "changeset_unstage",
  // Accepted gaps (#1026): staged into the active changeset only, approved when it lands.
  "gap_accept",
  "gap_reopen",
  // Copies verify's source references into the plan: it writes the plan, so it isn't read-safe.
  "changeset_adopt_source_references",
  // Takes the as-built changeset's unplanned items into the plan (#2064): it writes the plan.
  "changeset_adopt_unplanned",
]);

/**
 * The code checks, the landing preview and changeset_discard the dr-architect agent lists besides
 * what DrBot uses (#1990, #2029, #2162, #2318): a review's fresh subagent runs the checks and
 * discards the as-built changeset it made, DrBot leaves them to the user's own session (see above;
 * the chat guard refuses the preview with the landing it serves, and a discard is the person's
 * step: Discard in the viewer). The bundled
 * agent lists them, so DrBot's launch takes them off the tool list of every copy it passes with --agents.
 * A copy Claude Code loads from its own file is not passed (no --restricted); the chat guard refuses the calls.
 */
export const DR_MCP_CODE_CHECK_TOOLS: readonly string[] = Object.freeze([
  "codebase_index",
  "codebase_extract",
  "codebase_verify",
  "codebase_tests",
  "changeset_commit_preview",
  "changeset_discard",
]);

/**
 * Said to DrBot where the agent's own text says it has the code checks: it doesn't (the chat guard
 * refuses them), so it leaves them to a session that has them instead of calling tools it is refused.
 */
export const DRBOT_NO_CODE_CHECKS =
  "In this chat (DrBot) you do not have the code-check tools (codebase_index, codebase_extract, codebase_verify, " +
  "codebase_tests), changeset_commit_preview or changeset_discard: they are refused here, so ignore \"Running the code checks\" above. " +
  "If a check needs them, say that it needs a session that has them, and don't call them.";

export type DrBotMode = "read-safe" | "changesets" | "danger";

/** Claude Code permission rule for one dr MCP tool. */
export function drMcpToolRule(tool: string): string {
  return `mcp__${DR_MCP_SERVER_NAME}__${tool}`;
}

/** The mcp__dr__* rules DrBot may use without prompting in a mode (danger mode skips permissions). */
export function drMcpAllowedTools(mode: DrBotMode): string[] {
  if (mode === "danger") return [];
  const tools = mode === "changesets" ? [...DR_MCP_READ_TOOLS, ...DR_MCP_CHANGESET_TOOLS] : [...DR_MCP_READ_TOOLS];
  return tools.map(drMcpToolRule);
}

/** How to run this dr installation: a runtime plus the CLI entry script, or `dr` from PATH. */
export interface DrCommand {
  command: string;
  args: string[];
}

/**
 * Resolves the command that runs this same dr installation. The built CLI lives next to this
 * module's parent (dist/coding-agents/ → dist/cli.js) and runs under whichever runtime is
 * running now; DR_CLI_ENTRY overrides the script. Falls back to `dr` on PATH.
 */
export function resolveDrCommand(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync
): DrCommand {
  const override = env[DR_CLI_ENTRY_ENV];
  if (override && exists(override)) {
    return { command: process.execPath, args: [override] };
  }
  const bundled = fileURLToPath(new URL("../cli.js", import.meta.url));
  if (exists(bundled)) {
    return { command: process.execPath, args: [bundled] };
  }
  return { command: "dr", args: [] };
}

export interface DrMcpConfigOptions {
  drCommand: DrCommand;
  /** Project root of the served model. */
  rootPath: string;
  /** Run the server in changeset-only mode (DR_CHANGESET_ONLY=true). */
  changesetOnly: boolean;
  /**
   * The chat's mode (DR_CHAT_MODE): the server then refuses, itself, any tool outside the mode's
   * list and any rootPath but the served project (chat-guard.ts). Omitted in danger mode.
   */
  chatMode?: ChatMode;
}

/** The Claude Code MCP config (the --mcp-config file's content) for DrBot's dr server. */
export function buildDrMcpConfig(options: DrMcpConfigOptions): {
  mcpServers: Record<
    string,
    {
      type: "stdio";
      command: string;
      args: string[];
      env: Record<string, string>;
    }
  >;
} {
  const env: Record<string, string> = {
    [DR_MCP_ROOT_PATH_ENV]: options.rootPath,
    // Changesets DrBot creates record origin.kind "chat" (changeset-review.ts).
    [CHANGESET_ORIGIN_ENV]: "chat",
  };
  if (options.changesetOnly) {
    env[CHANGESET_ONLY_ENV] = "true";
  }
  if (options.chatMode) {
    env[CHAT_MODE_ENV] = options.chatMode;
    env[CHAT_PROJECT_ROOT_ENV] = options.rootPath;
  }
  return {
    mcpServers: {
      [DR_MCP_SERVER_NAME]: {
        type: "stdio",
        command: options.drCommand.command,
        args: [...options.drCommand.args, "mcp"],
        env,
      },
    },
  };
}

/** A written MCP config and the function that removes it again (safe to call more than once). */
export interface DrMcpLaunch {
  configPath: string;
  /**
   * A private folder holding a `dr` that runs this same installation, for the front of the chat's
   * PATH: the agent's `dr` commands then run the dr whose guards match this launch, not an older
   * global install. Absent when this dr itself is the one on PATH, or on Windows.
   */
  binDir?: string;
  cleanup: () => Promise<void>;
}

export interface PrepareDrMcpLaunchOptions {
  rootPath: string;
  changesetOnly: boolean;
  chatMode?: ChatMode;
  drCommand?: DrCommand;
  /** Parent directory for the private config directory; defaults to the OS temp dir. */
  tempRoot?: string;
}

/**
 * Writes DrBot's MCP config to a private temp file. Throws on failure; the caller decides to
 * launch without MCP.
 */
export async function prepareDrMcpLaunch(options: PrepareDrMcpLaunchOptions): Promise<DrMcpLaunch> {
  const config = buildDrMcpConfig({
    drCommand: options.drCommand ?? resolveDrCommand(),
    rootPath: options.rootPath,
    changesetOnly: options.changesetOnly,
    chatMode: options.chatMode,
  });

  const dir = await mkdtemp(join(options.tempRoot ?? tmpdir(), "dr-drbot-mcp-"));
  let removed = false;
  const cleanup = async () => {
    if (removed) return;
    removed = true;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      console.warn(`[DrBot] Could not remove MCP config directory ${dir}: ${(error as Error).message}`);
    }
  };

  try {
    await chmod(dir, 0o700);
    const configPath = join(dir, "mcp.json");
    await writeFile(configPath, JSON.stringify(config, null, 2), {
      mode: 0o600,
    });
    const binDir = await writeDrShim(dir, options.drCommand ?? resolveDrCommand());
    return { configPath, ...(binDir ? { binDir } : {}), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** A word quoted for sh. */
function shQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * Writes `<dir>/bin/dr`, a script that runs `drCommand`, and returns the folder; null when there
 * is nothing to pin (drCommand is `dr` from PATH) or the platform has no sh (Windows).
 */
async function writeDrShim(dir: string, drCommand: DrCommand): Promise<string | null> {
  if (process.platform === "win32" || drCommand.command === "dr") return null;
  const binDir = join(dir, "bin");
  await mkdir(binDir, { mode: 0o700 });
  const script = `#!/bin/sh\nexec ${[drCommand.command, ...drCommand.args].map(shQuote).join(" ")} "$@"\n`;
  await writeFile(join(binDir, "dr"), script, { mode: 0o700 });
  return binDir;
}

/** Appended to DrBot's system prompt when the dr MCP server is connected. */
export function drBotMcpPrompt(mode: DrBotMode): string {
  const lines = [
    `The Documentation Robotics MCP server "${DR_MCP_SERVER_NAME}" is connected for the model this session serves ` +
      `(tools named mcp__${DR_MCP_SERVER_NAME}__*). Prefer these tools to running dr through Bash: ` +
      "model_search/model_show/model_list to look things up, spec_type to check what a type takes and which " +
      "relationships the catalog allows, changeset_impact and changeset_brief to pressure-test a change.",
  ];
  if (mode === "changesets") {
    lines.push(
      "This session may change the model only through a changeset. Call changeset_create first (it activates the " +
        "new changeset), then stage changes with model_add, model_update, model_delete, relationship_add and " +
        "relationship_delete, and review them with changeset_brief. A write with no active changeset, that names none as `changeset`, is refused. " +
        "Never commit or apply a changeset: the user reviews and commits it."
    );
  } else if (mode === "read-safe") {
    lines.push("This session is read-only: answer from the model, and do not try to change it.");
  }
  return lines.join("\n\n");
}

/** The Claude Code agent DrBot runs as (`claude --agent dr-architect`). */
export const DR_ARCHITECT_AGENT = "dr-architect";

/**
 * The tool names in an agent file's frontmatter `tools:` field, or null when the file has no
 * `tools:` field (Claude Code then gives the agent every tool, MCP tools included). Accepts the
 * comma-separated form, a flow list (`[a, b]`) and a block list.
 */
export function parseAgentFrontmatterTools(markdown: string): string[] | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  const index = lines.findIndex((line) => /^tools\s*:/.test(line));
  if (index === -1) return null;
  const unquote = (value: string) =>
    value
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim();
  const inline = lines[index].replace(/^tools\s*:/, "").trim();
  if (inline) {
    return inline
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(unquote)
      .filter(Boolean);
  }
  const tools: string[] = [];
  for (const line of lines.slice(index + 1)) {
    const item = /^\s+-\s*(.+)$/.exec(line);
    if (!item) break;
    tools.push(unquote(item[1]));
  }
  return tools;
}

/**
 * Where Claude Code looks for a session's agents, and what DrBot passes it.
 *
 * Checked against claude 2.1.321 (#1044): a session started in a directory loads every `.md` under
 * `.claude/agents/` (subfolders included) of that directory and each parent, up to the git root
 * (or the filesystem root outside a repo), then the user folder (`$CLAUDE_CONFIG_DIR/agents`, or
 * `~/.claude/agents`), then plugins. An agent's name is its frontmatter `name:`, or the file name
 * without one. For `--agent dr-architect` the nearest folder wins; the dr plugin's own copy,
 * `dr:dr-architect`, comes last and names the plugin's server's tools (mcp__plugin_dr_dr__*),
 * which DrBot's MCP server (named `dr`) doesn't serve.
 */
export interface AgentLookupOptions {
  /** Home directory for `~/.claude/agents`; defaults to the OS home. */
  homeDir?: string;
  /** Environment for CLAUDE_CONFIG_DIR; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** The bundled dr-architect source; defaults to bundledAgentFile(). Null: there is none. */
  bundledPath?: string | null;
}

/** An agents folder Claude Code reads, and whether it counts as the project's or the user's. */
export interface AgentDirectory {
  dir: string;
  source: "project" | "user";
}

/** The agents folders a session started in `rootPath` reads, highest priority first. */
export function agentDirectories(rootPath: string, options: AgentLookupOptions = {}): AgentDirectory[] {
  const env = options.env ?? process.env;
  const configDir = env.CLAUDE_CONFIG_DIR;
  const userDir = configDir
    ? resolve(configDir, "agents")
    : join(options.homeDir ?? homedir(), ".claude", "agents");
  const dirs: AgentDirectory[] = [];
  let dir = resolve(rootPath);
  for (;;) {
    const agents = join(dir, ".claude", "agents");
    if (agents !== userDir) dirs.push({ dir: agents, source: "project" });
    if (existsSync(join(dir, ".git"))) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dirs.push({ dir: userDir, source: "user" });
  return dirs;
}

/** The name Claude Code gives an agent file: frontmatter `name:`, else the file name. */
function agentFileName(path: string): string {
  try {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(path, "utf8"));
    const frontmatter = match ? (parseYaml(match[1]) as Record<string, unknown> | null) : null;
    if (typeof frontmatter?.name === "string" && frontmatter.name.trim()) return frontmatter.name.trim();
  } catch {
    // Unreadable or malformed frontmatter: Claude Code falls back to the file name too.
  }
  return basename(path, ".md");
}

/** Every .md file under a folder, subfolders included, in a stable order. Empty when it doesn't exist. */
function markdownFiles(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...markdownFiles(path));
    else if (entry.name.endsWith(".md")) files.push(path);
  }
  return files;
}

/** An installed dr-architect Claude Code would load before the plugin's, or null. */
export function findInstalledAgentFile(
  rootPath: string,
  options: AgentLookupOptions = {}
): { path: string; source: "project" | "user" } | null {
  for (const { dir, source } of agentDirectories(rootPath, options)) {
    const path = markdownFiles(dir).find((file) => agentFileName(file) === DR_ARCHITECT_AGENT);
    if (path) return { path, source };
  }
  return null;
}

/**
 * The dr-architect source shipped with this CLI (the file `dr claude install` copies), with its
 * mcp__dr__* tool names. Built CLI: dist/coding-agents/ → dist/integrations/; from source:
 * cli/src/coding-agents/ → integrations/. Null when neither exists.
 */
export function bundledAgentFile(exists: (path: string) => boolean = existsSync): string | null {
  const relativePaths = [
    `../integrations/claude_code/agents/${DR_ARCHITECT_AGENT}.md`,
    `../../../integrations/claude_code/agents/${DR_ARCHITECT_AGENT}.md`,
  ];
  for (const relativePath of relativePaths) {
    const candidate = fileURLToPath(new URL(relativePath, import.meta.url));
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** The dr-architect copy DrBot runs, and where it comes from. */
export interface DrBotAgent {
  path: string;
  source: "project" | "user" | "bundled";
}

/**
 * The dr-architect copy DrBot runs in `rootPath`: an installed project or user copy, else the
 * bundled source (passed with --agents, which outranks the plugin's copy). Null when there is
 * none at all.
 */
export function resolveDrBotAgent(rootPath: string, options: AgentLookupOptions = {}): DrBotAgent | null {
  const installed = findInstalledAgentFile(rootPath, options);
  if (installed) return installed;
  const bundledPath = options.bundledPath === undefined ? bundledAgentFile() : options.bundledPath;
  return bundledPath ? { path: bundledPath, source: "bundled" } : null;
}

/** A Claude Code --agents entry: what an agent file's frontmatter and body say. */
export interface AgentDefinition {
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
}

/** Turns an agent markdown file into a --agents definition. Throws without frontmatter or a description. */
export function agentDefinitionFromMarkdown(markdown: string): AgentDefinition {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!match) throw new Error("agent file has no frontmatter");
  const frontmatter = (parseYaml(match[1]) ?? {}) as Record<string, unknown>;
  if (typeof frontmatter.description !== "string" || !frontmatter.description.trim()) {
    throw new Error("agent file has no description");
  }
  const definition: AgentDefinition = {
    description: frontmatter.description,
    prompt: markdown.slice(match[0].length).trim(),
  };
  const tools = parseAgentFrontmatterTools(markdown);
  if (tools !== null) definition.tools = tools;
  if (typeof frontmatter.model === "string") definition.model = frontmatter.model;
  return definition;
}

/**
 * Extra `claude` arguments that make `--agent dr-architect` run `agent`. `--agents` outranks every
 * installed agent, the plugin's included (checked against claude 2.1.328 for a project copy).
 * - Every copy that is passed has the code checks (DR_MCP_CODE_CHECK_TOOLS) left off its tools and a note
 *   that DrBot has none (DRBOT_NO_CODE_CHECKS) added to its prompt.
 * - The bundled copy is passed as it is, apart from that.
 * - An installed copy runs from its own file, unless `addTools` names dr MCP tools its `tools:`
 *   field leaves out: then it is passed too, with its own prompt and those tools added, so a copy
 *   installed before DrBot used MCP still reaches the server (#1240).
 * - With `always`, an installed copy is passed whatever it lists: a launch under an allowlist
 *   runs `claude --restricted`, which loads no agent file from the project or the user folder.
 * Only the description, the prompt, the tools and the model are passed; other frontmatter of an
 * installed copy (permission mode, hooks, MCP servers) is left out on purpose.
 * Throws when the file can't be read or turned into a definition (no frontmatter or description).
 */
export async function drBotAgentArgs(
  agent: DrBotAgent | null,
  addTools: readonly string[] = [],
  always: boolean = false
): Promise<string[]> {
  if (!agent) return [];
  if (agent.source !== "bundled" && addTools.length === 0 && !always) return [];
  const definition = agentDefinitionFromMarkdown(await readFile(agent.path, "utf8"));
  if (agent.source !== "bundled" && definition.tools) {
    const listed = new Set(definition.tools);
    definition.tools = [...definition.tools, ...addTools.filter((tool) => !listed.has(tool))];
  }
  // The agent file lists the code checks for a review's subagent (#1990, #2029); DrBot never has them.
  if (definition.tools) {
    const codeChecks = new Set(DR_MCP_CODE_CHECK_TOOLS.map(drMcpToolRule));
    definition.tools = definition.tools.filter((tool) => !codeChecks.has(tool));
  }
  definition.prompt = `${definition.prompt}\n\n${DRBOT_NO_CODE_CHECKS}`;
  return ["--agents", JSON.stringify({ [DR_ARCHITECT_AGENT]: definition })];
}

/** The dr MCP tools a mode uses that the dr-architect DrBot runs can't see. */
export interface AgentMcpToolCheck {
  /** The agent file that was checked. */
  path: string;
  /** Where that copy comes from. */
  source: DrBotAgent["source"];
  /** The mcp__dr__* rules the mode uses that the agent's `tools:` field leaves out. */
  missing: string[];
  /** True when the agent's file lists none of them (a copy installed before DrBot used MCP). */
  noneVisible: boolean;
  /**
   * True when the launch adds the missing tools to the agent (drBotAgentArgs), so DrBot can call
   * them after all. The file is still out of date: the warning says to run `dr claude upgrade`.
   */
  added?: boolean;
  /**
   * Set when an installed copy couldn't be passed with --agents (no description) and the launch
   * runs the bundled copy instead: the installed file's path and why.
   */
  replaced?: { path: string; reason: string };
  /**
   * Set when the bundled copy couldn't be passed with --agents. Claude Code then runs whatever it
   * finds (the plugin's copy, say), so DrBot can't count on any dr tool: noneVisible is true.
   */
  error?: string;
}

/** Every dr MCP tool DrBot can use in a mode (danger mode may use them all). */
function drMcpToolsForMode(mode: DrBotMode): string[] {
  return mode === "danger"
    ? [...DR_MCP_READ_TOOLS, ...DR_MCP_CHANGESET_TOOLS].map(drMcpToolRule)
    : drMcpAllowedTools(mode);
}

/**
 * Checks that an agent file lists the dr MCP tools DrBot's mode uses. An agent's `tools:` field
 * limits what it can call, so a copy installed before DrBot moved to MCP can't see the server at
 * all, whatever --allowedTools says. Null when there's nothing to report: no agent, no `tools:`
 * field, a server-wide `mcp__dr` entry, or every tool listed.
 */
export async function checkAgentMcpTools(
  agent: DrBotAgent | null,
  mode: DrBotMode
): Promise<AgentMcpToolCheck | null> {
  if (!agent) return null;
  const { path, source } = agent;
  const tools = parseAgentFrontmatterTools(await readFile(path, "utf8"));
  if (tools === null) return null;
  const listed = new Set(tools);
  if (listed.has(`mcp__${DR_MCP_SERVER_NAME}`) || listed.has(`mcp__${DR_MCP_SERVER_NAME}__*`)) return null;
  const required = drMcpToolsForMode(mode);
  const missing = required.filter((rule) => !listed.has(rule));
  if (missing.length === 0) return null;
  return { path, source, missing, noneVisible: missing.length === required.length };
}

/** checkAgentMcpTools for the copy resolveDrBotAgent picks in `rootPath`. */
export async function checkInstalledAgentMcpTools(
  rootPath: string,
  mode: DrBotMode,
  options: AgentLookupOptions = {}
): Promise<AgentMcpToolCheck | null> {
  return checkAgentMcpTools(resolveDrBotAgent(rootPath, options), mode);
}

/** The dr-architect DrBot runs: the extra claude arguments and the tool check, from one lookup. */
export interface DrBotAgentLaunch {
  agent: DrBotAgent | null;
  /** `--agents <json>` for the bundled copy, else empty. */
  args: string[];
  check: AgentMcpToolCheck | null;
}

/**
 * Resolves DrBot's dr-architect once for a checkout (`rootPath`, the checkout's path: a project
 * copy of the agent is looked up in that checkout) and derives both the launch arguments and the
 * tool check from it. The DrBot launcher (server/dr-bot-launcher.ts) calls it for each turn's checkout.
 *
 * Under an allowlist (every mode but danger) the launch runs `claude --restricted`, which loads
 * no agent file from the project or the user folder, so the agent is always passed with --agents:
 * the installed copy with any dr MCP tools the mode uses that it leaves out added (the check then
 * says `added`), or the bundled copy. An installed copy that can't be passed (no description) is
 * replaced by the bundled one, and the check says so (`replaced`). When no copy can be passed the
 * check reports that no dr tool is visible (with `error`), `args` is empty, and the caller
 * launches without `--agent`.
 *
 * In danger mode claude loads installed agents itself: an installed copy is passed only to add
 * tools it lacks, and one that can't be passed keeps its check as it was (the tools stay missing).
 * Throws if an installed copy can't be read.
 */
export async function prepareDrBotAgent(
  rootPath: string,
  mode: DrBotMode,
  options: AgentLookupOptions = {}
): Promise<DrBotAgentLaunch> {
  const agent = resolveDrBotAgent(rootPath, options);
  if (!agent) return { agent, args: [], check: null };
  const restricted = mode !== "danger";
  const bundled = async (bundledAgent: DrBotAgent, replaced?: AgentMcpToolCheck["replaced"]): Promise<DrBotAgentLaunch> => {
    try {
      const args = await drBotAgentArgs(bundledAgent);
      const check = await checkAgentMcpTools(bundledAgent, mode);
      const noted = replaced
        ? { ...(check ?? { path: bundledAgent.path, source: "bundled" as const, missing: [], noneVisible: false }), replaced }
        : check;
      return { agent: bundledAgent, args, check: noted };
    } catch (error) {
      return {
        agent: bundledAgent,
        args: [],
        check: {
          path: bundledAgent.path,
          source: "bundled",
          missing: drMcpToolsForMode(mode),
          noneVisible: true,
          error: error instanceof Error ? error.message : String(error),
          ...(replaced ? { replaced } : {}),
        },
      };
    }
  };
  if (agent.source === "bundled") return bundled(agent);

  const check = await checkAgentMcpTools(agent, mode);
  if (!check && !restricted) return { agent, args: [], check };
  try {
    const args = await drBotAgentArgs(agent, check?.missing ?? [], restricted);
    return { agent, args, check: check ? { ...check, added: true } : null };
  } catch (error) {
    // No frontmatter description to build a definition from.
    if (!restricted) return { agent, args: [], check };
    const reason = error instanceof Error ? error.message : String(error);
    const bundledPath = options.bundledPath === undefined ? bundledAgentFile() : options.bundledPath;
    if (bundledPath) return bundled({ path: bundledPath, source: "bundled" }, { path: agent.path, reason });
    return {
      agent,
      args: [],
      check: { path: agent.path, source: agent.source, missing: drMcpToolsForMode(mode), noneVisible: true, error: reason },
    };
  }
}
