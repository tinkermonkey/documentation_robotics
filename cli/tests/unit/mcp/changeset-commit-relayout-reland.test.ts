/**
 * changeset_commit lands on a file an earlier dr wrote without re-laying it out or refusing (#2118;
 * it refused before, #1651); and on a committed changeset whose changes are not in the base, says
 * so and offers reland: true (#1662), whose landing replaces the plan's earlier landing record (#2240).
 */

import { describe, it, expect } from "bun:test";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import yaml from "yaml";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";

const LONG = "A description long enough that yaml's default writer folds it at eighty columns, as dr 0.7 did";
const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

async function withProject(test: (rootPath: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-relayout-reland-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    await Model.init(rootPath, { name: "Relayout reland", version: "0.1.0" });
    await test(rootPath);
  } finally {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  }
}

const driverFile = (root: string) => join(root, "documentation-robotics", "model", "01_motivation", "driver.yaml");
const landingsDir = (root: string) => join(root, "documentation-robotics", "model", "landings");
const goalFile = (root: string) => join(root, "documentation-robotics", "model", "01_motivation", "goal.yaml");

describe("changeset_commit on a file an earlier dr wrote (#2118)", () => {
  it("lands without refusing and changes only its own entries, keeping the file's layout and order", async () => {
    await withProject(async (rootPath) => {
      // A goal file an earlier dr wrote: folded at 80 columns, entries in the order they were added
      const entry = (name: string) => ({ id: randomUUID(), path: `motivation.goal.${name}`, spec_node_id: "motivation.goal", type: "goal", layer_id: "motivation", name, description: LONG, attributes: { priority: "high" } });
      const folded = yaml.stringify({ "motivation.goal.zeta": entry("zeta"), "motivation.goal.alpha": entry("alpha") });
      await writeFile(goalFile(rootPath), folded);
      clearModelCache();

      await changesetCreateHandler({ name: "add-goal", rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Clear wording", attributes: { priority: "high" }, rootPath });
      const landed = parse(await changesetCommitHandler({ changeset: "add-goal", rootPath }));
      expect(landed.status).toBe("committed");
      expect(JSON.stringify(landed.warnings ?? [])).not.toContain("lays out");

      const text = await readFile(goalFile(rootPath), "utf8");
      // The two old entries keep their bytes and order; the new one is appended
      expect(text.startsWith(folded)).toBe(true);
      expect(text.slice(folded.length)).toContain("motivation.goal.clear-wording:");
    });
  });

  it("accepts relayout: with-landing and ignores it", async () => {
    await withProject(async (rootPath) => {
      await changesetCreateHandler({ name: "add-goal", rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Clear wording", attributes: { priority: "high" }, rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "add-goal", relayout: "with-landing", rootPath })).status).toBe("committed");
    });
  });
});

describe("changeset_commit on a committed changeset (#1662)", () => {
  async function landed(rootPath: string): Promise<void> {
    await changesetCreateHandler({ name: "add-goal", rootPath });
    await modelAddHandler({ layer: "motivation", type: "goal", name: "Clear wording", attributes: { priority: "high" }, rootPath });
    expect(parse(await changesetCommitHandler({ changeset: "add-goal", rootPath })).status).toBe("committed");
    clearModelCache();
  }

  it("says already landed when its changes are in the base", async () => {
    await withProject(async (rootPath) => {
      await landed(rootPath);
      expect(parse(await changesetCommitHandler({ changeset: "add-goal", rootPath })).status).toBe("already-landed");
    });
  });

  it("says its changes are missing and offers reland, then relands them", async () => {
    await withProject(async (rootPath) => {
      await landed(rootPath);
      // The model files lose the landing (a merge that took the other side).
      await writeFile(goalFile(rootPath), "{}\n");
      clearModelCache();

      const answer = parse(await changesetCommitHandler({ changeset: "add-goal", rootPath }));
      expect(answer.status).toBe("landed-not-in-base");
      expect(answer.missing.total).toBe(1);
      expect(answer.next).toContain("reland: true");
      expect(await readFile(goalFile(rootPath), "utf8")).not.toContain("clear-wording");

      const again = parse(await changesetCommitHandler({ changeset: "add-goal", reland: true, rootPath }));
      expect(again.status).toBe("committed");
      expect(await readFile(goalFile(rootPath), "utf8")).toContain("clear-wording");
      clearModelCache();
      expect(parse(await changesetCommitHandler({ changeset: "add-goal", rootPath })).status).toBe("already-landed");
    });
  });
  it("replaces the entry an older dr left in the manifest's history, keeping other plans' (#2324)", async () => {
    await withProject(async (rootPath) => {
      await landed(rootPath);
      // As an older dr recorded it: in manifest.yaml, with no landing file
      const manifestPath = join(rootPath, "documentation-robotics", "model", "manifest.yaml");
      const [record] = (await readdir(landingsDir(rootPath))).filter((f) => f.includes("add-goal"));
      const entry = yaml.parse(await readFile(join(landingsDir(rootPath), record), "utf8"));
      await rm(join(landingsDir(rootPath), record));
      const other = { name: "other-plan", committed_at: "2000-01-01T00:00:00.000Z", action: "committed" };
      const manifest = yaml.parse(await readFile(manifestPath, "utf8"));
      await writeFile(manifestPath, yaml.stringify({ ...manifest, changeset_history: [other, entry] }));
      await writeFile(goalFile(rootPath), "{}\n");
      clearModelCache();

      const again = parse(await changesetCommitHandler({ changeset: "add-goal", reland: true, rootPath }));
      expect(again.status).toBe("committed");
      expect(yaml.parse(await readFile(manifestPath, "utf8")).changeset_history).toEqual([other]);
      expect((await readdir(landingsDir(rootPath))).filter((f) => f.includes("add-goal"))).toHaveLength(1);
      clearModelCache();
      const model = await Model.load(rootPath);
      expect((model.manifest.changeset_history ?? []).filter((e) => e.name === "add-goal")).toHaveLength(1);
    });
  });

  it("replaces the plan's earlier landing record with the reland's, and names its removal to commit (#2240)", async () => {
    await withProject(async (rootPath) => {
      await landed(rootPath);
      const before = (await readdir(landingsDir(rootPath))).filter((f) => f.includes("add-goal"));
      expect(before).toHaveLength(1);
      // A record an earlier reland wrote (dr before 0.22.0 set the plan back with a discarded entry).
      const marker = "29991231T000000000Z-discarded-add-goal.yaml";
      await writeFile(join(landingsDir(rootPath), marker), "name: add-goal\ncommitted_at: 2999-12-31T00:00:00.000Z\naction: discarded\n");
      // Another plan's record stays.
      const other = "20000101T000000000Z-committed-other-plan.yaml";
      await writeFile(join(landingsDir(rootPath), other), "name: other-plan\ncommitted_at: 2000-01-01T00:00:00.000Z\naction: committed\n");
      await writeFile(goalFile(rootPath), "{}\n");
      clearModelCache();

      const again = parse(await changesetCommitHandler({ changeset: "add-goal", reland: true, rootPath }));
      expect(again.status).toBe("committed");
      const after = (await readdir(landingsDir(rootPath))).filter((f) => f.includes("add-goal"));
      expect(after).toHaveLength(1);
      expect(after[0]).toContain("-committed-add-goal");
      expect(after[0]).not.toBe(before[0]);
      expect(await readdir(landingsDir(rootPath))).toContain(other);

      const removed = [before[0], marker].map((f) => join("documentation-robotics", "model", "landings", f));
      expect(again.replacedLandings.files.sort()).toEqual(removed.sort());
      for (const file of removed) expect(again.filesToCommit).toContain(file);
      expect(again.filesToCommit).toContain(join("documentation-robotics", "model", "landings", after[0]));

      clearModelCache();
      const model = await Model.load(rootPath);
      const history = (model.manifest.changeset_history ?? []).filter((e) => e.name === "add-goal");
      expect(history.map((e) => e.action)).toEqual(["committed"]);
    });
  });
  it("keeps the earlier landing record when the reland is refused (#2240)", async () => {
    await withProject(async (rootPath) => {
      await landed(rootPath);
      const before = (await readdir(landingsDir(rootPath))).filter((f) => f.includes("add-goal"));
      await writeFile(goalFile(rootPath), "{}\n");
      // The goal's layer can't be written: the reland's landing fails validation-free, at the save.
      await writeFile(join(rootPath, "documentation-robotics", "model", "01_motivation", "goal.yaml"), "motivation.goal.x: [unclosed\n");
      clearModelCache();
      const refused = await changesetCommitHandler({ changeset: "add-goal", reland: true, rootPath });
      expect(refused.isError).toBe(true);
      expect((await readdir(landingsDir(rootPath))).filter((f) => f.includes("add-goal"))).toEqual(before);
    });
  });
});
