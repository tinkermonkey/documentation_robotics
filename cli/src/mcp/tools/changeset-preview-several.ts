/**
 * The preview of several changesets (#2686): what changeset_commit with the same list would do. Each
 * is landed, in order, with the real landing on a throwaway copy of the model, so what the answer
 * says of each (what is written and skipped, what the base and the ones before it overlap, the
 * validation, where the call stops) comes from the code that then lands them. What reads git is read
 * of the project, which nothing here writes.
 */

import { constants, copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Model } from "../../core/model.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { isChangesetOnly } from "../../core/changeset-only-guard.js";
import type { OnConflict } from "../../core/landing-merge.js";
import { verifiedWith } from "../../core/verify-note.js";
import { withRunningCodeGuardSuspended } from "../../utils/running-code.js";
import { getCliVersion } from "../../utils/spec-version.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../../utils/errors.js";
import { TEMP_FILE } from "../../utils/file-io.js";
import { removeLandingsOf } from "../../core/landings.js";
import { changesetsNamed } from "../../core/changeset-lookup.js";
import { StagedChangesetStorage } from "../../core/staged-changeset-storage.js";
import { landsOnSentence } from "./central-viewer.js";
import {
  commitError,
  inOrder,
  keptLandingsWarning,
  landedFields,
  landedLine,
  landingWarnings,
  prepareLanding,
  sayAfterCall,
  type AfterCall,
  type LandedChangeset,
} from "./changeset-commit.js";
import { alreadyLandedResult, changesMissingFromBase, notInBaseResult, previewFilesToCommit } from "./changeset-landed.js";
import { assertDependenciesInOrder, overlapsForLanding } from "./changeset-landing-check.js";
import { resolveChangeset } from "./changeset-shared.js";
import { jsonResult, loadModel, withProjectWriteLock } from "./shared.js";

/** The entries of a plan's long lists the answer names; their counts are said whole. */
const LISTED = 10;

export interface PreviewSeveralArgs {
  rootPath?: string;
  onConflict?: OnConflict;
}

/** Copies a folder's files, following every link, so nothing written to the copy reaches the original. */
async function copyFolder(from: string, to: string, wanted: (relative: string[]) => boolean, relative: string[] = []): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const at = [...relative, entry.name];
    if (!wanted(at)) continue;
    const source = path.join(from, entry.name);
    const kind = entry.isSymbolicLink() ? await stat(await realpath(source)).catch(() => null) : entry;
    if (!kind) continue;
    if (kind.isDirectory()) await copyFolder(source, path.join(to, entry.name), wanted, at);
    // A clone where the filesystem has one (APFS), so a large model costs little.
    else await copyFile(source, path.join(to, entry.name), constants.COPYFILE_FICLONE);
  }
}

/**
 * Copies into `folder` what a landing reads: documentation-robotics/ and the local records a landing infers an older
 * changeset's purpose from (.dr/analyzers/extract/). Left out: locks and half-written files, and the base snapshot
 * (base-index.json, most of a long history's size) of a finished changeset that isn't one to land, which only the
 * drift of a changeset being landed reads.
 */
async function copyToLandOn(rootPath: string, folder: string, landing: ReadonlySet<string>): Promise<void> {
  const finished = new Set(
    (await new StagedChangesetStorage(rootPath).listStatuses()).filter(({ id, status }) => status !== "staged" && !landing.has(id)).map(({ id }) => id)
  );
  const passing = (name: string) => name.endsWith(".lock") || TEMP_FILE.test(name);
  await copyFolder(path.join(rootPath, "documentation-robotics"), path.join(folder, "documentation-robotics"), (at) => {
    const name = at.at(-1)!;
    return !passing(name) && !(at[0] === "changesets" && name === "base-index.json" && finished.has(at[1]));
  });
  const records = [".dr", "analyzers", "extract"];
  const names = new Set(["pending.json", ...[...landing].map((id) => `${id.replace(/[^\w.-]/g, "_")}.json`)]);
  await copyFolder(path.join(rootPath, ...records), path.join(folder, ...records), ([name, ...rest]) => rest.length === 0 && names.has(name)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}

/** A changeset-only session can't write the model, the copy included: refused before anything is copied. */
function assertCanRehearse(names: string[], args: PreviewSeveralArgs): void {
  if (!isChangesetOnly()) return;
  const alone = (changeset: string) =>
    `changeset_commit_preview ${JSON.stringify({ changeset, ...(args.onConflict ? { onConflict: args.onConflict } : {}), ...(args.rootPath ? { rootPath: args.rootPath } : {}) })}`;
  throw new CLIError(
    "This session is changeset-only, and previewing several changesets means landing them on a copy of the model, which such a session can't do. " +
      "Preview each alone: that answer doesn't count the ones before it.",
    ErrorCategory.USER,
    names.map((name) => `Call ${alone(name)}`)
  );
}

export async function previewSeveral(names: string[], args: PreviewSeveralArgs): Promise<CallToolResult> {
  assertCanRehearse(names, args);
  const project = await loadModel(args.rootPath);
  const manager = new StagingAreaManager(project.rootPath, project);
  await assertDependenciesInOrder(manager, names);
  const overlapsBefore = await overlapsForLanding(manager, names, project, { preview: true });
  const ids = await Promise.all(names.map((name) => manager.resolve(name).then((found) => found?.id).catch(() => undefined)));
  const copy = await mkdtemp(path.join(os.tmpdir(), "dr-preview-"));
  try {
    // No write of this server's is under way while it is taken, so no file of it is half of one.
    await withProjectWriteLock(args.rootPath, () => copyToLandOn(project.rootPath, copy, new Set(ids.filter((id): id is string => !!id))));
    const found: AfterCall = { leftBehind: [], testRanges: [] };
    const readCopy = () => Model.load(copy, { lazyLoad: false, codebaseRoot: project.codebaseRoot });
    const { landed, stopped } = await inOrder(names, (name, before) => previewNext(name, args, { project, readCopy }, found, before));
    await sayAfterCall(await readCopy(), found, landed, "ready-to-commit", project);
    return jsonResult(await answer(names, args, project, landed, stopped, overlapsBefore));
  } finally {
    await rm(copy, { recursive: true, force: true }).catch((error) => console.error(`[mcp] could not remove the preview's copy ${copy}: ${getErrorMessage(error)}`));
  }
}

/**
 * The answer for one landed before this call: whether its changes are in the base is asked of the model the ones
 * before it leave, as the landing asks it, not of the project's.
 */
async function landedBefore(
  answered: Record<string, unknown>,
  on: { project: Model; readCopy: () => Promise<Model> }
): Promise<LandedChangeset> {
  const model = await on.readCopy();
  const changeset = await resolveChangeset(new StagingAreaManager(model.rootPath, model), String(answered.id), "changeset");
  const missing = changesMissingFromBase(model, changeset);
  if (missing.length > 0) return notInBaseResult(changeset, missing);
  return (answered.status === "already-landed" ? answered : await alreadyLandedResult(on.project, changeset)) as unknown as LandedChangeset;
}

/** Lands one changeset on the copy, after the ones before it, and says what that did. Throws the landing's refusal. */
async function previewNext(
  name: string,
  args: PreviewSeveralArgs,
  on: { project: Model; readCopy: () => Promise<Model> },
  found: AfterCall,
  before: readonly LandedChangeset[]
): Promise<LandedChangeset> {
  const prepared = await prepareLanding({ changeset: name, rootPath: args.rootPath, onConflict: args.onConflict });
  if ("answer" in prepared) {
    const { status } = prepared.answer;
    return before.length > 0 && (status === "already-landed" || status === "landed-not-in-base")
      ? landedBefore(prepared.answer, on)
      : (prepared.answer as unknown as LandedChangeset);
  }
  const target = prepared.landing;
  // Listed twice, by name and by id: the landing finds it landed by then.
  if (before.some((one) => one.id === target.changeset.id)) {
    return { id: target.changeset.id, name: target.changeset.name, status: "already-landed" };
  }

  const model = await on.readCopy();
  const manager = new StagingAreaManager(model.rootPath, model);
  const changeset = await resolveChangeset(manager, target.changeset.id!, "changeset");
  const warnings = await landingWarnings(target, {
    preview: true,
    afterCall: found,
    on: { model, changeset },
    landedEarlier: new Set(before.flatMap((one) => (one.status === "ready-to-commit" ? [String(one.id)] : []))),
  });
  // The landing changes the changeset it reads: counted as it is staged now.
  const staged = await resolveChangeset(manager, changeset.id!, "changeset");
  const result = await withRunningCodeGuardSuspended(() =>
    manager.commit(model, changeset.id!, { validate: true, onConflict: args.onConflict })
  ).catch((error) => {
    throw commitError(error, changeset.name);
  });
  const fields = landedFields(result, staged, { preview: true });
  // Where two changesets share the name, the landing removes no earlier record of it, and says which.
  if (result.landingFile && changesetsNamed(await manager.listMetadata(), changeset.name).length > 1) {
    const kept = await removeLandingsOf(model.rootPath, changeset.name, {
      keep: result.landingFile,
      restamped: Boolean(result.reconciled),
      since: staged.created,
      dryRun: true,
    });
    if (kept.length > 0) warnings.push(keptLandingsWarning(changeset.name, kept));
  }
  const verified = await verifiedWith(target.rootPath, changeset.id!);
  return {
    id: changeset.id,
    name: changeset.name,
    status: "ready-to-commit",
    intent: changeset.description?.trim() || undefined,
    ...(verified ? { verifiedWith: verified } : {}),
    ...bounded(fields),
    ...(result.annotationsLanded ? { annotationsLanded: result.annotationsLanded } : {}),
    ...(result.annotationsWarning ? { annotationsWarning: result.annotationsWarning } : {}),
    ...(result.reconciled ? { reconciled: result.reconciled } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    filesToCommit: await previewFilesToCommit(target.rootPath, target.changeset, target.manager),
  };
}

/** What changeset_commit answers of a landing, with the lists that grow with the plan cut: several plans share one answer. */
function bounded({ counts, overlapped }: ReturnType<typeof landedFields>) {
  const skipped = counts.skippedDetails?.length ?? 0;
  const merged = overlapped.merged?.elements.length ?? 0;
  return {
    ...counts,
    ...(skipped > LISTED ? { skippedDetails: counts.skippedDetails!.slice(0, LISTED), skippedNotListed: skipped - LISTED } : {}),
    ...overlapped,
    ...(merged > LISTED ? { merged: { note: overlapped.merged!.note, elements: overlapped.merged!.elements.slice(0, LISTED), notListed: merged - LISTED } } : {}),
  };
}

async function answer(
  names: string[],
  args: PreviewSeveralArgs,
  project: Model,
  previewed: LandedChangeset[],
  stopped: Awaited<ReturnType<typeof inOrder>>["stopped"],
  overlapsBefore: Awaited<ReturnType<typeof overlapsForLanding>>
) {
  const landsOn = await landsOnSentence(project.rootPath);
  const notAttempted = names.slice(previewed.length + (stopped ? 1 : 0));
  const files = [...new Set(previewed.flatMap((one) => one.filesToCommit ?? []))].sort();
  const call = `changeset_commit ${JSON.stringify({
    changesets: names,
    ...(args.onConflict === "keep-base" ? { onConflict: args.onConflict } : {}),
    ...(args.rootPath ? { rootPath: args.rootPath } : {}),
  })}`;
  const ready = previewed.some((one) => one.status === "ready-to-commit");
  return {
    status: stopped ? "stopped" : ready ? "ready-to-commit" : "nothing-to-commit",
    ...(landsOn ? { landsOn } : {}),
    // The CLI that lands them, stamped as the manifest's cli_version (#1427).
    cliVersion: getCliVersion(),
    drifted: previewed.some((one) => one.drift),
    summary: [
      ...previewed.map(landedLine),
      ...(stopped ? [`${stopped.changeset}: would not land. ${stopped.error}`] : []),
      ...(notAttempted.length > 0 ? [`Not checked, as the landing would not reach them: ${notAttempted.join(", ")}.`] : []),
      ...(overlapsBefore ? [overlapsBefore.overlaps.note] : []),
    ],
    // Their files are said once, together.
    changesets: previewed.map(({ filesToCommit: _files, ...one }) => one),
    ...(overlapsBefore ?? {}),
    ...(stopped ? { stoppedAt: stopped } : {}),
    ...(notAttempted.length > 0 ? { notAttempted } : {}),
    // What landing would put in the commit, over all of them.
    filesToCommit: files,
    filesToCommitNote: "A landing record's name has the landing's time in it, so it is a pattern here (<landing time>): not a path to git add. changeset_commit names the real files.",
    next: stopped
        ? `Landing this list as it is would land the ones before ${stopped.changeset} and stop there: settle it (stoppedAt) and preview again.`
        : ready
          ? `When the user asks to land them, call ${call}.`
          : "Nothing of this list is left to land.",
  };
}
