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
import { getErrorMessage } from "../../utils/errors.js";
import { withRunningCodeGuardSuspended } from "../../utils/running-code.js";
import { getCliVersion } from "../../utils/spec-version.js";
import { landsOnSentence } from "./central-viewer.js";
import {
  commitError,
  inOrder,
  landedFields,
  landedLine,
  landingWarnings,
  prepareLanding,
  sayAfterCall,
  type AfterCall,
  type LandedChangeset,
} from "./changeset-commit.js";
import { previewFilesToCommit } from "./changeset-landed.js";
import { assertDependenciesInOrder, overlapsForLanding } from "./changeset-landing-check.js";
import { resolveChangeset } from "./changeset-shared.js";
import { jsonResult, loadModel } from "./shared.js";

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
 * The project's documentation-robotics/ in a folder of its own: the model whole, the changesets to land
 * whole, and only the metadata of every other, which is all a landing reads of them. With them, the
 * local records a landing infers an older changeset's purpose from (.dr/analyzers/extract/).
 */
async function copyToLandOn(rootPath: string, landing: ReadonlySet<string>): Promise<string> {
  const folder = await mkdtemp(path.join(os.tmpdir(), "dr-preview-"));
  await copyFolder(path.join(rootPath, "documentation-robotics"), path.join(folder, "documentation-robotics"), ([top, id, ...rest]) =>
    top !== "changesets" || id === undefined || landing.has(id) || rest.length === 0 || (rest.length === 1 && rest[0] === "metadata.yaml")
  );
  const records = [".dr", "analyzers", "extract"];
  const names = new Set(["pending.json", ...[...landing].map((id) => `${id.replace(/[^\w.-]/g, "_")}.json`)]);
  await copyFolder(path.join(rootPath, ...records), path.join(folder, ...records), ([name, ...rest]) => rest.length === 0 && names.has(name)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  return folder;
}

export async function previewSeveral(names: string[], args: PreviewSeveralArgs): Promise<CallToolResult> {
  const project = await loadModel(args.rootPath);
  const manager = new StagingAreaManager(project.rootPath, project);
  await assertDependenciesInOrder(manager, names);
  const overlapsBefore = await overlapsForLanding(manager, names, project, { preview: true });
  const ids = await Promise.all(names.map((name) => manager.resolve(name).then((found) => found?.id).catch(() => undefined)));
  const copy = await copyToLandOn(project.rootPath, new Set(ids.filter((id): id is string => !!id)));
  try {
    const found: AfterCall = { leftBehind: [], testRanges: [] };
    const readCopy = () => Model.load(copy, { lazyLoad: false, codebaseRoot: project.codebaseRoot });
    const { landed, stopped } = await inOrder(names, (name, before) => previewNext(name, args, readCopy, found, before));
    await sayAfterCall(await readCopy(), found, landed, "ready-to-commit", project);
    return jsonResult(await answer(names, args, project, landed, stopped, overlapsBefore));
  } finally {
    await rm(copy, { recursive: true, force: true }).catch((error) => console.error(`[mcp] could not remove the preview's copy ${copy}: ${getErrorMessage(error)}`));
  }
}

/** Lands one changeset on the copy, after the ones before it, and says what that did. Throws the landing's refusal. */
async function previewNext(
  name: string,
  args: PreviewSeveralArgs,
  readCopy: () => Promise<Model>,
  found: AfterCall,
  before: readonly LandedChangeset[]
): Promise<LandedChangeset> {
  const prepared = await prepareLanding({ changeset: name, rootPath: args.rootPath, onConflict: args.onConflict });
  if ("answer" in prepared) return prepared.answer as LandedChangeset;
  const target = prepared.landing;
  // Listed twice, by name and by id: the landing finds it landed by then.
  if (before.some((one) => one.id === target.changeset.id)) {
    return { id: target.changeset.id, name: target.changeset.name, status: "already-landed" };
  }

  const model = await readCopy();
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
    next: isChangesetOnly()
      ? "This session can't commit (changeset-only mode). Tell the user what is ready; they land it in the viewer with Apply." +
        (args.onConflict === "keep-base" ? " Apply has no keep-base, so it refuses a plan with a field both changed: that one lands from a session that can commit." : "")
      : stopped
        ? `Landing this list as it is would land the ones before ${stopped.changeset} and stop there: settle it (stoppedAt) and preview again.`
        : ready
          ? `When the user asks to land them, call ${call}.`
          : "Nothing of this list is left to land.",
  };
}
