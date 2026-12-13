/**
 * dr changeset brief, dr changeset impact: the CLI faces of the `changeset_brief` and
 * `changeset_impact` MCP tools, so a session without the dr MCP tools can do `/dr-plan`'s review
 * step (#2016). They run the tools' own handlers (`changesetBriefHandler`, `changesetImpactHandler`)
 * and print what those return: one implementation, over `buildBrief` and `computeImpact` in
 * `cli/src/core/changeset-analysis.ts`. The answer is the tool's JSON, which is what an agent reads.
 */

import path from "node:path";
import { Command, InvalidArgumentError } from "commander";
import ansis from "ansis";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BRIEF_SECTIONS } from "../core/changeset-brief-compact.js";
import {
  changesetBriefHandler,
  changesetBriefTool,
  changesetImpactHandler,
  changesetImpactTool,
} from "../mcp/tools/changeset-analysis-tools.js";
import type { ChangesetBriefArgs, ChangesetImpactArgs } from "../mcp/tools/changeset-analysis-tools.js";
import { isJson } from "../utils/globals.js";

/** The options of `dr changeset brief`, as commander hands them over. */
export interface ChangesetBriefOptions {
  model?: string;
  json?: boolean;
  sections?: string[];
  layers?: string[];
  types?: string[];
  ids?: string[];
  otherLayers?: string[];
  unwiredLayers?: string[];
  milestone?: string[];
  detail?: "compact" | "full";
  unwired?: "summary" | "full" | "none";
  limit?: number;
  offset?: number;
  idsPerType?: number;
  maxConnections?: number;
  maxHops?: number;
  hubThreshold?: number;
  targetBytes?: number;
  driftLimit?: number;
  driftOffset?: number;
  since?: number | string;
  traced?: boolean;
}

/** The options of `dr changeset impact`, as commander hands them over. */
export interface ChangesetImpactOptions {
  model?: string;
  json?: boolean;
  from?: string[];
  detail?: "compact" | "full";
  depth?: number;
  limit?: number;
  offset?: number;
  hubThreshold?: number;
  expandHubs?: boolean;
}

/** Where the model is read from: `--model`, else the working directory (the project is found upward from it). */
export function rootPathOf(model: string | undefined): string {
  return path.resolve(model ?? process.cwd());
}

/**
 * Runs one handler and prints its answer as the tool returns it. A refusal (no model, no such
 * changeset, a milestone with nothing in the plan) is reported as the CLI's own error, with the
 * tool's suggestions, and the exit code is 1. With `--json` the refusal is JSON too.
 */
export async function runChangesetAnalysis(run: () => Promise<CallToolResult>, json: boolean): Promise<void> {
  const result = await run();
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  if (!result.isError) {
    console.log(text);
    return;
  }
  let message = text;
  let suggestions: string[] = [];
  try {
    const parsed = JSON.parse(text) as { error?: string; suggestions?: string[] };
    message = parsed.error ?? text;
    suggestions = parsed.suggestions ?? [];
  } catch {
    // Not the tool's JSON refusal: the text as it is.
  }
  if (json) {
    console.log(JSON.stringify({ status: "error", code: 1, message, ...(suggestions.length > 0 ? { suggestions } : {}) }));
  } else {
    console.error(ansis.red(`Error: ${message}`));
    for (const suggestion of suggestions) console.error(ansis.dim(`  ${suggestion}`));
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
      const option = field ? `--${field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}` : "options";
      return `${option}: ${issue.message}`;
    })
    .join("; ");
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }] };
}

/** `--sections a,b`, `--layers a,b`: a comma-separated list, trimmed, empties dropped. */
export function parseList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** Keeps the lists of repeated uses of one option together: `--ids a --ids b,c` is a, b, c. */
function collectList(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), ...parseList(value)];
}

export function parseInteger(min: number) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) {
      throw new InvalidArgumentError(`must be an integer of at least ${min}`);
    }
    return n;
  };
}

/** `--since`: a revision number, or the revisionToken an earlier brief returned (`9:0f1593f36845`, or `-1:…` for a changeset with nothing staged yet). */
function parseSince(value: string): number | string {
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^(-1|\d+):[0-9a-f]+$/.test(value)) return value;
  throw new InvalidArgumentError("a revision number, or the revisionToken an earlier brief returned");
}

/** `--sections a,b`: a list of the brief's section names. */
function collectSections(value: string, previous: string[] | undefined): string[] {
  const names = parseList(value);
  const unknown = names.filter((name) => !(BRIEF_SECTIONS as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`unknown section ${unknown.join(", ")}. Sections: ${BRIEF_SECTIONS.join(", ")}`);
  }
  return [...(previous ?? []), ...names];
}

/** `dr changeset brief [changeset]`. */
export async function changesetBriefCommand(changeset: string | undefined, options: ChangesetBriefOptions = {}): Promise<void> {
  const json = options.json === true || isJson();
  const args: ChangesetBriefArgs = {
    rootPath: rootPathOf(options.model),
    changeset,
    sections: options.sections as ChangesetBriefArgs["sections"],
    layers: options.layers,
    types: options.types,
    ids: options.ids,
    otherLayers: options.otherLayers,
    unwiredLayers: options.unwiredLayers,
    milestone: options.milestone,
    detail: options.detail,
    unwired: options.unwired,
    limit: options.limit,
    offset: options.offset,
    idsPerType: options.idsPerType,
    maxConnections: options.maxConnections,
    maxHops: options.maxHops,
    hubThreshold: options.hubThreshold,
    targetBytes: options.targetBytes,
    driftLimit: options.driftLimit,
    driftOffset: options.driftOffset,
    since: options.since,
    traced: options.traced,
  };
  await runChangesetAnalysis(() => runChecked(changesetBriefTool.inputSchema, withoutUndefined(args), changesetBriefHandler), json);
}

/** `dr changeset impact [changeset]`. */
export async function changesetImpactCommand(changeset: string | undefined, options: ChangesetImpactOptions = {}): Promise<void> {
  const json = options.json === true || isJson();
  const args: ChangesetImpactArgs = {
    rootPath: rootPathOf(options.model),
    changeset,
    from: options.from,
    detail: options.detail,
    depth: options.depth,
    limit: options.limit,
    offset: options.offset,
    hubThreshold: options.hubThreshold,
    expandHubs: options.expandHubs,
  };
  await runChangesetAnalysis(() => runChecked(changesetImpactTool.inputSchema, withoutUndefined(args), changesetImpactHandler), json);
}

/** The handlers read an argument that is present, so one left out is not passed as undefined. */
export function withoutUndefined<T extends object>(args: T): T {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)) as T;
}

/** Registers `brief` and `impact` under `dr changeset`. */
export function registerChangesetAnalysisCommands(changesetGroup: Command): void {
  changesetGroup
    .command("brief [changeset]")
    .description(
      "Render a changeset as the spec for its change: counts, gaps, intent, unwired connections, code touched, drift " +
        "(the same answer as the changeset_brief MCP tool; the active changeset when none is named)"
    )
    .option("--model <path>", "Path to the project or model root (default: the working directory)")
    .option("--sections <list>", `Only these sections, comma-separated (${BRIEF_SECTIONS.join(", ")})`, collectSections)
    .option("--layers <list>", "With --sections: only the elements in these layers (canonical names, comma-separated)", collectList)
    .option("--types <list>", 'With --sections: only these types, as "applicationservice" or "application.applicationservice"', collectList)
    .option("--ids <list>", "With --sections: only these changed elements (ids, comma-separated)", collectList)
    .option("--other-layers <list>", "With --sections layers: list only the connections whose other end is in these layers", collectList)
    .option("--milestone <list>", "Only what belongs to this milestone (id or name, comma-separated)", collectList)
    .option("--detail <detail>", "compact (default) or full", (v: string) => {
      if (v !== "compact" && v !== "full") throw new InvalidArgumentError("compact or full");
      return v;
    })
    .option("--unwired <mode>", "summary, full or none: how unwired connections are listed", (v: string) => {
      if (v !== "summary" && v !== "full" && v !== "none") throw new InvalidArgumentError("summary, full or none");
      return v;
    })
    .option("--unwired-layers <list>", "Only list unwired connections whose other end is in these layers", collectList)
    .option("--limit <n>", "With --sections: the most items of each list in one answer; without, the entries of each id list", parseInteger(1))
    .option("--offset <n>", "With --sections: skip this many items of every list (the previous answer's page.nextOffset)", parseInteger(0))
    .option("--ids-per-type <n>", "Without --sections: ids shown per type in the summaries", parseInteger(0))
    .option("--max-connections <n>", "With --sections layers: connections listed per element, direction, predicate and layer", parseInteger(0))
    .option("--max-hops <n>", "How many hops the intent trace walks (default 4)", parseInteger(1))
    .option("--hub-threshold <n>", "The intent trace does not walk through an element with more relationships than this (default 15)", parseInteger(0))
    .option("--target-bytes <n>", "With --sections: the size the answer aims for (default about 40 KB)", parseInteger(2000))
    .option("--drift-limit <n>", "The most entries of each of the drift's base-change lists", parseInteger(1))
    .option("--drift-offset <n>", "Skip this many entries of each drift base-change list", parseInteger(0))
    .option("--since <revision>", "A revision, or the revisionToken an earlier brief returned: adds what changed since", parseSince)
    .option("--traced", "With --sections intent: also list the traced elements")
    .option("--json", "Errors as JSON (the answer is JSON either way)")
    .addHelpText(
      "after",
      `
The answer is the changeset_brief tool's JSON. Where it names the next call
(page.nextOffset, "more"), pass the same arguments as options here.

Examples:
  $ dr changeset brief                                   # The active changeset, compact
  $ dr changeset brief add-order-export --sections gaps,intent,unwired
  $ dr changeset brief --sections changes --layers application   # The build view, one layer
  $ dr changeset brief --since 9:0f1593f36845            # What changed since an earlier pass`
    )
    .action(async (changeset: string | undefined, options: ChangesetBriefOptions) => {
      await changesetBriefCommand(changeset, options);
    });

  changesetGroup
    .command("impact [changeset]")
    .description(
      "Walk the model outward from everything a changeset adds, changes or removes and list what it reaches, by layer " +
        "(the same answer as the changeset_impact MCP tool; the active changeset when none is named)"
    )
    .option("--model <path>", "Path to the project or model root (default: the working directory)")
    .option("--from <list>", "Walk from these element ids or paths instead of every changed element (comma-separated)", collectList)
    .option("--depth <n>", "Hops to walk out from the changed elements (default 2, at most 6)", (v: string) => {
      const n = parseInteger(1)(v);
      if (n > 6) throw new InvalidArgumentError("at most 6");
      return n;
    })
    .option("--detail <detail>", "compact (default) or full", (v: string) => {
      if (v !== "compact" && v !== "full") throw new InvalidArgumentError("compact or full");
      return v;
    })
    .option("--limit <n>", "How many reached elements to list, nearest first (default 200 compact, 50 full)", parseInteger(1))
    .option("--offset <n>", "Skip this many reached elements (the previous answer's page.nextOffset)", parseInteger(0))
    .option("--hub-threshold <n>", "An element with more relationships than this is a hub: listed, not walked through (default 15)", parseInteger(0))
    .option("--expand-hubs", "Walk through hubs too")
    .option("--json", "Errors as JSON (the answer is JSON either way)")
    .addHelpText(
      "after",
      `
The answer is the changeset_impact tool's JSON. Where it names the next call
(page.nextOffset, "more"), pass the same arguments as options here.

Examples:
  $ dr changeset impact                                  # The active changeset, two hops
  $ dr changeset impact add-order-export --depth 3 --detail full
  $ dr changeset impact --from api.endpoint.create-order  # What one element touches`
    )
    .action(async (changeset: string | undefined, options: ChangesetImpactOptions) => {
      await changesetImpactCommand(changeset, options);
    });
}
