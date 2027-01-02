/**
 * Two branches that extend the same staged changeset merge in git without a conflict (#1705):
 * stats, lastSequence, modified and the tombstones are computed on load or kept in their own file,
 * `changes.yaml` and `unstaged.yaml` carry a union merge rule, and a sequence number both branches
 * took is renumbered on load. Run against a real two-branch `git merge` in a temp repository.
 */
import { describe, it, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { renumberDuplicateSequences } from "../../../src/core/changeset.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

async function stageGoal(rootPath: string, name: string) {
  clearModelCache();
  await modelAddHandler({ layer: "motivation", type: "goal", name, attributes: { priority: "high" }, rootPath });
}

describe("two branches extending one staged changeset (#1705)", () => {
  it("merges with git, renumbers the duplicated sequences, validates and lands", async () => {
    clearModelCache();
    const root = join(tmpdir(), `dr-merge-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(root, { recursive: true });
    try {
      await Model.init(root, { name: "Merge", version: "0.1.0" });
      git(root, "init", "-q", "-b", "main");
      git(root, "config", "user.email", "t@example.com");
      git(root, "config", "user.name", "t");
      await writeFile(join(root, ".gitignore"), "/.dr/\n.lock\n");

      await changesetCreateHandler({ name: "shared-plan", rootPath: root });
      const planId = (await new StagedChangesetStorage(root).listIds())[0];
      await stageGoal(root, "base-goal");
      git(root, "add", "-A");
      expect(git(root, "commit", "-qm", "base").status).toBe(0);

      // The changesets folder carries the union rule
      const rules = await readFile(join(root, "documentation-robotics", "changesets", ".gitattributes"), "utf-8");
      expect(rules).toContain("*/changes.yaml merge=union");
      expect(rules).toContain("*/unstaged.yaml merge=union");

      // Branch a stages two goals and unstages the base one
      git(root, "checkout", "-qb", "branch-a");
      await stageGoal(root, "goal-from-a");
      await stageGoal(root, "second-from-a");
      await new StagedChangesetStorage(root).addChanges(planId, [], [], ["motivation.goal.base-goal"]);
      git(root, "add", "-A");
      expect(git(root, "commit", "-qm", "a").status).toBe(0);

      // Branch b (from main) stages one goal
      git(root, "checkout", "-q", "main");
      git(root, "checkout", "-qb", "branch-b");
      await stageGoal(root, "goal-from-b");
      await stageGoal(root, "second-from-b");
      git(root, "add", "-A");
      expect(git(root, "commit", "-qm", "b").status).toBe(0);

      const merged = git(root, "merge", "--no-edit", "branch-a");
      expect(merged.out).not.toContain("CONFLICT");
      expect(merged.status).toBe(0);

      clearModelCache();
      const storage = new StagedChangesetStorage(root);
      const plan = (await storage.load(planId))!;
      const ids = plan.changes.map((c) => c.elementId).sort();
      expect(ids).toEqual(
        [
          "motivation.goal.goal-from-a",
          "motivation.goal.goal-from-b",
          "motivation.goal.second-from-a",
          "motivation.goal.second-from-b",
        ].sort()
      );
      // base-goal was unstaged on a, and b appended beside it: the unstage and both sides' entries survive
      expect(plan.unstaged.map((t) => t.change.elementId)).toEqual(["motivation.goal.base-goal"]);
      const sequences = plan.changes.map((c) => (c as any).sequenceNumber as number);
      // Both branches numbered their entries from the same point; the second side's were renumbered
      expect(new Set(sequences).size).toBe(sequences.length);
      expect(sequences).toHaveLength(4);
      expect(plan.lastSequence).toBeGreaterThanOrEqual(Math.max(...sequences));

      // Validate and land
      clearModelCache();
      const model = await Model.load(root, { lazyLoad: false });
      const manager = new StagingAreaManager(model.rootPath, model);
      const changeset = (await manager.load(planId))!;
      const result = await manager.commit(model, changeset.id, { validate: true });
      expect(result.committed).toBe(4);
      clearModelCache();
      const after = await Model.load(root, { lazyLoad: false });
      for (const name of ["goal-from-a", "goal-from-b", "second-from-a", "second-from-b"]) {
        expect(after.getElementById(`motivation.goal.${name}`)).toBeDefined();
      }
    } finally {
      clearModelCache();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps metadata.yaml free of what is computed on load", async () => {
    const root = join(tmpdir(), `dr-merge-meta-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(root, { recursive: true });
    try {
      await Model.init(root, { name: "Meta", version: "0.1.0" });
      await changesetCreateHandler({ name: "p", rootPath: root });
      const id = (await new StagedChangesetStorage(root).listIds())[0];
      await stageGoal(root, "one");
      await stageGoal(root, "two");
      const meta = await readFile(join(root, "documentation-robotics", "changesets", id, "metadata.yaml"), "utf-8");
      expect(meta).not.toContain("stats:");
      expect(meta).not.toContain("lastSequence");
      expect(meta).not.toContain("unstaged");
      const plan = (await new StagedChangesetStorage(root).load(id))!;
      expect(plan.lastSequence).toBe(1);
      expect(plan.stats.additions).toBe(2);
    } finally {
      clearModelCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads an old-format changeset (stats, lastSequence and tombstones in metadata.yaml)", async () => {
    const root = join(tmpdir(), `dr-merge-old-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const dir = join(root, "documentation-robotics", "changesets", "old");
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(
        join(dir, "metadata.yaml"),
        [
          "id: old",
          "name: old",
          "created: 2026-01-01T00:00:00.000Z",
          "modified: 2026-01-02T00:00:00.000Z",
          "status: staged",
          "baseSnapshot: sha256:x",
          "stats:",
          "  additions: 1",
          "  modifications: 0",
          "  deletions: 0",
          "lastSequence: 7",
          "unstaged:",
          "  - sequence: 3",
          "    removedAt: 7",
          "    change:",
          "      type: add",
          "      elementId: motivation.goal.gone",
          "      layerName: motivation",
          "",
        ].join("\n")
      );
      await writeFile(
        join(dir, "changes.yaml"),
        "- type: add\n  elementId: motivation.goal.kept\n  layerName: motivation\n  sequenceNumber: 2\n"
      );
      const plan = (await new StagedChangesetStorage(root).load("old"))!;
      expect(plan.lastSequence).toBe(7);
      expect(plan.unstaged).toHaveLength(1);
      expect(plan.modified).toBe("2026-01-02T00:00:00.000Z");
      // Saving moves the tombstones to their own file and keeps the number it can't derive
      await new StagedChangesetStorage(root).save(plan);
      expect(await readFile(join(dir, "unstaged.yaml"), "utf-8")).toContain("motivation.goal.gone");
      expect(await readFile(join(dir, "metadata.yaml"), "utf-8")).not.toContain("unstaged:");
      const again = (await new StagedChangesetStorage(root).load("old"))!;
      expect(again.unstaged).toHaveLength(1);
      expect(again.lastSequence).toBe(7);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("renumberDuplicateSequences", () => {
  const change = (elementId: string, sequenceNumber?: number) =>
    ({ type: "add", elementId, layerName: "motivation", ...(sequenceNumber !== undefined ? { sequenceNumber } : {}) }) as any;

  it("leaves distinct numbers alone", () => {
    const changes = [change("a", 0), change("b", 2)];
    expect(renumberDuplicateSequences(changes)).toBe(changes);
  });

  it("gives a later duplicate the next unused number, by file order, and what followed it too", () => {
    const out = renumberDuplicateSequences([change("a", 0), change("b", 1), change("c", 1), change("d", 2), change("e", 2)]);
    expect(out.map((c: any) => [c.elementId, c.sequenceNumber])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 3],
      ["d", 4],
      ["e", 5],
    ]);
  });

  it("keeps the order one branch staged its changes in, where the other staged fewer (#2866)", () => {
    const out = renumberDuplicateSequences([change("shared", 0), change("ours", 1), change("first", 1), change("second", 2), change("third", 3)]);
    expect(out.map((c: any) => [c.elementId, c.sequenceNumber])).toEqual([
      ["shared", 0],
      ["ours", 1],
      ["first", 4],
      ["second", 5],
      ["third", 6],
    ]);
  });

  it("leaves a change numbered below the repeated ones alone, wherever it is in the file", () => {
    const out = renumberDuplicateSequences([change("a", 0), change("b", 3), change("c", 3), change("d", 1)]);
    expect(out.map((c: any) => c.sequenceNumber)).toEqual([0, 3, 4, 1]);
  });

  it("never goes below the floor (numbers an unstaged change used)", () => {
    const out = renumberDuplicateSequences([change("a", 1), change("b", 1)], 10);
    expect((out[1] as any).sequenceNumber).toBe(10);
  });

  it("is the same whichever checkout does it", () => {
    const file = [change("a", 0), change("b", 0), change("c", 0)];
    expect(renumberDuplicateSequences(file)).toEqual(renumberDuplicateSequences(structuredClone(file)));
  });
});
