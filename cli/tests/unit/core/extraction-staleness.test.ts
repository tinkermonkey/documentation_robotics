/**
 * Whether an as-built record was read at another commit, or from another base, than the branch has
 * now (#2090): it says so and decides nothing.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentBase,
  filesChangedSince,
  recordBehind,
  recordBehindText
} from "../../../src/core/extraction-staleness.js";

/** A repository of its own per test: the unit block runs its tests concurrently. */
const roots: string[] = [];
async function repo() {
  const root = join(
    tmpdir(),
    `dr-staleness-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  roots.push(root);
  await mkdir(root, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
      { cwd: root, encoding: "utf-8" }
    );
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = async (file: string, text: string, message: string) => {
    await writeFile(join(root, file), text);
    git("add", file);
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  return { root, git, commit };
}

afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

describe("recordBehind", () => {
  it("is null for a record read at the branch's head from its base", async () => {
    const { root, git, commit } = await repo();
    const base = await commit("a.txt", "1", "base");
    git("checkout", "-qb", "feature");
    const head = await commit("b.txt", "1", "build");
    expect(
      recordBehind({ gitHead: head, since: "main", base }, root)
    ).toBeNull();
    // No base recorded (an older record) and no since: the commit alone decides.
    expect(recordBehind({ gitHead: head, since: "main" }, root)).toBeNull();
    expect(recordBehind({ gitHead: head, since: null }, root)).toBeNull();
  });

  it("says the head moved after a commit since the run", async () => {
    const { root, git, commit } = await repo();
    const base = await commit("a.txt", "1", "base");
    git("checkout", "-qb", "feature");
    const read = await commit("b.txt", "1", "build");
    const head = await commit("b.txt", "2", "review fix");
    const behind = recordBehind({ gitHead: read, since: "main", base }, root);
    expect(behind).toMatchObject({
      head,
      headMoved: true,
      baseMoved: false,
      base
    });
    const text = recordBehindText(behind!);
    // The one ready call, when the caller knows the changeset and the plan (#2454).
    expect(recordBehindText(behind!, "It", { changeset: "as-built", plan: "the-plan" })).toContain('run codebase_extract again with changeset: "as-built", since: "main", plan: "the-plan" to read');
    expect(text).toContain(
      `was read at ${read.slice(0, 7)} since main (base ${base.slice(0, 7)})`
    );
    expect(text).toContain(
      `the branch is now at ${head.slice(0, 7)} (base ${base.slice(0, 7)})`
    );
    expect(text).toContain('run codebase_extract again with since: "main"');
  });

  it("says the base moved when the branch was rebased over a newer main", async () => {
    const { root, git, commit } = await repo();
    const base = await commit("a.txt", "1", "base");
    git("checkout", "-qb", "feature");
    const read = await commit("b.txt", "1", "build");
    git("checkout", "-q", "main");
    const newMain = await commit("c.txt", "1", "newer main");
    git("checkout", "-q", "feature");
    git("rebase", "main");
    const behind = recordBehind({ gitHead: read, since: "main", base }, root);
    expect(behind).toMatchObject({
      headMoved: true,
      baseMoved: true,
      base: newMain
    });
  });

  it("does not count a commit that touches only DR's own folders (landing a plan commits those)", async () => {
    const { root, git, commit } = await repo();
    const base = await commit("a.txt", "1", "base");
    git("checkout", "-qb", "feature");
    const head = await commit("b.txt", "1", "build");
    await mkdir(join(root, "documentation-robotics", "model"), { recursive: true });
    await commit("documentation-robotics/model/x.yaml", "a: 1", "DR model: land the plan");
    expect(
      recordBehind({ gitHead: head, since: "main", base }, root)
    ).toBeNull();
    // A commit of code after it is still a move.
    await commit("c.txt", "1", "review fix");
    expect(
      recordBehind({ gitHead: head, since: "main", base }, root)
    ).toMatchObject({ headMoved: true, baseMoved: false });
  });

  it("says the base moved even when the commit did not (the since ref moved onto the branch)", async () => {
    const { root, git, commit } = await repo();
    const base = await commit("a.txt", "1", "base");
    git("checkout", "-qb", "feature");
    const head = await commit("b.txt", "1", "build");
    git("branch", "-f", "main", "feature");
    expect(
      recordBehind({ gitHead: head, since: "main", base }, root)
    ).toMatchObject({ headMoved: false, baseMoved: true, base: head });
  });

  it("says nothing it can't know: a since that is not a commit leaves the base unchecked, no repository leaves everything", async () => {
    const { root, git, commit } = await repo();
    const head = await commit("a.txt", "1", "base");
    expect(currentBase(root, "no-such-ref")).toBeNull();
    expect(currentBase(root, "--upload-pack=x")).toBeNull();
    expect(
      recordBehind(
        { gitHead: head, since: "no-such-ref", base: "x".repeat(40) },
        root
      )
    ).toBeNull();
    expect(recordBehind(undefined, root)).toBeNull();
    const outside = join(tmpdir(), `dr-staleness-none-${Date.now()}`);
    await mkdir(outside, { recursive: true });
    try {
      expect(
        recordBehind({ gitHead: head, since: "main" }, outside)
      ).toBeNull();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("filesChangedSince (#2275)", () => {
  it("names the files that differ from a commit, relative to the codebase root, and says nothing it can't tell", async () => {
    const { root, git, commit } = await repo();
    await mkdir(join(root, "pkg", "src"), { recursive: true });
    await commit("pkg/src/a.ts", "export const a = 1;\n", "a");
    const first = await commit("pkg/src/b.ts", "export const b = 1;\n", "b");
    await commit("pkg/src/a.ts", "export const a = 2;\n", "a again");
    const codebase = join(root, "pkg");
    expect([...filesChangedSince(codebase, first, ["src/a.ts", "src/b.ts"])]).toEqual(["src/a.ts"]);
    expect(filesChangedSince(codebase, first, ["src/b.ts"]).size).toBe(0);
    // An uncommitted edit counts: the working tree is what the code is now.
    await writeFile(join(root, "pkg/src/b.ts"), "export const b = 3;\n");
    expect([...filesChangedSince(codebase, first, ["src/b.ts"])]).toEqual(["src/b.ts"]);
    // A commit git doesn't have, or no commit: empty means "can't tell".
    expect(filesChangedSince(codebase, "f".repeat(40), ["src/a.ts"]).size).toBe(0);
    expect(filesChangedSince(codebase, "", ["src/a.ts"]).size).toBe(0);
    expect(git("rev-parse", "HEAD")).toHaveLength(40);
  });
});
