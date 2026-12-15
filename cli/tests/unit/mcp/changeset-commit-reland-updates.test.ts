/**
 * changeset_commit with reland: true compares each change with the base (#2259): for an update, whether
 * the fields it changed hold its `after` values, not whether the element exists. An updates-only
 * changeset marked landed whose updates are not in the base is landed again, alone or second of
 * several; "already-landed" is answered only when every change is in the base, and says what it compared.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";

const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);
const goalFile = (root: string) => join(root, "documentation-robotics", "model", "01_motivation", "goal.yaml");
const ALPHA = "motivation.goal.alpha";
const BETA = "motivation.goal.beta";

async function withProject(test: (rootPath: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-reland-updates-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    await Model.init(rootPath, { name: "Reland updates", version: "0.1.0" });
    await test(rootPath);
  } finally {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  }
}

/** Two goals in the base, then two updates-only changesets landed on them. Returns the base before the updates. */
async function seedAndLand(rootPath: string): Promise<string> {
  await changesetCreateHandler({ name: "seed", rootPath });
  await modelAddHandler({ layer: "motivation", type: "goal", name: "Alpha", description: "Old alpha", attributes: { priority: "high" }, rootPath });
  await modelAddHandler({ layer: "motivation", type: "goal", name: "Beta", description: "Old beta", attributes: { priority: "high" }, rootPath });
  expect(parse(await changesetCommitHandler({ changeset: "seed", rootPath })).status).toBe("committed");
  clearModelCache();
  const seeded = await readFile(goalFile(rootPath), "utf8");

  await changesetCreateHandler({ name: "update-alpha", rootPath });
  await modelUpdateHandler({ id: ALPHA, description: "New alpha", rootPath });
  await changesetCreateHandler({ name: "update-beta", rootPath });
  await modelUpdateHandler({ id: BETA, description: "New beta", rootPath });
  for (const name of ["update-alpha", "update-beta"]) {
    expect(parse(await changesetCommitHandler({ changeset: name, rootPath })).status).toBe("committed");
  }
  clearModelCache();
  const landed = await readFile(goalFile(rootPath), "utf8");
  expect(landed).toContain("New alpha");
  expect(landed).toContain("New beta");
  return seeded;
}

/** The base loses both landings (a merge that took the other side), though the elements are still there. */
async function resetBase(rootPath: string, seeded: string): Promise<void> {
  await writeFile(goalFile(rootPath), seeded);
  clearModelCache();
}

describe("changeset_commit reland: true on an updates-only changeset (#2259)", () => {
  it("lands again an update whose element is in the base with its old value", async () => {
    await withProject(async (rootPath) => {
      const seeded = await seedAndLand(rootPath);
      await resetBase(rootPath, seeded);

      const answer = parse(await changesetCommitHandler({ changeset: "update-beta", rootPath }));
      expect(answer.status).toBe("landed-not-in-base");
      expect(answer.missing.total).toBe(1);
      expect(answer.missing.changes[0]).toContain(BETA);
      expect(answer.missing.changes[0]).toContain("description");

      const again = parse(await changesetCommitHandler({ changeset: "update-beta", reland: true, rootPath }));
      expect(again.status).toBe("committed");
      const file = await readFile(goalFile(rootPath), "utf8");
      expect(file).toContain("New beta");
      // Only the changeset named lands: the other update is not put back.
      expect(file).not.toContain("New alpha");
    });
  });

  it("lands again the second of two changesets, and says already-landed for them only after", async () => {
    await withProject(async (rootPath) => {
      const seeded = await seedAndLand(rootPath);
      await resetBase(rootPath, seeded);

      const both = parse(
        await changesetCommitHandler({ changesets: ["update-alpha", "update-beta"], reland: true, rootPath })
      );
      const statuses = (both.landed ?? both.changesets ?? both.results).map((one: { status: string }) => one.status);
      expect(statuses).toEqual(["committed", "committed"]);
      const file = await readFile(goalFile(rootPath), "utf8");
      expect(file).toContain("New alpha");
      expect(file).toContain("New beta");

      clearModelCache();
      const done = parse(await changesetCommitHandler({ changeset: "update-beta", reland: true, rootPath }));
      expect(done.status).toBe("already-landed");
      // It says what it compared.
      expect(done.compared.changes).toBe(1);
      expect(done.compared.updated).toBe(1);
      expect(done.compared.updates).toEqual([{ id: BETA, fields: ["description"] }]);
      expect(done.nothingToDo).toContain("Compared with the base");
    });
  });

  it("treats a field a later update in the same changeset changed again as in the base", async () => {
    await withProject(async (rootPath) => {
      await changesetCreateHandler({ name: "seed", rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Alpha", description: "Old alpha", attributes: { priority: "high" }, rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "seed", rootPath })).status).toBe("committed");
      clearModelCache();
      await changesetCreateHandler({ name: "twice", rootPath });
      await modelUpdateHandler({ id: ALPHA, description: "First", rootPath });
      await modelUpdateHandler({ id: ALPHA, description: "Second", rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "twice", rootPath })).status).toBe("committed");
      clearModelCache();
      expect(parse(await changesetCommitHandler({ changeset: "twice", rootPath })).status).toBe("already-landed");
    });
  });

  it("reads a source-reference update as in the base, and as missing once the base loses it", async () => {
    await withProject(async (rootPath) => {
      await changesetCreateHandler({ name: "seed", rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Alpha", description: "Old alpha", attributes: { priority: "high" }, rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "seed", rootPath })).status).toBe("committed");
      clearModelCache();
      const seeded = await readFile(goalFile(rootPath), "utf8");
      await changesetCreateHandler({ name: "point-alpha", rootPath });
      await modelUpdateHandler({ id: ALPHA, sourceFile: "cli/src/alpha.ts", rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "point-alpha", rootPath })).status).toBe("committed");
      clearModelCache();
      expect(parse(await changesetCommitHandler({ changeset: "point-alpha", rootPath })).status).toBe("already-landed");

      await resetBase(rootPath, seeded);
      const answer = parse(await changesetCommitHandler({ changeset: "point-alpha", rootPath }));
      expect(answer.status).toBe("landed-not-in-base");
      expect(answer.missing.changes[0]).toContain("source_reference");
    });
  });

  it("says a field edited in the base since the landing is missing, and refuses the reland as a conflict", async () => {
    await withProject(async (rootPath) => {
      await seedAndLand(rootPath);
      clearModelCache();
      // Another plan changed the same description after update-beta landed.
      await changesetCreateHandler({ name: "reword-beta", rootPath });
      await modelUpdateHandler({ id: BETA, description: "Reworded beta", rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "reword-beta", rootPath })).status).toBe("committed");
      clearModelCache();

      const answer = parse(await changesetCommitHandler({ changeset: "update-beta", rootPath }));
      expect(answer.status).toBe("landed-not-in-base");
      expect(answer.next).toContain("conflict");
      const again = await changesetCommitHandler({ changeset: "update-beta", reland: true, rootPath });
      expect(again.isError).toBe(true);
      expect(again.content[0].text).toContain("description");
      expect(await readFile(goalFile(rootPath), "utf8")).toContain("Reworded beta");
    });
  });

  it("lands an update that clears a description, and then reads it as in the base", async () => {
    await withProject(async (rootPath) => {
      await changesetCreateHandler({ name: "seed", rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Alpha", description: "Old alpha", attributes: { priority: "high" }, rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "seed", rootPath })).status).toBe("committed");
      clearModelCache();
      await changesetCreateHandler({ name: "clear-alpha", rootPath });
      await modelUpdateHandler({ id: ALPHA, description: "", rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "clear-alpha", rootPath })).status).toBe("committed");
      expect(await readFile(goalFile(rootPath), "utf8")).not.toContain("Old alpha");
      clearModelCache();
      expect(parse(await changesetCommitHandler({ changeset: "clear-alpha", rootPath })).status).toBe("already-landed");
    });
  });

  it("reads a delete a later add of the same element undid as in the base", async () => {
    await withProject(async (rootPath) => {
      await changesetCreateHandler({ name: "seed", rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Alpha", description: "Old alpha", attributes: { priority: "high" }, rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "seed", rootPath })).status).toBe("committed");
      clearModelCache();
      await changesetCreateHandler({ name: "replace-alpha", rootPath });
      await modelDeleteHandler({ id: ALPHA, rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Alpha", description: "Fresh alpha", attributes: { priority: "high" }, rootPath });
      expect(parse(await changesetCommitHandler({ changeset: "replace-alpha", rootPath })).status).toBe("committed");
      clearModelCache();
      expect(parse(await changesetCommitHandler({ changeset: "replace-alpha", rootPath })).status).toBe("already-landed");
    });
  });
});
