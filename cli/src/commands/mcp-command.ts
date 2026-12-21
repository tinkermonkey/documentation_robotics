/**
 * What a CLI command needs to be the face of an MCP tool (#2016, #2121, #2123, #2134): `dr changeset
 * brief|impact` and `dr project status` run the tool's own handler and print what it returns. The
 * options are checked against the tool's input schema (`runChecked`), the handler runs as the CLI
 * surface (`runAsCli`, so its refusal logs no `[mcp]` line), and a refusal is reported as the CLI's
 * own error with the tool names in its text turned into the commands that do the same thing. Each
 * further CLI face of a tool uses these.
 */

import path from "node:path";
import { InvalidArgumentError } from "commander";
import ansis from "ansis";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { runAsCli } from "../mcp/tools/shared.js";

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

/**
 * A tool's text, as a CLI user should read it: each dr MCP tool name becomes the command the table
 * gives it (a tool with none keeps its name and says so), and the `rootPath` argument reads
 * `--model`, the option the CLI faces take it as. A parenthetical argument hint after such a name
 * (`(status: "all" lists every one)`) is dropped: it describes the tool's argument, and a command
 * that has no such option does what the hint asks without it.
 */
export function inCliTerms(text: string): string {
  let named = false;
  const out = text
    .replace(/[a-z0-9]+(?:_[a-z0-9]+)+/g, (word) => {
      if (!Object.hasOwn(CLI_COMMAND_OF_TOOL, word)) return word;
      const command = CLI_COMMAND_OF_TOOL[word];
      if (command === null) return `${word} (${NO_CLI_COMMAND})`;
      named = true;
      return command;
    })
    .replace(/\brootPath\b/g, "--model");
  return named ? out.replace(/ \([a-zA-Z]+: [^()]*\)/g, "") : out;
}

/** The keys of a tool's answer whose string values are prose for the reader (what to do, what is left), not data. */
const PROSE_KEYS: ReadonlySet<string> = new Set(["fix", "summary", "info", "more", "note"]);

/**
 * A tool's successful answer, as a CLI user should read it: the prose in it (`model.fix`,
 * `nextStep.summary`, `more`, `note`, wherever they sit) is put through `inCliTerms`, so a hint
 * that says "pass rootPath" or "call project_init" names `--model` and `dr init` here. The
 * structured parts (`tool`, `args`, element ids, descriptions) and the answer's layout are left as
 * they are, and text that is not a JSON object is returned as it is. The MCP tool's own answer is
 * not changed: this runs on the CLI face only.
 */
export function answerInCliTerms(text: string): string {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return text;
  }
  const replacements = new Map<string, string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (typeof inner === "string" && PROSE_KEYS.has(key)) {
          const translated = inCliTerms(inner);
          if (translated !== inner) replacements.set(inner, translated);
        } else {
          visit(inner);
        }
      }
    }
  };
  visit(answer);
  let out = text;
  for (const [from, to] of replacements) out = out.split(JSON.stringify(from)).join(JSON.stringify(to));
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
  json: boolean
): Promise<void> {
  const result = await runAsCli(run);
  const text = result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  if (!result.isError) {
    console.log(answerInCliTerms(text));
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
  message = inCliTerms(message);
  suggestions = suggestions.map(inCliTerms);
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
