/**
 * Git asked about many things in one call, the request on stdin: the branches a listing of plans
 * asks about (sibling-plans.ts, #2549) and the files a comparison reads at a base commit (#2748).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { GIT_READ_CONFIG } from "./git-read-config.js";

/** Large enough that no listing is cut: output past Node's 1 MB default would read as a failed call. */
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;

/** One git call with the pinned settings, `input` on stdin: its stdout as bytes, or null when the call failed. */
export function gitBytes(repository: string, args: string[], input?: string): Buffer | null {
  const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd: repository, timeout: 30_000, maxBuffer: GIT_OUTPUT_LIMIT, ...(input === undefined ? {} : { input }) });
  // Output past the limit can leave git's status 0 and the output cut short: the error says so.
  return !r.error && r.status === 0 ? r.stdout : null;
}

/** Files asked of one `cat-file` call, so that one that fails (too much output) leaves only its own to read alone. */
const BLOBS_PER_CALL = 500;

/**
 * A path both batch calls can be asked about and believed: printable ASCII (git reads an argument's
 * non-ASCII name as macOS composes it, and stdin as it is), relative, and written the one way git
 * names it.
 */
const isPlainPath = (file: string): boolean => /^[\x20-\x7e]+$/.test(file) && path.posix.normalize(file) === file && !/^(?:\/|\.\.?(?:\/|$))|\/$/.test(file);

/**
 * What `files` (paths from the top of the work tree) held at `commit`, in as few git calls as
 * {@link BLOBS_PER_CALL} allows: the text of each that was a file there, and null for each the
 * commit's tree has nothing at. A path this can't answer for is left out, for the caller to read
 * alone: a folder, a path git may name another way, one the tree has whose content git can't give
 * (a submodule), and every path when a call or the commit can't be read.
 */
export function readBlobsAtCommit(top: string, commit: string, files: string[]): Map<string, string | null> {
  const read = new Map<string, string | null>();
  // Not asked: a line break ends a request, and git reads `./` and `../` from where it runs, failing the
  // whole call for a path that leaves the repository.
  const asked = files.filter((file) => !/[\r\n]|^\.\.?(?:\/|$)/.test(file));
  for (let from = 0; from < asked.length; from += BLOBS_PER_CALL) {
    const batch = asked.slice(from, from + BLOBS_PER_CALL);
    // The commit is asked first: where git can't read it, every path reads as missing.
    const out = gitBytes(top, ["cat-file", "--batch"], [`${commit}^{commit}`, ...batch.map((file) => `${commit}:${file}`)].join("\n") + "\n");
    if (!out) continue;
    const missing: string[] = [];
    let at = 0;
    for (const file of [undefined, ...batch]) {
      const end = out.indexOf("\n", at);
      if (end === -1) break;
      const header = out.toString("utf-8", at, end);
      at = end + 1;
      const object = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
      if (!object) {
        if (file === undefined) break;
        if (header.endsWith(" missing") && isPlainPath(file)) missing.push(file);
        continue;
      }
      const size = Number(object[2]);
      // Content that is not all there is not the file: left out.
      if (at + size > out.length) break;
      if (file !== undefined && object[1] === "blob") read.set(file, out.toString("utf-8", at, at + size));
      // The content is followed by a newline of git's own.
      at += size + 1;
    }
    for (const file of notInTree(top, commit, missing)) read.set(file, null);
  }
  return read;
}

/** Those of `files` (plain paths) the commit's tree has no entry at: none when git can't say. */
function notInTree(top: string, commit: string, files: string[]): string[] {
  if (files.length === 0) return [];
  const listed = gitBytes(top, ["--literal-pathspecs", "ls-tree", "-z", "--name-only", "--full-tree", commit, "--", ...files]);
  if (!listed) return [];
  const held = new Set(listed.toString("utf-8").split("\0"));
  return files.filter((file) => !held.has(file));
}
