/**
 * Where an experiment comes from, and the commit it is identified by: a CLI worktree (a path), a branch
 * of this repository, or a fork (a git URL at a ref). An experiment is a commit: what isn't committed
 * isn't in it, so a path with uncommitted changes to tracked files is refused. Dependency-free (git only).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { run } from "./exec.js";

export type SourceKind = "path" | "branch" | "url";

/** The source of an experiment as recorded in its registry entry. */
export interface ExperimentSource {
  kind: SourceKind;
  /** A path's absolute directory, a URL, or (a branch) the repository the branch is in. */
  location: string;
  /** The ref asked for: a branch, tag or commit; null for a path at its detached HEAD. */
  ref: string | null;
  /** The full commit the experiment is. */
  commit: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** A git URL: scheme://..., scp-style user@host:path, or a file URL. */
export function looksLikeUrl(spec: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(spec) || /^[\w.-]+@[\w.-]+:/.test(spec);
}

/** What `spec` names: an existing directory is a path, a URL a fork, anything else a branch or ref of this repository. */
export function classifySource(spec: string, isDir: (p: string) => boolean = existsSync): SourceKind {
  if (looksLikeUrl(spec)) return "url";
  if (isDir(path.resolve(spec))) return "path";
  return "branch";
}

function revParseCommit(repo: string, ref: string): string {
  let sha = "";
  try {
    sha = run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo });
  } catch {
    // named below: `--quiet` leaves git silent about a ref it doesn't have
  }
  if (!FULL_SHA.test(sha)) throw new Error(`${ref} is not a directory, nor a branch, tag or commit of ${repo}`);
  return sha;
}

/**
 * The commit a ref names at a remote: a full sha as given, else what `git ls-remote` returns for the ref by
 * its exact name (`HEAD`, a tag, then a branch; an annotated tag's peeled commit). A name that only ends in
 * the ref (`team/feat` for `feat`) is a different ref, so it is not taken for it.
 */
export function remoteCommit(url: string, ref: string): string {
  if (FULL_SHA.test(ref)) return ref;
  const out = run("git", ["ls-remote", url, ref, `${ref}^{}`]);
  const byName = new Map(out.split("\n").filter(Boolean).map((l) => l.split(/\s+/) as [string, string]).map(([sha, name]) => [name, sha] as const));
  for (const name of [ref, `refs/tags/${ref}`, `refs/heads/${ref}`]) {
    const sha = byName.get(`${name}^{}`) ?? byName.get(name);
    if (sha && FULL_SHA.test(sha)) return sha;
  }
  throw new Error(`no ref ${ref} at ${url}`);
}

/**
 * Resolve an experiment's source to its commit.
 *
 *   resolveSource(".")                                  a worktree at its HEAD (it must have no uncommitted changes)
 *   resolveSource("/path/to/worktree", { ref: "x" })    a ref of that repository
 *   resolveSource("my-branch", { repo })                a branch of `repo` (this repository)
 *   resolveSource("https://github.com/o/r.git", { ref: "v1" })   a fork at a ref (default: its HEAD)
 */
export function resolveSource(spec: string, options: { ref?: string; repo: string }): ExperimentSource {
  const kind = classifySource(spec);
  if (kind === "url") {
    const ref = options.ref ?? "HEAD";
    return { kind, location: spec, ref: options.ref ?? null, commit: remoteCommit(spec, ref) };
  }
  if (kind === "branch") {
    const ref = options.ref ?? spec;
    return { kind, location: options.repo, ref, commit: revParseCommit(options.repo, ref) };
  }
  // a folder inside a checkout names the checkout: its top level is what is fetched
  let dir = path.resolve(spec);
  try {
    dir = run("git", ["rev-parse", "--show-toplevel"], { cwd: dir });
  } catch {
    throw new Error(`${dir} is not a git checkout`);
  }
  if (options.ref) return { kind, location: dir, ref: options.ref, commit: revParseCommit(dir, options.ref) };
  const dirty = run("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: dir });
  if (dirty) throw new Error(`${dir} has uncommitted changes to tracked files; an experiment is a commit, so commit them (or name a ref with --ref):\n${dirty}`);
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir });
  return { kind, location: dir, ref: branch === "HEAD" ? null : branch, commit: revParseCommit(dir, "HEAD") };
}

/** The repository's own top level, for a branch given by name. */
export function repoToplevel(from: string): string {
  return run("git", ["rev-parse", "--show-toplevel"], { cwd: from });
}
