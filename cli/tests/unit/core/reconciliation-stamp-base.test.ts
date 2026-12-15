/** A reconcile stamps a commit the base branch keeps, since a squash merge drops the branch's own (#2079). */
import { describe, it, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReconciledStamp, stampableCommit } from "../../../src/core/reconciliation.js";

// Each test has a repo of its own: the files run concurrently.
async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "dr-stamp-"));
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = async (file: string) => {
    await writeFile(join(dir, file), file);
    git("add", "-A");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  return { dir, git, commit };
}

describe("stampableCommit", () => {
  it("keeps a commit the base branch has", async () => {
    const { dir, git, commit } = await repo();
    const a = await commit("a");
    expect(stampableCommit(dir, a)).toBe(a);
  });

  it("names the commit the branch left main at, not the branch's own commit or a merge of main into it", async () => {
    const { dir, git, commit } = await repo();
    const a = await commit("a");
    git("checkout", "-qb", "feature");
    await commit("f1");
    git("checkout", "-q", "main");
    const b = await commit("b");
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-edit", "main");
    const merge = git("rev-parse", "HEAD");
    // After merging main in, the branch left main at its new head.
    expect(stampableCommit(dir, merge)).toBe(b);
    expect(stampableCommit(dir, merge)).not.toBe(a);
  });

  it("keeps the commit when there is no base branch to compare with", async () => {
    const { dir, git, commit } = await repo();
    await commit("a");
    git("branch", "-m", "trunk");
    const c = await commit("c");
    expect(stampableCommit(dir, c)).toBe(c);
  });
});

describe("readReconciledStamp", () => {
  it("reads read_commit beside code_commit", () => {
    expect(readReconciledStamp({ changeset: "x", changeset_id: "id", landed_at: "t", code_commit: "abc1234", read_commit: "def5678" })).toEqual({
      changeset: "x",
      changeset_id: "id",
      landed_at: "t",
      code_commit: "abc1234",
      read_commit: "def5678",
    });
  });
});
