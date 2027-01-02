/**
 * dr project status: the CLI face of the `project_status` MCP tool, so a session with only the CLI
 * can ask what to call next (#2121, split from #2016 after `dr changeset brief` and `impact`).
 *
 * It runs the tool's own handler (`projectStatusHandler`) and prints what it returns: one
 * implementation, with the tool's `task`, `list`, `limit` and `offset` and the project root from
 * `--model`. The additions are on the CLI side: the status's `nextStep` names MCP tools, and an
 * agent that has only the CLI needs to know what to run, so `nextStep.cli` says, for each tool the
 * step names, the command that does the same thing (with the step's arguments, where the command
 * takes them all), or that none does; and a structured `next` call carries its command as `cli`.
 */

import { Command, InvalidArgumentError } from "commander";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { compactJson } from "../mcp/tools/shared.js";
import { STATUS_LISTS } from "../mcp/tools/project-status-collectors.js";
import { COMPACT_MORE, COMPACT_MORE_CLI, projectStatusHandler, projectStatusTool, STATUS_SECTIONS, STATUS_TASKS } from "../mcp/tools/project-status.js";
import type { ProjectStatusArgs } from "../mcp/tools/project-status.js";
import { isJson } from "../utils/globals.js";
import { setServingCli } from "../utils/serving-mode.js";
import {
  cliCommandFor,
  CLI_COMMAND_OF_TOOL,
  NO_CLI_COMMAND,
  parseInteger,
  rootPathOf,
  runChangesetAnalysis,
  runChecked,
  atProject,
  toolCallBeside,
  runsBare,
  withoutUndefined,
  type CliContext,
} from "./mcp-command.js";
import { shellWord } from "./cli-call.js";

/** The options of `dr project status`, as commander hands them over. */
export interface ProjectStatusOptions {
  model?: string;
  json?: boolean;
  task?: (typeof STATUS_TASKS)[number];
  list?: ProjectStatusArgs["list"];
  limit?: number;
  offset?: number;
  detail?: "compact" | "full";
  sections?: ProjectStatusArgs["sections"];
}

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
  changeset_unstage: "takes element ids and links (source::predicate::target); the tool also takes every link at one end, and keepRelationships",
  spec_type: "prints one type's attributes; dr schema types <layer> lists a layer's types and dr schema relationship <source_type> [predicate] the relationships",
};

/** What `nextStep.cli.options` says: how a command in `commands` relates to the step's arguments. */
export const CLI_OPTIONS_NOTE =
  "A command in commands has the step's arguments as its options where it takes all of them. A bare command doesn't: " +
  "the answer names arguments as the MCP tools take them, and where the command has the option it is the argument in " +
  "kebab-case (sections is --sections; rootPath is --model on dr project status and dr changeset). Most other commands " +
  "take the project from the working directory, so run them from the project root, and an argument a command lacks " +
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

/** The call a step, its `then` or its `also` makes of a tool, when one does so with arguments. */
function argumentsOfCall(step: Record<string, unknown>, tool: string): Record<string, unknown> | undefined {
  for (const part of [step, step.then, step.also]) {
    const call = part as { tool?: unknown; args?: Record<string, unknown> } | undefined;
    if (call?.tool === tool && call.args && Object.keys(call.args).length > 0) return call.args;
  }
  return undefined;
}

/**
 * What `commands` says for one tool: the command with the step's arguments where it takes them all,
 * else the command without them, unless that one can't run so (then it is named as one to fill in).
 * Each names the project `--model` gave the status: by the command's own option, or by running from
 * its folder.
 */
function commandOfStep(step: Record<string, unknown>, tool: string, context: CliContext): string {
  const bare = CLI_COMMAND_OF_TOOL[tool];
  if (!bare) return NO_CLI_COMMAND;
  const args = argumentsOfCall(step, tool);
  const line = cliCommandFor(tool, args ?? {}, context);
  if (!line && args && !runsBare(tool, context)) return toolCallBeside(atProject(bare, context));
  return atProject(line ?? cliCommandFor(tool, {}, context) ?? bare, context);
}

/** Gives each structured `next` call in the answer its command, as `cli`; true when one got it. */
function addNextCommands(value: unknown, context: CliContext): boolean {
  if (value === null || typeof value !== "object") return false;
  let added = false;
  for (const [key, inner] of Object.entries(value)) {
    added = addNextCommands(inner, context) || added;
    const call = inner as { tool?: unknown; args?: Record<string, unknown>; cli?: string } | null;
    if (key !== "next" || typeof call?.tool !== "string") continue;
    const line = cliCommandFor(call.tool, call.args ?? {}, context);
    if (!line) continue;
    call.cli = line;
    added = true;
  }
  return added;
}

/** `checkout.register.call` writes its folder unquoted: quoted here, so a shell reads one path. */
function quoteRegisterCall(answer: unknown): boolean {
  const register = (answer as { checkout?: { register?: { call?: unknown } } } | null)?.checkout?.register;
  if (!register || typeof register.call !== "string") return false;
  const [, start, folder] = /^(dr farm add \S+ --codebase )(.+)$/.exec(register.call) ?? [];
  const quoted = folder ? shellWord(folder) : undefined;
  if (!quoted || quoted === folder) return false;
  register.call = start + quoted;
  return true;
}

/**
 * Adds the CLI's commands to a project_status answer: `nextStep.cli`, whose `commands` has, for every dr MCP tool
 * the step names, the CLI command that does the same thing (with the step's arguments where it takes them), or that
 * none does, and `options` says how the tools' arguments are written here; and `cli` on each `next` call. `context`
 * has the project root the status was asked for by `--model`. The text is returned as it is when there is nothing to
 * add (an error, a list with no `next`).
 */
export function withCliCommands(text: string, context: CliContext = {}): string {
  let answer: { nextStep?: Record<string, unknown> };
  try {
    answer = JSON.parse(text) as typeof answer;
  } catch {
    return text;
  }
  let added = addNextCommands(answer, context);
  added = quoteRegisterCall(answer) || added;
  const step = answer?.nextStep;
  const tools = step !== null && typeof step === "object" ? toolsNamedBy(step) : [];
  if (step && tools.length > 0) {
    const notes = Object.fromEntries(tools.filter((tool) => tool in CLI_COMMAND_NOTES).map((tool) => [tool, CLI_COMMAND_NOTES[tool]]));
    step.cli = {
      commands: Object.fromEntries(tools.map((tool) => [tool, commandOfStep(step, tool, context)])),
      ...(Object.keys(notes).length > 0 ? { notes } : {}),
      options: CLI_OPTIONS_NOTE,
    };
    added = true;
  }
  return added ? compactJson(answer) : text;
}

/** A refusal in the shape the tools answer with, so it is reported as every other one is. */
function refusal(error: string, suggestions: string[]): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error, suggestions }) }] };
}

/** `--sections a,b`: a comma-separated list of the status's section names. */
function collectStatusSections(value: string, previous: ProjectStatusArgs["sections"]): NonNullable<ProjectStatusArgs["sections"]> {
  const names = value.split(",").map((name) => name.trim()).filter((name) => name.length > 0);
  const unknown = names.filter((name) => !(STATUS_SECTIONS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new InvalidArgumentError(`unknown section ${unknown.join(", ")}. Sections: ${STATUS_SECTIONS.join(", ")}`);
  return [...(previous ?? []), ...(names as NonNullable<ProjectStatusArgs["sections"]>)];
}

/** `dr project status`. */
export async function projectStatusCommand(options: ProjectStatusOptions = {}): Promise<void> {
  const json = options.json === true || isJson();
  // This process answers for itself: the answer's server section says so rather than naming the shared process (#2329).
  setServingCli();
  const args: ProjectStatusArgs = {
    rootPath: rootPathOf(options.model),
    task: options.task,
    list: options.list,
    limit: options.limit,
    offset: options.offset,
    detail: options.detail,
    sections: options.sections,
  };
  // A command names the project when this one did: one run from the project's folder is run from there again.
  const root = options.model === undefined ? undefined : args.rootPath;
  const context: CliContext = { args: root === undefined ? {} : { rootPath: root } };
  await runChangesetAnalysis(async () => {
    if (options.list === undefined && (options.limit !== undefined || options.offset !== undefined)) {
      return refusal("--limit and --offset page one of the status's lists, so they need --list", [
        `Pass --list with them: one of ${STATUS_LISTS.join(", ")}`,
        "Or run dr project status without them for the status itself",
      ]);
    }
    if (options.list !== undefined && (options.detail !== undefined || options.sections !== undefined)) {
      return refusal("--detail and --sections shape the status itself, so they don't go with --list", [
        `--list pages one list in full (--limit, --offset); drop ${options.detail !== undefined ? "--detail" : "--sections"} from it`,
        "Or run dr project status without --list: --detail full for the lists' first entries, --sections codeDrift for one section",
      ]);
    }
    const result: CallToolResult = await runChecked(projectStatusTool.inputSchema, withoutUndefined(args), projectStatusHandler);
    if (result.isError) return result;
    return { ...result, content: result.content.map((part) => (part.type === "text" ? { ...part, text: withCliCommands(part.text, context).split(JSON.stringify(COMPACT_MORE)).join(JSON.stringify(COMPACT_MORE_CLI)) } : part)) };
  }, json, context);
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
    .option("--detail <detail>", "compact (default): lists are counted, not listed; full: each list shows its first entries", (v: string) => {
      if (v !== "compact" && v !== "full") throw new InvalidArgumentError("compact or full");
      return v;
    })
    .option("--sections <list>", `Only these sections, comma-separated (${STATUS_SECTIONS.join(", ")}), each in full`, collectStatusSections)
    .option("--limit <n>", "With --list: how many entries to return (default: as many as fit 15 KB)", parseInteger(1))
    .option("--offset <n>", "With --list: how many entries to skip (the previous answer's page.nextOffset)", parseInteger(0))
    .option("--json", "Errors as JSON (the answer is JSON either way)")
    .addHelpText(
      "after",
      `
The answer is the project_status tool's JSON. nextStep names an MCP tool; its cli
object says which command does the same thing (or that none does). Where the
answer names a next call ("more", a next with a cli), it is the command to run.

Examples:
  $ dr project status                       # Where the project stands, and what to do next
  $ dr project status --task plan           # Planning a change: small drift is information, not the step
  $ dr project status --task review         # Reviewing a change
  $ dr project status --detail full         # Each list shows its first entries instead of a count
  $ dr project status --sections codeDrift  # Only the code drift, in full
  $ dr project status --list changedSourceFiles --limit 20`
    )
    .action(async (options: ProjectStatusOptions) => {
      await projectStatusCommand(options);
    });
}
