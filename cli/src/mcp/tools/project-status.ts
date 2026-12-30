/**
 * project_status — where this repo stands with DR, and what to do next. The first call an agent
 * makes in a session.
 *
 * It reads local files and git only: no network, and it never starts the code analyzer. Each
 * section comes from its own collector (project-status-collectors.ts), so one that fails reports
 * an error in its section and the others still answer.
 */

import path from "node:path";
import { z } from "zod";
import { limitArgument, sectionsArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Model } from "../../core/model.js";
import { findProjectRoot } from "../../utils/project-paths.js";
import { fileExists } from "../../utils/file-io.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../../utils/errors.js";
import { currentMcpSession, currentProjectRoot, nearestCheckouts, whenProjectRootSettled, type ProjectRootSource } from "../project-root.js";
import { COMPACT_LINE, compactJson, detailField, jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import {
  collectChangesets,
  collectCheckout,
  collectCodeDrift,
  collectCodeIndex,
  collectIndexing,
  collectModel,
  collectServer,
  collectSpec,
  collectTier1,
  collectViewer,
  compareVersions,
  LIST_DEFAULTS,
  restartServer,
  runGit,
  shortenSections,
  staleServer,
  type StatusDetail,
  STATUS_LISTS,
  statusListItems,
  LANDING_WHEN_DRIFT_BLOCKS,
  type ChangesetDriftEntry,
  type ChangesetEntry,
  type CodeDriftSection,
  type ErrorSection,
  type GitRunner,
  type ListPage,
  type RootResolution,
  type StatusContext,
  type StatusList,
  type StatusSession,
} from "./project-status-collectors.js";
import { DEFAULT_CENTRAL_DEPS, type CentralDeps } from "./central-viewer.js";
import { staleSuggestions } from "./codebase-shared.js";
import { isLargeCommitDrift, MAX_DRIFT_COMMITS } from "../../core/drift-rule.js";
import { COMPACT_ANSWER_BYTES, nextPageHint, pageWithinBytes } from "../../core/paging.js";

/**
 * What the answer around a list page's entries weighs at most: the list name, the page, the more
 * line (the next call, with the caller's own arguments) and a note.
 */
const LIST_ENVELOPE_BYTES = 1536;

/** Two levels in: the entry sits in `items`, inside the answer. */
const ENTRY_INDENT = "    ";

/** An entry's weight on a page, as the answer prints it (compactJson, indented under `items`) and its comma. */
const entryBytes = (entry: unknown): number =>
  Buffer.byteLength(
    compactJson(entry, COMPACT_LINE - ENTRY_INDENT.length)
      .split("\n")
      .map((line) => ENTRY_INDENT + line)
      .join("\n"),
    "utf-8"
  ) + 2;

/**
 * The lists `list` takes: the status's shortened lists, and `checkouts`, the registered checkouts
 * under a root with no model, which the no-model answer only counts (#1980, #1996).
 */
export const PAGED_LISTS = [...STATUS_LISTS, "checkouts"] as const;
export type PagedList = (typeof PAGED_LISTS)[number];

/** What a session is for, as project_status's `task` takes it (#1301). */
export const STATUS_TASKS = ["plan", "review", "reconcile"] as const;
export type StatusTask = (typeof STATUS_TASKS)[number];

/** The status's sections, as `sections` names them: one per collector, in the order the answer lists them. */
export const STATUS_SECTIONS = ["checkout", "model", "spec", "server", "changesets", "codeIndex", "codeDrift", "indexing", "viewer", "tier1"] as const;
export type StatusSectionName = (typeof STATUS_SECTIONS)[number];

const inputSchema = {
  rootPath: rootPathSchema,
  task: z
    .enum(STATUS_TASKS)
    .optional()
    .describe(
      "What this session is for, so nextStep fits it. plan: planning or building a change; review: reviewing a " +
        "change (a PR's plan, a staged changeset); reconcile: catching the model up with the code. With plan or " +
        "review, small code drift is said in nextStep.info, not made the step; a missing or stale code index is " +
        "always the step, and large drift is the step too, flagged gating. Omitted, the step covers everything, " +
        "drift included."
    ),
  list: z
    .enum(PAGED_LISTS)
    .optional()
    .describe(
      "Return one of the lists the status shortens, in full and paged, instead of the status: stagedChangesets, " +
        "changedSourceFiles and uncommittedSourceFiles (each file with every element that references it), " +
        "unreferencedFiles, landedSince (latest first), changedSinceIndex, uncommittedEdits, otherCheckouts (the project's " +
        "other checkouts), siblingPlans (plans staged in them), siblingPlansNotRead (what could not be read in them), recordedNotInModel (elements landed plans' as-built records add that are not in the model, each with its file, plan and record), leftUndecided (symbols those records left undecided) or checkouts (the registered checkouts under a root with no model, nearest the session's working directory first). The status's more lines name the call."
    ),
  detail: detailField().describe(
    "compact (the default): every list is counted, not listed (each shortened section says how many under pages and names the list: call for them), " +
      "and the prose a count makes redundant is left out (codeDrift.rule, how the drift is counted, is in full and in sections: [\"codeDrift\"]); the sections' statuses, counts and nextStep are the same. full: each list shows its first entries " +
      `(${LIST_DEFAULTS.stagedChangesets} staged changesets, ${LIST_DEFAULTS.changedSourceFiles} changed source files, and so on). With sections, the default is full.`
  ),
  sections: sectionsArgument(
    STATUS_SECTIONS,
    "Return only these sections of the status (with project and nextStep, which are always there), each in full unless detail says compact; the answer's sectionsLeftOut names the others. " +
      "For one block, such as the code drift, without the rest."
  ),
  limit: limitArgument(
    "With list: how many entries to return. Without it a page holds as many entries as fit 15 KB, and more names the exact next call. " +
      "A page size, not a cut-off, with no upper bound: pass the list's total for all of it."
  ),
  offset: z.number().int().min(0).optional().describe("With list: how many entries to skip (default 0). The result's page.nextOffset is the next one."),
};

export type ProjectStatusArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/** The sections, one collector each. A new section is one more entry here, and one more name in STATUS_SECTIONS (a test keeps them equal). */
const COLLECTORS = {
  checkout: collectCheckout,
  model: collectModel,
  spec: collectSpec,
  server: collectServer,
  changesets: collectChangesets,
  codeIndex: collectCodeIndex,
  codeDrift: collectCodeDrift,
  indexing: collectIndexing,
  viewer: collectViewer,
  tier1: collectTier1,
} as const;

type Sections = {
  [K in keyof typeof COLLECTORS]: Awaited<ReturnType<(typeof COLLECTORS)[K]>> | ErrorSection;
};

export interface NextStep {
  summary: string;
  /** The tool to call, or null when the step is outside DR (update the CLI, fix a file). */
  tool: string | null;
  args?: Record<string, unknown>;
  /** A second call that follows the first. */
  then?: { tool: string; args?: Record<string, unknown> };
  /**
   * Something else that needs doing alongside this step, not after it: an index run in progress,
   * or an index that hasn't seen the latest code, while a changeset is active.
   */
  also?: { summary: string; tool: string; args?: Record<string, unknown> };
  /**
   * What the status found that this session's task leaves for later, said rather than made the
   * step: code drift and the index while planning or reviewing (task: plan or review).
   */
  info?: string;
  /**
   * Set when this step has to be done before the session's own work can be trusted: large code
   * drift while planning or reviewing (#1981). Absent otherwise.
   */
  gating?: true;
}

export interface ProjectStatus extends Sections {
  /** Where the call resolved to; `name` and `checkout` when a farm project owns it (the checkout section has the rest). */
  project: { root: string; resolvedBy: RootResolution; projectRoot: string | null; name?: string; checkout?: string };
  nextStep: NextStep;
  /** Set on the compact answer (the default): what it leaves out and the calls that return it. */
  more?: string;
  /** With `sections`: the sections the call did not name, which the answer therefore does not have. */
  sectionsLeftOut?: StatusSectionName[];
}

const RESOLVED_BY: Record<ProjectRootSource, RootResolution> = {
  env: "DR_MCP_ROOT_PATH",
  "client-roots": "mcp-roots",
  cwd: "cwd",
};

interface StatusOptions {
  git?: GitRunner;
  tier1?: StatusContext["tier1"];
  installedCli?: StatusContext["installedCli"];
  runningCodeBaseline?: StatusContext["runningCodeBaseline"];
  startedAt?: StatusContext["startedAt"];
  bridge?: StatusContext["bridge"];
  /** The installed analyzer's version (tests pass their own; default: the binary's `--version`). */
  analyzerVersion?: StatusContext["analyzerVersion"];
  /** How the farm and the server record are read (tests pass their own). */
  central?: Partial<CentralDeps>;
}

/** What every collector gets for this call: the project it resolved to and the shared model. */
async function statusContext(args: ProjectStatusArgs, options: StatusOptions): Promise<StatusContext> {
  let root: string;
  let resolvedBy: RootResolution;
  if (args.rootPath) {
    root = path.resolve(args.rootPath);
    resolvedBy = "rootPath";
  } else {
    await whenProjectRootSettled();
    const current = currentProjectRoot();
    root = current.root;
    resolvedBy = RESOLVED_BY[current.source];
  }

  const projectRoot = await findProjectRoot(root, { withinCheckout: true });
  const manifest = projectRoot ? path.join(projectRoot, "documentation-robotics", "model", "manifest.yaml") : null;
  const modelDir = manifest && (await fileExists(manifest)) ? path.dirname(manifest) : null;

  let modelPromise: Promise<Model> | undefined;
  const central: CentralDeps = { ...DEFAULT_CENTRAL_DEPS, ...options.central };
  // Read-only: a folder no project owns is reported, not registered (review_open registers it).
  const where = projectRoot ?? root;
  let sessionPromise: Promise<StatusSession | null> | undefined;
  const session = () =>
    (sessionPromise ??= (async () => {
      const registry = await central.openRegistry(where);
      return { registry, resolved: await registry.resolvePath(where) };
    })());
  return {
    root,
    resolvedBy,
    projectRoot,
    modelDir,
    // The shared cache rereads the model when its files changed (a CLI command, a pull, a hand edit).
    model: () => (modelPromise ??= loadModel(args.rootPath)),
    git: options.git ?? runGit,
    ...(options.tier1 ? { tier1: options.tier1 } : {}),
    ...(options.installedCli ? { installedCli: options.installedCli } : {}),
    ...(options.runningCodeBaseline ? { runningCodeBaseline: options.runningCodeBaseline } : {}),
    ...(options.startedAt !== undefined ? { startedAt: options.startedAt } : {}),
    ...(options.bridge !== undefined ? { bridge: options.bridge } : {}),
    ...(options.analyzerVersion ? { analyzerVersion: options.analyzerVersion } : {}),
    session,
    central,
  };
}

/**
 * Collects every section and picks the next step. `git` is injectable for tests.
 *
 * The collectors return every list whole. The next step is picked from those, and only then are
 * the lists cut to their default sizes for the answer (shortenSections), so no verdict or count
 * depends on what is shown.
 */
export async function projectStatus(args: ProjectStatusArgs, options: StatusOptions = {}): Promise<ProjectStatus> {
  const ctx = await statusContext(args, options);
  const { root, resolvedBy, projectRoot } = ctx;

  const entries = await Promise.all(
    Object.entries(COLLECTORS).map(async ([key, collect]) => {
      try {
        return [key, await collect(ctx)] as const;
      } catch (error) {
        return [key, { status: "error", error: getErrorMessage(error) } satisfies ErrorSection] as const;
      }
    })
  );
  const sections = Object.fromEntries(entries) as Sections;

  const at = sections.checkout?.status === "ok" ? { name: sections.checkout.project, checkout: sections.checkout.checkout } : {};
  // Naming sections asks for them whole; the lists are still counted, not listed, with detail: "compact".
  const detail: StatusDetail = args.detail ?? (args.sections ? "full" : "compact");
  const shown = pickStatusSections(shortenSections(sections, args.rootPath, detail), args.sections);
  return {
    project: { root, resolvedBy, projectRoot, ...at },
    ...shown.sections,
    nextStep: suggestNextStep(sections, { root, rootPath: args.rootPath, task: args.task }),
    ...(shown.leftOut.length > 0 ? { sectionsLeftOut: shown.leftOut } : {}),
    ...(detail === "compact" ? { more: COMPACT_MORE } : {}),
  } as ProjectStatus;
}

/** What the compact answer says it leaves out, and the calls that return it. */
export const COMPACT_MORE =
  'Compact answer: lists are counted under pages (each section\'s more names the call). detail: "full" shows each list\'s first entries; ' +
  'sections: ["codeDrift"] (or another section\'s name) returns just those, in full, with the rule that counts the drift.';

/** COMPACT_MORE as the CLI says it: the two arguments are options of `dr project status`. */
export const COMPACT_MORE_CLI =
  'Compact answer: lists are counted under pages (each section\'s more names the call). --detail full shows each list\'s first entries; ' +
  '--sections codeDrift (or another section\'s name, several with commas) returns just those, in full, with the rule that counts the drift.';

/**
 * The sections a call named, each as given, and the names of those it left out. With no `sections`
 * every section is kept.
 */
export function pickStatusSections<S extends Record<string, unknown>>(
  all: S,
  named: readonly StatusSectionName[] | undefined
): { sections: Partial<S>; leftOut: StatusSectionName[] } {
  if (!named || named.length === 0) return { sections: all, leftOut: [] };
  const wanted = new Set<string>(named);
  const kept = Object.fromEntries(Object.entries(all).filter(([key]) => wanted.has(key))) as Partial<S>;
  return { sections: kept, leftOut: STATUS_SECTIONS.filter((name) => !wanted.has(name) && name in all) };
}

/** One page of a list the status shortens, in the shape every paged dr tool answers with. */
export interface StatusListPage {
  list: PagedList;
  items: unknown[];
  /** Where the page sits in the list: total, returned, offset, and nextOffset while entries are left. */
  page: ListPage;
  /** The call that returns the next page; absent when nothing is left. */
  more?: string;
  /** Set when the list could not be read: why. */
  note?: string;
}

/** The collector whose section holds each list. */
const LIST_SECTION: Record<StatusList, "changesets" | "codeIndex" | "codeDrift" | "checkout"> = {
  stagedChangesets: "changesets",
  changedSourceFiles: "codeDrift",
  uncommittedSourceFiles: "codeDrift",
  unreferencedFiles: "codeDrift",
  landedSince: "codeDrift",
  changedSinceIndex: "codeIndex",
  uncommittedEdits: "codeIndex",
  otherCheckouts: "checkout",
  siblingPlans: "checkout",
  siblingPlansNotRead: "checkout",
  recordedNotInModel: "codeDrift",
  leftUndecided: "codeDrift",
};

/**
 * One of the status's lists in full, paged: what `list` returns. Only the collector that holds
 * the list runs. `limit` has no upper bound, so one call can return all of it.
 */
export async function projectStatusList(
  args: ProjectStatusArgs & { list: PagedList },
  options: StatusOptions = {}
): Promise<StatusListPage> {
  // The list is the call for the rest, so every staged changeset's drift is described in full here.
  const ctx: StatusContext = { ...(await statusContext(args, options)), describeDrift: "all" };
  if (args.list === "checkouts") return registeredCheckoutsPage(args as ProjectStatusArgs & { list: "checkouts" }, ctx);
  const key = LIST_SECTION[args.list];
  let section: Sections[typeof key];
  try {
    section = await COLLECTORS[key](ctx);
  } catch (error) {
    section = { status: "error", error: getErrorMessage(error) };
  }
  const read = statusListItems(args.list, { [key]: section });
  if ("unavailable" in read) {
    return { list: args.list, items: [], page: { total: 0, returned: 0, offset: 0 }, note: read.unavailable };
  }
  return pagedList(args, read.items);
}

/** What a page's entries may weigh: the compact budget, less the answer around them. */
const PAGE_ENTRIES_BYTES = COMPACT_ANSWER_BYTES - LIST_ENVELOPE_BYTES;

/**
 * A changed file's entry whose elements alone pass a page (a test file with hundreds of sketches):
 * its first elements that fit, with `elementCount` still the whole count, `elementsNotListed` and
 * the call that lists every element that references the file. An entry that fits, or any other
 * kind of entry, is returned as it is.
 */
export function fittedFileEntry(entry: unknown, budget: number = PAGE_ENTRIES_BYTES, rootPath?: string): unknown {
  const file = entry as { file?: unknown; elements?: unknown };
  if (typeof file?.file !== "string" || !Array.isArray(file.elements) || entryBytes(entry) <= budget) return entry;
  const elements = file.elements as unknown[];
  const more = `Elements not listed: model_search ${JSON.stringify({ ...(rootPath ? { rootPath } : {}), sourceFile: file.file })} lists every element that references the file.`;
  const bare = entryBytes({ ...file, elements: [], elementsNotListed: elements.length, more });
  let weight = bare;
  let kept = 0;
  for (const element of elements) {
    const next = Buffer.byteLength(JSON.stringify(element), "utf-8") + ENTRY_INDENT.length + 6;
    if (kept > 0 && weight + next > budget) break;
    weight += next;
    kept++;
  }
  return { ...file, elements: elements.slice(0, kept), elementsNotListed: elements.length - kept, more };
}

/**
 * One page of `all` for `list`, in the shape every list answers with: as many entries as fit the
 * compact budget (COMPACT_ANSWER_BYTES) unless the caller gave a `limit`, and a `more` line naming
 * the exact call for the next page, with the caller's own arguments.
 */
function pagedList(args: ProjectStatusArgs & { list: PagedList }, all: readonly unknown[]): StatusListPage {
  const fitted = all.map((entry) => fittedFileEntry(entry, PAGE_ENTRIES_BYTES, args.rootPath));
  const { items, page } = pageWithinBytes(fitted, { limit: args.limit, offset: args.offset }, PAGE_ENTRIES_BYTES, entryBytes);
  const more = nextPageHint("project_status", args.list, page, args);
  return { list: args.list, items, page, ...(more ? { more } : {}) };
}

/**
 * `list: "checkouts"`: every registered checkout with a model under the root, nearest the session's
 * working directory first (the ones a caller could pass as rootPath). The no-model answer names the
 * nearest few and counts the rest; this pages them.
 */
async function registeredCheckoutsPage(args: ProjectStatusArgs & { list: "checkouts" }, ctx: StatusContext): Promise<StatusListPage> {
  const session = currentMcpSession();
  const all = await session.checkoutsUnder(ctx.root);
  const ordered = nearestCheckouts(all, session.callerCwd ?? process.cwd(), all.length);
  const page = pagedList(args, ordered);
  return all.length === 0 ? { ...page, note: `No registered checkout with a model is under ${ctx.root}.` } : page;
}

/**
 * When code drift is large enough that a plan or a review built on the model would rest on a model
 * that no longer describes the code (#1981): the step is then to reconcile, not a note, for a review.
 * Either bound is enough; the commit bound is the CI check's (core/drift-rule.ts). A plan is never
 * gated on it (#2025): its drift stays information (nextStep.info), as does a review's below the bounds.
 */
export const LARGE_DRIFT = { referencedFilesChanged: 10, commits: MAX_DRIFT_COMMITS + 1 } as const;

/**
 * The one thing to do next, in order: create a model, restart a dr server older than the installed
 * CLI when the spec versions disagree, upgrade the model, continue the active changeset, index the
 * code when drift needs a fresh index, catch the model up with the code, index the code. With task
 * plan or review, drift and the index are said in `info` and the step is the task's (#1301); the
 * old tracked active-changeset marker is said whatever the step (#1273).
 */
export function suggestNextStep(s: Sections, ctx: { root: string; rootPath?: string; task?: StatusTask }): NextStep {
  const picked = whileIndexing(pickNextStep(s, ctx.root, ctx.task), s);
  // A step that is already the index or the drift's reconcile says it itself (#1981); the rest is information.
  const saysItself = picked.gating || picked.tool === "codebase_index";
  const info =
    (ctx.task === "plan" || ctx.task === "review") && !saysItself
      ? driftAsInformation(s)
      : undefined;
  const informed = info ? { ...picked, info } : picked;
  const step = withUnparsedNote(
    withUnreadableNote(withLandingNotes(withUntrackedNote(withLegacyMarkerNote(withServerNote(withIndexNote(informed, s), s), s), s), s), s),
    s
  );
  if (!ctx.rootPath) return step;
  // A call that named its project passes it on, so the next call serves the same one.
  const withRoot = (args?: Record<string, unknown>) => ({ ...args, rootPath: ctx.rootPath });
  return {
    ...step,
    ...(step.tool ? { args: withRoot(step.args) } : {}),
    ...(step.then ? { then: { ...step.then, args: withRoot(step.then.args) } } : {}),
    ...(step.also ? { also: { ...step.also, args: withRoot(step.also.args) } } : {}),
  };
}

/** The call that waits for an index run already going. */
const WAIT_ARGS = { status: true, wait: 30 };

/**
 * A step that isn't about the index still says when the index needs attention, so the agent
 * doesn't take an index run in progress, or one that hasn't seen the latest code, as settled.
 * The step itself stands: an active changeset is still the thing to pick up. The index call goes
 * in `also` unless the step already uses it, and in the summary either way.
 */
function withIndexNote(step: NextStep, s: Sections): NextStep {
  if (step.tool === "codebase_index") return step;
  let also: NextStep["also"];
  if (s.indexing?.status === "running") {
    also = {
      summary: `The code is being indexed (started ${s.indexing.startedAt}); until it is done, codebase tools read the old index. Call codebase_index with status: true and wait: 30 to wait for it.`,
      tool: "codebase_index",
      args: WAIT_ARGS,
    };
  } else if (s.changesets?.status === "ok" && s.changesets.active) {
    // Without an active changeset, pickNextStep already sends a missing or stale index to
    // codebase_index (#1981); an active changeset stays the step and the index is said beside it.
    if (
      s.codeIndex?.status === "fresh-with-uncommitted-edits" ||
      s.codeIndex?.status === "stale" ||
      s.codeIndex?.status === "absent"
    ) {
      const why =
        s.codeIndex.status === "absent"
          ? "The code has no index."
          : s.codeIndex.status === "stale"
            ? `The code index is stale${s.codeIndex.reason ? `: ${s.codeIndex.reason}` : ""}.`
            : `The code index predates uncommitted edits${s.codeIndex.reason ? `: ${s.codeIndex.reason}` : ""}.`;
      also = {
        summary: `${why} Refresh it with codebase_index before extracting or verifying against the code.`,
        tool: "codebase_index",
        args: INDEX_ARGS,
      };
    }
  }
  if (!also) return step;
  // A step that already has its own `also` (the as-built step's changeset_activate) keeps it; the
  // index still gets said, in the summary.
  if (step.also) return { ...step, summary: `${step.summary} Also: ${also.summary}` };
  return { ...step, summary: `${step.summary} Also: ${also.summary}`, also };
}

/**
 * A dr server whose CLI changed on disk after it started answers with the old code, whatever the
 * step: say so, unless the step is already the restart.
 */
function withServerNote(step: NextStep, s: Sections): NextStep {
  const withBridge = withBridgeNote(step, s);
  if (s.server?.status === "behind-checkout") return { ...withBridge, summary: `${withBridge.summary} Also: ${s.server.note}` };
  const stale = staleServer(s.server);
  if (!stale || step.summary.toLowerCase().includes(restart(stale).toLowerCase())) return withBridge;
  return { ...withBridge, summary: `${withBridge.summary} Also: ${stale.note}` };
}

/** This session's dr mcp bridge runs older code than the process or the installed dr: say so once (#2227). */
function withBridgeNote(step: NextStep, s: Sections): NextStep {
  const bridge = s.server && "bridge" in s.server ? s.server.bridge : undefined;
  if (bridge?.status !== "behind") return step;
  return { ...step, summary: `${step.summary} Also: ${bridge.note}` };
}

/**
 * The old tracked active-changeset marker (#1273), whatever the step: said while git still tracks
 * it or it still decides the active changeset here. An untracked leftover is only in the section.
 */
function withLegacyMarkerNote(step: NextStep, s: Sections): NextStep {
  const legacy = s.changesets?.status === "ok" ? s.changesets.legacyMarker : undefined;
  if (!legacy || (!legacy.tracked && !legacy.inUse)) return step;
  return { ...step, summary: `${step.summary} Also: ${legacy.note}` };
}

/**
 * What a landing left behind, after the step (#2349, #2634): the base branch changed what the plan
 * about to land changes, or a merge brought model changes in after one landed. Nothing when neither.
 */
function withLandingNotes(step: NextStep, s: Sections): NextStep {
  if (s.changesets?.status !== "ok") return step;
  const notes = [s.changesets.baseConflicts, s.changesets.landedOnBranch?.mergedAfter?.note].filter(Boolean);
  return notes.length > 0 ? { ...step, summary: `${step.summary} Also: ${notes.join(" Also: ")}` } : step;
}

/** Landed changesets whose folder git doesn't track (#1367), whatever the step: they belong in the PR. */
function withUntrackedNote(step: NextStep, s: Sections): NextStep {
  const untracked = s.changesets?.status === "ok" ? s.changesets.untracked : undefined;
  if (!untracked) return step;
  return { ...step, summary: `${step.summary} Also: ${untracked.note}` };
}

/** Changeset folders DR could not read (a landed-part record with conflict markers, say), whatever the step: each says which file to fix. */
function withUnreadableNote(step: NextStep, s: Sections): NextStep {
  const unreadable = s.changesets?.status === "ok" ? s.changesets.unreadable : undefined;
  if (!unreadable?.length) return step;
  const first = unreadable[0];
  const more = unreadable.length > 1 ? ` (and ${unreadable.length - 1} more in changesets.unreadable)` : "";
  return { ...step, summary: `${step.summary} Also: changeset '${first.id}' could not be read and is not in the lists${more}: ${first.error.split("\n")[0]}` };
}

/** Layer files that didn't parse (#2240), whatever the step: their elements are missing from every answer until each is fixed. */
function withUnparsedNote(step: NextStep, s: Sections): NextStep {
  const unparsed = s.model.status === "present" ? s.model.unparsedFiles : undefined;
  if (!unparsed?.length) return step;
  const first = unparsed[0];
  const more = unparsed.length > 1 ? ` (and ${unparsed.length - 1} more in model.unparsedFiles)` : "";
  return {
    ...step,
    summary: `${step.summary} Also: ${first.file} doesn't parse${more}, so its elements are missing from the model: ${first.error}. Fix the file so it parses, then call project_status again.`,
  };
}

/** The restart advice for the process answering (central, or in-process). */
const restart = (stale?: { changedAt?: string } | null): string => restartServer(stale?.changedAt ? { reason: "rewritten" } : null);

/** A step that would start an index run waits for the one already running instead. */
function whileIndexing(step: NextStep, s: Sections): NextStep {
  if (step.tool !== "codebase_index" || s.indexing?.status !== "running") return step;
  return {
    summary: `The code is being indexed (started ${s.indexing.startedAt}). Call codebase_index with status: true and wait: 30 until it is done.`,
    tool: "codebase_index",
    args: { status: true, wait: 30 },
    ...(step.then ? { then: step.then } : {}),
  };
}

/** Starting an index run: block up to 30 s for it rather than poll. */
const INDEX_ARGS = { wait: 30 };

function pickNextStep(s: Sections, root: string, task?: StatusTask): NextStep {
  const ctx = { root };
  const { model, spec, changesets, codeDrift, codeIndex } = s;

  if (model.status === "absent") {
    // Checkouts with a model are registered under this root: the answer is to name one with
    // rootPath, never project_init, which would put a second model in a workspace folder (#1925).
    // model.fix names the nearest few, once: this step points at it, so a workspace root with
    // hundreds of checkouts is not told twice (#1980, #1996).
    const registered = model.registeredCheckouts ?? 0;
    if (registered > 0) {
      return {
        summary:
          `Pass rootPath with the checkout you are working in: model.fix names the nearest of the ${registered} registered under ${ctx.root}, ` +
          `and project_status with list: "checkouts" pages all of them.`,
        tool: null,
      };
    }
    return {
      summary: `${model.fix} Only if ${ctx.root} itself should hold a model, create one with project_init.`,
      tool: "project_init",
    };
  }
  if (model.status === "error") {
    return { summary: `The model could not be read: ${model.error}`, tool: null };
  }
  // A merge that left conflict markers in model files comes first: until it is finished the model
  // reads without those files' elements, so nothing else the status says can be trusted (#2240).
  if (model.status === "present" && model.mergeConflicts) {
    const { driver, attribute } = model.mergeConflicts;
    const register = driver === "missing" || driver === "stale" || (driver !== "no-repo" && !attribute);
    return {
      summary: model.mergeConflicts.steps,
      ...(register ? { tool: "project_upgrade", args: { apply: true } } : { tool: null }),
    };
  }

  // A server process older than the installed CLI, when the spec versions disagree: the fix is a
  // restart, and it comes before any upgrade (which should be the installed CLI's, not this one's).
  const stale = staleServer(s.server);
  if (stale && spec.status === "ahead" && stale.installed.spec && compareVersions(stale.installed.spec, spec.model ?? "") >= 0) {
    return {
      summary:
        `The model is on spec ${spec.model}, newer than spec ${spec.bundledSpec}, the one this dr server bundles (CLI ${stale.version}). The dr CLI ` +
        `installed now is already ${stale.installed.version} (spec ${stale.installed.spec}): this server process started before the ` +
        `upgrade. ${restart(stale)} before changing the model; the CLI needs no update.`,
      tool: null,
    };
  }
  if (stale && spec.status === "behind") {
    return {
      summary:
        `This dr server process is CLI ${stale.version} (bundled spec ${spec.bundledSpec}), and ${stale.installed.version}` +
        `${stale.installed.spec ? ` (spec ${stale.installed.spec})` : ""} is installed now. ${restart(stale)}, then call project_status ` +
        `again: the model is on spec ${spec.model}, and its upgrade should come from the installed CLI, not this one.`,
      tool: null,
    };
  }
  if (spec.status === "behind") {
    const how = !spec.migration?.available
      ? "The CLI has no migration path between them; project_upgrade reports the options."
      : spec.migration.kind === "manifest-only"
        ? "The migration only stamps the new version: nothing in the model changes but spec_version in " +
          "manifest.yaml (migration.kind: manifest-only). Preview it with project_upgrade, tell the user that, and " +
          "apply it when they approve."
        : "Preview and apply the migration with project_upgrade.";
    return {
      summary: `The model is on spec ${spec.model}; this CLI bundles spec ${spec.bundledSpec}. ${how}`,
      tool: "project_upgrade",
    };
  }
  if (spec.status === "ahead") {
    return {
      summary:
        `The model is on spec ${spec.model}, newer than the spec ${spec.bundledSpec} this CLI bundles. Update the dr CLI, then ` +
        `${restart().charAt(0).toLowerCase()}${restart().slice(1)}, before changing the model.`,
      tool: null,
    };
  }

  if (model.loadError) {
    return {
      summary: `The model could not be loaded: ${model.loadError}. Fix the files under documentation-robotics/model/.`,
      tool: null,
    };
  }

  if (changesets.status === "ok" && changesets.active?.asBuilt) {
    return asBuiltStep(changesets.active, changesets.staged);
  }

  if (changesets.status === "ok" && changesets.active?.purpose === "upgrade-record") {
    return {
      summary:
        `Changeset "${changesets.active.name}" is active, but it is an upgrade record: the relationships a spec migration ` +
        "dropped. It never lands. Deactivate it with changeset_deactivate so writes don't stage into it, and read it with changeset_show.",
      tool: "changeset_deactivate",
    };
  }

  if (changesets.status === "ok" && changesets.active) {
    const { name, changes, drift } = changesets.active;
    const intro = `Changeset "${name}" is active with ${changes.total} staged change${changes.total === 1 ? "" : "s"}.`;
    if (drift?.state === "drifted") {
      return {
        summary:
          `${intro} ${changesetDriftSentence(drift)} Read what moved with changeset_brief (sections: ["drift"]) and check ` +
          "the plan still fits the base before building from it or landing it.",
        tool: "changeset_brief",
        args: { sections: ["drift"] },
      };
    }
    // Built already: extraction leaves the plan active, so the as-built record of it is what says so (#2472).
    const activeId = changesets.active.id;
    const built = changesets.staged.find((entry) => entry.asBuilt && entry.changes.total > 0 && planOf(entry) === activeId);
    if (built) {
      return {
        summary:
          `${intro} "${built.name}" is staged as the as-built side of it: read the diff against that one, then compare them with changeset_verify. ` +
          "If the code moved since it was read, run codebase_extract with the same since first: its decisions stand.",
        tool: "changeset_verify",
        args: { changeset: activeId, against: { changeset: built.id } },
        also: { summary: "Read the plan's brief with changeset_brief to pick it up.", tool: "changeset_brief", args: {} },
      };
    }
    return {
      summary: `${intro}${drift ? ` ${changesetDriftSentence(drift)}` : ""} Read its brief with changeset_brief to pick up the plan.`,
      tool: "changeset_brief",
    };
  }

  const upkeepFirst = task !== "plan" && task !== "review";
  // Said with an upkeep step when the session didn't say what it is for.
  const taskHint = task ? "" : ` ${TASK_HINT}`;

  // A missing or stale index is the step for every task (#1981): extraction and verification read it,
  // so a session that goes on without it works from a model it can't check. With drift and a task that
  // puts drift first, the drift block below says the index and the drift together.
  const driftFirst =
    upkeepFirst &&
    (codeDrift.status === "drift" ||
      (codeDrift.status === "unknown" && codeDrift.incompleteHistory));
  if (!driftFirst) {
    const refresh = missingIndexStep(s, task);
    if (refresh) return refresh;
  }

  // Large drift on a fresh index gates a plan or a review (#1981); small drift is said in nextStep.info.
  // Not for a plan (#2025): reconciling is a session of its own and a change is planned on top of the drift, which nextStep.info says.
  if (task === "review" && codeDrift.status === "drift" && isLargeDrift(codeDrift)) {
    return largeDriftStep(
      codeDrift,
      task,
      task === "review" ? reviewStep(changesets) : undefined
    );
  }
  if (task === "review") return reviewStep(changesets);

  if (upkeepFirst && codeDrift.status === "drift") {
    const { from, partial, drift, clear } = reconcileCall(codeDrift);
    // codebase_verify refuses without a fresh index, so build or refresh it first.
    if (codeIndex.status !== "fresh") {
      const older = olderAnalyzerStep(codeIndex);
      if (older) {
        return {
          summary: `${drift} ${older.summary} Then check the model against the code with codebase_verify and ${clear}${taskHint}`,
          tool: null,
          also: older.also,
        };
      }
      const index =
        codeIndex.status === "stale"
          ? "The code index is stale"
          : codeIndex.status === "fresh-with-uncommitted-edits"
            ? "Source files were edited after the code index was taken"
            : "The code has no usable index";
      return {
        summary:
          `${drift} ${index}: rebuild it with codebase_index, then check the model against the code with codebase_verify ` +
          `and ${clear}${taskHint}`,
        tool: "codebase_index",
        args: INDEX_ARGS,
        then: { tool: "codebase_verify" },
      };
    }
    return {
      summary: `${drift} To clear it, check the model against the code with codebase_verify, then ${clear}${taskHint}`,
      tool: "codebase_verify",
      then: {
        tool: "codebase_extract",
        ...(partial ? {} : { args: { since: from, purpose: "reconcile" } }),
      },
    };
  }

  // The baseline is out of reach and nothing is seen to have changed: that is not "in step".
  if (upkeepFirst && codeDrift.status === "unknown" && codeDrift.incompleteHistory) {
    const fetch = codeDrift.shallow
      ? "Fetch the full history (git fetch --unshallow) and call project_status again"
      : "Fetch the branch that holds that commit and call project_status again";
    return {
      summary:
        `Code drift can't be measured here: ${codeDrift.reason}. Don't take the model as current with the code. ${fetch}; ` +
        "if the commit is gone for good, run codebase_extract with no since and no plan active, and land the changeset it makes " +
        `when the user asks, which records a new baseline.${taskHint}`,
      tool: null,
    };
  }

  if (upkeepFirst && codeIndex.status === "fresh-with-uncommitted-edits") {
    return {
      summary: `The code index predates uncommitted edits: ${codeIndex.reason}. Refresh it with codebase_index.`,
      tool: "codebase_index",
      args: INDEX_ARGS,
    };
  }

  // An upgrade record is read and restored from, never continued
  const records = changesets.status === "ok" ? changesets.staged.filter((entry) => entry.purpose === "upgrade-record") : [];
  const continuable = changesets.status === "ok" ? changesets.staged.filter((entry) => entry.purpose !== "upgrade-record") : [];
  const recordNote =
    records.length > 0
      ? ` ${records.map((entry) => `"${entry.name}"`).join(", ")} ${records.length === 1 ? "records" : "record"} the relationships a spec migration dropped: ` +
        "read it with changeset_show, re-add what still applies in a changeset of the user's own, and discard it only when the user asks."
      : "";
  if (continuable.length > 0) {
    const names = nameSome(continuable.map((changeset) => changeset.name));
    const drifted = continuable.filter((changeset) => changeset.drift?.state === "drifted");
    const driftNote =
      drifted.length > 0
        ? ` The base model changed under ${nameSome(drifted.map((changeset) => changeset.name))}: ` +
          `${landingSentence(drifted[0].drift!)} changeset_brief with changeset: "${drifted[0].name}" and sections: ["drift"] names what moved.`
        : "";
    return {
      summary: `No changeset is active; ${continuable.length} staged: ${names}. Activate one with changeset_activate to continue it, or plan a new change with changeset_create.${driftNote}${recordNote}`,
      tool: "changeset_activate",
    };
  }

  const unseen = codeDrift.status === "in-step" ? unreferencedSentence(codeDrift) + notInModelSentence(codeDrift) + leftUndecidedSentence(codeDrift) : "";
  const inStep =
    codeDrift.status === "in-step" && codeDrift.basis === "last-reconciling-commit"
      ? `The model is in step with the code: no source file it references changed ${sinceLanding(codeDrift)}.${unseen}`
      : codeDrift.status === "in-step"
        ? `The model is current and in step with the code, counted from its last commit: no as-built landing is recorded yet.${unseen}`
        : codeDrift.status === "drift"
          ? "The code has changed since the model was last reconciled with it (nextStep.info says what)."
          : codeDrift.status === "unlinked"
            ? "No element has a source reference, so changed code can't be tied to the model."
            : codeDrift.status === "unknown" || codeDrift.status === "no-git" || codeDrift.status === "error"
              ? `Whether the model is in step with the code could not be checked${"reason" in codeDrift && codeDrift.reason ? `: ${codeDrift.reason}` : "error" in codeDrift ? `: ${codeDrift.error}` : ""}.`
              : "The model is current.";
  // New source files no element references are code no extraction has read: offer the catch-up.
  const catchUp =
    codeDrift.status === "in-step" && (codeDrift.unreferenced?.newSourceFiles ?? 0) > 0
      ? {
          also: {
            summary: "Read the new source files with codebase_extract before planning on top of a model that has not seen them.",
            tool: "codebase_extract",
            args: { since: (codeDrift.countedFrom ?? codeDrift.modelCommit).sha, purpose: "reconcile" },
          },
        }
      : {};
  return {
    summary: `${inStep} To plan a change, start with changeset_create.${recordNote}`,
    tool: "changeset_create",
    ...catchUp,
  };
}

type CodeDrift = Extract<CodeDriftSection, { status: "drift" | "in-step" | "unlinked" }>;

/** How many names a sentence spells out; the count it gives is always the whole one. */
const NAMES_IN_A_SENTENCE = 5;

/** `"a", "b"`, or the first few and how many more there are (the section lists them). */
function nameSome(names: string[]): string {
  const shown = names.slice(0, NAMES_IN_A_SENTENCE).map((name) => `"${name}"`).join(", ");
  return names.length > NAMES_IN_A_SENTENCE ? `${shown} and ${names.length - NAMES_IN_A_SENTENCE} more` : shown;
}

/** "3 elements changed, 1 relationship added": what moved in the base, or "" when nothing is counted. */
function baseChangeCounts(counts: NonNullable<ChangesetDriftEntry["baseChanges"]>): string {
  const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  return (
    [
      [counts.elementsChanged ?? 0, "element", "changed"],
      [counts.elementsAdded ?? 0, "element", "added"],
      [counts.elementsRemoved ?? 0, "element", "removed"],
      [counts.relationshipsAdded ?? 0, "relationship", "added"],
      [counts.relationshipsRemoved ?? 0, "relationship", "removed"],
    ] as Array<[number, string, string]>
  )
    .filter(([n]) => n > 0)
    .map(([n, noun, verb]) => `${plural(n, noun)} ${verb}`)
    .join(", ");
}

/** What a landing does about a changeset's base drift. */
function landingSentence(drift: ChangesetDriftEntry): string {
  if (drift.landing === "unknown") return "Whether it can land can't be told until its drift can be checked.";
  if (drift.landing === LANDING_WHEN_DRIFT_BLOCKS) {
    return (
      "Landing it is refused, and writes nothing: the plan and the base both changed the same field of an element " +
      "(changeset_brief with sections: [\"drift\"] names the fields). changeset_commit with onConflict: \"keep-base\" keeps " +
      "the base's and lands the rest; or send each again with model_update."
    );
  }
  return drift.landing === "allowed-with-warning"
    ? "Landing it is allowed, with a warning: the person confirming is shown what overlaps, and an update to an element the base edited lands only the fields the plan changed (an unattended `dr changeset commit` needs --force for the other overlaps)."
    : "Landing it is not blocked.";
}

/** A changeset's base drift in a sentence or two: what moved, what overlaps, what a landing does. */
function changesetDriftSentence(drift: ChangesetDriftEntry): string {
  if (drift.state === "unknown") {
    // With no base snapshot the reason itself says a commit is not blocked.
    return `Its base drift could not be checked: ${drift.reason ?? "no reason given"}${drift.landing === "unknown" ? ` ${landingSentence(drift)}` : ""}`;
  }
  const moved = drift.baseChanges ? baseChangeCounts(drift.baseChanges) : "";
  if (drift.state === "content-free") {
    return `The base model changed since it was created${moved ? ` (${moved})` : ""}, but nothing it stages against. ${landingSentence(drift)}`;
  }
  const overlaps = drift.overlapping ? drift.overlapping.elements + drift.overlapping.relationships : 0;
  const what = moved
    ? `${moved} in the base`
    : drift.baseIndex
      ? `it has no readable base index (${drift.baseIndex}), so what changed can't be named`
      : "what it stages against changed";
  const overlap =
    overlaps > 0
      ? `; ${overlaps} of its staged changes overlap${drift.overlapping!.first.length > 0 ? ` (${drift.overlapping!.first.join("; ")}${overlaps > drift.overlapping!.first.length ? "; ..." : ""})` : ""}`
      : "";
  return `The base model changed under it since it was created: ${what}${overlap}. ${landingSentence(drift)}`;
}

/** "since the as-built landing "x" (abc1234)", or since the code it read when that is where the count starts. */
function sinceLanding(codeDrift: CodeDrift): string {
  const landing = `the as-built landing "${codeDrift.reconciledBy?.changeset ?? "?"}"`;
  const from = codeDrift.countedFrom;
  return from && from.sha !== codeDrift.modelCommit.sha
    ? `since the code ${landing} read (${from.sha.slice(0, 7)})`
    : `since ${landing} (${codeDrift.modelCommit.sha.slice(0, 7)})`;
}

/** The changed files no element references, as a clause; "" when there are none worth saying. */
function unreferencedSentence(codeDrift: CodeDrift): string {
  const rest = codeDrift.unreferenced;
  if (!rest || rest.sourceFiles === 0) return "";
  const from = (codeDrift.countedFrom ?? codeDrift.modelCommit).sha.slice(0, 7);
  return (
    ` ${rest.sourceFiles} other changed source file${rest.sourceFiles === 1 ? "" : "s"} ${rest.sourceFiles === 1 ? "is" : "are"} referenced by no element` +
    `${rest.newSourceFiles > 0 ? ` (${rest.newSourceFiles} new)` : ""}, so this check can't judge ${rest.sourceFiles === 1 ? "it" : "them"}: ` +
    `codebase_extract with since: "${from}" and purpose: "reconcile" returns ${rest.sourceFiles === 1 ? "it" : "them"} as cards to read and decide.`
  );
}

/** The elements landed plans' records add that never reached the model (#2623), as a clause; "" when there are none. */
function notInModelSentence(codeDrift: CodeDrift): string {
  const n = codeDrift.recordedNotInModel?.elements ?? 0;
  if (n === 0) return "";
  return (
    ` ${n} element${n === 1 ? "" : "s"} that landed plans' as-built records add ${n === 1 ? "is" : "are"} not in the model (the recordedNotInModel list names ${n === 1 ? "it" : "them"}): ` +
    `read each in the code, and land the ones that are elements in a new plan. ${NOT_AN_ELEMENT}`
  );
}

/** How a symbol that is not an element is settled after the landing (#2695); scripts/dr-model-check.mjs says the same. */
const NOT_AN_ELEMENT =
  'For one that is not, call codebase_extract with only reject: [{card: "<file>#<symbol>", keep: true, reason}] and commit extraction-rules.yaml.';

/** The symbols landed plans' records left undecided (#2695), as a clause; "" when there are none. */
function leftUndecidedSentence(codeDrift: CodeDrift): string {
  const left = codeDrift.leftUndecided;
  if (!left) return "";
  return (
    ` ${left.files} file${left.files === 1 ? "" : "s"} count${left.files === 1 ? "s" : ""} as drift because landed plans' as-built records left ${left.symbols} symbol${left.symbols === 1 ? "" : "s"} undecided ` +
    `(the leftUndecided list names ${left.symbols === 1 ? "it" : "them"}): read each in the code, and land the ones that are elements in a new plan.` +
    // Said once when both lists have entries.
    `${codeDrift.recordedNotInModel ? "" : ` ${NOT_AN_ELEMENT}`}`
  );
}

/** Code drift in a sentence or two: how many referenced files changed, counted from where, and what did not clear it. */
function codeDriftSentence(codeDrift: CodeDrift): string {
  const committed = codeDrift.referencedFilesChanged ?? codeDrift.changedSourceFiles.length;
  const edited = codeDrift.referencedFilesUncommitted ?? codeDrift.uncommittedSourceFiles.length;
  const reconciled = codeDrift.basis === "last-reconciling-commit";
  const from = (codeDrift.countedFrom ?? codeDrift.modelCommit).sha.slice(0, 7);
  const since = reconciled ? sinceLanding(codeDrift) : `since the model was last updated, not counting spec migrations (${from})`;
  const files = (n: number) => `${n} source file${n === 1 ? "" : "s"} the model references`;
  const have = (n: number) => (n === 1 ? "has" : "have");
  // Committed changes are counted from the baseline; uncommitted edits sit on top of HEAD.
  const changed =
    committed > 0
      ? `${files(committed)} changed ${since}` +
        // Files a plan's landing reconciled but for a recorded element (#2623) count, their commits don't.
        `${codeDrift.commitsSince > 0 ? `, ${codeDrift.commitsSince} code commit${codeDrift.commitsSince === 1 ? "" : "s"} ago` : ""}` +
        `${edited > 0 ? `, and ${edited} more ${have(edited)} uncommitted edits` : ""}`
      : `${files(edited)} ${have(edited)} uncommitted edits; none changed in a commit ${since}`;
  const gone = codeDrift.referencedFilesDeleted ?? 0;
  const deleted =
    gone > 0
      ? ` ${gone} of the referenced files ${gone === 1 ? "was" : "were"} deleted (marked deleted in the lists) while elements still name ${gone === 1 ? "it" : "them"} in their source references: ` +
        "leads to check, whether each element's code moved, is gone or its reference is stale."
      : "";
  const rest = codeDrift.unreferenced;
  const unseen =
    rest && rest.files > 0
      ? ` ${rest.files} more changed file${rest.files === 1 ? " is" : "s are"} referenced by no element` +
        `${rest.sourceFiles > 0 ? ` (${rest.sourceFiles} source, ${rest.newSourceFiles} new)` : ""}, so ${rest.files === 1 ? "it" : "they"} can't show here.`
      : "";
  const generated = rest?.generated
    ? ` ${rest.generated.files} more changed file${rest.generated.files === 1 ? "" : "s"} written by tools (snapshots, changelog fragments, lockfiles) ${rest.generated.files === 1 ? "is" : "are"} counted apart (unreferenced.generated; the unreferencedFiles list pages them last).`
    : "";
  const split = notInModelSentence(codeDrift) + leftUndecidedSentence(codeDrift) + branchSentence(codeDrift);
  if (!reconciled) return `${changed}; no as-built landing is recorded yet.${deleted}${unseen}${generated}${split}`;

  // Said only when something landed since; `rule` says it for every reader.
  const landed = codeDrift.landedSince;
  const landedNote = landed
    ? ` Landed plans don't reconcile it, verified or not: ${landed.count} landed since ` +
      `(${nameSome(landed.changesets)}${landed.count > landed.changesets.length && landed.changesets.length <= NAMES_IN_A_SENTENCE ? ` and ${landed.count - landed.changesets.length} more` : ""}) and the baseline did not move.`
    : "";
  return `${changed}.${deleted}${unseen}${generated}${landedNote}${split}`;
}

/**
 * On a branch (#2379): which part of the drift is the branch's own, which its PR's verify covers, and
 * which came before its base, which only one reconcile on the base branch clears, with its size. A
 * change the model doesn't have to follow has no plan to land, so it says how those files clear (#2828).
 */
function branchSentence(codeDrift: CodeDrift): string {
  const branch = codeDrift.branch;
  if (!branch) return "";
  const at = branch.mergeBase.slice(0, 7);
  // The purpose is said: a since run alone reconciles only from the very commit the base's model was last reconciled with,
  // which a model without one has not, and which the base may have moved past.
  const read = `with since "${(codeDrift.countedFrom ?? codeDrift.modelCommit).sha.slice(0, 7)}" and purpose: "reconcile"`;
  const own = branch.sinceBase;
  const files = (n: number) => `${n} referenced file${n === 1 ? "" : "s"}`;
  const commits = (n: number) => `${n} code commit${n === 1 ? "" : "s"}`;
  const ownPart =
    own.referencedFilesChanged + own.referencedFilesUncommitted > 0
      ? `This branch's own part (since it left ${branch.base} at ${at}) is ${files(own.referencedFilesChanged)} in ${commits(own.commits)}` +
        `${own.referencedFilesUncommitted > 0 ? `, plus ${own.referencedFilesUncommitted} with uncommitted edits` : ""}: ` +
        `its PR clears that (codebase_extract since "${at}", read the cards, changeset_verify, land the plan). ` +
        "With no plan, when that extract gives 0 cards and the diff changes no element, no model change may be needed and there " +
        `is nothing to land: the files then stay counted as drift until a reconcile on ${branch.base} ` +
        `(codebase_extract there ${read}, an intent and no plan active; an empty one lands too).`
      : `None of it is this branch's own (it left ${branch.base} at ${at}).`;
  const before = branch.beforeBase;
  const beforePart =
    before.referencedFilesChanged > 0
      ? ` The other ${files(before.referencedFilesChanged)} (${commits(before.commits)}) changed before the branch left ${branch.base}: ` +
        `no PR's verify clears them, only one reconcile on ${branch.base} (codebase_extract ${read}, an intent and no plan active, ` +
        "landed as the as-built changeset it makes, empty or not), a session of its own."
      : "";
  return ` ${ownPart}${beforePart}${branch.sinceWarning ? ` ${branch.sinceWarning}` : ""}`;
}

/** What an upkeep step adds when the session didn't say what it is for (#1301). */
const TASK_HINT =
  'If this session is planning or reviewing rather than reconciling, call project_status with ' +
  'task: "plan" or "review": small drift then goes in nextStep.info.';

/**
 * Whether drift reaches LARGE_DRIFT: committed referenced files or code commits, either one. On a
 * branch, a session gated on it is gated on the branch's own part only (#2379): what came before the
 * branch left its base is no step its PR can take, and stays information.
 */
function isLargeDrift(codeDrift: CodeDrift): boolean {
  const own = codeDrift.branch?.sinceBase;
  const files = own
    ? own.referencedFilesChanged + own.referencedFilesUncommitted
    : (codeDrift.referencedFilesChanged ?? codeDrift.changedSourceFiles.length) + (codeDrift.referencedFilesUncommitted ?? 0);
  return files >= LARGE_DRIFT.referencedFilesChanged || isLargeCommitDrift(own ? own.commits : codeDrift.commitsSince);
}

/** The drift sentence and the reconcile call that clears it (what codebase_extract to run, with or without since). */
function reconcileCall(codeDrift: CodeDrift): {
  from: string;
  partial: boolean;
  drift: string;
  clear: string;
} {
  const from = (codeDrift.countedFrom ?? codeDrift.modelCommit).sha;
  // The count could not start where it should: a since run from where it did start would leave
  // the earlier code unchecked and still end in "in step". Read the whole codebase instead.
  const partial = codeDrift.incompleteHistory !== undefined;
  const drift = `${codeDriftSentence(codeDrift)}${
    partial
      ? ` That is only what can be seen: the count should start earlier, at a commit this repository doesn't have${codeDrift.shallow ? " (it is a shallow clone)" : ""}.`
      : ""
  }`;
  const clear = partial
    ? "run codebase_extract with no since and no plan active, so code that changed before the commits this repository has is " +
      "read too, and land the changeset it makes when the user asks. A since run would leave that code unchecked."
    : // The purpose is said, as in branchSentence: a since run alone reconciles only from the very commit the manifest names,
      // which this count may not start at (none recorded, or one this repository doesn't have, #2876).
      `run codebase_extract with since: "${from.slice(0, 7)}" and purpose: "reconcile", an intent (what the user confirms it is for) and no plan active, read the diff and the code against the reconcile changeset it makes, ` +
      "and land it when the user asks (an empty one lands too, as the record that the model matches the code). Don't make it with changeset_create: that makes a plan, which does not clear this.";
  return { from, partial, drift, clear };
}

/**
 * The step for a code index that is absent or stale, whatever the session is for (#1981); undefined
 * when the index is usable. It carries the drift too when there is some, so it isn't lost behind
 * the index, and for large drift the reconcile that follows the index.
 */
function missingIndexStep(s: Sections, task?: StatusTask): NextStep | undefined {
  const { codeIndex, codeDrift } = s;
  if (codeIndex?.status !== "absent" && codeIndex?.status !== "stale")
    return undefined;
  // An index built by a newer analyzer than this dr runs: re-indexing would downgrade it, so the step is the PATH (#2517).
  const older = olderAnalyzerStep(codeIndex);
  const why =
    codeIndex.status === "absent"
      ? "The code has no index. Build one with codebase_index"
      : `The code index is stale: ${codeIndex.reason ?? `it was built at ${codeIndex.indexedCommit.slice(0, 7)}`}. Refresh it with codebase_index`;
  const drifted = codeDrift?.status === "drift";
  // A plan is never gated on a reconcile (#2025): its drift is information, the index is the only step.
  const large = drifted && task !== "plan" && isLargeDrift(codeDrift);
  const call = drifted ? reconcileCall(codeDrift) : undefined;
  const then: NextStep["then"] = large
    ? {
        tool: "codebase_extract",
        // On a branch only its own part gates (#2379): it is checked from where the branch left its base.
        ...(codeDrift.branch
          ? { args: { since: codeDrift.branch.mergeBase } }
          : call!.partial
            ? {}
            : { args: { since: call!.from, purpose: "reconcile" } })
      }
    : drifted
      ? { tool: "codebase_verify" }
      : undefined;
  const driftSentence = call
    ? ` ${call.drift}${large ? (codeDrift.branch ? " This branch's own part is large drift: after the index, check what it built against the model." : " That is large drift: after the index, reconcile the model with the code before planning or reviewing on it.") : ""}`
    : "";
  if (older) {
    return {
      summary:
        `${older.summary} Extraction and verification read the index, and without a current one this session works from a model it can't check.${driftSentence}`,
      tool: null,
      also: older.also,
      ...(large ? { gating: true as const } : {}),
    };
  }
  return {
    summary:
      `${why}: extraction and verification read it, and without a current one this session works from a model it can't check.` +
      driftSentence,
    tool: "codebase_index",
    args: INDEX_ARGS,
    ...(then ? { then } : {}),
    ...(large ? { gating: true as const } : {})
  };
}

/**
 * The step for a stale index built by a newer analyzer than the one this dr runs (analyzerMismatch.installedIsOlder, #2517):
 * it names the older analyzer the dr MCP server found (version and binary) and the one that built the index, and says the
 * fix is the server's PATH, since a codebase_index call would rebuild the index with the older one. That call is the `also`,
 * for whoever means to use the older analyzer. Undefined for an index stale for any other reason.
 */
function olderAnalyzerStep(codeIndex: Sections["codeIndex"]): { summary: string; also: NonNullable<NextStep["also"]> } | undefined {
  if (codeIndex?.status !== "stale") return undefined;
  const m = codeIndex.analyzerMismatch;
  if (!m?.installedIsOlder) return undefined;
  const [fix, alternative] = staleSuggestions({ analyzerMismatch: m }, "rebuild the index with codebase_index");
  return {
    summary:
      `The code index was built by ${codeIndex.analyzer} ${m.indexedWith}, and the ${codeIndex.analyzer} this dr runs is ${m.installed}${m.binary ? ` (${m.binary})` : ""}, an older one, ` +
      `so the index reads stale and a codebase_index call would rebuild it with the older ${m.installed}. ${fix}.`,
    also: { summary: alternative, tool: "codebase_index", args: INDEX_ARGS },
  };
}

/**
 * The step when drift is large (LARGE_DRIFT) and the session is planning or reviewing (#1981):
 * reconcile first, flagged gating. A review still reads its plan afterwards (`then`).
 */
function largeDriftStep(
  codeDrift: CodeDrift,
  task: StatusTask | undefined,
  review: NextStep | undefined
): NextStep {
  const { from, partial, drift, clear } = reconcileCall(codeDrift);
  const forWhat = task === "review" ? "reviewing" : "planning";
  const branch = codeDrift.branch;
  if (branch) {
    // The branch's own drift is large (#2379): what its PR built is checked from where it left its base.
    const at = branch.mergeBase.slice(0, 7);
    return {
      summary:
        `${drift} This branch's own part is large drift (${LARGE_DRIFT.referencedFilesChanged} referenced files or more than ${MAX_DRIFT_COMMITS} commits): ` +
        `check what it built against the model before ${forWhat}: codebase_extract with since: "${at}", read the code behind the cards, ` +
        "and changeset_verify against the plan." +
        `${review ? ` Then read the plan: ${review.summary}` : ""}`,
      tool: "codebase_extract",
      args: { since: branch.mergeBase },
      ...(review?.tool ? { then: { tool: review.tool, ...(review.args ? { args: review.args } : {}) } } : {}),
      gating: true,
    };
  }
  return {
    summary:
      `${drift} That is large drift (${LARGE_DRIFT.referencedFilesChanged} referenced files or more than ${MAX_DRIFT_COMMITS} commits): ` +
      `${forWhat} on this model would rest on code it no longer describes. Reconcile first: ${clear}` +
      `${review ? ` Then read the plan: ${review.summary}` : ""}`,
    tool: "codebase_extract",
    ...(partial
      ? {}
      : {
          args: { since: from, purpose: "reconcile" }
        }),
    ...(review?.tool
      ? {
          then: {
            tool: review.tool,
            ...(review.args ? { args: review.args } : {})
          }
        }
      : {}),
    gating: true
  };
}

/**
 * The step for a session reviewing a change (task: review) with no changeset active: the staged
 * plan to read and show, or the ones to pick from. The active changeset is per checkout, so a plan
 * on a PR's branch is staged here but not active.
 */
function reviewStep(changesets: Sections["changesets"]): NextStep {
  if (changesets.status !== "ok") {
    const why = "error" in changesets ? `: ${changesets.error}` : "";
    return { summary: `The changesets could not be read${why}.`, tool: null };
  }
  // What a review reads is a plan (a DrBot chat's too): never an as-built record (bootstrap,
  // reconcile, verification) or an upgrade record.
  const plans = changesets.staged.filter((entry) => !entry.asBuilt && entry.purpose !== "upgrade-record");
  const perCheckout =
    "The active changeset is per checkout (.dr/active-changeset), so a plan from a branch is staged here, not active.";
  // A plan this branch already landed is what its PR's review checks (#2101): it is no longer staged, so
  // it is read from the model and its as-built record, not from the staged list.
  const landed = changesets.landedOnBranch;
  if (landed) {
    const alsoStaged =
      plans.length > 0
        ? ` ${plans.length} other plan${plans.length === 1 ? " is" : "s are"} staged here too (${nameSome(plans.map((entry) => entry.name))}): changeset_list shows them; they are not part of what this branch landed.`
        : "";
    const left = `since it left ${landed.base} at ${landed.mergeBase.slice(0, 7)}`;
    if (landed.plans.length === 1) {
      const [plan] = landed.plans;
      // Its as-built record's changes are in the base since the landing, so comparing with the record reads nothing (#2687).
      const call = `changeset_verify (changeset: "${plan.name}", against: { code: true }) reads it against the code as it is now`;
      const compare = plan.record
        ? `${call} (comparing with its as-built record "${plan.record.name}" would check nothing: the model holds the landed changes, so the record reads as empty against it)`
        : `no as-built record is kept for it, so ${call}`;
      return {
        summary:
          `Plan "${plan.name}" landed on this branch ${left}, so it is part of the model, not staged: ${compare}. ` +
          `changeset_show reads the plan itself. A review checks the build against it.${alsoStaged}`,
        tool: "changeset_verify",
        args: { changeset: plan.id, against: { code: true } },
        then: { tool: "changeset_show", args: { changeset: plan.id } },
      };
    }
    return {
      summary:
        `${landed.plans.length} plans landed on this branch ${left}: ` +
        `${landed.plans.map((plan) => `"${plan.name}"`).join(", ")}. ` +
        "Ask the user which one is under review (a PR's diff names its folder under documentation-robotics/changesets/), then " +
        `changeset_verify (changeset: <its name>, against: { code: true }) reads it against the code.${alsoStaged}`,
      tool: "changeset_list",
    };
  }
  if (plans.length === 1) {
    const [plan] = plans;
    const changes = `${plan.changes.total} staged change${plan.changes.total === 1 ? "" : "s"}`;
    return {
      summary:
        `Changeset "${plan.name}" is staged, with ${changes}. ${perCheckout} Read it with changeset_brief ` +
        `(changeset: "${plan.name}"), and show it to the user with review_open; read their comments with annotation_list.`,
      tool: "changeset_brief",
      args: { changeset: plan.id },
      then: { tool: "review_open", args: { changeset: plan.id } },
    };
  }
  if (plans.length > 1) {
    return {
      summary:
        `${plans.length} changesets are staged: ${nameSome(plans.map((entry) => entry.name))}. ${perCheckout} ` +
        "Ask the user " +
        "which one is under review (a PR's diff names its folder under documentation-robotics/changesets/), then read it " +
        "with changeset_brief (changeset: <its name>) and show it with review_open.",
      tool: "changeset_list",
    };
  }
  return {
    summary:
      "No changeset is staged in this checkout, so there is no plan here to review. A PR's plan is staged on its branch, " +
      "under documentation-robotics/changesets/: check that branch out and call project_status again. A plan that landed " +
      "is part of the model: model_show reads its elements.",
    tool: null,
  };
}

/**
 * Code drift and the index's state, said as information for a session that is planning or
 * reviewing (task: plan or review); undefined when there is nothing to say.
 */
function driftAsInformation(s: Sections): string | undefined {
  const { codeDrift, codeIndex } = s;
  const parts: string[] = [];
  let drifted = false;
  if (codeDrift?.status === "drift") {
    parts.push(codeDriftSentence(codeDrift));
    drifted = true;
  } else if (codeDrift?.status === "unknown" && codeDrift.incompleteHistory) {
    parts.push(`Code drift can't be measured here: ${codeDrift.reason}.`);
    drifted = true;
  }
  const index =
    codeIndex?.status === "absent"
      ? "The code has no index."
      : codeIndex?.status === "stale"
        ? `The code index is stale${codeIndex.reason ? `: ${codeIndex.reason}` : ""}.`
        : codeIndex?.status === "fresh-with-uncommitted-edits"
          ? "The code index predates uncommitted edits."
          : "";
  if (index) parts.push(index);
  if (parts.length === 0) return undefined;
  const reconcile = drifted
    ? ' Reconciling the model with the code is a session of its own (project_status with task: "reconcile").'
    : "";
  const refresh = index ? " codebase_index refreshes the index when this task needs the code." : "";
  return `Not this session's task: ${parts.join(" ")}${reconcile}${refresh}`;
}

/** The plan an as-built record is of: the one it verifies, else the one its run was compared with. */
const planOf = (entry: ChangesetEntry) => entry.verifies ?? entry.previousActive?.id;

/**
 * The step for an active as-built changeset (one codebase_extract staged): it holds what was
 * built, not a plan, so it is never "the plan to pick up". With a plan staged it is the as-built
 * side of a verify, and the plan is reactivated before any edits; with none, it is a
 * keep-as-built catch-up, reviewed and landed as itself.
 */
function asBuiltStep(asBuilt: ChangesetEntry, staged: ChangesetEntry[]): NextStep {
  const changes = `${asBuilt.changes.total} staged change${asBuilt.changes.total === 1 ? "" : "s"}`;
  const intro =
    `Changeset "${asBuilt.name}" is active, with ${changes}: it is the as-built changeset: what you decided from codebase_extract's ` +
    "cards and your own reading of the code, not a plan. Read the diff against it before you rely on it, and don't build from it or edit it as a plan.";
  const plans = staged.filter((entry) => entry.id !== asBuilt.id && !entry.asBuilt && entry.purpose !== "upgrade-record");
  const planId = planOf(asBuilt);
  const fromRecord = planId ? plans.find((entry) => entry.id === planId) : undefined;
  const plan = fromRecord ?? (plans.length === 1 ? plans[0] : undefined);

  if (plan) {
    return {
      summary:
        `${intro} It is the as-built side of a verify against the plan "${plan.name}": compare them with ` +
        `changeset_verify (changeset: "${plan.name}", against: {changeset: "${asBuilt.id}"}). To edit the plan, name it ` +
        "as changeset on the write, or changeset_activate it to go on working in it.",
      tool: "changeset_verify",
      args: { changeset: plan.id, against: { changeset: asBuilt.id } },
      also: {
        summary: `Reactivate the plan "${plan.name}" to go on working in it: until then, a write that names no changeset stages into the as-built one.`,
        tool: "changeset_activate",
        args: { changeset: plan.id },
      },
    };
  }
  if (plans.length > 1) {
    const names = plans.map((entry) => `"${entry.name}"`).join(", ");
    return {
      summary:
        `${intro} ${plans.length} plans are staged (${names}), and nothing records which one this build is for. ` +
        `Ask the user, then call changeset_verify with changeset: <that plan> and against: {changeset: "${asBuilt.id}"}, ` +
        "and name the plan as changeset on any write that edits it.",
      tool: null,
    };
  }
  if (asBuilt.purpose === "verification") {
    // No plan is staged: it was discarded, or landed before a landing recorded its verification
    // records (changeset-purpose.ts, `recorded`). The record is never landed.
    const of = asBuilt.previousActive ? ` of the plan "${asBuilt.previousActive.name}"` : "";
    return {
      summary:
        `${intro} It is the verification record${of}, and no plan is staged: it is never landed. Ask the user whether ` +
        "to discard it or keep it staged (a landing records the verification records of its plan; this one's plan was discarded or landed before that), and deactivate " +
        "it with changeset_deactivate so writes don't stage into it. To reconcile the model with code drift, deactivate " +
        'it and call project_status with task: "reconcile", which names the call.',
      tool: "changeset_deactivate",
    };
  }
  // What a landing takes when the base moved under it: said here, not left to the refusal.
  const drift = asBuilt.drift && asBuilt.drift.state !== "content-free" ? ` ${changesetDriftSentence(asBuilt.drift)}` : "";
  return {
    summary:
      `${intro} No plan is staged, so it is a keep-as-built catch-up: it holds what was built and is reviewed and ` +
      `landed as itself. Show it to the user with review_open, and land it with changeset_commit when they ask.${drift}` +
      `${asBuilt.drift?.state === "drifted" ? ' changeset_brief with sections: ["drift"] lists what moved.' : ""}`,
    tool: "review_open",
    args: { changeset: asBuilt.id },
  };
}

export async function projectStatusHandler(args: ProjectStatusArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const { list } = args;
    if (list) {
      if (args.detail !== undefined || args.sections !== undefined) {
        throw new CLIError("detail and sections shape the status itself, so they don't go with list", ErrorCategory.USER, [
          `list pages one list in full (limit, offset); drop ${args.detail !== undefined ? "detail" : "sections"} from it`,
          'Or call project_status without list: detail: "full" for the lists\' first entries, sections: ["codeDrift"] for one section',
        ]);
      }
      return jsonResult(await projectStatusList({ ...args, list }), { compact: true });
    }
    if (args.limit !== undefined || args.offset !== undefined) {
      throw new CLIError("limit and offset page one of the status's lists, so they need list", ErrorCategory.USER, [
        `Pass list with them: one of ${PAGED_LISTS.join(", ")}`,
        "Or call project_status without them for the status itself",
      ]);
    }
    return jsonResult(await projectStatus(args), { compact: true });
  });
}

export const projectStatusTool: McpToolDefinition<typeof inputSchema> = {
  name: "project_status",
  description:
    "Where this repo stands with DR, and what to do next: the project root and how it was found, whether a model exists (model.layout counts the layer files not in id order, which project_upgrade with relayout: true sorts), its spec version against the spec version this CLI bundles (spec.model against spec.bundledSpec: a spec version, never the CLI's own; spec.reference: whether this checkout's per-checkout .dr/spec copy is installed, missing or stale, with the note model_validate gives when it is behind the model, which is never a model problem), which CLI version answered (server.version, the only CLI version in the answer) and what answers the session (server.serving: this dr mcp in process, when it was started from a binary other than the installed dr or with DR_MCP_IN_PROCESS=1, or the shared DR process the installed dr bridges to, or, for `dr project status`, the command's own process (mode cli: it started no central process, and says how to stop one), with the CLI version and the spec it bundles) and whether this dr server is older than the CLI installed now, where it was loaded from or where this session's dr mcp was (then it needs dr serve --restart, not an update), this session's dr mcp bridge (server.bridge: its own CLI, behind when it predates 0.23.0 or is older than the process, then reconnect it in the client) or differs from this checkout's own cli/ code when the checkout is the dr repository (server.status behind-checkout, or a server.note naming both versions and how to run the checkout's build), the active changeset (in this checkout: the marker is per checkout, in .dr/; an old documentation-robotics/changesets/.active still on disk or in git is reported as legacyMarker, with what to commit), the plans this branch landed since its base, with their as-built records (changesets.landedOnBranch: what task: review reads; its mergedAfter is set when a merge brought model changes in after one landed, with the text they brought that names an element the plan deleted: read it, it is not drift), what of a landing git doesn't have (changesets.untracked: changeset folders and landing records to commit), what the base branch changed of what the active plan changes, so that they will conflict (changesets.baseConflicts), and the staged changesets (for one whose base moved: its drift state, what a landing does about it and the call that lists what moved; for the active one also what changed under it and what overlaps; one staged 14 days ago or more, committed where the base holds it or on no branch and never landed, is marked stale with who staged it and the moves: land, discard on the user's word, or leave), whether the code index exists and is fresh (and any indexing run in progress: indexing.supersededBy says a failed run's index was replaced by a later one, so the failure is past and codeIndex says the index's state; when the analyzer this dr runs is older than the one that built the index, nextStep names both and the PATH fix, never a re-index), code changed since the model was last reconciled with it (counted from the code the last as-built landing read, from git, by the rule the CI check shares; landed plans do not move the baseline, but the files a verified, landed plan covers (those its kept as-built record names and those its landing merge brought in, unchanged since, unless an element the record adds on the file never reached the model while its symbol is there, or the record left symbols on it undecided: leftUndecided) and the commits that changed only those are not counted, and are listed apart in coveredByVerifiedPlans with the ones to check (changedAfterRead, rangeOnly, notRead), recordedNotInModel lists the elements landed plans' as-built records add that the model lacks, for you to read, a package.json or plugin.json that only moved its version is not drift (versionOnly), and files a kept as: none rule decides whole in unreferenced.excludedByRule; changed files no element references are counted apart (a file the active changeset stages elements for counts as referenced: unreferenced.referencedByActiveChangeset), snapshots, changelog fragments and lockfiles among them in unreferenced.generated, and a referenced file the change deleted is marked deleted; the changed files are counted per folder and their elements per layer in changedSourceSummary), the farm project and checkout this folder is (checkout, labelled by its real branch) with the project's other checkouts (branch, head, state, active changeset, staged count; checkout.nested flags a project whose repository sits inside another project's checkout, for you to check), a folder no farm project owns (checkout.status unregistered: checkout.register names the call that registers it, with the derived name a second clone gets; project_status registers nothing), the central DR process serving the shared viewer with this checkout's link when it runs (it never starts it: review_open does), and Tier 1 (the opt-in decision model codebase_extract asks): its state (warming, with progress, while the codebase_index job fills its answer cache) and this month's spend against the cap (tier1_status has more). Ends with nextStep: a sentence and the tool to call. Pass task (plan, review or reconcile) to say what the session is for: while planning or reviewing, small code drift goes in nextStep.info, not the step; a missing or stale code index, and large drift (flagged gating), are the step for every task; a branch cut from a local base branch that is behind its upstream says so in codeDrift.branch.sinceWarning (and changesets.landedOnBranch.sinceWarning), in the sentence codebase_extract and codebase_verify give; on a branch only its own part of the drift (codeDrift.branch.sinceBase, since it left its base) can gate, and what came before the base is information with the one reconcile that clears it. The answer is compact by default: every list is counted, not listed (its section says how many under pages, and a more line names the list call for it), and codeDrift.rule, the sentence saying how the drift is counted, is left out (detail: \"full\" and sections: [\"codeDrift\"] have it), so the call that opens a session stays small. " +
    `detail: "full" shows each list's first entries instead (${LIST_DEFAULTS.stagedChangesets} staged changesets, ${LIST_DEFAULTS.changedSourceFiles} changed source files with ${LIST_DEFAULTS.elementsPerFile} elements each, ` +
    `${LIST_DEFAULTS.unreferencedFiles} unreferenced files, the ${LIST_DEFAULTS.landedSince} latest changesets landed since, ${LIST_DEFAULTS.changedSinceIndex} files changed since the index, ` +
    `${LIST_DEFAULTS.otherCheckouts} other checkouts, ${LIST_DEFAULTS.siblingPlans} plans staged in them (siblingPlans: work already planned in another worktree, one entry per plan; siblingPlansUnavailable says when the farm could not list them, siblingPlansNotRead says what could not be read in other checkouts, once, with how to clear it)), ` +
    "and 3 overlapping changes per drifted changeset (changeset_brief with sections: [\"drift\"] lists those); sections returns only the sections you name (checkout, model, spec, server, changesets, codeIndex, codeDrift, indexing, viewer, tier1), in full unless detail says compact, and sectionsLeftOut names the rest. " +
    `list returns any list in full, paged with limit (without one, as many entries as fit 15 KB, no upper bound) and offset, as items and page; more names the exact call for the next page. Every status, count and nextStep is computed over the whole lists, never over what is shown, in every detail. ` +
    "Reads local files and git only. Call it first in a session.",
  inputSchema,
  writes: () => false,
  handler: projectStatusHandler,
};
