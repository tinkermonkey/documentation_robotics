/**
 * dr project status: the CLI face of the `project_status` MCP tool, so a session with only the CLI
 * can ask what to call next (#2121, split from #2016 after `dr changeset brief` and `impact`).
 *
 * It runs the tool's own handler (`projectStatusHandler`) and prints what it returns: one
 * implementation, with the tool's `task`, `list`, `limit` and `offset` and the project root from
 * `--model`. The one addition is on the CLI side: the status's `nextStep` names MCP tools, and an
 * agent that has only the CLI needs to know what to run, so `nextStep.cli` says, for each tool the
 * step names, the command that does the same thing, or that none does.
 */

import { Command, InvalidArgumentError } from "commander";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { compactJson } from "../mcp/tools/shared.js";
import { STATUS_LISTS } from "../mcp/tools/project-status-collectors.js";
import { projectStatusHandler, projectStatusTool, STATUS_TASKS } from "../mcp/tools/project-status.js";
import type { ProjectStatusArgs } from "../mcp/tools/project-status.js";
import { isJson } from "../utils/globals.js";
import { parseInteger, rootPathOf, runChangesetAnalysis, runChecked, withoutUndefined } from "./changeset-analysis.js";

/** The options of `dr project status`, as commander hands them over. */
export interface ProjectStatusOptions {
  model?: string;
  json?: boolean;
  task?: (typeof STATUS_TASKS)[number];
  list?: ProjectStatusArgs["list"];
  limit?: number;
  offset?: number;
}

/**
 * The CLI command that does what each dr MCP tool does, or null where none does. Every tool the
 * registry registers has an entry (a unit test fails when one does not), so a tool added later is
 * decided here, not left to read as having no command.
 */
export const CLI_COMMAND_OF_TOOL: Readonly<Record<string, string | null>> = {
  project_status: "dr project status",
  project_init: "dr init",
  project_upgrade: "dr upgrade --dry-run",
  project_list: null,
  model_list: "dr list",
  model_show: "dr show",
  model_search: "dr search",
  model_stats: "dr stats",
  model_info: "dr info",
  model_trace: "dr trace",
  model_add: "dr add",
  model_update: "dr update",
  model_delete: "dr delete",
  model_validate: "dr validate",
  model_export: "dr export",
  model_reload: null,
  model_reports: "dr reports regenerate",
  relationship_add: "dr relationship add",
  relationship_delete: "dr relationship delete",
  spec_type: "dr schema node",
  changeset_list: "dr changeset list",
  changeset_show: "dr changeset show",
  changeset_create: "dr changeset create",
  changeset_activate: "dr changeset activate",
  changeset_deactivate: "dr changeset deactivate",
  changeset_update: null,
  changeset_unstage: "dr changeset unstage",
  changeset_discard: "dr changeset delete",
  changeset_brief: "dr changeset brief",
  changeset_impact: "dr changeset impact",
  changeset_overlaps: null,
  changeset_merge: null,
  changeset_verify: "dr changeset verify",
  changeset_adopt_source_references: "dr changeset verify --adopt-source-references",
  changeset_commit: "dr changeset commit",
  changeset_commit_preview: null,
  codebase_index: "dr analyzer index",
  codebase_extract: null,
  codebase_verify: "dr analyzer verify --layer api --layer data-store --layer technology --layer testing",
  codebase_query: "dr analyzer query",
  codebase_tests: null,
  gap_accept: null,
  gap_reopen: null,
  review_open: null,
  viewer_link: null,
  tier1_status: null,
  chat_status: null,
  chat_launch: null,
  annotation_list: null,
  annotation_get: null,
  annotation_create: null,
  annotation_update: null,
  annotation_delete: null,
  annotation_reply: null,
};

/**
 * What differs between a tool and the command named for it, said beside the command in
 * `nextStep.cli.notes`: where the command has no option for an argument of the step, where it runs,
 * what it does that the tool does not.
 */
export const CLI_COMMAND_NOTES: Readonly<Record<string, string>> = {
  codebase_index: "runs in the working directory (no --model) and waits for the index to finish: it has no --wait or --status",
  codebase_verify: "without --layer the command checks only the api layer; the tool checks every layer that has a check",
  project_init: "runs in the working directory (no --model)",
  project_upgrade: "--dry-run previews, as the tool does; apply with dr upgrade --yes once the user approves (without a terminal it refuses to apply without --yes)",
  changeset_discard: "deletes the changeset permanently, as the tool does; it refuses the active changeset (deactivate it first) and asks for confirmation unless -f is passed. dr changeset discard only drops staged changes",
  changeset_commit: "lands one changeset (the active one, or the one named); the tool can land several in order. With overlaps and no terminal it refuses unless --force is passed",
  changeset_unstage: "takes an element id; the tool also unstages by change sequence and relationships",
  spec_type: "prints one type's attributes; dr schema types <layer> lists a layer's types and dr schema relationship <source_type> [predicate] the relationships",
};

/** What `nextStep.cli.commands` says for a tool no CLI command does the work of. */
export const NO_CLI_COMMAND = "no CLI command does this: it needs the dr MCP tools";

/** What `nextStep.cli.options` says: the answer is written in the tools' arguments, and a command takes them as options. */
export const CLI_OPTIONS_NOTE =
  "The answer names arguments as the MCP tools take them. Where a command has the option, it is the argument in kebab-case " +
  "(sections is --sections; rootPath is --model on dr project status and dr changeset). Not every command has every option: " +
  "most take the project from the working directory, so run them from the project root, and an argument a command lacks " +
  "(wait, status) does not apply. Check dr <command> --help, and see notes for what differs.";

/** The tools a nextStep names: its tool, then and also, and every tool name its sentences mention. */
function toolsNamedBy(step: Record<string, unknown>): string[] {
  const named = new Set<string>();
  const add = (tool: unknown) => {
    if (typeof tool === "string" && tool in CLI_COMMAND_OF_TOOL) named.add(tool);
  };
  const read = (text: unknown) => {
    if (typeof text !== "string") return;
    for (const word of text.match(/[a-z0-9]+(?:_[a-z0-9]+)+/g) ?? []) add(word);
  };
  const part = (value: unknown) => {
    if (value === null || typeof value !== "object") return;
    const { tool, summary } = value as { tool?: unknown; summary?: unknown };
    add(tool);
    read(summary);
  };
  part(step);
  part(step.then);
  part(step.also);
  read(step.info);
  return [...named];
}

/**
 * Adds `nextStep.cli` to a project_status answer: `commands` has, for every dr MCP tool the step names, the
 * CLI command that does the same thing, or that none does; `options` says how the tools' arguments are
 * written here. The text is returned as it is when it is
 * not a status (a list, an error) or names no tool.
 */
export function withCliCommands(text: string): string {
  let answer: { nextStep?: Record<string, unknown> };
  try {
    answer = JSON.parse(text) as typeof answer;
  } catch {
    return text;
  }
  const step = answer?.nextStep;
  if (step === undefined || step === null || typeof step !== "object") return text;
  const tools = toolsNamedBy(step);
  if (tools.length === 0) return text;
  const notes = Object.fromEntries(tools.filter((tool) => tool in CLI_COMMAND_NOTES).map((tool) => [tool, CLI_COMMAND_NOTES[tool]]));
  step.cli = {
    commands: Object.fromEntries(tools.map((tool) => [tool, CLI_COMMAND_OF_TOOL[tool] ?? NO_CLI_COMMAND])),
    ...(Object.keys(notes).length > 0 ? { notes } : {}),
    options: CLI_OPTIONS_NOTE,
  };
  return compactJson(answer);
}

/** A refusal in the shape the tools answer with, so it is reported as every other one is. */
function refusal(error: string, suggestions: string[]): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error, suggestions }) }] };
}

/** `dr project status`. */
export async function projectStatusCommand(options: ProjectStatusOptions = {}): Promise<void> {
  const json = options.json === true || isJson();
  const args: ProjectStatusArgs = {
    rootPath: rootPathOf(options.model),
    task: options.task,
    list: options.list,
    limit: options.limit,
    offset: options.offset,
  };
  await runChangesetAnalysis(async () => {
    if (options.list === undefined && (options.limit !== undefined || options.offset !== undefined)) {
      return refusal("--limit and --offset page one of the status's lists, so they need --list", [
        `Pass --list with them: one of ${STATUS_LISTS.join(", ")}`,
        "Or run dr project status without them for the status itself",
      ]);
    }
    const result: CallToolResult = await runChecked(projectStatusTool.inputSchema, withoutUndefined(args), projectStatusHandler);
    if (result.isError) return result;
    return { ...result, content: result.content.map((part) => (part.type === "text" ? { ...part, text: withCliCommands(part.text) } : part)) };
  }, json);
}

/** Registers `status` under `dr project`. */
export function registerProjectCommands(program: Command): void {
  const projectGroup = program.command("project").description("Where a project stands with DR");

  projectGroup
    .command("status")
    .description(
      "Where this project stands with DR, and what to do next: the model, the active and staged changesets, the code index, " +
        "code drift, and a nextStep (the same answer as the project_status MCP tool; run it first in a session)"
    )
    .option("--model <path>", "Path to the project or model root (default: the working directory)")
    .option("--task <task>", `What the session is for, so nextStep fits it: ${STATUS_TASKS.join(", ")}`, (v: string) => {
      if (!(STATUS_TASKS as readonly string[]).includes(v)) throw new InvalidArgumentError(STATUS_TASKS.join(", "));
      return v;
    })
    .option("--list <name>", `One of the lists the status shortens, in full and paged: ${STATUS_LISTS.join(", ")}`, (v: string) => {
      if (!(STATUS_LISTS as readonly string[]).includes(v)) throw new InvalidArgumentError(STATUS_LISTS.join(", "));
      return v;
    })
    .option("--limit <n>", "With --list: how many entries to return (default 50)", parseInteger(1))
    .option("--offset <n>", "With --list: how many entries to skip (the previous answer's page.nextOffset)", parseInteger(0))
    .option("--json", "Errors as JSON (the answer is JSON either way)")
    .addHelpText(
      "after",
      `
The answer is the project_status tool's JSON. nextStep names an MCP tool; its cli
object says which command does the same thing (or that none does). Where the
answer names the next call (page.nextOffset, "more"), pass the same arguments
as options here.

Examples:
  $ dr project status                       # Where the project stands, and what to do next
  $ dr project status --task plan           # Planning a change: small drift is information, not the step
  $ dr project status --task review         # Reviewing a change
  $ dr project status --list changedSourceFiles --limit 20`
    )
    .action(async (options: ProjectStatusOptions) => {
      await projectStatusCommand(options);
    });
}
