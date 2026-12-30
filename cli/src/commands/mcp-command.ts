/**
 * What a CLI command needs to be the face of an MCP tool (#2016, #2121, #2123, #2134): `dr changeset
 * brief|impact` and `dr project status` run the tool's own handler and print what it returns. The
 * options are checked against the tool's input schema (`runChecked`), the handler runs as the CLI
 * surface (`runAsCli`, so its refusal logs no `[mcp]` line), and a refusal is reported as the CLI's
 * own error with the tool names in its text turned into the commands that do the same thing, and
 * each call it names with arguments into the command that runs it (`cli-call.ts`). Each further CLI
 * face of a tool uses these.
 */

import path from "node:path";
import { InvalidArgumentError, type Command } from "commander";
import ansis from "ansis";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { runAsCli } from "../mcp/tools/shared.js";
import { commandForCall, quotedSpans, shellWord, takesModel, toolCallsIn, type ToolCall } from "./cli-call.js";

/**
 * The CLI command that does what each dr MCP tool does, or null where none does. Every tool the
 * registry registers has an entry (a unit test fails when one does not), so a tool added later is
 * decided here, not left to read as having no command. It names the command for `nextStep.cli` of
 * `dr project status` and for the tool names in a refusal.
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
  changeset_adopt_source_references:
    "dr changeset verify --adopt-source-references",
  changeset_adopt_unplanned: null,
  changeset_commit: "dr changeset commit",
  changeset_commit_preview: null,
  codebase_index: "dr analyzer index",
  codebase_extract: null,
  codebase_verify:
    "dr analyzer verify --layer api --layer data-store --layer technology --layer testing",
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
  annotation_reply: null
};

/** What `nextStep.cli.commands` and a refusal say for a tool no CLI command does the work of. */
export const NO_CLI_COMMAND =
  "no CLI command does this: it needs the dr MCP tools";

/** What says a call stays a tool call because the tool's command can't take what it was called with. */
export const NO_CLI_ARGUMENTS =
  "a dr MCP tool call: no CLI command takes these arguments";

let cliProgram: Command | undefined;

/** The `dr` program, once its commands are registered: a call an answer names is written against it. */
export function setCliProgram(program: Command): void {
  cliProgram = program;
}

/** What the command answering was run with, which a call in its answer can leave out. */
export interface CliContext {
  args?: Readonly<Record<string, unknown>>;
  /** The program the commands are read from, when not the one `setCliProgram` was given. */
  program?: Command;
}

/** The tools that only read a changeset, whose calls mean the changeset being answered about when they name none. */
const CHANGESET_READS: ReadonlySet<string> = new Set([
  "changeset_brief",
  "changeset_impact",
  "changeset_show",
  "changeset_verify"
]);

/**
 * The command line that makes a tool's call, or undefined when no command does: the tool has none,
 * or its command can't take the arguments (`commandForCall`). The changeset and the project root
 * the answering command was run with fill in where the call names none.
 */
export function cliCommandFor(
  tool: string,
  args: Record<string, unknown>,
  context: CliContext = {}
): string | undefined {
  const program = context.program ?? cliProgram;
  const commandLine = CLI_COMMAND_OF_TOOL[tool];
  if (!program || !commandLine) return undefined;
  const { changeset, changesetId, rootPath } = context.args ?? {};
  const answered = changeset ?? changesetId;
  const filled =
    CHANGESET_READS.has(tool) && args.changeset === undefined && args.changesetId === undefined && answered !== undefined
      ? { changeset: answered, ...args }
      : args;
  return commandForCall(program, commandLine, filled, typeof rootPath === "string" ? rootPath : undefined);
}

/** Whether the tool's command runs with no argument given; taken to when there is no program to read it from. */
export function runsBare(tool: string, context: CliContext = {}): boolean {
  return !(context.program ?? cliProgram) || cliCommandFor(tool, {}, { program: context.program }) !== undefined;
}

/**
 * A command line as run for the project the answering command was run with: with `--model` where
 * the command takes it, else from the project's folder. A line that names its project is left.
 */
export function atProject(line: string, context: CliContext = {}): string {
  const program = context.program ?? cliProgram;
  const root = context.args?.rootPath;
  if (!program || typeof root !== "string") return line;
  const folder = shellWord(root);
  if (!folder) return NO_CLI_ARGUMENTS;
  if (!takesModel(program, line)) return `cd ${folder} && ${line}`;
  return line.includes(" --model ") ? line : `${line} --model ${folder}`;
}

/**
 * The calls the answers write in shorthand, each written out so it can be read as a call: `or list:
 * "y"` after a list's call, and the one sentence that stands for a call per unlisted list.
 */
function spellOutCalls(text: string): string {
  return text
    .replace(
      /project_status with list: "(\w+)"((?:, rootPath: "[^"]*")?) or list: "(\w+)"/g,
      (_, first: string, root: string, second: string) =>
        `project_status with list: "${first}"${root} or project_status with list: "${second}"${root}`
    )
    .replace(
      /(Counted under pages, not listed: ((?:list: "\w+" \(\d+\)(?:, )?)+)\. Each is one call: )project_status with that list(?: and rootPath: "([^"]*)")?/g,
      (_, head: string, lists: string, root: string | undefined) =>
        head +
        [...lists.matchAll(/list: "(\w+)"/g)]
          .map(([, list]) => `project_status with list: "${list}"${root ? `, rootPath: "${root}"` : ""}`)
          .join(", ")
    );
}

/** Follows a tool call no line can be printed for, though its tool has a command the reader can fill in. */
export const toolCallBeside = (command: string) =>
  `a dr MCP tool call; its command, which may not take every argument, is ${command}`;

/**
 * A call as a CLI user should read it: the command that runs it, in backticks so a sentence's
 * punctuation stays off it, else the call as it was written, whole, with why.
 */
function sayCall(source: string, call: ToolCall, context: CliContext): string {
  const command = CLI_COMMAND_OF_TOOL[call.tool];
  const kept = () => withRootPath(source, call, context);
  if (command === null) {
    // A call that can't be read is left as written: its project is said beside it instead.
    const root = context.args?.rootPath;
    const where = !call.args && typeof root === "string" && !source.includes("rootPath") ? `, with rootPath: ${JSON.stringify(root)}` : "";
    return `${kept()} (${NO_CLI_COMMAND}${where})`;
  }
  if (!(context.program ?? cliProgram)) return source;
  let { args } = call;
  if (args && call.sameAs) {
    const mine = context.args?.[call.sameAs];
    args = mine === undefined ? undefined : { ...args, [call.sameAs]: mine };
  }
  // Arguments that can't be read (a placeholder), or a landing that names no plan and so would land
  // whichever is active: there is no line to run, only the command to fill in.
  if (!args || (call.tool === "changeset_commit" && !("changeset" in args))) {
    return `${kept()} (${toolCallBeside(atProject(command!, context))})`;
  }
  const line = cliCommandFor(call.tool, args, context);
  return line ? `\`${atProject(line, context)}\`` : `${kept()} (${NO_CLI_ARGUMENTS})`;
}

/**
 * A call that stays a tool call, naming the project the command was run with when the call names
 * none: whoever makes it is not in that project because the command was pointed there.
 */
function withRootPath(source: string, call: ToolCall, context: CliContext): string {
  const root = context.args?.rootPath;
  if (typeof root !== "string" || !call.args || "rootPath" in call.args) return source;
  const rootPath = `rootPath: ${JSON.stringify(root)}`;
  const json = `${call.tool} {`;
  if (source.startsWith(json)) {
    const rest = source.slice(json.length);
    return `${json}"rootPath":${JSON.stringify(root)}${rest.startsWith("}") ? "" : ","}${rest}`;
  }
  return source.endsWith(")") ? `${source.slice(0, -1)}, ${rootPath})` : `${source}, ${rootPath}`;
}

/**
 * A tool's text, as a CLI user should read it. A call it names with arguments becomes the command
 * that runs it, or stays the tool call, whole. A dr MCP tool named alone becomes the command the
 * table gives it (a tool with none keeps its name and says so), and the `rootPath` argument reads
 * `--model`, the option the CLI faces take it as. A parenthetical argument hint after such a name
 * (`(status: "all" lists every one)`) is dropped: it describes the tool's argument, and a command
 * that has no such option does what the hint asks without it.
 */
export function inCliTerms(text: string, context: CliContext = {}): string {
  // The project's path, which may spell a tool's name (`--model /w/model_list`), and the changeset's
  // name, when a quote in it would end a quoted value early: each is stood for by a mark while the
  // text is read, and written back as it is.
  const { rootPath, changeset } = context.args ?? {};
  const known = [
    ...(typeof rootPath === "string" && rootPath.length > 1 ? [rootPath] : []),
    ...(typeof changeset === "string" && changeset.includes('"') ? [changeset] : []),
  ];
  // The path ends where it ends: a sibling folder whose name starts with it is another path.
  const spelt = (literal: string) =>
    new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + (literal === rootPath ? "(?![\\w-])" : ""), "g");
  const mask = (value: string) => known.reduce((out, literal, i) => out.replace(spelt(literal), `\uE000${i}\uE001`), value);
  const unmask = (value: string) => value.replace(/\uE000(\d+)\uE001/g, (_, i: string) => known[Number(i)]);
  const readArgs = (args: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(args).map(([key, value]) => [key, typeof value === "string" ? unmask(value) : value]));

  const source = context.program ?? cliProgram ? spellOutCalls(mask(text)) : mask(text);
  let named = false;
  const rename = (words: string) =>
    words
      .replace(/[a-z0-9]+(?:_[a-z0-9]+)+/g, (word) => {
        if (!Object.hasOwn(CLI_COMMAND_OF_TOOL, word)) return word;
        const command = CLI_COMMAND_OF_TOOL[word];
        if (command === null) return `${word} (${NO_CLI_COMMAND})`;
        named = true;
        return command;
      })
      .replace(/\brootPath\b/g, "--model")
      // Written out in a tool's text, with no project: it would sort the files of wherever it is run.
      .replace(/(?<![`\w])dr upgrade --relayout(?![\w-])/g, (line) =>
        typeof rootPath === "string" && (context.program ?? cliProgram) ? `\`${atProject(line, context)}\`` : line
      );
  // What is quoted is a name or a path someone chose: only the words around it are rewritten. A
  // tool's name quoted alone (`Use "changeset_list"`) is the answer's own.
  const outsideQuotes = (words: string, rewrite: (part: string) => string) => {
    let out = "";
    let at = 0;
    for (const [from, to] of quotedSpans(words)) {
      const quoted = words.slice(from, to);
      out += rewrite(words.slice(at, from)) + (Object.hasOwn(CLI_COMMAND_OF_TOOL, quoted.slice(1, -1)) ? rewrite(quoted) : quoted);
      at = to;
    }
    return out + rewrite(words.slice(at));
  };
  // Prose and calls in turn: only the prose is renamed, so a call left as it is stays whole.
  const prose: string[] = [];
  const calls: string[] = [];
  let at = 0;
  for (const call of toolCallsIn(source, (word) => Object.hasOwn(CLI_COMMAND_OF_TOOL, word))) {
    prose.push(outsideQuotes(source.slice(at, call.start), rename));
    const read = call.args ? { ...call, args: readArgs(call.args) } : call;
    const said = sayCall(unmask(source.slice(call.start, call.end)), read, context);
    named ||= said.startsWith("`");
    calls.push(said);
    at = call.end;
  }
  prose.push(outsideQuotes(source.slice(at), rename));
  return prose
    .map((part, i) => {
      const quoted = quotedSpans(part);
      // A hint quotes its values (`status: "all"`), so only one that starts inside quotes is left.
      const said = named
        ? part.replace(/ \([a-zA-Z]+: [^()]*\)/g, (hint, at: number) => (quoted.some(([from, to]) => from < at && at < to) ? hint : ""))
        : part;
      return unmask(said) + (calls[i] ?? "");
    })
    .join("");
}

/** The keys of a tool's answer whose string values are prose for the reader (what to do, what is left), not data. */
const PROSE_KEYS: ReadonlySet<string> = new Set(["fix", "summary", "info", "more", "note", "rows", "staleNext"]);

/**
 * The keys under which an answer holds what someone wrote, which is theirs to the letter: what the
 * reviewer wrote, and the model's own data (an element's attributes, a change's before and after).
 */
const WRITTEN_KEYS: ReadonlySet<string> = new Set(["decisions", "feedback", "attributes", "properties", "before", "after"]);

/**
 * A tool's successful answer, as a CLI user should read it: the prose in it (`model.fix`,
 * `nextStep.summary`, `more`, `note`, wherever they sit) is put through `inCliTerms`, so a hint
 * that says "pass rootPath" or "call project_init" names `--model` and `dr init` here, and a next
 * page's call is the command that reads it. The structured parts (`tool`, `args`, element ids,
 * descriptions) and the answer's layout are left as they are, and text that is not a JSON object is
 * returned as it is. The MCP tool's own answer is not changed: this runs on the CLI face only.
 */
export function answerInCliTerms(text: string, context: CliContext = {}): string {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return text;
  }
  // By key and value, so a name elsewhere that reads the same as a hint keeps its words.
  const replacements = new Map<string, [key: string, from: string, to: string]>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (WRITTEN_KEYS.has(key)) continue;
        if (typeof inner === "string" && PROSE_KEYS.has(key)) {
          const translated = inCliTerms(inner, context);
          if (translated !== inner) replacements.set(JSON.stringify([key, inner]), [key, inner, translated]);
        } else {
          visit(inner);
        }
      }
    }
  };
  visit(answer);
  let out = text;
  for (const [key, from, to] of replacements.values()) {
    for (const colon of [":", ": "]) {
      out = out.split(`${JSON.stringify(key)}${colon}${JSON.stringify(from)}`).join(`${JSON.stringify(key)}${colon}${JSON.stringify(to)}`);
    }
  }
  return out;
}

/** Where the model is read from: `--model`, else the working directory (the project is found upward from it). */
export function rootPathOf(model: string | undefined): string {
  return path.resolve(model ?? process.cwd());
}

/**
 * Runs one handler as the CLI and prints its answer as the tool returns it. A refusal (no model, no
 * such changeset, a milestone with nothing in the plan) is reported as the CLI's own error: it logs
 * no `[mcp]` line, its message and the tool's suggestions name CLI commands (`inCliTerms`), and the
 * exit code is 1. With `--json` the refusal is JSON too.
 */
export async function runChangesetAnalysis(
  run: () => Promise<CallToolResult>,
  json: boolean,
  context: CliContext = {}
): Promise<void> {
  const result = await runAsCli(run);
  const text = result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  if (!result.isError) {
    console.log(answerInCliTerms(text, context));
    return;
  }
  let message = text;
  let suggestions: string[] = [];
  try {
    const parsed = JSON.parse(text) as {
      error?: string;
      suggestions?: string[];
    };
    message = parsed.error ?? text;
    suggestions = parsed.suggestions ?? [];
  } catch {
    // Not the tool's JSON refusal: the text as it is.
  }
  message = inCliTerms(message, context);
  suggestions = suggestions.map((suggestion) => inCliTerms(suggestion, context));
  if (json) {
    console.log(
      JSON.stringify({
        status: "error",
        code: 1,
        message,
        ...(suggestions.length > 0 ? { suggestions } : {})
      })
    );
  } else {
    console.error(ansis.red(`Error: ${message}`));
    for (const suggestion of suggestions)
      console.error(ansis.dim(`  ${suggestion}`));
  }
  process.exit(1);
}

/**
 * Checks the options against the tool's own input schema, the check an MCP client's call goes through
 * before the handler runs, so a value the tool would refuse is refused here with the same limits and
 * the schema stays the one place they are written. A refusal names the option (`--max-hops`).
 */
export async function runChecked<A extends object>(
  shape: z.ZodRawShape,
  args: A,
  handler: (args: A) => Promise<CallToolResult>
): Promise<CallToolResult> {
  const parsed = z.object(shape).safeParse(args);
  if (parsed.success) return handler(parsed.data as A);
  const error = parsed.error.issues
    .map((issue) => {
      const field = String(issue.path[0] ?? "");
      const option = field
        ? `--${field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`
        : "options";
      return `${option}: ${issue.message}`;
    })
    .join("; ");
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error }) }]
  };
}

/** An option's value: an integer of at least `min`. */
export function parseInteger(min: number) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) {
      throw new InvalidArgumentError(`must be an integer of at least ${min}`);
    }
    return n;
  };
}

/** The handlers read an argument that is present, so one left out is not passed as undefined. */
export function withoutUndefined<T extends object>(args: T): T {
  return Object.fromEntries(
    Object.entries(args).filter(([, value]) => value !== undefined)
  ) as T;
}
