/**
 * Branches that each unstage from one plan changeset merge in git without corrupting its files
 * (#1929). Block-style entries on twenty lines were kept in part by git's union merge (a mapping
 * with duplicate keys: changeset_show failed, changeset_list dropped the plan); entries of one line
 * come back whole, and the tombstones say which of them were unstaged.
 */
import { describe, it, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { Model } from "../../../src/core/model.js";
import { StagedChangesetStorage, parseChangesetFile, stringifyEntries } from "../../../src/core/staged-changeset-storage.js";
import { dedupeTombstones, dropUnstagedChanges } from "../../../src/core/changeset.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetListHandler } from "../../../src/mcp/tools/changeset-list.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const goal = (n: number) => `motivation.goal.g${n}`;

async function withRepo(run: (root: string, planId: string) => Promise<void>) {
  clearModelCache();
  const root = join(tmpdir(), `dr-unstage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(root, { recursive: true });
  try {
    await Model.init(root, { name: "Unstage", version: "0.1.0" });
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "t@example.com");
    git(root, "config", "user.name", "t");
    await writeFile(join(root, ".gitignore"), "/.dr/\n.lock\n");
    await changesetCreateHandler({ name: "plan", rootPath: root });
    const planId = (await new StagedChangesetStorage(root).listIds())[0];
    for (let i = 0; i < 8; i++) {
      clearModelCache();
      await modelAddHandler({ layer: "motivation", type: "goal", name: `g${i}`, attributes: { priority: "high" }, rootPath: root });
    }
    git(root, "add", "-A");
    expect(git(root, "commit", "-qm", "base").status).toBe(0);
    await run(root, planId);
  } finally {
    clearModelCache();
    await rm(root, { recursive: true, force: true });
  }
}

async function unstageOnBranch(root: string, planId: string, branch: string, indexes: number[]) {
  git(root, "checkout", "-q", "main");
  git(root, "checkout", "-qb", branch);
  clearModelCache();
  await new StagedChangesetStorage(root).addChanges(planId, [], [], indexes.map(goal));
  git(root, "add", "-A");
  expect(git(root, "commit", "-qm", branch).status).toBe(0);
}

describe("branches that unstage from one plan (#1929)", () => {
  it("merge without corrupting changes.yaml or unstaged.yaml, and the unstages hold", async () => {
    await withRepo(async (root, planId) => {
      // Neighbouring entries on different branches, the case line-based merging breaks
      await unstageOnBranch(root, planId, "a", [1, 2]);
      await unstageOnBranch(root, planId, "b", [3, 4]);
      await unstageOnBranch(root, planId, "c", [5]);
      git(root, "checkout", "-q", "main");
      for (const branch of ["a", "b", "c"]) {
        const merged = git(root, "merge", "--no-edit", branch);
        expect(merged.out).not.toContain("CONFLICT");
        expect(merged.status).toBe(0);
      }

      // Both files are plain YAML lists of whole entries: no duplicate keys, nothing half-merged
      const dir = join(root, "documentation-robotics", "changesets", planId);
      for (const file of ["changes.yaml", "unstaged.yaml"]) {
        const parsed = yaml.parse(await readFile(join(dir, file), "utf-8"));
        expect(Array.isArray(parsed)).toBe(true);
        for (const entry of parsed) expect(typeof entry).toBe("object");
      }

      // Loading drops what git brought back and a tombstone says was unstaged
      clearModelCache();
      const storage = new StagedChangesetStorage(root);
      const plan = (await storage.load(planId))!;
      expect(plan.changes.map((c) => c.elementId).sort()).toEqual([goal(0), goal(6), goal(7)]);
      expect(plan.unstaged.map((t) => t.change.elementId).sort()).toEqual([1, 2, 3, 4, 5].map(goal));

      // changeset_list still lists the plan, with nothing unreadable
      const listed = JSON.parse((await changesetListHandler({ rootPath: root })).content[0].text as string);
      expect(listed.unreadable).toBeUndefined();
      expect(Object.keys(listed.changesets)).toContain(planId);

      // The next write leaves a clean file: only the staged changes
      await storage.save(plan);
      const after = yaml.parse(await readFile(join(dir, "changes.yaml"), "utf-8"));
      expect(after.map((c: { elementId: string }) => c.elementId)).toEqual([goal(0), goal(6), goal(7)]);
    });
  }, 60_000);

  it("keeps one tombstone when two branches unstage the same change", async () => {
    await withRepo(async (root, planId) => {
      await unstageOnBranch(root, planId, "a", [2]);
      await unstageOnBranch(root, planId, "b", [2, 3]);
      git(root, "checkout", "-q", "main");
      expect(git(root, "merge", "--no-edit", "a").status).toBe(0);
      expect(git(root, "merge", "--no-edit", "b").status).toBe(0);
      clearModelCache();
      const plan = (await new StagedChangesetStorage(root).load(planId))!;
      expect(plan.unstaged.filter((t) => t.change.elementId === goal(2))).toHaveLength(1);
      expect(plan.changes.map((c) => c.elementId)).not.toContain(goal(2));
      expect(plan.changes.map((c) => c.elementId)).not.toContain(goal(3));
    });
  }, 60_000);
});

describe("a changeset file that is not valid YAML", () => {
  it("names the file that failed, in load and in changeset_list", async () => {
    await withRepo(async (root, planId) => {
      const dir = join(root, "documentation-robotics", "changesets", planId);
      // An active plan that can't load stops every read (the model is not shown without its staged
      // changes); a plan that isn't active is the one changeset_list has to report
      await changesetDeactivateHandler({ rootPath: root });
      // The shape a union merge of block entries left: two keys of one mapping
      await writeFile(join(dir, "changes.yaml"), "- type: add\n  elementId: a\n  elementId: b\n");
      clearModelCache();
      await expect(new StagedChangesetStorage(root).load(planId)).rejects.toThrow(/changes\.yaml is not valid YAML/);
      await expect(new StagedChangesetStorage(root).load(planId)).rejects.toThrow(/git merge/);
      await expect(new StagedChangesetStorage(root).load(planId)).rejects.not.toThrow(/metadata\.yaml/);

      const listed = JSON.parse((await changesetListHandler({ rootPath: root })).content[0].text as string);
      expect(Object.keys(listed.changesets)).not.toContain(planId);
      expect(listed.unreadable).toHaveLength(1);
      expect(listed.unreadable[0].id).toBe(planId);
      expect(listed.unreadable[0].error).toContain("changes.yaml");
      expect(listed.more).toContain("NOT in this list");
    });
  }, 60_000);

  it("parseChangesetFile names the file for a failure that is not a duplicate key", () => {
    expect(() => parseChangesetFile("/x/unstaged.yaml", "- {unclosed")).toThrow(/unstaged\.yaml is not valid YAML/);
  });
});

describe("one entry per line", () => {
  const entries = [
    { type: "add", elementId: "a.b.c", layerName: "a", after: { name: "multi\nline: with # hash", on: "off", n: 1 }, sequenceNumber: 0 },
    { type: "delete", elementId: "a.b.d", layerName: "a", before: { x: [1, 2, { y: null }] }, sequenceNumber: 1 },
  ];

  it("writes each entry as a single line and reads the same list back", () => {
    const text = stringifyEntries(entries);
    expect(text.split("\n").filter((l) => l && !l.startsWith("#"))).toHaveLength(entries.length);
    expect(yaml.parse(text)).toEqual(entries);
    expect(stringifyEntries([])).toBe("");
  });

  it("still reads a file written in block style", () => {
    const block = "- type: add\n  elementId: a.b.c\n  layerName: a\n  sequenceNumber: 0\n#\n- type: add\n  elementId: a.b.d\n  layerName: a\n  sequenceNumber: 1\n#\n";
    expect(parseChangesetFile("changes.yaml", block)).toHaveLength(2);
  });
});

describe("dropUnstagedChanges and dedupeTombstones", () => {
  const change = (elementId: string, sequenceNumber: number, type = "add") => ({ type, elementId, layerName: "m", sequenceNumber }) as any;
  const tombstone = (elementId: string, sequence: number, removedAt = 9, extra: object = {}) =>
    ({ sequence, removedAt, change: { type: "add", elementId, layerName: "m" }, ...extra }) as any;

  it("drops a change its tombstone matches by sequence, element, type and time", () => {
    const changes = [change("a", 0), change("b", 1), change("c", 2)];
    expect(dropUnstagedChanges(changes, [tombstone("b", 1)]).map((c) => c.elementId)).toEqual(["a", "c"]);
  });

  it("keeps a change that only shares an element or a number with a tombstone", () => {
    const changes = [change("a", 0), change("b", 4), change("a", 5, "update")];
    expect(dropUnstagedChanges(changes, [tombstone("a", 3), tombstone("b", 1)])).toBe(changes);
  });

  it("keeps a change of another branch's to the same element with the same number (#2866)", () => {
    const at = (made: any, timestamp: string) => ({ ...made, timestamp });
    const [ours, theirs] = [at(change("a", 3, "update"), "2026-01-01T00:00:00.000Z"), at(change("a", 3, "update"), "2026-01-01T00:00:01.000Z")];
    const gone = tombstone("a", 3);
    expect(dropUnstagedChanges([ours, theirs], [{ ...gone, change: ours }])).toEqual([theirs]);
  });

  it("drops a change whatever time it has had since or before, by the versions its rewrites left (#2866)", () => {
    const at = (second: number) => ({ ...change("a", 3, "update"), timestamp: `2026-01-01T00:00:0${second}.000Z` }) as any;
    const [first, folded] = [at(0), at(1)];
    const rewrite = { sequence: 3, removedAt: 5, change: first, rewritten: true } as any;
    // Unstaged as it was at first, or as it came to be, where the other branch has it in the other form.
    expect(dropUnstagedChanges([folded], [rewrite, { sequence: 3, removedAt: 6, change: first }])).toEqual([]);
    expect(dropUnstagedChanges([first], [rewrite, { sequence: 3, removedAt: 6, change: folded }])).toEqual([]);
    expect(dropUnstagedChanges([at(2)], [rewrite, { sequence: 3, removedAt: 6, change: folded }])).toHaveLength(1);
  });

  it("drops a link's row that has lost its mark, unless another removal shows that two branches differ (#2866)", () => {
    const row = (sequenceNumber: number, second: number, extra: object = {}) => ({ type: "relationship-delete", elementId: "a::serves::b", layerName: "m", sequenceNumber, timestamp: `2026-01-01T00:00:0${second}.000Z`, ...extra }) as any;
    const gone = { sequence: 2, removedAt: 6, change: row(2, 0, { implied: true }) } as any;
    expect(dropUnstagedChanges([row(2, 0)], [gone])).toEqual([]);
    expect(dropUnstagedChanges([row(2, 0), row(5, 1)], [gone])).toHaveLength(2);
    expect(dropUnstagedChanges([row(2, 0, { implied: true })], [{ ...gone, change: row(2, 0) }])).toHaveLength(1);
  });

  it("ignores the tombstone of a change that was rewritten in place", () => {
    const changes = [change("a", 0)];
    expect(dropUnstagedChanges(changes, [tombstone("a", 0, 3, { rewritten: true })])).toBe(changes);
  });

  it("keeps the first of identical tombstones, and tells a rewrite from an unstage", () => {
    const out = dedupeTombstones([
      tombstone("a", 1),
      tombstone("a", 1),
      tombstone("a", 1, 9, { rewritten: true }),
      tombstone("a", 1, 12),
    ]);
    expect(out).toHaveLength(3);
  });
});
