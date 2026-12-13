/**
 * The corpora and their roles, and the whole-repository clones the end-to-end measure reads.
 *
 *   bun corpora.ts                         # each corpus, its role, and whether its clone is there
 *   bun corpora.ts --fetch                 # clone each held-out corpus at its source_commit
 *   bun corpora.ts --fetch --corpus viewer,eshop    # or the corpora named
 *   bun corpora.ts --fetch --dir /path     # another folder (or DR_EVAL_CORPUS_DIR)
 *
 * The clones go to one folder shared by every session and checkout, `~/workspace/eval-corpus/<corpus>`
 * by default. Fetching is idempotent and never deletes or changes what is there: a folder that exists
 * is reported (at the commit, or left alone) and skipped. A new clone claims its folder by creating
 * it, so two sessions fetching at once don't clone into the same place. A clone that fails part way is
 * left as it is, and the report says so: look at it, and remove it yourself before fetching again.
 *
 * Roles (held out, seen, in-sample) are read from `data/<corpus>/meta.json`: see lib/corpora.ts and
 * docs/analyzers/EXTRACTION_EVALUATION.md.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  cloneRoot,
  corporaWithRole,
  loadCorpora,
  planFetch,
  type CloneState,
  type FetchStep
} from "./lib/corpora.js";
import { flagStr, parseFlags } from "./lib/io.js";

function git(
  args: string[],
  cwd?: string
): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: r.status === 0,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? "").trim()
  };
}

/** What is at a clone path: whether it exists, and HEAD's commit when it is a git checkout. */
export function inspectClone(dir: string): CloneState {
  if (!existsSync(dir)) return { exists: false, head: null };
  if (!existsSync(path.join(dir, ".git"))) return { exists: true, head: null };
  const head = git(["rev-parse", "--verify", "--quiet", "HEAD"], dir);
  return { exists: true, head: head.ok && head.out ? head.out : null };
}

/** Where a repository is cloned from: GitHub, or `DR_EVAL_CLONE_BASE` (a folder or URL prefix, for tests). */
export function remoteUrl(
  repository: string,
  env: Record<string, string | undefined> = process.env
): string {
  const base = env.DR_EVAL_CLONE_BASE;
  return base
    ? `${base.replace(/\/$/, "")}/${repository}`
    : `https://github.com/${repository}.git`;
}

/**
 * Clone one corpus at its commit: claim the folder (mkdir fails if another session made it first),
 * then init, fetch the one commit and check it out detached. The repository's history before the
 * commit is not fetched; the working tree is the whole repository.
 */
export function cloneAt(
  step: FetchStep,
  env: Record<string, string | undefined> = process.env
): { ok: boolean; detail: string } {
  mkdirSync(path.dirname(step.dir), { recursive: true });
  try {
    mkdirSync(step.dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      return {
        ok: true,
        detail: "the folder appeared meanwhile (another session): left alone"
      };
    return {
      ok: false,
      detail: `can't create ${step.dir}: ${(e as Error).message}`
    };
  }
  const steps: string[][] = [
    ["init", "--quiet"],
    ["remote", "add", "origin", remoteUrl(step.repository!, env)],
    ["fetch", "--quiet", "--depth", "1", "origin", step.commit!],
    ["checkout", "--quiet", "--detach", "FETCH_HEAD"]
  ];
  for (const args of steps) {
    const r = git(args, step.dir);
    if (!r.ok)
      return {
        ok: false,
        detail: `git ${args[0]} failed: ${r.err || r.out}. The unfinished clone is left at ${step.dir}: remove it yourself before fetching again`
      };
  }
  const head = inspectClone(step.dir).head;
  if (head !== step.commit)
    return {
      ok: false,
      detail: `checked out ${head ?? "nothing"}, not ${step.commit}: left at ${step.dir}`
    };
  return { ok: true, detail: `cloned at ${step.commit!.slice(0, 8)}` };
}

/** Fetch the corpora named (default: the held-out ones). Returns false if any clone failed. */
export function fetchCorpora(opts: {
  corpora?: string[];
  dir?: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}): boolean {
  const env = opts.env ?? process.env;
  const log = opts.log ?? console.log;
  const all = loadCorpora(opts.dataDir);
  const names = opts.corpora ?? corporaWithRole("held-out", opts.dataDir);
  const unknown = names.filter((n) => !all.some((c) => c.corpus === n));
  if (unknown.length)
    throw new Error(
      `no data/<corpus>/meta.json for ${unknown.join(", ")}; corpora: ${all.map((c) => c.corpus).join(", ")}`
    );
  const root = cloneRoot(opts.dir, env);
  log(`Clones in ${root}`);
  let ok = true;
  for (const step of planFetch(
    all.filter((c) => names.includes(c.corpus)),
    root,
    inspectClone
  )) {
    if (step.action !== "clone") {
      log(`  ${step.corpus} (${step.role}): ${step.action}, ${step.detail}`);
      continue;
    }
    log(`  ${step.corpus} (${step.role}): ${step.detail} ...`);
    const r = cloneAt(step, env);
    log(`  ${step.corpus}: ${r.detail}`);
    ok &&= r.ok;
  }
  return ok;
}

function list(dir: string | undefined): void {
  const root = cloneRoot(dir);
  const steps = planFetch(loadCorpora(), root, inspectClone);
  console.log(`Clones in ${root}\n`);
  console.log("| corpus | role | source | clone |");
  console.log("| --- | --- | --- | --- |");
  for (const s of steps) {
    const source = s.repository
      ? `${s.repository}@${s.commit!.slice(0, 8)}`
      : "-";
    const clone =
      s.action === "clone"
        ? "not cloned"
        : s.action === "no-source"
          ? "-"
          : s.detail;
    console.log(`| ${s.corpus} | ${s.role} | ${source} | ${clone} |`);
  }
}

function main(): void {
  const flags = parseFlags(process.argv.slice(2));
  const dir = flagStr(flags, "dir");
  if (!flags.fetch) return list(dir);
  const corpora = flagStr(flags, "corpus")
    ?.split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  if (!fetchCorpora({ corpora, dir })) process.exit(1);
}

if (import.meta.main) main();
