/**
 * The labelled corpora and the part each plays in a measurement: held out, seen, or in-sample.
 *
 * The role is recorded where the corpus is, in `data/<corpus>/meta.json` (`held_out`, `seen`), so a
 * script asks the registry and keeps no list of its own. The measures that use the roles are in
 * docs/analyzers/EXTRACTION_EVALUATION.md.
 *
 * The same file says where a corpus's whole repository is cloned for the end-to-end measure
 * (`corpora.ts --fetch`): one folder shared by every session, outside the repository.
 */
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessDir } from "./env.js";
import { readJson } from "./io.js";

/**
 * - `held-out`: nothing about the corpus was read while rules, questions, criteria or thresholds were
 *   written. These decide a verdict.
 * - `seen`: held out when measured, then read while a gold revision was drawn up. Reported beside the
 *   verdict, never part of it, and never trained on.
 * - `in-sample`: the corpora the rules and thresholds were fitted on.
 */
export type CorpusRole = "held-out" | "seen" | "in-sample";

/** The fields of `meta.json` the registry reads (the file holds more). */
export interface CorpusMeta {
  corpus: string;
  held_out?: boolean;
  seen?: boolean;
  source_repository?: string;
  source_commit?: string;
}

export interface CorpusRecord {
  corpus: string;
  role: CorpusRole;
  /** `owner/name` on GitHub, when the corpus was cloned from a public repository. */
  sourceRepository?: string;
  /** The commit the cards were built from, and the whole-repository clone is checked out at. */
  sourceCommit?: string;
}

/** Report order: the in-sample corpora first, then the others by the order they were added. */
const REPORT_ORDER = [
  "dr-cli",
  "fastapi",
  "petclinic",
  "viewer",
  "jaeger-ui",
  "miniflux",
  "eshop",
  "umami"
];

/** A corpus's role. `held_out` and `seen` exclude each other: a corpus is one or the other, or neither. */
export function corpusRole(meta: CorpusMeta): CorpusRole {
  if (meta.held_out && meta.seen)
    throw new Error(
      `${meta.corpus}: meta.json says both held_out and seen; a corpus is one or the other`
    );
  if (meta.held_out) return "held-out";
  if (meta.seen) return "seen";
  return "in-sample";
}

export function recordOf(meta: CorpusMeta): CorpusRecord {
  return {
    corpus: meta.corpus,
    role: corpusRole(meta),
    ...(meta.source_repository
      ? { sourceRepository: meta.source_repository }
      : {}),
    ...(meta.source_commit ? { sourceCommit: meta.source_commit } : {})
  };
}

function orderOf(corpus: string): number {
  const i = REPORT_ORDER.indexOf(corpus);
  return i < 0 ? REPORT_ORDER.length : i;
}

/** Every corpus under `data/` that has a `meta.json`, in report order (unknown ones last, by name). */
export function loadCorpora(dataDir?: string): CorpusRecord[] {
  const dir = dataDir ?? path.join(harnessDir(), "data");
  return readdirSync(dir, { withFileTypes: true })
    .filter(
      (e) => e.isDirectory() && existsSync(path.join(dir, e.name, "meta.json"))
    )
    .map((e) => {
      const meta = readJson<Partial<CorpusMeta>>(
        path.join(dir, e.name, "meta.json"),
        {}
      );
      return recordOf({ ...meta, corpus: e.name });
    })
    .sort(
      (a, b) => orderOf(a.corpus) - orderOf(b.corpus) || (a.corpus < b.corpus ? -1 : 1)
    );
}

/** The names of the corpora in a role, in report order. */
export function corporaWithRole(
  role: CorpusRole,
  dataDir?: string
): string[] {
  return loadCorpora(dataDir)
    .filter((c) => c.role === role)
    .map((c) => c.corpus);
}

/** Where whole-repository clones live: `--dir`, else `DR_EVAL_CORPUS_DIR`, else `~/workspace/eval-corpus`. */
export function cloneRoot(
  flag?: string,
  env: Record<string, string | undefined> = process.env,
  home: string = os.homedir()
): string {
  return path.resolve(
    flag ??
      (env.DR_EVAL_CORPUS_DIR || path.join(home, "workspace", "eval-corpus"))
  );
}

export function cloneDir(root: string, corpus: string): string {
  return path.join(root, corpus);
}

/** What is at a corpus's clone path, as far as `git` can say. */
export interface CloneState {
  exists: boolean;
  /** HEAD's commit, null when the folder is not a git checkout or has no commit yet. */
  head: string | null;
}

export type FetchAction =
  /** Nothing is there: clone the repository and check out the commit. */
  | "clone"
  /** A clone is there, at the commit. */
  | "present"
  /** Something is there that isn't the commit (another commit, an unfinished clone, a plain folder): left alone. */
  | "left-alone"
  /** The corpus has no source repository or commit (the in-sample corpora): nothing to clone. */
  | "no-source";

export interface FetchStep {
  corpus: string;
  role: CorpusRole;
  action: FetchAction;
  dir: string;
  repository?: string;
  commit?: string;
  /** Why the action is what it is, for the report. */
  detail: string;
}

/**
 * What fetching each corpus would do. Pure: `inspect` says what is at a path. It never plans a
 * deletion or a change to what is there: an existing folder is `present` or `left-alone`.
 */
export function planFetch(
  records: CorpusRecord[],
  root: string,
  inspect: (dir: string) => CloneState
): FetchStep[] {
  return records.map((r) => {
    const dir = cloneDir(root, r.corpus);
    const base = { corpus: r.corpus, role: r.role, dir };
    if (!r.sourceRepository || !r.sourceCommit)
      return {
        ...base,
        action: "no-source",
        detail: "meta.json has no source_repository and source_commit"
      };
    const found = {
      repository: r.sourceRepository,
      commit: r.sourceCommit
    };
    const state = inspect(dir);
    if (!state.exists)
      return {
        ...base,
        ...found,
        action: "clone",
        detail: `clone ${r.sourceRepository} at ${r.sourceCommit.slice(0, 8)}`
      };
    if (state.head === r.sourceCommit)
      return {
        ...base,
        ...found,
        action: "present",
        detail: `already at ${r.sourceCommit.slice(0, 8)}`
      };
    return {
      ...base,
      ...found,
      action: "left-alone",
      detail: state.head
        ? `checked out at ${state.head.slice(0, 8)}, not ${r.sourceCommit.slice(0, 8)}`
        : "not a finished git checkout (another session may be cloning it)"
    };
  });
}
