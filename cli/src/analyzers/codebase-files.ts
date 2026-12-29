/**
 * The files of a codebase, for the store-candidate reader (cards/store-candidates.ts): git's list
 * (tracked and untracked, not ignored) relative to the codebase root, and their text on demand.
 * Read-only git, no shell. Without git, an empty list: the reader then has nothing to name.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { StoreSources } from "./cards/store-candidates.js";
import { GIT_READ_CONFIG } from "../core/git-read-config.js";

/** A source file larger than this is not read. */
const MAX_READ_BYTES = 512 * 1024;

/** The codebase's files and a reader for their text; `error` says why the list is empty when git can't list it. */
export function readCodebaseFiles(codebaseRoot: string): StoreSources & { error?: string } {
  const r = spawnSync("git", [...GIT_READ_CONFIG, "ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: codebaseRoot,
    encoding: "utf-8",
    stdio: "pipe",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    return { files: [], read: () => undefined, error: (r.error?.message ?? r.stderr ?? `git exited ${r.status}`).trim() };
  }
  const files = r.stdout.split("\0").filter(Boolean);
  return {
    files,
    read(file) {
      try {
        const full = path.join(codebaseRoot, file);
        // A file too large to scan is not read into memory: the reader lists it as not read.
        if (statSync(full).size > MAX_READ_BYTES) return undefined;
        return readFileSync(full, "utf-8");
      } catch {
        return undefined;
      }
    },
  };
}
