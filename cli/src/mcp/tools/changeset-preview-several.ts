/**
 * The preview of several changesets (#2686): what changeset_commit with the same list would do. Each
 * is landed, in order, with the real landing on a throwaway copy of the model, so what the answer
 * says of each (what is written and skipped, what the base and the ones before it overlap, the
 * validation, where the call stops) comes from the code that then lands them. What reads git is read
 * of the project, which nothing here writes.
 */

import { constants, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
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
import { isProcessAlive } from "../../utils/process-liveness.js";
import { landingFileNamePattern, removeLandingsOf } from "../../core/landings.js";
import { modelWriteGeneration, modelWritesInFlight, whenModelWritesSettled } from "../../core/model-write-tracker.js";
import { changesetsNamed } from "../../core/changeset-lookup.js";
import { StagedChangesetStorage } from "../../core/staged-changeset-storage.js";
import { landsOnSentence } from "./central-viewer.js";
import {
  changesetCommitPreviewHandler,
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
  // .new- and .removed- are a changeset's folder on its way in or out (staged-changeset-storage.ts).
  const passing = (name: string) => name.endsWith(".lock") || name.startsWith(".new-") || name.startsWith(".removed-") || TEMP_FILE.test(name);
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

/**
 * Takes the copy with no write of this process in it. The tools that write wait on the lock; the viewer's Apply and
 * Discard don't take it, so a write that begins while the copy is taken, or takes a file from under it, has it taken again.
 */
async function takeCopy(rootArg: string | undefined, rootPath: string, folder: string, landing: ReadonlySet<string>): Promise<void> {
  await withProjectWriteLock(rootArg, async () => {
    let last: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // A loop, and nothing awaited between its last look and `begun`: a write can begin in any await.
      while (modelWritesInFlight(rootPath) > 0) await whenModelWritesSettled(rootPath);
      const begun = modelWriteGeneration(rootPath);
      const failed = await copyToLandOn(rootPath, folder, landing).then(
        () => undefined,
        (error: unknown) => ({ error })
      );
      if (begun === modelWriteGeneration(rootPath)) {
        if (failed) throw failed.error;
        return;
      }
      last = failed?.error;
      // Emptied, not removed: the folder keeps its owner-only mode.
      for (const entry of await readdir(folder)) await rm(path.join(folder, entry), { recursive: true, force: true });
    }
    const why = last ? `: ${getErrorMessage(last)}` : "";
    throw new CLIError(`The model kept being written while the preview copied it${why}`, ErrorCategory.SYSTEM, [
      "Call changeset_commit_preview again once the landing under way has finished",
    ]);
  });
}

/**
 * What to do about one changeset of a list a changeset-only session asked for: the call that previews it, or why there
 * is none. The preview of it alone is run to tell which, so a call is printed only where it answers.
 */
async function aloneIn(changeset: string, args: PreviewSeveralArgs): Promise<string> {
  const call = { changeset, ...(args.onConflict ? { onConflict: args.onConflict } : {}), ...(args.rootPath ? { rootPath: args.rootPath } : {}) };
  const answered = await changesetCommitPreviewHandler(call);
  if (!answered.isError) return `Call changeset_commit_preview ${JSON.stringify(call)}`;
  const { error } = JSON.parse(String((answered.content[0] as { text: string }).text)) as { error: string };
  return `"${changeset}" can't be previewed here: ${error}`;
}

/** A changeset-only session can't write the model, the copy included: refused before anything is copied. */
async function assertCanRehearse(names: string[], args: PreviewSeveralArgs): Promise<void> {
  if (!isChangesetOnly()) return;
  // A model that can't be read is its own error, not this refusal.
  await loadModel(args.rootPath);
  const each: string[] = [];
  // One at a time: each loads and validates the model.
  for (const changeset of names) each.push(await aloneIn(changeset, args));
  throw new CLIError(
    "This session is changeset-only, and previewing several changesets means landing them on a copy of the model, which such a session can't do. " +
      "Preview each alone: that answer doesn't count the ones before it.",
    ErrorCategory.USER,
    each
  );
}

// The copy's folder names the process that made it, so a later preview can tell one nobody will remove.
const COPY_PREFIX = "dr-preview-";
// The whole name mkdtemp makes of it: a folder that only starts like one is not ours.
const COPY_NAME = new RegExp(`^${COPY_PREFIX}(\\d+)-[A-Za-z0-9]{6}$`);
// A process id means nothing to a server with another process table that shares the temp folder: a young copy stays.
const ABANDONED_AFTER_MS = 60 * 60_000;

/** Removes the copies of processes that have ended: a server stopped during a preview leaves its copy behind. */
async function removeAbandonedCopies(): Promise<void> {
  for (const name of await readdir(os.tmpdir()).catch(() => [] as string[])) {
    const pid = Number(name.match(COPY_NAME)?.[1]);
    if (!pid || isProcessAlive(pid)) continue;
    const folder = path.join(os.tmpdir(), name);
    const found = await lstat(folder).catch(() => undefined);
    if (!found?.isDirectory() || Date.now() - found.mtimeMs < ABANDONED_AFTER_MS) continue;
    await rm(folder, { recursive: true, force: true }).catch((error) => console.error(`[mcp] could not remove an abandoned preview copy ${folder}: ${getErrorMessage(error)}`));
  }
}

export async function previewSeveral(names: string[], args: PreviewSeveralArgs): Promise<CallToolResult> {
  await assertCanRehearse(names, args);
  const project = await loadModel(args.rootPath);
  const manager = new StagingAreaManager(project.rootPath, project);
  await assertDependenciesInOrder(manager, names);
  const overlapsBefore = await overlapsForLanding(manager, names, project, { preview: true });
  const ids = await Promise.all(names.map((name) => manager.resolve(name).then((found) => found?.id).catch(() => undefined)));
  await removeAbandonedCopies();
  const copy = await mkdtemp(path.join(os.tmpdir(), `${COPY_PREFIX}${process.pid}-`));
  try {
    await takeCopy(args.rootPath, project.rootPath, copy, new Set(ids.filter((id): id is string => !!id)));
    const found: AfterCall = { leftBehind: [], testRanges: [] };
    const readCopy = () => Model.load(copy, { lazyLoad: false, codebaseRoot: project.codebaseRoot });
    const on = { project, readCopy, written: new Map<string, string>() };
    const { landed, stopped } = await inOrder(names, (name, before) => previewNext(name, args, on, found, before));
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
  // `written` is the landing record each rehearsed landing made, with the changeset's name: none is in the project.
  on: { project: Model; readCopy: () => Promise<Model>; written: Map<string, string> },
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
    // A record only the copy has is named by the pattern its landing will give it.
    const named = kept.map((file) => {
      const by = on.written.get(path.basename(file));
      return by ? file.replace(path.basename(file), landingFileNamePattern(by)) : file;
    });
    if (named.length > 0) warnings.push(keptLandingsWarning(changeset.name, named));
  }
  if (result.landingFile) on.written.set(path.basename(result.landingFile), changeset.name);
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
