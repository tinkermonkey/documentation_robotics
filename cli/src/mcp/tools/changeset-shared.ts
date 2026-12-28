/**
 * Helpers shared by the changeset-planning MCP tools.
 */

import { addCallNote } from "../shortened-ids.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { changesetArgument } from "../argument-vocabulary.js";
import type { Changeset } from "../../core/changeset.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import type { Model } from "../../core/model.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { UpgradeRecordActivationError } from "../../core/changeset-purpose.js";
import { LANDED_PLAN_NEXT_STEP } from "../../core/changeset-write-refusal.js";
import { CLIError, ErrorCategory, findSimilar } from "../../utils/errors.js";
import { DESCRIPTION_IS_MARKDOWN } from "../../core/changeset-description.js";
import { loadModel, writeLockRoot } from "./shared.js";

/** What a tool's older name for its changeset argument says about itself. */
export const CHANGESET_ALIAS_DESCRIPTION = "Older name for 'changeset'; accepted until the next release.";

/**
 * The schema fields for "the changeset this call acts on": `changeset`, the documented name, and
 * `changesetId`, its older name, accepted until the next release. Both are optional in the
 * schema; a tool that needs one enforces it in its handler with `changesetArg(args, { required })`.
 * (A `z.preprocess` rename would hide the alias from the schema the SDK sends to clients.)
 */
export function changesetArgFields(description: string) {
  return {
    changeset: changesetArgument(description),
    changesetId: changesetArgument(CHANGESET_ALIAS_DESCRIPTION),
  };
}

/** What a changeset's description is, said once for every tool that writes it (#1210, #1433). */
export const INTENT_IS_MARKDOWN =
  `Write it as ${DESCRIPTION_IS_MARKDOWN}. A short shape: one or two sentences of intent; ` +
  "**In scope:** a list naming the elements or areas, ids in code spans; **Done when:** what has to be true.";

/**
 * The schema fields for a changeset's intent: `intent`, the name the server instructions and the
 * skills use, and `description`, the name the changeset stores it under and older calls send
 * (#1433). Both stay; a call gives one, and `intentArg` reads it.
 */
export function intentFields(intentDescription: string) {
  return {
    intent: z.string().optional().describe(`${intentDescription} ${INTENT_IS_MARKDOWN}`),
    description: z
      .string()
      .optional()
      .describe("The same as intent, under the name the changeset stores it by. Give one of them."),
  };
}

/** The intent a call gives under either name. Both, with different values, is refused. */
export function intentArg(args: { intent?: string; description?: string }): string | undefined {
  if (args.intent !== undefined && args.description !== undefined && args.intent !== args.description) {
    throw new CLIError(
      "intent and description name the same thing, and this call gives two different ones",
      ErrorCategory.USER,
      ["Pass intent alone"]
    );
  }
  return args.intent ?? args.description;
}

/**
 * `dependsOn` on changeset_create and changeset_update (#1292): staged changesets this one builds
 * on. Their staged elements resolve as targets for its writes and reads, and it lands only after
 * they have (or after them in the same changeset_commit call).
 */
export const dependsOnField = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Staged changesets (IDs or names) this one builds on. Their staged elements resolve as targets for model_add " +
      "and relationship_add and in every read, as if landed; this one lands only after they have, or after them " +
      "in the same changeset_commit call. On changeset_update it replaces the list; [] clears it."
  );

export interface ChangesetArgOptions {
  /** Refuse the call when neither name is given. */
  required?: boolean;
  /** The older name accepted alongside `changeset` (default `changesetId`). */
  alias?: string;
  /** Why the argument is required, added to the refusal (e.g. "discard is never implied"). */
  why?: string;
}

/**
 * The changeset a call names: `changeset`, or its older name (`changesetId` unless `alias` says
 * otherwise). A call that gives both with different values is refused, naming both values; one
 * that gives neither is refused when `required`, naming `changeset`. Otherwise undefined, which
 * the tools read as the active changeset.
 */
export function changesetArg(args: object, options: ChangesetArgOptions & { required: true }): string;
export function changesetArg(args: object, options?: ChangesetArgOptions): string | undefined;
export function changesetArg(args: object, options: ChangesetArgOptions = {}): string | undefined {
  const alias = options.alias ?? "changesetId";
  const values = args as Record<string, unknown>;
  const canonical = typeof values.changeset === "string" ? values.changeset : undefined;
  const older = typeof values[alias] === "string" ? (values[alias] as string) : undefined;
  if (canonical !== undefined && older !== undefined && canonical !== older) {
    throw new CLIError(
      `"changeset" ('${canonical}') and "${alias}" ('${older}') name different changesets`,
      ErrorCategory.USER,
      [`Pass only "changeset"; "${alias}" is its older name`]
    );
  }
  const value = canonical ?? older;
  if (value === undefined && options.required) {
    throw new CLIError(`"changeset" is required${options.why ? `: ${options.why}` : ""}`, ErrorCategory.USER, [
      'Pass "changeset": the changeset\'s ID or name',
      'Use "changeset_list" to see existing changesets',
    ]);
  }
  return value;
}

/**
 * The refusal for a changeset no one staged under that id or name. When some changeset folders
 * can't be read, the one asked for may be among them (a lookup by name skips them): the refusal
 * names each with its error, so the answer is to fix the file, not "not found" (#2302).
 */
export async function changesetNotFound(manager: StagingAreaManager, id: string): Promise<CLIError> {
  const { unreadable } = await manager.listWithProblems().catch(() => ({ unreadable: [] as { id: string; error: string }[] }));
  if (unreadable.length > 0) {
    return new CLIError(
      `Changeset ${id} was not found among the changesets that could be read; ${unreadable.length} folder(s) could not be read, and it may be one of them: ` +
        unreadable.map((u) => `${u.id}: ${u.error.split("\n")[0]}`).join("; "),
      ErrorCategory.NOT_FOUND,
      ["Fix the file the error names (restore it from git or resolve its conflict), then try again", 'Use "changeset_list" to see the unreadable folders']
    );
  }
  return new CLIError(`Changeset ${id} not found`, ErrorCategory.NOT_FOUND, [
    'Use "changeset_list" to see the staged changesets (status: "all" lists every one)',
  ]);
}

/**
 * Refuses a changeset that doesn't exist before the call loads the model (#1743): the model load
 * takes seconds on a big model and a lookup that can only say "not found" shouldn't wait for it.
 * Reads the changeset folder alone, so it needs no model; a project root with no model folder is
 * left to the model load, which says what is wrong with the root. A name left out (the active
 * changeset) is not checked here.
 */
export async function assertChangesetsExist(rootPath: string | undefined, names: ReadonlyArray<string | undefined>): Promise<void> {
  const wanted = [...new Set(names.filter((n): n is string => typeof n === "string" && n.length > 0))];
  if (wanted.length === 0) return;
  const root = await writeLockRoot(rootPath);
  if (!existsSync(path.join(root, "documentation-robotics"))) return;
  const manager = new StagingAreaManager(root);
  for (const name of wanted) {
    if (!(await manager.load(name))) throw await changesetNotFound(manager, name);
  }
}

/**
 * The names (of those given) that no changeset of this checkout has, read from its changeset folder
 * alone like assertChangesetsExist. For a call that may find them in the project's other checkouts
 * (changeset_overlaps, #2409) instead of refusing.
 */
export async function missingChangesets(rootPath: string | undefined, names: ReadonlyArray<string | undefined>): Promise<string[]> {
  const wanted = [...new Set(names.filter((n): n is string => typeof n === "string" && n.length > 0))];
  if (wanted.length === 0) return [];
  const root = await writeLockRoot(rootPath);
  if (!existsSync(path.join(root, "documentation-robotics"))) return [];
  const manager = new StagingAreaManager(root);
  const missing: string[] = [];
  for (const name of wanted) if (!(await manager.load(name))) missing.push(name);
  return missing;
}

/**
 * The changeset a call names, or the active one's name when it names none (#2071): for a tool whose
 * work starts from a name before the model loads (changeset_commit_preview). With none named and none
 * active it is refused with the calls that fix it. Reads the changeset folder alone, like
 * assertChangesetsExist.
 */
export async function namedOrActiveChangeset(rootPath: string | undefined, named: string | undefined, tool: string): Promise<string> {
  if (named !== undefined) return named;
  const root = await writeLockRoot(rootPath);
  if (!existsSync(path.join(root, "documentation-robotics"))) {
    throw new CLIError(`${tool} found no documentation-robotics model at ${root}`, ErrorCategory.USER, [
      'Pass "rootPath": the project root that holds documentation-robotics/, or use "project_init" to create the model',
    ]);
  }
  const active = await new StagingAreaManager(root).getActiveId();
  if (!active) {
    throw new CLIError(`${tool} was given no changeset and none is active`, ErrorCategory.USER, [
      'Pass "changeset": the changeset\'s ID or name',
      'Use "changeset_list" to see the staged changesets, and "changeset_activate" to make one active',
    ]);
  }
  return active;
}

/** Loads a changeset by id or name, or the active one when none is named. */
export async function resolveChangeset(
  manager: StagingAreaManager,
  changesetId?: string,
  /** The tool parameter that names the changeset, for the hint when none is named or active. */
  parameter = "changeset"
): Promise<Changeset> {
  const id = changesetId ?? (await manager.getActiveId());
  if (!id) {
    throw new CLIError("No changeset named and none is active", ErrorCategory.USER, [
      `Pass "${parameter}", or use "changeset_create" / "changeset_activate" first`,
      'Use "changeset_list" to see existing changesets',
    ]);
  }
  const changeset = await manager.load(id);
  if (!changeset) throw await changesetNotFound(manager, id);
  return changeset;
}

/** Where a write goes: the project, and the changeset the call names (the active one, else the base model, when it names none). */
export interface WriteTarget {
  rootPath?: string;
  changeset?: string;
}

/** The `changeset` argument of the tools that stage changes to the model (#2249). */
export const writeChangesetSchema = changesetArgument(
  "Stage into this changeset (id or name) instead of the active one, which stays active. It must be staged already. " +
    "The call reads the model as that changeset leaves it."
);

/** Choices listed in a refusal: enough to pick from, the rest counted. */
const CHOICES_LISTED = 10;

/**
 * The staged changeset a write names (#2249): by exact id, else by exact name. A write goes nowhere
 * else, so what the shared lookup lets pass is refused here: a name several changesets have (with
 * their ids), and one that takes no writes (with what to do instead). It never creates one.
 */
export async function resolveWriteChangeset(manager: StagingAreaManager, named: string): Promise<Changeset> {
  const all = await manager.listMetadata();
  const byId = all.filter((c) => c.id === named);
  const matches = byId.length > 0 ? byId : all.filter((c) => c.name === named);
  if (matches.length > 1) {
    throw new CLIError(
      `More than one changeset is named '${named}': ${matches.map((c) => `${c.id} (${c.status})`).join(", ")}. Nothing was written.`,
      ErrorCategory.USER,
      ['Pass the id of the one you mean as "changeset"']
    );
  }
  const changeset = matches[0]?.id ? await manager.load(matches[0].id) : null;
  if (!changeset) {
    const notFound = await changesetNotFound(manager, `'${named}'`);
    const staged = all.filter((c) => c.status === "staged" && c.purpose !== "upgrade-record").map((c) => c.name);
    const choices = [...new Set([...findSimilar(named, staged, 3), ...staged])];
    const more = choices.length - CHOICES_LISTED;
    throw new CLIError(`${notFound.message}. Nothing was written.`, ErrorCategory.NOT_FOUND, [
      choices.length > 0
        ? `Staged changesets: ${choices.slice(0, CHOICES_LISTED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`
        : "No changeset is staged",
      'To write to a new one, make it first with "changeset_create" (activate: false leaves the active one active)',
      ...(notFound.suggestions ?? []),
    ]);
  }
  if (changeset.status !== "staged") {
    const state = { committed: "landed", recorded: "a record kept beside a landed plan", discarded: "discarded", staged: "staged" }[changeset.status];
    throw new CLIError(`Changeset '${changeset.name}' is ${state}, so it takes no more writes. Nothing was written.`, ErrorCategory.USER, [
      changeset.status === "committed" ? LANDED_PLAN_NEXT_STEP : 'Start a new plan with "changeset_create"',
      'Or pass another staged changeset as "changeset" ("changeset_list" shows them)',
    ]);
  }
  if (changeset.purpose === "upgrade-record") {
    const refusal = new UpgradeRecordActivationError(changeset.name);
    throw new CLIError(
      `Changeset '${changeset.name}' is an upgrade record: the list of relationships a spec migration dropped. It never lands, so nothing is staged into it.`,
      ErrorCategory.USER,
      refusal.suggestions
    );
  }
  return changeset;
}

/**
 * The model a write works on: the cached one, or, when the call names a changeset, the model as that
 * changeset leaves it (Model.asChangeset). A call that writes holds the project's write lock.
 */
export async function loadModelFor(target: WriteTarget): Promise<Model> {
  const model = await loadModel(target.rootPath);
  if (target.changeset === undefined) return model;
  const changeset = await resolveWriteChangeset(new StagingAreaManager(model.rootPath, model), target.changeset);
  addCallNote(namedChangesetNote(target.changeset));
  return model.asChangeset(changeset);
}

/** `answer`, naming the changeset the call named when it says none (nothing was staged, or a dry run). */
export function withNamedChangeset<T extends { changeset?: unknown }>(model: Model, answer: T): T {
  const named = model.getNamedChangeset();
  return named && answer.changeset === undefined ? { ...answer, changeset: named.name } : answer;
}

/** The tools whose writes a ready call can send to a changeset that isn't the active one. */
const STAGING_TOOLS = new Set(["model_add", "model_update", "model_delete", "relationship_add", "relationship_delete", "gap_accept", "gap_reopen"]);

/** Ready calls that write to `plan` whatever changeset is active when they are sent (#2249); as they are when the plan takes no more writes. */
export function callsInto<C extends { tool: string; arguments: Record<string, unknown> }>(plan: { id?: string; status: string }, calls: C[]): C[] {
  if (plan.status !== "staged") return calls;
  return calls.map((call) =>
    STAGING_TOOLS.has(call.tool) ? { ...call, arguments: { ...call.arguments, changeset: plan.id } } : call
  );
}

/** Where the ready calls of a plan that takes no more writes go: they name no changeset (callsInto). */
export function closedPlanNote(plan: { name: string }): string {
  return `"${plan.name}" takes no more writes: to take any of these, make a new plan with changeset_create and pass it as changeset on the call that writes.`;
}

/** What a call that named its changeset is told: the calls its answer suggests may not repeat the name. */
function namedChangesetNote(named: string): string {
  return (
    `This call named changeset '${named}': pass changeset: '${named}' on any write it suggests, or that goes to the active changeset. ` +
    "To read what it stages, use changeset_show or model_trace with it; model_show and model_search read the active one."
  );
}

/** The active changeset when it can still accept changes, else null. */
export async function activeStagedChangeset(manager: StagingAreaManager): Promise<Changeset | null> {
  const active = await manager.getActive();
  return active && active.status === "staged" ? active : null;
}

/** Builds the projected graph for a changeset (by id/name, or the active one). */
export async function loadChangesetGraph(
  model: Model,
  changesetId?: string
): Promise<{ manager: StagingAreaManager; changeset: Changeset; graph: ChangesetGraph }> {
  const manager = new StagingAreaManager(model.rootPath, model);
  const changeset = await resolveChangeset(manager, changesetId);
  const graph = await ChangesetGraph.build(model, changeset);
  return { manager, changeset, graph };
}

/** The `milestone` argument of the tools that scope a call to a milestone (#1389). */
export const milestoneField = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .describe(
    "Only what belongs to this milestone (an id such as product.milestone.<name>, or its name), or to any of several: " +
      "the elements scheduled for it (scheduled-for) and everything in the plan that realizes, serves or composes them, " +
      "followed transitively. Read from the plan's own links: what no link ties to the milestone is not in it " +
      "(model_search with milestone lists the set; check it against the code before relying on it)."
  );

/** The milestone names a call gives, as a list. */
export function milestoneArgs(milestone: string | string[] | undefined): string[] {
  if (milestone === undefined) return [];
  return (Array.isArray(milestone) ? milestone : [milestone]).filter((m) => m.trim().length > 0);
}
