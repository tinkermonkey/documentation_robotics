/**
 * A changeset folder left behind stops nothing (#2773): checking out a commit from before a
 * changeset removes its tracked files and leaves its ignored base-index.json. A folder that holds
 * staged work and lost its metadata is still refused, by name. Neither is deleted.
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { extractDir, recordLandedUnstages } from "../../../src/mcp/tools/codebase-extract-records.js";
import { clearModelCache, loadModel } from "../../../src/mcp/tools/shared.js";
import { centralFarm, git, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Leftover Changeset Folder");
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

const folderOf = (id: string) => path.join(farm.project, "documentation-robotics", "changesets", id);

/** A committed changeset, and an extract record that staged an element into it, as a run leaves one. */
async function committedChangesetWithRecord(): Promise<{ id: string; manager: StagingAreaManager }> {
  const model = await loadModel(farm.project);
  const manager = new StagingAreaManager(farm.project, model);
  const id = (await manager.create("older-checkout", "A plan made after the commit checked out later.")).id!;
  git(farm.project, "add", "-A");
  git(farm.project, "commit", "-q", "-m", "plan");
  await mkdir(extractDir(farm.project), { recursive: true });
  await writeFile(
    path.join(extractDir(farm.project), "run.json"),
    JSON.stringify({ changesetId: id, staged: [{ id: "application.applicationfunction.x", file: "src/x.ts", symbol: "x" }] })
  );
  return { id, manager };
}

const unstages = (manager: StagingAreaManager) =>
  recordLandedUnstages(farm.project, manager, { notElements: {}, notRelationships: {} } as any, () => false, () => false);

describe("#2773: a changeset folder left behind", () => {
  it("is no changeset in a checkout of an earlier commit, stops no run, and is left where it is", async () => {
    const { id, manager } = await committedChangesetWithRecord();

    git(farm.project, "checkout", "-q", "--detach", "HEAD~1");
    expect(await readdir(folderOf(id))).toEqual(["base-index.json"]);
    // An empty folder git doesn't track, as a deleted annotation leaves, is no staged work.
    await mkdir(path.join(folderOf(id), "annotations"));

    await expect(unstages(manager)).resolves.toEqual({ elements: [], relationships: [] });
    const storage = new StagedChangesetStorage(farm.project);
    expect(await storage.load(id)).toBeNull();
    expect(await storage.listWithProblems()).toEqual({ changesets: [], unreadable: [] });
    expect((await storage.listStagedSummaries()).unreadable).toEqual([]);
    expect((await readdir(folderOf(id))).sort()).toEqual(["annotations", "base-index.json"]);

    git(farm.project, "checkout", "-q", "main");
    expect((await storage.load(id))?.name).toBe("older-checkout");
  });

  it("is refused by name when it holds staged work and lost its metadata", async () => {
    const { id, manager } = await committedChangesetWithRecord();
    await rm(path.join(folderOf(id), "metadata.yaml"));

    await expect(unstages(manager)).rejects.toThrow(`its folder ${folderOf(id)} holds a changeset's files but no metadata.yaml`);
    const storage = new StagedChangesetStorage(farm.project);
    expect((await storage.listWithProblems()).unreadable.map((u) => u.id)).toEqual([id]);
    const { unreadable, absent } = await storage.listStagedSummaries();
    expect(unreadable).toEqual([`${id}: ${folderOf(id)} holds staged work but no metadata.yaml`]);
    expect(absent).toEqual([]);
    expect(await readdir(folderOf(id))).toContain("changes.yaml");
  });

  it("is refused when the only work it holds is in a subfolder", async () => {
    const { id } = await committedChangesetWithRecord();
    for (const file of ["metadata.yaml", "changes.yaml"]) await rm(path.join(folderOf(id), file), { force: true });
    await mkdir(path.join(folderOf(id), "annotations"));
    await writeFile(path.join(folderOf(id), "annotations", "note.yaml"), "content: kept\n");

    const storage = new StagedChangesetStorage(farm.project);
    await expect(storage.load(id)).rejects.toThrow("is corrupted (missing metadata.yaml)");
    expect((await storage.listStagedSummaries()).absent).toEqual([]);
  });
});
