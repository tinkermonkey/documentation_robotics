/**
 * Every landing is recorded as a file of its own in model/landings/ (#1619), not in manifest.yaml.
 * Model.load reads the files (and the entries an older manifest still lists), and
 * Model.saveManifest writes a file for each new entry it holds, so a save after a reload (or from a
 * model loaded before another process committed) never drops an entry. The manifest holds no
 * counts or timestamp that a landing would change; history an older dr wrote stays there until the
 * upgrade moves it (#2324).
 */

import { describe, it, expect } from "bun:test";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { readLandings, landingsDir } from "../../../src/core/landings.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

async function newProject(): Promise<string> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-commit-history-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Commit History", version: "0.1.0" });
  return rootPath;
}

function manifestPath(rootPath: string): string {
  return join(rootPath, "documentation-robotics", "model", "manifest.yaml");
}

async function historyOnDisk(rootPath: string): Promise<Array<Record<string, unknown>>> {
  return (await readLandings(rootPath)).map((l) => ({ ...l.entry }));
}

async function manifestOnDisk(rootPath: string): Promise<Record<string, any>> {
  return parse(await readFile(manifestPath(rootPath), "utf-8"));
}

/** Stage one goal into a new changeset named `name`, then land it through a freshly loaded model. */
async function stageAndCommit(rootPath: string, name: string, goal: string): Promise<void> {
  await changesetCreateHandler({ name, rootPath });
  await modelAddHandler({ layer: "motivation", type: "goal", name: goal, attributes: { priority: "high" }, rootPath });
  clearModelCache();
  const model = await Model.load(rootPath, { lazyLoad: false });
  const manager = new StagingAreaManager(model.rootPath, model);
  const changeset = await manager.load(name);
  const result = await manager.commit(model, changeset!.id, { validate: true });
  expect(result.committed).toBe(1);
  clearModelCache();
}

// Each test makes its own project: test:unit runs core tests with --concurrent.
describe("changeset_history across commits", () => {
  it("keeps both of two commits in a row, with a reload between them", async () => {
    const rootPath = await newProject();
    try {
      await stageAndCommit(rootPath, "first", "faster-checkout");
      expect((await historyOnDisk(rootPath)).map((e) => e.name)).toEqual(["first"]);

      // A reload reads the history back.
      const reloaded = await Model.load(rootPath, { lazyLoad: false });
      expect(reloaded.manifest.changeset_history?.map((e) => e.name)).toEqual(["first"]);

      await stageAndCommit(rootPath, "second", "lower-cost");
      const history = await historyOnDisk(rootPath);
      expect(history.map((e) => e.name)).toEqual(["first", "second"]);
      expect(history.every((e) => e.action === "committed" && typeof e.committed_at === "string")).toBe(true);

      const final = await Model.load(rootPath, { lazyLoad: false });
      expect(final.manifest.changeset_history?.map((e) => e.name)).toEqual(["first", "second"]);
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it("keeps the history on a plain manifest save", async () => {
    const rootPath = await newProject();
    try {
      await stageAndCommit(rootPath, "first", "faster-checkout");
      const model = await Model.load(rootPath, { lazyLoad: false });
      await model.saveManifest();
      expect((await historyOnDisk(rootPath)).map((e) => e.name)).toEqual(["first"]);
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it("keeps entries another process wrote after this model was loaded", async () => {
    const rootPath = await newProject();
    try {
      const stale = await Model.load(rootPath, { lazyLoad: false });
      await stageAndCommit(rootPath, "elsewhere", "faster-checkout");

      // The stale model never saw that commit; its save must not drop it.
      stale.manifest.changeset_history = [
        { name: "here", committed_at: "2026-11-12T00:00:00.000Z", action: "committed" },
      ];
      await stale.saveManifest();
      expect((await historyOnDisk(rootPath)).map((e) => e.name).sort()).toEqual(["elsewhere", "here"]);
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it("moves the history out of the manifest: no history, counts or timestamp stay in it", async () => {
    const rootPath = await newProject();
    try {
      await stageAndCommit(rootPath, "first", "faster-checkout");
      const manifest = await manifestOnDisk(rootPath);
      expect(manifest.changeset_history).toBeUndefined();
      expect(manifest.updated).toBeUndefined();
      expect(Object.values(manifest.layers as Record<string, Record<string, unknown>>).some((l) => "elements" in l)).toBe(false);
      expect((await readdir(landingsDir(rootPath))).length).toBe(1);

      // Landing another changeset leaves the manifest as it was
      const before = await readFile(manifestPath(rootPath), "utf-8");
      await stageAndCommit(rootPath, "second", "lower-cost");
      expect(await readFile(manifestPath(rootPath), "utf-8")).toBe(before);
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it("merges two branches' landings: each adds a file and the manifest is the same on both", async () => {
    const base = await newProject();
    try {
      // Two checkouts of the same model, each landing its own changeset
      const a = `${base}-a`;
      const b = `${base}-b`;
      await cp(base, a, { recursive: true });
      await cp(base, b, { recursive: true });
      await stageAndCommit(a, "from-a", "goal-a");
      await stageAndCommit(b, "from-b", "goal-b");
      expect(await readFile(manifestPath(a), "utf-8")).toBe(await readFile(manifestPath(b), "utf-8"));
      const filesA = await readdir(landingsDir(a));
      const filesB = await readdir(landingsDir(b));
      expect(filesA.filter((f) => filesB.includes(f))).toEqual([]);
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    } finally {
      clearModelCache();
      await rm(base, { recursive: true, force: true });
    }
  });

  it("leaves an older dr's history in the manifest on a save, and the upgrade moves it: unreadable entries stay", async () => {
    const rootPath = await newProject();
    try {
      const manifest = await manifestOnDisk(rootPath);
      manifest.updated = "2025-03-01T00:00:00.000Z";
      manifest.layers.motivation.elements = { goal: 3 };
      manifest.changeset_history = [
        { name: "old", applied_at: "2025-01-01T00:00:00.000Z", action: "applied" },
        { name: "odd", committed_at: "2025-02-01T00:00:00.000Z", action: "archived" },
      ];
      await writeFile(manifestPath(rootPath), stringify(manifest));

      const model = await Model.load(rootPath, { lazyLoad: false });
      expect(model.manifest.changeset_history).toEqual([
        { name: "old", committed_at: "2025-01-01T00:00:00.000Z", action: "committed" },
      ]);
      expect(model.manifest.modified).toBe("2025-03-01T00:00:00.000Z");

      await model.saveManifest();
      expect(await historyOnDisk(rootPath)).toEqual([]);
      const kept = await manifestOnDisk(rootPath);
      expect(kept.changeset_history.map((e: { name: string }) => e.name)).toEqual(["old", "odd"]);
      expect(kept.updated).toBeUndefined();

      await model.saveManifest({ moveHistory: true });
      expect(await historyOnDisk(rootPath)).toEqual([
        { name: "old", committed_at: "2025-01-01T00:00:00.000Z", action: "committed" },
      ]);
      const saved = await manifestOnDisk(rootPath);
      expect(saved.changeset_history).toEqual([{ name: "odd", committed_at: "2025-02-01T00:00:00.000Z", action: "archived" }]);
      expect(saved.updated).toBeUndefined();
      expect(saved.layers.motivation.elements).toBeUndefined();
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});
