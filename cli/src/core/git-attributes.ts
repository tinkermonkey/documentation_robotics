/**
 * The git merge rule for a model's changesets folder (#1705).
 *
 * Two branches that each stage changes into the same changeset append entries to the end of its
 * `changes.yaml` (and, when they unstage, to `unstaged.yaml`). Git sees both sides add lines after
 * the same context and reports a conflict, though nothing is in dispute. Git's built-in `union`
 * merge keeps both sides' lines, which is right for these files because each entry is one line (a
 * `- {...}` flow mapping followed by a `#` line, see stringifyEntries; an empty file is an empty list, never `[]`): the
 * lines one side adds are complete entries, and the joined file is still one YAML list.
 *
 * Union cannot honour a removal beside another branch's edit of a neighbouring line: it keeps both
 * sides' lines, so an entry one branch unstaged comes back. Whole-line entries make that harmless
 * where block style was not (#1929: an entry on twenty lines was kept in part, a mapping with
 * duplicate keys). The unstage's tombstone is in `unstaged.yaml`, and the load drops a change a
 * tombstone says was unstaged (see dropUnstagedChanges), so the unstage holds. Entries that both
 * sides numbered the same are renumbered on load (see renumberDuplicateSequences), and a tombstone
 * both sides wrote is kept once (see dedupeTombstones).
 *
 * The rule is a `.gitattributes` inside `documentation-robotics/changesets/`, so it needs no
 * change to the project's own `.gitattributes`, and it travels with the changesets folder.
 *
 * Union is not safe for metadata.yaml (a key written on both sides becomes a duplicate key), which
 * is why the volatile fields it held (`stats`, `lastSequence`, `modified`, the tombstones) are
 * computed on load or live in their own file instead.
 */

import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { logDebug } from "../utils/globals.js";

const HEADING =
  "# Documentation Robotics: two branches that stage into one changeset append entries to these files; keep both sides";

/** The rules, one per file, relative to the changesets folder. */
export const CHANGESET_MERGE_RULES = ["*/changes.yaml merge=union", "*/unstaged.yaml merge=union"] as const;

/** The changesets folder's `.gitattributes`. */
export function changesetGitAttributesPath(projectRoot: string): string {
  return path.join(projectRoot, "documentation-robotics", "changesets", ".gitattributes");
}

export interface MergeRuleResult {
  /** `added`: this call wrote the rules (creating the file when needed); `present`: already there. */
  status: "added" | "present";
  path: string;
  /** The rules this call added. */
  added: string[];
}

/** The line that keeps a write's temporary file out of git (file-io.ts TEMP_FILE), should a crash leave one. */
export const TEMP_FILE_IGNORE_RULE = "*.tmp";

/** Keeps `documentation-robotics/.gitignore` naming the temporary files, beside any line already there. */
async function ignoreTempFiles(projectRoot: string): Promise<void> {
  const file = path.join(projectRoot, "documentation-robotics", ".gitignore");
  let text = "";
  try {
    text = await readFile(file, "utf-8");
  } catch (error) {
    // Only "not there" is a new file: writing over one that can't be read would lose its lines
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text.split(/\r?\n/).some((line) => line.trim() === TEMP_FILE_IGNORE_RULE)) return;
  const head =
    text === ""
      ? "# Documentation Robotics: what a write cut short leaves behind\n"
      : text.endsWith("\n")
        ? text
        : `${text}\n`;
  await writeFile(file, `${head}${TEMP_FILE_IGNORE_RULE}\n`, "utf-8");
}

/**
 * Makes sure the changesets folder carries the union merge rule for `changes.yaml` and
 * `unstaged.yaml`. Creates the folder when the project has a `documentation-robotics/` folder (a
 * project with no model gets nothing), keeps any lines already in the file, and never removes one.
 * It also keeps temporary files out of git (`documentation-robotics/.gitignore`), in the same places.
 */
export async function ensureChangesetMergeRule(projectRoot: string): Promise<MergeRuleResult | undefined> {
  if (!existsSync(path.join(projectRoot, "documentation-robotics"))) return undefined;
  await ignoreTempFiles(projectRoot);
  const file = changesetGitAttributesPath(projectRoot);
  let text = "";
  try {
    text = await readFile(file, "utf-8");
  } catch {
    // none yet
  }
  const lines = new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, " ")));
  const missing = CHANGESET_MERGE_RULES.filter((rule) => !lines.has(rule));
  if (missing.length === 0) return { status: "present", path: file, added: [] };
  const head = text === "" ? `${HEADING}\n` : text.endsWith("\n") ? text : `${text}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${head}${missing.join("\n")}\n`, "utf-8");
  return { status: "added", path: file, added: [...missing] };
}

/**
 * The model files' merge driver (#2287). `dr merge-model` merges layer files by element and
 * `relationships.yaml` by row (#1937); git runs it only where the clone registers the driver in its
 * own `.git/config` (git config is never committed) and the files carry the attribute. Hosts that
 * merge a PR themselves (GitHub's merge button) run no custom driver, so those merges rely on the
 * sorted layout alone.
 *
 * The attribute is a `.gitattributes` in `documentation-robotics/` (not in `model/`, whose files an upgrade rehearsal lists), which travels with the
 * model. The registration is per clone: dr writes it wherever it already writes the changesets
 * rule (`project_init`, `project_upgrade`/`dr upgrade`, the first changeset write in a clone), so a
 * fresh clone or worktree gets it on its first write, and `dr upgrade` flags a clone that has the
 * attribute and no driver. Worktrees share their repository's `.git/config`, so one registration
 * covers them all.
 */
export const MODEL_DRIVER_NAME = "dr-model";
export const MODEL_MERGE_RULES = [`model/**/*.yaml merge=${MODEL_DRIVER_NAME}`] as const;

/** The first dr release with `merge-model`, named in the guidance for a clone without it. */
export const MERGE_MODEL_SINCE = "0.22.0";

/** Whether a `dr` with the `merge-model` command is on the PATH: the shell test the driver makes before using it. */
const DR_MERGE_MODEL_PROBE = "command -v dr >/dev/null 2>&1 && dr merge-model --help 2>/dev/null | grep -q 'dr merge-model'";

/** Runs the driver's own probe here: whether a merge from this process's PATH would use `dr merge-model`. */
export function drMergeModelOnPath(): boolean {
  const probe = spawnSync("sh", ["-c", DR_MERGE_MODEL_PROBE], { encoding: "utf-8", timeout: 5_000 });
  return !probe.error && probe.status === 0;
}

/**
 * The registered driver: `dr merge-model` when `dr` is on the PATH of the shell git runs the merge
 * in and has the `merge-model` command (an older dr that lacks it would report a conflict with no markers; it prints its root help for `merge-model --help`, so the probe looks for the command's own usage line), else git's own line merge of the same three files (`git merge-file`, which writes into %A and
 * exits with the number of conflicts), so a machine without dr merges as it did before the driver.
 * Git quotes %O, %A, %B and %P itself.
 */
export const MODEL_MERGE_DRIVER = `if ${DR_MERGE_MODEL_PROBE}; then dr merge-model %O %A %B %P; else git merge-file -L ours -L base -L theirs %A %O %B; fi`;
const MODEL_DRIVER_LABEL = "Documentation Robotics model merge";

export function modelGitAttributesPath(projectRoot: string): string {
  return path.join(projectRoot, "documentation-robotics", ".gitattributes");
}

export interface ModelMergeStatus {
  /** The model folder's `.gitattributes` carries the rule. */
  attribute: boolean;
  /** `registered`: this clone's config has the driver as dr writes it; `stale`: a different command; `missing`: none; `no-repo`: not a git work tree. */
  driver: "registered" | "stale" | "missing" | "no-repo";
}

function gitConfig(projectRoot: string, args: string[]) {
  return spawnSync("git", ["-C", projectRoot, "config", "--local", ...args], { encoding: "utf-8" });
}

/** What this clone has of the model merge driver. Reads only. */
export async function modelMergeStatus(projectRoot: string): Promise<ModelMergeStatus> {
  let attribute = false;
  try {
    const text = await readFile(modelGitAttributesPath(projectRoot), "utf-8");
    const lines = new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, " ")));
    attribute = MODEL_MERGE_RULES.every((rule) => lines.has(rule));
  } catch {
    // none yet
  }
  const inside = spawnSync("git", ["-C", projectRoot, "rev-parse", "--is-inside-work-tree"], { encoding: "utf-8" });
  if (inside.error || inside.status !== 0 || inside.stdout.trim() !== "true") return { attribute, driver: "no-repo" };
  const got = gitConfig(projectRoot, ["--get", `merge.${MODEL_DRIVER_NAME}.driver`]);
  const value = got.status === 0 ? got.stdout.trim() : "";
  return { attribute, driver: value === "" ? "missing" : value === MODEL_MERGE_DRIVER ? "registered" : "stale" };
}

export interface ModelMergeResult {
  /** What this call wrote: the attribute file, the clone's driver registration. */
  wrote: Array<"attribute" | "driver">;
  driver: ModelMergeStatus["driver"];
}

/**
 * Makes sure the model folder carries the merge attribute and this clone has the driver registered.
 * Idempotent: it writes only what is missing or stale, and keeps any other line already in the
 * attributes file. A project with no `documentation-robotics/` folder gets nothing. A repository
 * that has no git (or no `git` on the PATH) only gets the attribute.
 */
export async function ensureModelMergeDriver(projectRoot: string): Promise<ModelMergeResult | undefined> {
  const modelDir = path.join(projectRoot, "documentation-robotics", "model");
  if (!existsSync(modelDir)) return undefined;
  const wrote: ModelMergeResult["wrote"] = [];
  const status = await modelMergeStatus(projectRoot);
  if (!status.attribute) {
    const file = modelGitAttributesPath(projectRoot);
    let text = "";
    try {
      text = await readFile(file, "utf-8");
    } catch {
      // none yet
    }
    const head =
      text === ""
        ? "# Documentation Robotics: merge the model files by element and by row (dr merge-model); the clone registers the driver\n"
        : text.endsWith("\n")
          ? text
          : `${text}\n`;
    await writeFile(file, `${head}${MODEL_MERGE_RULES.join("\n")}\n`, "utf-8");
    wrote.push("attribute");
  }
  let driver = status.driver;
  if (driver === "missing" || driver === "stale") {
    const name = gitConfig(projectRoot, [`merge.${MODEL_DRIVER_NAME}.name`, MODEL_DRIVER_LABEL]);
    const set = gitConfig(projectRoot, [`merge.${MODEL_DRIVER_NAME}.driver`, MODEL_MERGE_DRIVER]);
    if (name.status !== 0 || set.status !== 0) {
      throw new Error(`git config could not register the ${MODEL_DRIVER_NAME} merge driver: ${(set.stderr || name.stderr || "").trim()}`);
    }
    wrote.push("driver");
    driver = "registered";
  }
  return { wrote, driver };
}

const registeredRoots = new Set<string>();

/** False inside {@link withoutMergeRuleWrites}: a changeset write then keeps no merge rule in place. */
const mergeRuleWrites = new AsyncLocalStorage<boolean>();

/**
 * Run fn with changeset writes leaving the merge rules alone: no `.gitattributes` is written under
 * `documentation-robotics/` and no driver is registered in `.git/config`. `dr upgrade --model-only`
 * promises to write inside the model only (#2345), and re-baselining a staged changeset is a write.
 */
export function withoutMergeRuleWrites<T>(fn: () => Promise<T>): Promise<T> {
  return mergeRuleWrites.run(false, fn);
}

/**
 * {@link ensureModelMergeDriver} for the places that write on the way to something else (a changeset
 * write): it never throws, returns the failure for the caller to word, and skips the git calls once
 * this process has seen the clone registered.
 */
export async function keepModelMergeDriver(projectRoot: string): Promise<{ error?: string }> {
  if (registeredRoots.has(projectRoot)) return {};
  try {
    const result = await ensureModelMergeDriver(projectRoot);
    if (result?.driver === "registered") registeredRoots.add(projectRoot);
    return {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What a changeset write keeps in place on the way to something else: the changesets' union rule and
 * the model merge driver. The union rule's failure throws, as it always did; the driver's is best effort
 * and goes to the debug log.
 */
export async function ensureMergeRulesForWrite(projectRoot: string): Promise<void> {
  if (mergeRuleWrites.getStore() === false) return;
  await ensureChangesetMergeRule(projectRoot);
  const { error } = await keepModelMergeDriver(projectRoot);
  if (error) logDebug(`Registering the model merge driver failed (non-fatal): ${error}`);
}
