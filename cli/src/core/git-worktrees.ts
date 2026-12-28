/**
 * The one reading of `git worktree list --porcelain`: the project registry discovers a project's
 * checkouts from it, and the MCP dispatch refuses a write that names no `rootPath` in a repository
 * with more than one of them (#2701). A module of its own so neither has to load the other.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** One record of `git worktree list --porcelain`. The first is the main worktree, or the bare repository itself. */
export interface WorktreeRecord {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

function parseWorktreePorcelain(output: string): WorktreeRecord[] {
  const records: WorktreeRecord[] = [];
  let current: WorktreeRecord | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = {
        path: line.slice("worktree ".length),
        head: "",
        branch: null,
        bare: false,
        locked: false,
        prunable: false,
      };
      records.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  return records;
}

/** The worktrees of the repository `folder` is in, as git has them now. Throws when git can't list them. */
export async function listWorktrees(folder: string): Promise<WorktreeRecord[]> {
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: folder, maxBuffer: 16 * 1024 * 1024 });
  return parseWorktreePorcelain(stdout);
}
