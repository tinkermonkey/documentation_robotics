/**
 * changeset_commit — land staged changesets in the base model when the user asks.
 *
 * An ordinary write tool (#1419, the maintainer's decision of 2026-11-26, reversing the 2026-11-09
 * "always elicit" ruling): no confirmation dialog, no token, no permission-prompt flag. The user
 * asks in the conversation; git and the pull request are the gate: the result names the files to
 * commit, and a person approves the landed model in the PR (motivation.requirement.landing-a-change-
 * needs-a-humans-confirmation). What still refuses a landing:
 * - changeset-only mode (DrBot), where no person is in the conversation: the viewer's Apply is the
 *   route there;
 * - a verification record or an upgrade record, which is never landed (core/changeset-purpose.ts);
 * - a validation error the changeset introduces (the base model's own are counted).
 *
 * `changesets: [...]` lands several in order and stops at the first refusal (#1256): the ones
 * before it stay landed, and the result says so. Each is prepared against the base as the one
 * before it left it, so its drift and overlaps include what the earlier ones landed.
 *
 * A landing also says what it was checked against (core/verify-note.ts): a plan with no verify on
 * record, or whose last one failed or found nothing, lands with a warning, never a refusal (#2432).
 *
 * The commit itself is `StagingAreaManager.commit`, the code `dr changeset commit` and the viewer's
 * Apply (`POST /api/changesets/:id/commit`) run. Like the viewer, it works on a freshly loaded model
 * and may commit any staged changeset, active or not. Drift does not refuse it (#1200), except a
 * field both the plan and the base changed (#2072): the result lists each staged change the base
 * overlapped and what landing did about it. `force` is accepted
 * and ignored. Landing an as-built changeset from codebase_extract while a plan is staged is
 * allowed, with a warning that the plan should land instead.
 *
 * Only a bootstrap or reconcile landing (a changeset codebase_extract staged from the whole code,
 * or from a branch's changes with no plan active) reconciles the model with the code:
 * StagingAreaManager.commit stamps the manifest's `reconciled` block for it, and the result carries
 * the stamp. A plan's landing doesn't (see core/reconciliation.ts).
 *
 * The result names the paths to commit (#1367): the model files the landing wrote, the manifest, the
 * landing record, and each changeset's own folder (the plan's, and any kept as-built record's), which
 * the landing leaves untracked in git (#1754).
 * changeset_commit_preview is the read-only dry run: the same checks and summary, nothing written.
 */

import path from "node:path";
import { z } from "zod";
import { changesetArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Model } from "../../core/model.js";
import { conflictsOfOverlaps, isUnclear, keptHint, LandingConflictError, mergeSummary, mergedFields, ON_CONFLICT, type OnConflict, readChangesKeepingBase } from "../../core/landing-merge.js";
import { AnnotationStore } from "../../core/annotation-store.js";
import type { Changeset } from "../../core/changeset.js";
import { countStagedChanges, type StagedCounts } from "../../core/changeset-summary.js";
import { landingTestRange, landingTestsWithoutSketch, testsNotChecked, testsWithoutSketchWarnings, type LandingTestRange } from "../../core/landing-tests-without-sketch.js";
import { findLeftBehind, landingLeftBehind, notChecked, stillLeftBehind, type LeftBehind } from "../../core/landing-left-behind.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import {
  describeDrift,
  describedAsDrifted,
  overlapKinds,
  type ChangesetDrift,
  type OverlapKind,
} from "../../core/changeset-base-index.js";
import { purposeOf, RECONCILING_PURPOSES, VerificationRecordLandingError } from "../../core/changeset-purpose.js";
import { builtFromBase, extractionRecordBehind } from "../../core/changeset-verify.js";
import { readExtractionSummary } from "../../core/extraction-summary.js";
import { landingVerifyWarnings, verifiedWith } from "../../core/verify-note.js";
import { recordBehindText } from "../../core/extraction-staleness.js";
import { StagingAreaManager, type CommitResult, type DriftReport } from "../../core/staging-area.js";
import { checkUncommitted, emptyLandingHold, extractionOrigin, landsEmpty, reconciliationStamp } from "../../core/reconciliation.js";
import { createCommitProgressReporter } from "../../core/commit-progress.js";
import { isChangesetOnly, CHANGESET_ONLY_ENV } from "../../core/changeset-only-guard.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../../utils/errors.js";
import { assertRunningCodeInstalled, withRunningCodeChecked } from "../../utils/running-code.js";
import { getCliVersion } from "../../utils/spec-version.js";
import { changesetLinkIfRunning, landsOnSentence } from "./central-viewer.js";
import {
  jsonResult,
  loadModel,
  reloadModel,
  rootPathSchema,
  runTool,
  withProjectWriteLock,
  writeLockRoot,
  type McpToolContext,
  type McpToolDefinition,
} from "./shared.js";
import { assertChangesetsExist, namedOrActiveChangeset, resolveChangeset } from "./changeset-shared.js";
import { StagedChangesetStorage } from "../../core/staged-changeset-storage.js";
import { assertDependenciesInOrder, overlapsForLanding } from "./changeset-landing-check.js";
import { alreadyLandedResult, changesMissingFromBase, filesToCommit, notInBaseResult, previewFilesToCommit } from "./changeset-landed.js";
import { isExtractionChangeset } from "./codebase-extract.js";
import { choosesPart, landPart, partFields, previewPart, type PartArgs } from "./changeset-commit-part.js";
import { previewSeveral } from "./changeset-preview-several.js";
import { mergeConflictRefusal } from "../../core/model-merge-conflicts.js";
import { baseConflictsWarning, planConflictsWithBase } from "../../core/branch-model-changes.js";
import { removeLandingsOf } from "../../core/landings.js";
import { changesetsNamed } from "../../core/changeset-lookup.js";
import { runGit } from "./codebase-shared.js";

/**
 * How many overlaps of one kind the landing summary names by default. A display default, not a
 * cut-off on what is known: the summary always gives the true count of every kind and what landing
 * does about it, says how many it did not name, and names the call that lists them all. The
 * commit's result names every overlap.
 */
export const OVERLAPS_NAMED_PER_KIND = 10;

/**
 * How a session that can't land (changeset-only mode) gets a changeset landed: the viewer's Apply.
 * Never the CLI: the developer types no dr command (round 3 found agents passing it on).
 */
export function otherWaysToLand(viewerUrl?: string): string[] {
  return [
    viewerUrl
      ? `Ask the user to commit it in the viewer: give them ${viewerUrl} (it opens the changeset), and they press Apply ` +
        "on it (Apply lands a drifted changeset too)"
      : "Ask the user to commit it in the viewer: call review_open, give them its url, and they press Apply on the " +
        "changeset (Apply lands a drifted changeset too)",
  ];
}

const OPERATION_LABELS: Record<string, string> = {
  add: "adds",
  update: "updates",
  delete: "deletes",
  "relationship-add": "relationship adds",
  "relationship-delete": "relationship deletes",
};

/** Counts of distinct elements and links by operation, and the layers touched, in a stable order. */
export function summarizeChangeset(changeset: Changeset): StagedCounts & { layers: string[] } {
  const layers = new Set<string>();
  for (const change of changeset.changes) {
    if (change.layerName) layers.add(change.layerName);
  }
  return { ...countStagedChanges(changeset.changes), layers: [...layers].sort() };
}

/** How the landing summary shows the overlaps: every kind, and how many of the overlaps it names. */
function overlapSummary(
  drift: ChangesetDrift | undefined,
  namedPerKind: number
): { total: number; named: number; kinds: OverlapKind[] } {
  const kinds = drift ? overlapKinds(drift) : [];
  return {
    total: kinds.reduce((n, kind) => n + kind.items.length, 0),
    named: kinds.reduce((n, kind) => n + Math.min(kind.items.length, namedPerKind), 0),
    kinds,
  };
}

/** The call that lists every overlap of a staged changeset, for when the summary names only some. */
function everyOverlapCall(changeset: string): string {
  return `changeset_brief with changeset: "${changeset}" and sections: ["drift"]`;
}

/**
 * The drift section of the landing summary: what changed in the base, and for each staged change
 * the base overlaps, what landing does about it. This is where the person decides, so it names the
 * outcomes (#1200), not only that the base changed.
 *
 * With drift mostly not refusing, this text is what stands between the person and a landing they
 * have not read, so it never claims more than was read: the count of overlaps is the true one, every kind is
 * shown with what landing does about it, and when a kind has more overlaps than are named here it
 * says how many and where to read them all.
 */
export function driftLines(
  drift: ChangesetDrift | undefined,
  hash: DriftReport,
  changeset = "",
  namedPerKind = OVERLAPS_NAMED_PER_KIND
): string[] {
  const rebaselined = drift?.rebaselined
    ? [
        `  Re-baselined ${drift.rebaselined.at}${drift.rebaselined.times > 1 ? ` (${drift.rebaselined.times} times)` : ""}: ` +
          "base changes before then are not listed here.",
      ]
    : [];
  if (!hash.isDrifted && !hash.contentFree && !drift?.isDrifted && !drift?.notChecked) {
    return ["Drift: none. The base model has not changed under this changeset.", ...rebaselined];
  }
  const lines = ["Drift: the base model changed under this changeset.", ...rebaselined];
  const counts = drift?.baseChanges?.counts;
  if (counts) {
    const parts = [
      [counts.elementsAdded, "elements added"],
      [counts.elementsRemoved, "elements removed"],
      [counts.elementsChanged, "elements changed"],
      [counts.relationshipsAdded, "relationships added"],
      [counts.relationshipsRemoved, "relationships removed"],
    ]
      .filter(([n]) => (n as number) > 0)
      .map(([n, label]) => `${n} ${label}`);
    if (parts.length > 0) lines.push(`  In the base: ${parts.join(", ")}.`);
  }
  const overlaps = overlapSummary(drift, namedPerKind);
  // What could not be checked is said wherever overlaps are, so a count is never read as complete.
  const notChecked = drift?.notChecked ? [`  ${drift.notChecked.sentence}`] : [];
  if (overlaps.total > 0) {
    const conflicts = conflictsOfOverlaps(drift?.overlapping.elements ?? []);
    lines.push(
      `  ${overlaps.total} staged change(s) overlap the base${notChecked.length > 0 ? " (of those that could be checked)" : ""}. ` +
        (conflicts.length > 0
          ? "Landing is refused until the conflicts below are settled (nothing is written), and otherwise does this:"
          : "Landing goes ahead, and does this:")
    );
    for (const kind of overlaps.kinds) {
      lines.push(`  - ${kind.reason}, ${kind.items.length} ${kind.of}(s): ${kind.consequence}`);
      for (const item of kind.items.slice(0, namedPerKind)) lines.push(`      ${item}`);
      if (kind.items.length > namedPerKind) lines.push(`      and ${kind.items.length - namedPerKind} more`);
    }
    // An update to an element the base edited lands only the fields the plan changed (#2072): which, per element.
    const merging = (drift?.overlapping.elements ?? []).filter(
      (e) => e.merge && e.merge.conflicts.length === 0 && e.merge.plan.length + e.merge.base.length > 0
    );
    if (merging.length > 0) {
      lines.push(`  Merged field by field, ${merging.length} element(s):`);
      for (const e of merging.slice(0, namedPerKind)) {
        lines.push(`      ${e.id}: ${mergeSummary(e.merge!)}`);
      }
      if (merging.length > namedPerKind) lines.push(`      and ${merging.length - namedPerKind} more`);
    }
    const hint = keptHint(merging.map((e) => e.merge!), "before");
    if (hint) lines.push(`  ${hint}`);
    if (overlaps.named < overlaps.total) {
      lines.push(
        `  ${overlaps.total - overlaps.named} of the ${overlaps.total} are not named here. ` +
          `${everyOverlapCall(changeset)} names every one, as does the changeset in the viewer.`
      );
    }
  } else if (!drift) {
    lines.push("  What it overlaps could not be read. Landing goes ahead all the same.");
  } else if (notChecked.length > 0) {
    lines.push("  No overlap was found in what could be checked. Landing goes ahead.");
  } else {
    lines.push("  Nothing this changeset stages overlaps it.");
  }
  return [...lines, ...notChecked];
}

/** The description codebase_extract gives the changesets it creates. */
const EXTRACTION_MARKER = /Staged by codebase_extract/;

/**
 * Whether codebase_extract made this changeset: its description says so, or extraction keeps a
 * record for it (its cards file, or waiting cards adopted under this name).
 */
async function madeByExtraction(rootPath: string, changeset: Changeset): Promise<boolean> {
  if (EXTRACTION_MARKER.test(changeset.description ?? "")) return true;
  return !!changeset.id && (await isExtractionChangeset(rootPath, changeset.id, changeset.name));
}

/**
 * The warning shown when an extraction (as-built) changeset is about to land while a plan is
 * staged. The verify workflow lands the plan and discards the as-built changeset (or keeps it as a
 * record); landing the as-built first drifts the plan's base: the plan's adds of the same elements
 * are then skipped, so its descriptions don't apply to the elements the as-built side added.
 */
export async function asBuiltFirstWarning(
  manager: StagingAreaManager,
  rootPath: string,
  changeset: Changeset,
  /** Plans the same call lands before this one: not staged by the time it lands. */
  landedEarlier: ReadonlySet<string> = new Set()
): Promise<string | undefined> {
  if (!(await madeByExtraction(rootPath, changeset))) return undefined;
  // A reconcile or a bootstrap has no plan to land first (#2452): the model catches up with the code, whatever else is staged.
  if (RECONCILING_PURPOSES.includes((await purposeOf(rootPath, changeset)).purpose)) return undefined;
  const plans: Changeset[] = [];
  for (const other of await manager.list()) {
    if (other.id === changeset.id || landedEarlier.has(other.id!) || other.status !== "staged" || other.changes.length === 0) continue;
    if (await madeByExtraction(rootPath, other)) continue;
    // Only a plan: a record (a verification or an upgrade record) is never landed, so it is not a plan to land first.
    if ((await purposeOf(rootPath, other)).purpose === "plan") plans.push(other);
  }
  if (plans.length === 0) return undefined;
  const names = plans.map((plan) => `"${plan.name}"`).join(", ");
  return (
    `Warning: "${changeset.name}" is an as-built changeset from codebase_extract, and the plan ${names} is still ` +
    `staged. After verify, land the plan instead, and discard this one or keep it as a record. Landing this one ` +
    `first changes the plan's base: the plan's adds of the same elements are then skipped, so its descriptions ` +
    `won't apply to the elements this one adds.`
  );
}

/**
 * The warning for a plan whose verification record was read at another commit, or from another base,
 * than the branch has now (#2090): the plan was verified against an older build. It says so and
 * never holds the landing; the agent decides whether to extract again. Only the latest record is
 * judged (#2572): an earlier run of the same plan is behind by nature.
 */
export async function verificationRecordBehindWarnings(target: {
  rootPath: string;
  model: Model;
  manager: StagingAreaManager;
  changeset: Changeset;
}): Promise<string[]> {
  const { rootPath, model, manager, changeset } = target;
  let latest: { id: string; name: string; readAt: string } | undefined;
  // The plan's staged records, with the unnamed ones this landing ties to it.
  for (const id of await manager.verificationsOf(changeset)) {
    const other = await manager.load(id);
    if (!other) continue;
    // When it was last extracted into, not when its changeset was made: a later run can reuse an earlier record.
    const readAt = (await readExtractionSummary(rootPath, id))?.writtenAt ?? new Date(other.created).toJSON() ?? "";
    if (!latest || readAt > latest.readAt) latest = { id, name: other.name, readAt };
  }
  if (!latest) return [];
  const behind = await extractionRecordBehind(rootPath, model.codebaseRoot, latest).catch(() => null);
  return behind ? [`Warning: ${recordBehindText(behind, `The latest verification record "${latest.name}" for this plan`, { changeset: latest.name, ...(changeset.status === "staged" ? { plan: changeset.name } : {}) })}`] : [];
}

/** The landing summary: what the preview shows, and what a landing does. */
export function landingSummaryText(
  changeset: Changeset,
  drift: ChangesetDrift | undefined,
  hash: DriftReport,
  preExistingErrors: number,
  warnings: string[] = [],
  emptyLine?: string,
  annotations: Array<{ id: string; elementId: string }> = [],
  verified?: Awaited<ReturnType<typeof verifiedWith>>
): string {
  const { byOperation, total, stagedEntries, layers } = summarizeChangeset(changeset);
  const stacked =
    stagedEntries > total ? `; ${stagedEntries} staged entries, the last one of each element taking effect` : "";
  const counts = Object.entries(byOperation)
    .map(([type, n]) => `${n} ${OPERATION_LABELS[type] ?? type}`)
    .join(", ");
  return [
    `Land changeset "${changeset.name}" in the base model.`,
    "",
    ...warnings.flatMap((warning) => [warning, ""]),
    `Intent: ${changeset.description?.trim() || "(no description)"}`,
    emptyLine ? `Changes: ${emptyLine}` : `Changes: ${total} (${counts}${stacked})`,
    `Layers: ${layers.join(", ") || "none"}`,
    ...(verified
      ? [`Last verify: against ${verified.against} on ${verified.at.slice(0, 10)}: built ${verified.built}, missing ${verified.missing}, unverifiable ${verified.unverifiable}${verified.notFoundInBuild ? ` (${verified.notFoundInBuild} of them links not found in the build, any of which may be a gap)` : ""}.`]
      : []),
    ...(annotations.length > 0
      ? [`Annotations: ${annotations.length} staged, landing with the plan in documentation-robotics/annotations/ (${annotations.map((a) => `${a.id} on ${a.elementId}`).join(", ")})`]
      : []),
    ...driftLines(drift, hash, changeset.name),
    preExistingErrors > 0
      ? `Validation: passed. ${preExistingErrors} error(s) already in the base model are not counted.`
      : "Validation: passed.",
    "",
    "Landing writes these changes to the base model and marks the changeset committed.",
  ].join("\n");
}

export function refusal(message: string, suggestions: string[]): CLIError {
  return new CLIError(message, ErrorCategory.USER, suggestions, { operation: "changeset_commit" });
}

/**
 * Wraps a StagingAreaManager error (plain Error) so the agent sees what blocked the commit. `name` is the
 * changeset the caller asked for: of a part, the plan's, since the part's changeset goes with the refusal.
 */
export function commitError(error: unknown, name: string, part = false): CLIError {
  if (error instanceof CLIError) return error;
  if (error instanceof LandingConflictError) {
    return new CLIError(`Changeset '${name}' was not committed. ${error.message}`, ErrorCategory.USER, error.conflicts.every(isUnclear) ? [] : [
      `changeset_commit_preview with changeset: "${name}"${part ? ", the same ids, milestone or withSourceReference" : ""} and onConflict: "keep-base" shows what lands when the base's value stays for the conflicting fields`,
      `model_show with base: true on each element named above, then model_update the conflicting fields with the values that should stand`,
      `changeset_brief with changeset: "${name}" and sections: ["drift"] lists the conflicts and what else the base changed`,
    ]);
  }
  const message = getErrorMessage(error);
  if (message.startsWith("Validation failed")) {
    return new CLIError(
      `Changeset '${name}' was not committed. ${message.replace(/, or skip validation with --no-validate\./, ".")}`,
      ErrorCategory.VALIDATION,
      ['Fix the plan (model_update, changeset_unstage, ...) and check it with "model_validate"']
    );
  }
  return new CLIError(`Changeset '${name}' was not committed: ${message}`, ErrorCategory.SYSTEM);
}

/**
 * The viewer link to the changeset a refusal is about, when the central DR process runs: the
 * refusal hands it to the user. Never starts the process, and never fails a refusal (undefined).
 */
async function landingLink(args: { changeset: string; rootPath?: string }): Promise<string | undefined> {
  try {
    const model = await loadModel(args.rootPath);
    let id: string | undefined;
    try {
      id = (await resolveChangeset(new StagingAreaManager(model.rootPath, model), args.changeset, "changeset")).id;
    } catch {
      id = undefined;
    }
    return (await changesetLinkIfRunning(model.rootPath, id))?.url;
  } catch {
    return undefined;
  }
}

/** What a call that lands several changesets checks once they are all in. */
export interface AfterCall {
  leftBehind: LeftBehind[];
  testRanges: Array<{ id: string; range: LandingTestRange }>;
}

/** A staged changeset with something to land, and whether its base drifted. */
export interface LandingTarget {
  rootPath: string;
  model: Model;
  manager: StagingAreaManager;
  changeset: Changeset;
  hash: DriftReport;
  /** How the landing treats a field both the plan and the base changed: what `hash` was read with (#2337). */
  onConflict?: OnConflict;
}

async function describeDriftSafely(target: LandingTarget, toolName: string): Promise<ChangesetDrift | undefined> {
  try {
    // The drift check described it to decide; describe it here only when it could not.
    if (target.hash.described) return target.hash.isDrifted ? describedAsDrifted(target.hash.described) : target.hash.described;
    return await describeDrift(target.model, await ChangesetGraph.build(target.model, target.changeset), target.hash, { onConflict: target.onConflict });
  } catch (error) {
    console.error(`[mcp] ${toolName} could not describe drift: ${getErrorMessage(error)}`);
    return undefined;
  }
}

/**
 * When the extraction this changeset holds read source files with uncommitted changes (#1330): the
 * landing would be recorded against a HEAD that lacks that code, so committing the code afterwards
 * would show drift that isn't there. Nothing once those files are committed as they were read.
 */
async function uncommittedCodeWarning(target: LandingTarget): Promise<string | undefined> {
  const origin = await extractionOrigin(target.rootPath, target.changeset);
  if (!origin.uncommitted || Object.keys(origin.uncommitted).length === 0) return undefined;
  const check = await checkUncommitted(target.model.codebaseRoot ?? target.rootPath, origin.uncommitted, origin.gitHead);
  if (check.settled) return undefined;
  const files = [...check.pending, ...check.changed, ...check.others];
  const listed = files.length > 5 ? `${files.slice(0, 5).join(", ")} and ${files.length - 5} more` : files.join(", ");
  const read = origin.gitHead ? ` at ${origin.gitHead.slice(0, 7)}` : "";
  return (
    `Commit the code first, then land. The extraction read ${Object.keys(origin.uncommitted).length} source file(s) with uncommitted changes` +
    `${read}; ${check.pending.length ? `${check.pending.length} still uncommitted` : ""}` +
    `${check.pending.length && check.changed.length ? ", " : ""}${check.changed.length ? `${check.changed.length} committed with other content than it read or edited after the index` : ""}` +
    `${check.others.length ? `; ${check.others.length} other source file(s) changed since, which it did not read` : ""}` +
    `${check.orphaned ? "; the commit it read is no longer on this branch" : ""} ` +
    `(${listed}). Landing now is recorded against a HEAD that lacks that code, and once the code is committed project_status shows drift that isn't real. ` +
    "Landing after the code is committed as it was read records the commit that holds it."
  );
}

/** The line of the landing summary for a landing that stages nothing, and where it moves the drift baseline. */
async function emptyReconcileLine(target: LandingTarget): Promise<string | undefined> {
  if (target.changeset.changes.length > 0) return undefined;
  const stamp = await reconciliationStamp(target.rootPath, target.changeset, target.model.codebaseRoot ?? target.rootPath);
  const from = target.model.manifest.reconciled?.code_commit;
  const to = stamp?.code_commit;
  return (
    `0 changes: records that the model matches the code it read, and moves the drift baseline ` +
    `${from ? `from ${from.slice(0, 7)} ` : ""}${to ? `to ${to.slice(0, 7)}` : "to the code's HEAD at landing"}.`
  );
}

/**
 * What the person should know before landing: an as-built changeset landing while the plan is
 * staged (the plan should land instead), evidence that something is still writing into it, and what
 * the landing leaves for them to link or rename ({@link landingLeftBehind}).
 */
export async function landingWarnings(
  target: LandingTarget,
  options: {
    preview?: boolean;
    planOfPart?: Changeset;
    afterCall?: AfterCall;
    /**
     * The model the changeset lands on, and the changeset as it stands there, where that isn't the project's own: a
     * preview of several lands on a copy. What git says is still read of the project (`target`).
     */
    on?: { model: Model; changeset: Changeset };
    landedEarlier?: ReadonlySet<string>;
  } = {}
): Promise<string[]> {
  const on = options.on ?? target;
  const uncommitted = await uncommittedCodeWarning(target);
  const asBuiltFirst = await asBuiltFirstWarning(target.manager, target.rootPath, target.changeset, options.landedEarlier);
  const stillWriting = await target.manager.writeActivityWarning(target.changeset);
  const recordsBehind = await verificationRecordBehindWarnings(target);
  // With keep-base, what lands leaves out the fields the base already changed, so those can't conflict.
  const lands = target.onConflict === "keep-base" ? await readChangesKeepingBase(on.model, on.changeset) : target.changeset;
  const conflicts = planConflictsWithBase(target.rootPath, lands);
  const unverified = await landingVerifyWarnings({ ...target, codebaseRoot: target.model.codebaseRoot ?? target.rootPath });
  // Several landings in one call: found here, said once they are all in (changesetCommitHandler).
  const args = { model: on.model, changeset: on.changeset, preview: options.preview, planOfPart: options.planOfPart };
  const leftBehind = options.afterCall
    ? await findLeftBehind(args).then(
        (found) => (options.afterCall!.leftBehind.push(found), []),
        (error) => [notChecked(error)]
      )
    : await landingLeftBehind(args);
  const tests = { manager: target.manager, model: target.model, changeset: target.changeset, planOfPart: options.planOfPart };
  const withoutSketch = options.afterCall
    ? await landingTestRange(tests).then(
        (range) => (range && options.afterCall!.testRanges.push({ id: target.changeset.id!, range }), []),
        (error) => [testsNotChecked(error)]
      )
    : await landingTestsWithoutSketch(tests);
  return [
    ...(uncommitted ? [uncommitted] : []),
    ...(asBuiltFirst ? [asBuiltFirst] : []),
    ...(conflicts ? [baseConflictsWarning(conflicts)] : []),
    ...unverified,
    ...recordsBehind,
    ...leftBehind,
    ...withoutSketch,
    ...(stillWriting ? [stillWriting] : []),
  ];
}

/**
 * Refuses while model files hold git conflict markers (#2240): the model reads without those files'
 * elements (a manifest with markers doesn't load at all), so neither a landing nor the check of a
 * landed plan can be trusted. Checked before anything reads the model, with the steps that finish the merge.
 */
export async function refuseWhileMergeConflicts(rootArg: string | undefined, changeset: string): Promise<void> {
  const refusal = await mergeConflictRefusal(await writeLockRoot(rootArg), changeset);
  if (!refusal) return;
  throw new CLIError(refusal, ErrorCategory.USER, [
    "Finish the merge as the message says, then call this again",
  ]);
}

/**
 * Finds the staged changeset to land and reads its drift, which never refuses the landing. Returns
 * a result instead when there is nothing to commit. Its callers refuse model files holding git
 * conflict markers first (refuseWhileMergeConflicts, #2240). Writes nothing, but for a reland: that
 * sets the changeset back to staged.
 */
export async function prepareLanding(
  args: { changeset: string; rootPath?: string; reland?: boolean; onConflict?: OnConflict }
): Promise<{ landing: LandingTarget } | { answer: Record<string, unknown> }> {
  // The cached model names the project; the commit runs on a fresh read, like the viewer's.
  // Merge markers are refused by the handlers, once, before anything here reads the model.
  await assertChangesetsExist(args.rootPath, [args.changeset]);
  const rootPath = (await loadModel(args.rootPath)).rootPath;
  const model = await Model.load(rootPath, { lazyLoad: false });
  const manager = new StagingAreaManager(model.rootPath, model);
  const changeset = await resolveChangeset(manager, args.changeset, "changeset");
  // Already landed is an answer, not a wrong name (#1441).
  if (changeset.status === "committed") {
    // A landing whose changes are not in the base (lost in a merge, say) says so and offers reland (#1662).
    const missing = changesMissingFromBase(model, changeset);
    if (missing.length === 0) return { answer: { ...(await alreadyLandedResult(model, changeset, undefined, args.reland === true)) } };
    if (!args.reland) return { answer: notInBaseResult(changeset, missing) };
    await setBackToStaged(model, changeset, missing.length);
  }
  if (changeset.status !== "staged") {
    throw new CLIError(`Changeset '${changeset.name}' is ${changeset.status}; only a staged changeset can be committed`, ErrorCategory.USER, [
      'Use "changeset_list" to find a staged changeset',
    ]);
  }
  // A record (verification or upgrade) never lands (StagingAreaManager.commit refuses it too).
  const purposeRefusal = await manager.landingRefusal(changeset);
  if (purposeRefusal) throw purposeRefusal;
  // A reconcile or bootstrap with nothing staged still lands: it records that the model matches the
  // code it read, and moves the drift baseline there (#1331). Any other purpose has nothing to land.
  if (changeset.changes.length === 0 && !(await landsEmpty(rootPath, changeset))) {
    const reconciling = RECONCILING_PURPOSES.includes((await purposeOf(rootPath, changeset)).purpose);
    const hold = reconciling ? await emptyLandingHold(rootPath, changeset) : undefined;
    return {
      answer: {
        id: changeset.id,
        name: changeset.name,
        status: "nothing-to-commit",
        stagedChanges: 0,
        ...(hold ? { note: `It stages nothing, and it can't land as the record that the model matches the code: ${hold}.` } : {}),
        // A plan that stages nothing is a change that touches no model element (#1778): it gets no changeset.
        ...(reconciling ? {} : { next: EMPTY_PLAN_NEXT }),
      },
    };
  }

  const hash = await manager.detectDrift(changeset.id, { onConflict: args.onConflict });
  return { landing: { rootPath, model, manager, changeset, hash, onConflict: args.onConflict } };
}

/** What to do with a plan that stages no change: the agent decides whether the model is missing something, then the changeset goes. */
const EMPTY_PLAN_NEXT =
  "This changeset stages no change. First check the model isn't missing something the change should have touched. " +
  "If it isn't, call changeset_discard and say in the PR that the model is unchanged: a changeset is for a change to the model, " +
  "and a change to behavior only needs none.";

/**
 * Sets a committed changeset back to staged for landing again (#1662). Its earlier landing records
 * stay until the new landing succeeds, which replaces them (landOne, #2240): a reland refused on the
 * way leaves the record of the landing that did happen.
 */
async function setBackToStaged(model: Model, changeset: Changeset, missing: number): Promise<void> {
  changeset.status = "staged";
  changeset.updateModified();
  await new StagedChangesetStorage(model.rootPath).save(changeset);
  console.error(`[mcp] ${changeset.name} set back to staged to land again: ${missing} change(s) were not in the base`);
}

/**
 * The removed landing records git tracks (#2240): their removal goes in the commit. One git never
 * tracked is simply gone, and naming it would make `git add` of filesToCommit fail on it.
 */
async function trackedOrRemoved(rootPath: string, removed: string[]): Promise<string[]> {
  if (removed.length === 0) return [];
  const tracked = await runGit(["ls-files", "--", ...removed], rootPath);
  if (!tracked.ok) return removed;
  const known = new Set(tracked.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
  return removed.filter((file) => known.has(file.split(path.sep).join("/")));
}

/** What a landing summary reports before the changeset lands. */
interface LandingSummary {
  warnings: string[];
  /** The landing summary: the preview's summary. */
  message: string;
  /** The overlaps the summary reports: how many there are, and how many of them it names. */
  overlaps: { total: number; named: number };
}

/**
 * Checks the landing with a dry run, so the preview never promises a commit that would fail, and
 * builds the summary. Writes nothing.
 */
export async function summarizeLanding(
  target: LandingTarget,
  toolName: string,
  /** The plan the changeset is a part of, when the preview is of a part. */
  planOfPart?: Changeset
): Promise<LandingSummary> {
  const { model, manager, changeset, hash } = target;
  let preExistingErrors = 0;
  try {
    const dryRun = await manager.commit(model, changeset.id, { dryRun: true, validate: true, onConflict: target.onConflict });
    preExistingErrors = dryRun.validation.preExistingErrors ?? 0;
  } catch (error) {
    throw commitError(error, planOfPart?.name ?? changeset.name, !!planOfPart);
  }
  const drift = await describeDriftSafely(target, toolName);
  const warnings = await landingWarnings(target, { preview: true, planOfPart });
  const { total, named } = overlapSummary(drift, OVERLAPS_NAMED_PER_KIND);
  const landsOn = await landsOnSentence(target.rootPath);
  const emptyLine = await emptyReconcileLine(target);
  const stagedRead = await AnnotationStore.forChangeset(manager.changesetPath(changeset.id!))
    .listWithProblems()
    .catch((error) => ({ annotations: [], problems: [`the staged annotations could not be read: ${getErrorMessage(error)}`] }));
  // A staged annotation that can't be read would not land: the summary says so.
  warnings.push(...stagedRead.problems.map((p) => `Staged annotation not landing: ${p}`));
  // The counts above are the plan's: with keep-base, an update can be left with nothing to land (#2337).
  const leftAsIs = (drift?.overlapping.elements ?? [])
    .filter(({ merge }) => merge && merge.plan.length === 0 && merge.conflicts.length === 0 && merge.kept?.some((k) => k.bothChanged))
    .map((element) => element.id);
  if (leftAsIs.length > 0) {
    warnings.push(`Left as the base has it, so nothing is written there (the base changed every field the plan did): ${leftAsIs.join(", ")}.`);
  }
  const verified = await verifiedWith(target.rootPath, changeset.id!);
  const message = landingSummaryText(changeset, drift, hash, preExistingErrors, warnings, emptyLine, stagedRead.annotations, verified);
  return {
    warnings,
    // The branch is named in the summary (#1422).
    message: landsOn ? message.replace("\n\n", () => `\n${landsOn}\n\n`) : message,
    overlaps: { total, named },
  };
}

const onConflictField = z
  .enum(ON_CONFLICT)
  .optional()
  .describe(
    "What to do with a field both the plan and the base changed. \"refuse\" (default): nothing lands, and the refusal names each field " +
      "with both values. \"keep-base\": the base's value stays for that field and the plan's other fields still land, for a plan " +
      "landing after the slices built from it; the result names each value kept beside the plan's (kept, bothChanged). Adds of " +
      "elements and links the base already has are skipped either way, and deletes are not affected. It applies to every " +
      "changeset in the call: of several, the one landed first stands, so land what was built before the plan."
  );

const inputSchema = {
  changeset: changesetArgument("Changeset ID or name to land. It need not be the active changeset. Give this or changesets.", { minLength: 1 }),
  changesets: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe(
      "Several changesets to land in this order (IDs or names), stopping at the first one refused: the ones before it " +
        "stay landed. Each is checked against the base as the ones before it left it."
    ),
  ...partFields,
  onConflict: onConflictField,
  relayout: z
    .literal("with-landing")
    .optional()
    .describe(
      "Deprecated and ignored: a landing changes only the entries it touches in each model file, never re-laying out a whole file dr can read entry by entry, " +
        "so there is nothing to accept (#2118). project_upgrade with relayout: true sorts and lays out whole files, as a commit of its own."
    ),
  reland: z
    .boolean()
    .optional()
    .describe(
      "For a changeset marked landed whose changes are not in the base model (the answer says so): set it back to staged and land it again. " +
        "The new landing record replaces the changeset's earlier one, whose removal is in filesToCommit."
    ),
  force: z
    .boolean()
    .optional()
    .describe("Deprecated and ignored: drift does not refuse a commit (a field both sides changed is refused whatever this says), so there is nothing to force."),
  rootPath: rootPathSchema,
};

export type ChangesetCommitArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/** Refuses the arguments that say something about a part's links, on a call that chooses no part: the whole plan would land. */
function refusePartOnly(args: Pick<PartArgs, "crossing" | "leaveStaged">): void {
  const given = args.crossing ? "crossing" : args.leaveStaged?.length ? "leaveStaged" : undefined;
  if (!given) return;
  throw refusal(`${given} is about the links of a part of the plan, and no part is chosen.`, [
    `Choose the part with ids, milestone or withSourceReference, or leave ${given} out`,
  ]);
}

/** The changeset names a call asks to land, in order, each once. */
function requestedNames(args: { changeset?: string; changesets?: string[] }): string[] {
  const names = [...(args.changeset ? [args.changeset] : []), ...(args.changesets ?? [])];
  return [...new Set(names)];
}

/** What landing one changeset gives, in the shape changeset_commit returns for a single changeset. */
export type LandedChangeset = Record<string, unknown> & { status: string; name: string; filesToCommit?: string[]; warnings?: string[] };

/**
 * What a landing wrote and what it met, from its result: what changeset_commit answers, and what the preview of
 * several foretells of each by landing it on a copy (`preview`, whose words say "would").
 */
export function landedFields(result: CommitResult, current: Changeset, options: { preview?: boolean } = {}) {
  const { byOperation, total, stagedEntries, layers } = summarizeChangeset(current);
  const would = options.preview;
  // What the base overlapped when this landed, read by the commit before it applied the changes.
  // Every overlap is named once it has landed, as no other call can list them then.
  const landedOver = result.driftDetail ? overlapKinds(result.driftDetail) : [];
  // The updates that met an element the base had edited (#2072): which fields landed, which stayed the base's.
  const merged = (result.merged ?? []).map(mergedFields);
  const kept = keptHint(result.merged ?? [], would ? "before" : "after");
  const keptOverPlan = merged.some((one) => one.kept?.some((entry) => entry.bothChanged));
  const overlapTotal = landedOver.reduce((n, kind) => n + kind.items.length, 0);
  return {
    counts: {
      changes: total,
      // An older version stacked updates of one element: `committed` counts each entry it applied.
      ...(stagedEntries > total ? { stagedEntries } : {}),
      byOperation,
      layers,
      committed: result.committed,
      skipped: result.skipped ?? 0,
      // Every one: a landed changeset's skips can't be read again anywhere else.
      ...(result.skippedDetails?.length ? { skippedDetails: result.skippedDetails } : {}),
      failed: result.failed,
      preExistingErrors: result.validation.preExistingErrors ?? 0,
    },
    overlapped: {
      ...(result.driftWarning
        ? {
            drift: {
              landedOver:
                overlapTotal > 0
                  ? `The base ${would ? "overlaps" : "overlapped"} ${overlapTotal} staged change(s); the changeset ${would ? "would land, and do" : "landed, and did"} this about each kind.`
                  : `The base had changed under this changeset and what it overlapped could not be listed; the changeset ${would ? "would land" : "landed"} all the same.`,
              total: overlapTotal,
              ...(result.driftDetail?.notChecked ? { notChecked: result.driftDetail.notChecked.sentence } : {}),
              ...(overlapTotal > 0
                ? {
                    kinds: landedOver.map((kind) => ({
                      reason: kind.reason,
                      of: kind.of,
                      count: kind.items.length,
                      consequence: kind.consequence,
                      // A preview names the first of a kind, as the preview of one does.
                      items: would ? kind.items.slice(0, OVERLAPS_NAMED_PER_KIND) : kind.items,
                    })),
                  }
                : {}),
            },
          }
        : {}),
      ...(merged.length > 0
        ? {
            merged: {
              note:
                `The base edited these elements after the plan was staged: only the fields the plan changed ${would ? "would land" : "landed"}, and the base's other fields ${would ? "would stay" : "stayed"}.` +
                (keptOverPlan ? ` So ${would ? "would" : "did"} each field both changed, as onConflict: "keep-base" asks: kept marks them bothChanged.` : "") +
                (kept ? ` ${kept}` : ""),
              elements: merged,
            },
          }
        : {}),
    },
  };
}

/** Lands one changeset: its answer when there is nothing to land, else the landing's result. Throws a refusal. */
export async function landOne(
  name: string,
  rootArg: string | undefined,
  forceIgnored: boolean,
  options: { relayout?: "with-landing"; reland?: boolean; planOfPart?: Changeset; afterCall?: AfterCall; onConflict?: OnConflict } = {}
): Promise<LandedChangeset> {
  // A process whose installed CLI changed under it would land with the old code: refuse before the
  // person is asked anything (#1427). Only the landing is guarded: the preview writes nothing, so it
  // answers on old code too (#2181). Only the central process has the guard on.
  await assertRunningCodeInstalled();
  const prepared = await prepareLanding({ changeset: name, rootPath: rootArg, reland: options.reland, onConflict: options.onConflict });
  if ("answer" in prepared) return prepared.answer as LandedChangeset;
  const target = prepared.landing;
  const { rootPath, changeset } = target;
  const warnings = await landingWarnings(target, { planOfPart: options.planOfPart, afterCall: options.afterCall });
  // A landing writes each layer file per entry, so it never re-lays out a whole file and is never
  // refused for one (#2118): relayout: "with-landing" is accepted and ignored.

  // Hold the project's write lock from the fresh read through the landing: no other tool's write
  // lands between them, and none saves a model it read before the landing over it.
  const locked = await withProjectWriteLock(rootPath, async () => {
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    // What lands is what is on disk now: a write staged since the first read lands with it, so the
    // counts and files below come from this read, and a changeset landed meanwhile (the viewer's
    // Apply) is an answer, not a failure (#1441).
    const current = await manager.load(changeset.id);
    if (!current) throw refusal(`Changeset '${changeset.name}' is gone.`, ['Use "changeset_list" to find a staged changeset']);
    if (current.status === "committed") return { already: await alreadyLandedResult(model, current, undefined, options.reland === true) };
    // In the central process, the checkout's open viewers see the commit's progress (issue 1361).
    const progress = createCommitProgressReporter(model.rootPath, changeset.id);
    let landed;
    try {
      // Checked once for the whole commit: a CLI change partway through never half-lands it (#1427).
      landed = await withRunningCodeChecked(() =>
        manager.commit(model, changeset.id, { validate: true, onProgress: progress.onProgress, onConflict: options.onConflict })
      );
    } catch (error) {
      progress.fail();
      throw commitError(error, options.planOfPart?.name ?? changeset.name, !!options.planOfPart);
    }
    // The changeset is landed from here on: a failure now is a warning, never "not landed".
    // A reland's landing replaces the plan's earlier records (#2240); a first landing has none.
    // A record holds a name and no id: while two changesets share the name, whose it is can't be told,
    // and every record stays (#2738).
    let replacedLandings: string[] = [];
    let keptLandings: string[] = [];
    let replaceError: string | undefined;
    if (landed.landingFile) {
      try {
        const shared = changesetsNamed(await manager.listMetadata(), changeset.name).length > 1;
        const earlier = await removeLandingsOf(rootPath, changeset.name, {
          keep: landed.landingFile,
          restamped: Boolean(landed.reconciled),
          since: current.created,
          dryRun: shared,
        });
        if (shared) keptLandings = earlier;
        else replacedLandings = await trackedOrRemoved(rootPath, earlier);
      } catch (error) {
        replaceError = getErrorMessage(error);
      }
    }
    progress.phase("reloading");
    let reloadError: string | undefined;
    try {
      await reloadModel(rootArg);
    } catch (error) {
      reloadError = getErrorMessage(error);
    } finally {
      progress.finish();
    }
    return { result: landed, model, current, reloadError, replacedLandings, replaceError, keptLandings };
  });
  if ("already" in locked) return locked.already as unknown as LandedChangeset;
  const { result, model, current, reloadError, replacedLandings, replaceError, keptLandings } = locked;
  if (keptLandings.length > 0) {
    warnings.push(keptLandingsWarning(current.name, keptLandings));
  }
  if (replaceError) {
    warnings.push(`The changeset landed, but its earlier landing records could not be removed (${replaceError}): remove them from documentation-robotics/model/landings/ by hand.`);
  }
  const fields = landedFields(result, current);
  const verified = await verifiedWith(rootPath, changeset.id!);
  if (reloadError) {
    warnings.push(`The changeset landed, but the server's cached model could not be reloaded (${reloadError}); model_reload re-reads it.`);
  }
  if (result.deactivationError) {
    warnings.push(
      `The changeset was committed, but its active-changeset marker could not be cleared (${result.deactivationError}). ` +
        "The marker is ignored, since a committed changeset is never the active one: reads show the base model, and " +
        "writes aimed at the changeset are refused. changeset_deactivate removes the marker once the cause is fixed."
    );
  }
  if (forceIgnored) {
    warnings.push("force is deprecated and was ignored: drift does not refuse a landing, so there is nothing to force.");
  }
  return {
    id: changeset.id,
    name: changeset.name,
    status: "committed",
    intent: changeset.description?.trim() || undefined,
    ...(verified ? { verifiedWith: verified } : {}),
    ...fields.counts,
    deactivated: result.deactivated,
    ...(result.annotationsLanded ? { annotationsLanded: result.annotationsLanded } : {}),
    ...fields.overlapped,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(result.annotationsWarning ? { annotationsWarning: result.annotationsWarning } : {}),
    // The landing's own writes (the record, the annotations, the as-built records it marked recorded) are
    // named by what it reported; the rest is the changes' files, as the preview names them (#2188).
    filesToCommit: await filesToCommit(rootPath, current, {
      landingFile: result.landingFile,
      annotationsLanded: Boolean(result.annotationsLanded),
      recordedChangesetIds: result.recordedChangesetIds,
      replacedLandings,
    }).catch(() => [path.join("documentation-robotics")]),
    // The plan's as-built records are now recorded (#2297): say what their folders in filesToCommit are for.
    ...(result.recordedChangesetIds?.length
      ? {
          recordedAsBuilt: {
            changesets: result.recordedChangesetIds,
            note:
              "The plan's as-built record(s) moved from staged to recorded: they never land. Their folders under documentation-robotics/changesets/ " +
              "are in filesToCommit: commit them with the plan, as the record of what was verified. One you don't want kept: changeset_discard it and leave its folder out.",
          },
        }
      : {}),
    // A reland replaces the plan's earlier landing record (#2240): its removal goes in the commit too.
    ...(replacedLandings.length
      ? {
          replacedLandings: {
            files: replacedLandings,
            note: "This reland removed the plan's earlier landing record(s), so the model records one landing of it: commit their removal (git add stages a deleted file).",
          },
        }
      : {}),
    // Only an as-built landing reconciles the model with the code (code drift in project_status).
    ...(result.reconciled
      ? {
          reconciled: result.reconciled,
          codeDrift:
            "This as-built landing reconciles the model with the code: once documentation-robotics/ is committed, " +
            "project_status counts code drift from that commit.",
        }
      : model.manifest.reconciled
        ? {
            codeDrift:
              "Landing a plan doesn't reconcile the whole model with the code: project_status still counts code drift from " +
              `the last as-built landing, "${model.manifest.reconciled.changeset}", less the files a verified plan covers once it ` +
              "lands committed with its kept as-built record (#2447). On a branch it counts the branch's own " +
              "part apart (codeDrift.branch.sinceBase), which this PR's codebase_extract since its base and changeset_verify cover; " +
              "drift from before the branch left its base clears only with one reconcile on the base branch, a session of its own.",
          }
        : {
            // No as-built landing recorded: project_status falls back to the last model commit that
            // isn't a spec migration, so committing this landing does reset drift.
            codeDrift:
              "This model has no as-built landing recorded, so project_status counts code drift from the last model " +
              "commit: once documentation-robotics/ is committed, drift is counted from there, though a plan isn't " +
              "checked against the code. Landing a bootstrap or a kept as-built changeset from codebase_extract " +
              "records a reconciliation; after that, landing a plan no longer resets drift.",
          }),
  };
}

/** Said when a landing removes no earlier record of its name, because two changesets have it. */
export function keptLandingsWarning(name: string, kept: string[]): string {
  return (
    `Another changeset is also named '${name}', so no landing record was removed: a record holds a name and no id. ` +
    `If one of these is an earlier landing of this changeset, remove it by hand: ${kept.join(", ")}.`
  );
}

/** One line of the summary of a call that landed several changesets, or of the preview of one. */
export function landedLine(landed: LandedChangeset): string {
  if (landed.status === "committed" || landed.status === "ready-to-commit") {
    const preview = landed.status === "ready-to-commit";
    const counts = Object.entries((landed.byOperation as Record<string, number>) ?? {})
      .map(([type, n]) => `${n} ${OPERATION_LABELS[type] ?? type}`)
      .join(", ");
    const drift = landed.drift as { total?: number } | undefined;
    const overlaps = drift?.total ? `; the base ${preview ? "overlaps" : "overlapped"} ${drift.total} staged change(s)` : "";
    return `${landed.name}: ${preview ? "would land" : "landed"}, ${landed.changes} change(s)${counts ? ` (${counts})` : ""}${overlaps}.`;
  }
  return `${landed.name}: ${landed.status}.`;
}

/** Where a call landing several stopped: the refused changeset, and what its refusal says. */
export interface StoppedAt {
  changeset: string;
  error: string;
  suggestions: string[];
}

/**
 * Lands each of `names` in order with `one`, stopping at the first refusal: the first's is the call's
 * error, and a later one leaves the earlier ones reported. The preview of several runs the same.
 */
export async function inOrder(
  names: string[],
  one: (name: string, before: readonly LandedChangeset[]) => Promise<LandedChangeset>
): Promise<{ landed: LandedChangeset[]; stopped?: StoppedAt }> {
  const landed: LandedChangeset[] = [];
  for (const name of names) {
    try {
      landed.push(await one(name, landed));
    } catch (error) {
      if (landed.length === 0) throw error;
      const cli = error instanceof CLIError ? error : undefined;
      return { landed, stopped: { changeset: name, error: getErrorMessage(error), suggestions: cli?.suggestions ?? [] } };
    }
  }
  return { landed };
}

/**
 * The warnings that wait until every landing of a call is in `after`, put on the changesets they are
 * of. `paths` is the project whose files and git are read, where `after` is a copy of its model.
 */
export async function sayAfterCall(after: Model, found: AfterCall, landed: LandedChangeset[], status: string, paths: Model = after): Promise<void> {
  // Later landings first: what two of them introduced is said by the last.
  const said = new Set<string>();
  for (const each of [...found.leftBehind].reverse()) {
    const one = landed.find((l) => l.id === each.changeset.id && l.status === status);
    if (!one) continue;
    const warnings = await stillLeftBehind(after, each, said);
    if (warnings.length > 0) one.warnings = [...(one.warnings ?? []), ...warnings];
  }
  // The tests of the branch, once: any of the landings may hold a case's sketch.
  const last = [...landed].reverse().find((l) => l.status === status);
  const ranges = found.testRanges.filter(({ id }) => landed.some((l) => l.id === id && l.status === status)).map((r) => r.range);
  if (last && ranges.length > 0) {
    const warnings = await builtFromBase(after)
      .then((base) => testsWithoutSketchWarnings(paths, ranges, base.elements))
      .catch((error) => [testsNotChecked(error)]);
    if (warnings.length > 0) last.warnings = [...(last.warnings ?? []), ...warnings];
  }
}

/** What a call that chooses a part of more than one changeset is refused with. */
export function assertPartOfOne(args: PartArgs, names: string[]): void {
  if (!choosesPart(args)) return refusePartOnly(args);
  if (names.length === 1) return;
  throw refusal("A part of a plan lands from one changeset: give changeset (and no other), with ids, milestone or withSourceReference.", [
    "Land the whole of several changesets with changesets, or one part at a time",
  ]);
}

/**
 * changeset_commit given no changeset (#2528). It lands none by default, since landing writes the
 * model and no other call takes it back: the refusal names the active changeset and the call that
 * lands it, or for a record, which never lands, the call that lands its plan.
 */
async function unnamedLandingRefusal(args: ChangesetCommitArgs): Promise<CLIError> {
  const head = "Name the changeset to land (changeset, or changesets for several): none is landed by default, since no other call takes a landing back.";
  const list = 'Use "changeset_list" to find a staged changeset';
  // The arguments that mean something to the call as sent again, the changeset named in front.
  const { changeset: _changeset, changesets: _changesets, force: _force, relayout: _relayout, ...rest } = args;
  try {
    const model = await loadModel(args.rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);
    const activeId = await manager.getActiveId();
    const active = activeId ? await manager.load(activeId) : null;
    if (!active) return refusal(`${head} No changeset is active.`, [list]);
    const metadata = await manager.listMetadata();
    const named = (changeset: { id?: string; name: string }) => (changesetsNamed(metadata, changeset.name).length > 1 ? changeset.id! : changeset.name);
    const call = (tool: string, changeset: string, given: Record<string, unknown> = rest) => `${tool} ${JSON.stringify({ changeset, ...given })}`;
    const record = await manager.landingRefusal(active);
    if (record) {
      const plan = record instanceof VerificationRecordLandingError && record.plan ? await manager.load(record.plan.id) : null;
      return refusal(
        `${head} The active changeset, "${active.name}", is a record, which is never landed.`,
        plan?.status === "staged" ? [`To land the plan it verifies, "${plan.name}": ${call("changeset_commit", named(plan))}`, list] : [list]
      );
    }
    const { reland: _reland, ...read } = rest;
    return refusal(`${head} The active changeset is "${active.name}".`, [
      `To land it: ${call("changeset_commit", named(active))}`,
      `To check it first: ${call("changeset_commit_preview", named(active), read)}`,
      list,
    ]);
  } catch (error) {
    // A model that doesn't load (merge conflict markers, say) leaves the active one unnamed.
    console.error(`[mcp] changeset_commit could not read the active changeset: ${getErrorMessage(error)}`);
    return refusal(head, [list]);
  }
}

export async function changesetCommitHandler(
  args: ChangesetCommitArgs,
  _context?: McpToolContext
): Promise<CallToolResult> {
  return runTool(async () => {
    if (isChangesetOnly()) {
      throw refusal(
        `This session can't commit a changeset: it is in changeset-only mode (${CHANGESET_ONLY_ENV}), ` +
          "where no person is in the conversation to ask for it.",
        ["Tell the user the changeset is ready to land", ...otherWaysToLand(await landingLink({ changeset: requestedNames(args)[0] ?? "", rootPath: args.rootPath }))]
      );
    }
    const names = requestedNames(args);
    if (names.length === 0) throw await unnamedLandingRefusal(args);
    assertPartOfOne(args, names);
    const part = choosesPart(args);
    const forceIgnored = args.force !== undefined;
    let forceWarned = false;
    await refuseWhileMergeConflicts(args.rootPath, names.join(", "));

    // Dependencies in order, and how the changesets overlap each other, read before the first lands.
    // A part is checked by the elements it needs instead (landPart, #2167): a plan it depends on
    // may have landed only in parts.
    const preModel = await loadModel(args.rootPath);
    const preManager = new StagingAreaManager(preModel.rootPath);
    if (!part) await assertDependenciesInOrder(preManager, names);
    const overlapsBefore = names.length > 1 ? await overlapsForLanding(preManager, names, preModel) : undefined;
    const found: AfterCall = { leftBehind: [], testRanges: [] };
    const { landed, stopped } = await inOrder(names, async (name) => {
      const one = part
        ? await landPart({ ...args, changeset: name }, forceIgnored && !forceWarned)
        : await landOne(name, args.rootPath, forceIgnored && !forceWarned, { relayout: args.relayout, reland: args.reland, afterCall: names.length > 1 ? found : undefined, onConflict: args.onConflict });
      if (one.status === "committed") forceWarned = true;
      return one;
    });

    const after = await loadModel(args.rootPath);
    await sayAfterCall(after, found, landed, "committed");

    const landedOn = await landsOnSentence(after.rootPath);
    const files = [...new Set(landed.flatMap((one) => one.filesToCommit ?? []))].sort();
    const next =
      files.length > 0
        ? `Commit these with the code, so the pull request shows what landed (the changeset folder is among them): ${files.join(", ")}.`
        : undefined;
    const base = landedOn ? { landedOn: landedOn.replace("Lands on", "Landed on") } : {};

    // One changeset asked for: its result, flat.
    if (names.length === 1) {
      const [only] = landed;
      return jsonResult({ ...only, ...base, ...(next && only.status === "committed" ? { next } : {}) });
    }
    const notAttempted = names.slice(landed.length + (stopped ? 1 : 0));
    return jsonResult({
      status: stopped ? "stopped" : landed.some((one) => one.status === "committed") ? "committed" : "nothing-landed",
      ...base,
      summary: [
        ...landed.map(landedLine),
        ...(stopped ? [`${stopped.changeset}: not landed. ${stopped.error}`] : []),
        ...(notAttempted.length > 0 ? [`Not attempted: ${notAttempted.join(", ")}.`] : []),
        ...(overlapsBefore ? [overlapsBefore.overlaps.note] : []),
      ],
      landed,
      ...(overlapsBefore ?? {}),
      ...(stopped ? { stoppedAt: stopped } : {}),
      ...(notAttempted.length > 0 ? { notAttempted } : {}),
      filesToCommit: files,
      ...(next ? { next } : {}),
    });
  });
}

export const changesetCommitTool: McpToolDefinition<typeof inputSchema> = {
  name: "changeset_commit",
  description:
    "Land one or several staged changesets: write their changes to the base model and mark them committed. A landing changes only the " +
    "entries it touches in each model file, in id order in a sorted file and in place in one not yet sorted; it never re-lays out a whole " +
    "file dr can read entry by entry (relayout is ignored). A changeset marked landed whose changes are not in the base answers landed-not-in-base and offers reland: true, whose landing replaces the earlier landing record. Model files a git merge left with conflict markers refuse it, with the steps that finish the merge. Call it " +
    "when the user asks to land the change; git and the pull request are the gate, not a dialog or a token. Give " +
    "changeset (never defaulted), or changesets to land several in order (stopping at the first refusal; the ones before it stay " +
    "landed). Validation errors the changeset introduces refuse it, as do changeset-only sessions (DrBot) and " +
    "verification and upgrade records. Drift does not, with one exception: a drifted changeset lands, and the result says what the base " +
    "overlapped and what landing did about it (force is ignored). An update to an element the base edited after the plan was " +
    "staged lands only the fields the plan changed, on the base's edit; it is refused, writing nothing, only when an edit or a link would reach another element than its own or be lost with one that is moved or replaced " +
    "(the refusal names both and how to settle it, with keep-base too), or the plan and the base both changed the same field (send that field again with model_update: it is then read as changed from the base's value). " +
    "onConflict: \"keep-base\" lands it instead, keeping the base's value for those fields only and landing the plan's others, as a plan landing after " +
    "the slices built from it should. A changeset's dependsOn must have landed, or come " +
    "earlier in the same call: otherwise it is refused before anything lands. With several changesets the result also " +
    "says how they overlap each other (changeset_overlaps lists them all). The result gives each changeset's counts and " +
    "layers, the branch it landed on, and filesToCommit: the model files and the changeset folders to commit with " +
    "the code. changeset_commit_preview is the read-only dry run. A landing says what it was checked against: verifiedWith names what the plan's last verify compared it with, and a plan with no verify on record, whose last one failed or found none of it, or with changes staged since it, lands with a warning naming what to run (never a refusal; none when the branch changes no code). A plan changing what the base branch changed since this branch left it lands with a warning naming the elements that will conflict. A plan whose latest verification record was read at another commit or base than the branch has now lands with a warning naming both (it holds nothing; extract again if you want the record current). An as-built record that names no plan is tied to the plan and kept with it when the branch added that plan and no other; otherwise a warning names it and the call that ties it. It also warns, never refusing, about elements it gave a name that no longer gives their id (renameId: true renames one) and test case sketches it added that no coverage target composes (with the call that links them); changeset_commit_preview says both while the fix can still go into the plan. To land part of a plan (what is built, the rest " +
    "still planned), choose the part with ids, milestone (a milestone's elements) and/or withSourceReference " +
    "(the elements tied to code): the part lands as its own committed changeset and stays out of the plan, which " +
    "stays staged with the rest. Staged links between the part and an element it does not take cross the boundary: " +
    "the landing refuses and lists them unless crossing says \"include\" (far ends land too) or \"leave\" (links stay staged). " +
    "A link between elements the model will have lands with the part unless leaveStaged names it (check the preview's linksToBase).",
  inputSchema,
  writes: () => true,
  handler: changesetCommitHandler,
};

const previewInputSchema = {
  changeset: changesetArgument("Changeset ID or name to land. Defaults to the active changeset, unless changesets names some.", { minLength: 1 }),
  changesets: z.array(z.string().min(1)).min(1).optional().describe("Several, previewed as changeset_commit would land them in this order."),
  ...partFields,
  onConflict: onConflictField,
  force: z.boolean().optional().describe("Deprecated and ignored: drift does not refuse a commit, and force does not land a field both the plan and the base changed."),
  rootPath: rootPathSchema,
};

export type ChangesetCommitPreviewArgs = z.infer<z.ZodObject<typeof previewInputSchema>>;

export async function changesetCommitPreviewHandler(
  rawArgs: ChangesetCommitPreviewArgs,
  _context?: McpToolContext
): Promise<CallToolResult> {
  return runTool(async () => {
    const names = requestedNames(rawArgs);
    // The preview defaults to the active changeset (#2071); landing stays explicit in changeset_commit.
    const args = { ...rawArgs, changeset: names[0] ?? (await namedOrActiveChangeset(rawArgs.rootPath, undefined, "changeset_commit_preview")) };
    await refuseWhileMergeConflicts(args.rootPath, names.length > 0 ? names.join(", ") : args.changeset);
    assertPartOfOne(args, names.length > 0 ? names : [args.changeset]);
    if (names.length > 1) return previewSeveral(names, args);
    if (choosesPart(args)) return previewPart(args);
    const prepared = await prepareLanding(args);
    if ("answer" in prepared) return jsonResult(prepared.answer);
    const { changeset, hash } = prepared.landing;
    const { message, overlaps } = await summarizeLanding(prepared.landing, "changeset_commit_preview");
    const landsOn = await landsOnSentence(prepared.landing.rootPath);
    const stillWriting = await prepared.landing.manager.writeActivityWarning(changeset);
    return jsonResult({
      id: changeset.id,
      name: changeset.name,
      status: "ready-to-commit",
      ...(landsOn ? { landsOn } : {}),
      ...(stillWriting ? { stillWriting } : {}),
      // The CLI that lands it, stamped as the manifest's cli_version (#1427).
      cliVersion: getCliVersion(),
      // Drift is in the summary; it does not stop the landing.
      drifted: hash.isDrifted,
      summary: message,
      // The true count, and how many of them the summary names (every kind is in it either way).
      overlaps,
      // What landing would put in the commit: the model files and the changeset's folder.
      filesToCommit: await previewFilesToCommit(prepared.landing.rootPath, changeset, prepared.landing.manager),
      filesToCommitNote: "The landing record's name has the landing's time in it, so it is a pattern here (<landing time>): not a path to git add. changeset_commit names the real file.",
      ...(overlaps.named < overlaps.total
        ? {
            more:
              `The summary names ${overlaps.named} of the ${overlaps.total} overlaps. ${everyOverlapCall(changeset.name)} ` +
              "names every one: read them, and tell the user what the rest are.",
          }
        : {}),
      next: isChangesetOnly()
        ? "This session can't commit (changeset-only mode). Tell the user it is ready; they land it in the viewer with Apply." +
          (args.onConflict === "keep-base"
            ? " Apply has no keep-base, so it refuses a plan with a field both changed: that one lands from a session that can commit."
            : "")
        : `When the user asks to land it, call changeset_commit${args.onConflict === "keep-base" ? ' with onConflict: "keep-base"' : ""}.`,
    });
  });
}

export const changesetCommitPreviewTool: McpToolDefinition<typeof previewInputSchema> = {
  name: "changeset_commit_preview",
  description:
    "Check a staged changeset for landing without writing anything (changeset, its id or name; default the active changeset: changeset_commit never defaults, it lands the one it names; changesets: [...] answers for several landed in that order, as changeset_commit would, by landing them on a copy): validation and the landing summary (intent, " +
    "counts, layers, and drift: the true count of staged changes the base overlaps, and for every kind of overlap " +
    "what landing does about it; when a kind has many it names the first and says where the rest are), and the " +
    "files the landing would put in the commit. Drift does not stop a landing, except a field both the plan and the base changed (the preview is refused, naming it with both values; onConflict: \"keep-base\" previews and lands keeping the base's value for it); an update to an element the base edited lands only the fields the plan changed. A read-only dry run: it returns no " +
    "token and changeset_commit needs none. A changeset already landed is answered with status 'already-landed' " +
    "(when, its files, whether git has them): nothing to do. Its warnings are the landing's: no verify on record (or a last one that failed or found nothing, or changes staged since it), a latest as-built record that is behind, an as-built record that names no plan, what the base branch changed since this branch left it that the plan changes too; elements it gives a name that no longer gives their id, each with the rename that fixes it, and test case sketches it adds that no coverage target composes, with the call that links them (each a count and the first few, and how to read the rest). With keep-base it also warns of each element it would leave unwritten, which the landing lists as skipped. stillWriting says when something writes into it now, " +
    "or another process staged into it moments ago. With ids, milestone or withSourceReference it previews landing that part " +
    "of the plan: what lands and what stays staged, and the staged links that cross the boundary (listed; the landing " +
    "refuses them unless crossing is \"include\" or \"leave\"), checked as the part's own landing. linksToBase lists the links it takes to elements " +
    "it doesn't land: check each against the code, and keep one that isn't built in leaveStaged.",
  inputSchema: previewInputSchema,
  writes: () => false,
  handler: changesetCommitPreviewHandler,
};
