/**
 * A git merge that left conflict markers in the model files, and the steps that finish it (#2240).
 *
 * Two PRs that each land a plan write into the same layer files. With the model merge driver
 * (`dr merge-model`, see git-attributes.ts) registered and a dr that has it on the PATH, a merge of
 * main into the branch merges those files by element, and the branch's landing survives it. Where
 * either is missing, git merges by line, and the landing's entries and main's interleave between
 * conflict markers. A layer file holding markers does not parse, so the model loads without its
 * elements: every tool then reads a model with a layer missing, and nothing said why.
 *
 * `modelMergeConflicts` finds those files; `finishModelMergeSteps` says how to finish the merge,
 * the same text wherever it is shown (project_status's next step, a landing refused while the
 * markers are there). Reads only: DR never resolves a conflict itself.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { drMergeModelOnPath, MERGE_MODEL_SINCE, modelMergeStatus, type ModelMergeStatus } from "./git-attributes.js";
import { GIT_READ_CONFIG } from "./git-read-config.js";

/** A line git writes to open and to close a conflict: both have to be in a file for it to count. */
const OPENS = /^<{7}(?: |$)/m;
const CLOSES = /^>{7}(?: |$)/m;

/** Whether a file's text holds a git conflict: an opening and a closing marker, each at a line start. */
export function hasConflictMarkers(text: string): boolean {
  return OPENS.test(text) && CLOSES.test(text);
}

/** The git operation that stopped on the conflict, when one is still in progress. */
export type MergeOperation = "merge" | "rebase" | "cherry-pick";

export interface ModelMergeConflicts {
  /** The model files holding conflict markers, relative to the project root, sorted. */
  files: string[];
  /** Of `files`, the ones git still holds as unmerged (its three stages), which `git checkout -m` can merge again. */
  unmerged: string[];
  /** The git operation in progress, absent when there is none. */
  operation?: MergeOperation;
  /** This clone's merge driver registration (see git-attributes.ts). */
  driver: ModelMergeStatus["driver"];
  /** Whether the model's `.gitattributes` gives its files the driver: without it git never runs the driver. */
  attribute: boolean;
  /** Whether `dr merge-model` runs on the PATH this process has (the registered driver falls back to git's line merge without it). */
  drOnPath: boolean;
}

/** Every YAML file under `documentation-robotics/model/`, relative to the project root. */
async function modelYamlFiles(projectRoot: string): Promise<string[]> {
  const modelDir = path.join(projectRoot, "documentation-robotics", "model");
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.ya?ml$/.test(entry.name)) out.push(path.relative(projectRoot, full).split(path.sep).join("/"));
    }
  };
  await walk(modelDir);
  return out.sort();
}

/** The git operation in progress in this checkout, from the files git keeps while one is stopped. */
function operationInProgress(projectRoot: string): MergeOperation | undefined {
  const gitPath = (name: string): string | undefined => {
    const got = spawnSync("git", ["-C", projectRoot, "rev-parse", "--git-path", name], { encoding: "utf-8" });
    if (got.error || got.status !== 0) return undefined;
    const p = got.stdout.trim();
    return path.isAbsolute(p) ? p : path.join(projectRoot, p);
  };
  const there = (name: string): boolean => {
    const p = gitPath(name);
    return p !== undefined && existsSync(p);
  };
  if (there("rebase-merge") || there("rebase-apply")) return "rebase";
  if (there("MERGE_HEAD")) return "merge";
  if (there("CHERRY_PICK_HEAD")) return "cherry-pick";
  return undefined;
}

/** The files git holds as unmerged, of those given. */
function unmergedOf(projectRoot: string, files: string[]): string[] {
  const got = spawnSync("git", ["-C", projectRoot, ...GIT_READ_CONFIG, "ls-files", "-u", "--", ...files], { encoding: "utf-8" });
  if (got.error || got.status !== 0) return [];
  const paths = new Set(got.stdout.split("\n").map((line) => line.split("\t")[1]).filter(Boolean));
  return files.filter((file) => paths.has(file.split(path.sep).join("/")));
}

/**
 * The model files holding git conflict markers, or undefined when there are none. Only when there
 * are does it ask git what is in progress and probe the driver, so a clean model costs one read of
 * each model file.
 */
export async function modelMergeConflicts(projectRoot: string): Promise<ModelMergeConflicts | undefined> {
  const files: string[] = [];
  for (const file of await modelYamlFiles(projectRoot)) {
    try {
      if (hasConflictMarkers(await readFile(path.join(projectRoot, file), "utf-8"))) files.push(file);
    } catch {
      // A file that can't be read is not this check's to report
    }
  }
  if (files.length === 0) return undefined;
  const operation = operationInProgress(projectRoot);
  const status = await modelMergeStatus(projectRoot);
  return {
    files,
    unmerged: unmergedOf(projectRoot, files),
    ...(operation ? { operation } : {}),
    driver: status.driver,
    attribute: status.attribute,
    drOnPath: drMergeModelOnPath(),
  };
}

/** The files as a shell argument list, each quoted when it needs it. */
function shellList(files: string[]): string {
  return files.map((f) => (/^[\w./-]+$/.test(f) ? f : `'${f.replace(/'/g, "'\\''")}'`)).join(" ");
}

const FINISH: Record<MergeOperation, string> = {
  merge: "git commit",
  rebase: "git rebase --continue",
  "cherry-pick": "git cherry-pick --continue",
};

/**
 * The steps that finish the merge, in one paragraph: what is wrong, then each step in order. Only
 * the steps this clone needs are said: registering the driver when it isn't, a dr on the PATH when
 * the probe found none. Ends with the landing check and the GitHub note, which hold either way.
 */
export function finishModelMergeSteps(conflicts: ModelMergeConflicts): string {
  const { files, unmerged, operation, driver, attribute, drOnPath } = conflicts;
  const named = files.length <= 5 ? files.join(", ") : `${files.slice(0, 5).join(", ")} and ${files.length - 5} more`;
  const steps: string[] = [];
  const intro =
    `${files.length} model file(s) hold git conflict markers: ${named}. A file with markers doesn't parse, so the model ` +
    "reads without its elements until the merge is finished. DR merges model files by element with its git merge driver, " +
    "`dr merge-model`, so a merge with it keeps both branches' landings";
  const unregistered = driver === "missing" || driver === "stale" || (driver !== "no-repo" && !attribute);
  const why: string[] = [];
  if (driver === "missing" || driver === "stale") why.push("this clone has no merge driver registered (or an old one)");
  if (!attribute) why.push("documentation-robotics/.gitattributes doesn't give the model files the driver (model/**/*.yaml merge=dr-model)");
  if (!drOnPath) why.push(`no dr with \`merge-model\` (${MERGE_MODEL_SINCE} or later) is on the PATH this dr process has, so the driver falls back to git's line merge`);
  if (unregistered) steps.push("register the driver: project_upgrade with apply: true (it writes nothing in a model that is current)");
  if (!drOnPath) steps.push(`put a dr ${MERGE_MODEL_SINCE} or later on the PATH of the shell git runs in (npm install -g @documentation-robotics/cli)`);
  if (unmerged.length > 0) {
    steps.push(
      `re-merge the files with the driver: git checkout -m -- ${shellList(unmerged)}. What is left between markers is one entry ` +
        "whose field both branches changed: keep the value the merged model should have and remove the markers"
    );
  }
  const byHand = files.filter((file) => !unmerged.includes(file));
  if (byHand.length > 0) {
    steps.push(
      `${shellList(byHand)} ${byHand.length === 1 ? "is" : "are"} not unmerged in git (committed or already git added with the markers): ` +
        "edit each marked entry by hand to the value the merged model should have, or redo the merge (reset to the commit before it and merge main again with the driver working)"
    );
  }
  if (operation) steps.push(`git add the files and ${FINISH[operation]}`);
  else steps.push("commit the fixed files");
  steps.push(
    "then, for each plan this branch landed, changeset_commit_preview with its name: already-landed means the merge kept the " +
      "landing; landed-not-in-base means changeset_commit with reland: true lands it again and replaces its earlier landing record"
  );
  return (
    `${intro}${why.length ? `, but ${why.join(", and ")}` : ""}. To finish: ${steps.map((st, i) => `(${i + 1}) ${st}`).join("; ")}. ` +
    "Don't drop or skip the landing commit to get past the conflict: it carries the plan's folder and landing record. " +
    "GitHub's merge button runs no custom merge driver, so when a PR shows conflicts in model files there, merge main into the branch locally and push."
  );
}

/**
 * Why a landing of `changeset` can't go ahead while model files hold markers, or undefined when none
 * do: the same text every landing path refuses with (changeset_commit, `dr changeset commit`, the
 * viewer's Apply through StagingAreaManager.commit).
 */
export async function mergeConflictRefusal(projectRoot: string, changeset: string): Promise<string | undefined> {
  const conflicts = await modelMergeConflicts(projectRoot);
  return conflicts ? `Not landing '${changeset}': ${finishModelMergeSteps(conflicts)}` : undefined;
}
