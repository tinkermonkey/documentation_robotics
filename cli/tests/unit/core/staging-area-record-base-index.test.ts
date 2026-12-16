/**
 * A record never lands, so its base index stays out of git (#2298): StagingAreaManager.create, which every
 * path that makes a changeset goes through (changeset_create, `dr changeset create`, codebase_extract, the
 * upgrade drop record), writes the folder's .gitignore for a record purpose, and for a plan until it stages its first change (#2314).
 */

import { describe, it, expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

async function newProject(): Promise<string> {
  clearModelCache();
  const rootPath = join(
    tmpdir(),
    `dr-record-base-index-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Record Base Index", version: "0.1.0" });
  return rootPath;
}

const ignoreFile = (rootPath: string, id: string) =>
  join(rootPath, "documentation-robotics", "changesets", id, ".gitignore");

describe("a record's base index stays out of git", () => {
  for (const purpose of ["verification", "upgrade-record"] as const) {
    it(`ignores base-index.json for a ${purpose} and keeps the other files`, async () => {
      const rootPath = await newProject();
      const model = await Model.load(rootPath, { lazyLoad: false });
      const manager = new StagingAreaManager(model.rootPath, model);
      const record = await manager.create(
        `a-${purpose}`,
        "a record",
        undefined,
        { purpose }
      );
      expect(await readFile(ignoreFile(rootPath, record.id!), "utf-8")).toBe(
        "base-index.json\n"
      );
      expect(
        existsSync(
          join(
            rootPath,
            "documentation-robotics",
            "changesets",
            record.id!,
            "base-index.json"
          )
        )
      ).toBe(true);
    });
  }

  const goal = {
    type: "add" as const,
    elementId: "motivation.goal.kept",
    layerName: "motivation",
    timestamp: new Date().toISOString(),
    after: { type: "goal", name: "Kept", attributes: { priority: "high" } }
  };

  it("keeps an empty plan's base index out of git until its first change is staged (#2314)", async () => {
    const rootPath = await newProject();
    await changesetCreateHandler({ name: "a-plan", rootPath });
    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("a-plan"))!;
    // Written (drift reads it) but ignored while the plan is empty.
    expect(
      existsSync(
        join(
          rootPath,
          "documentation-robotics",
          "changesets",
          plan.id!,
          "base-index.json"
        )
      )
    ).toBe(true);
    expect(await readFile(ignoreFile(rootPath, plan.id!), "utf-8")).toContain(
      "base-index.json"
    );

    await manager.stage(plan.id!, goal);
    // A plan with a change is committed with its base index, as landing needs.
    expect(existsSync(ignoreFile(rootPath, plan.id!))).toBe(false);
    expect(
      existsSync(
        join(
          rootPath,
          "documentation-robotics",
          "changesets",
          plan.id!,
          "base-index.json"
        )
      )
    ).toBe(true);
  });

  it("does not lift a record's ignore when the record stages a change", async () => {
    const rootPath = await newProject();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const record = await manager.create("a-record", "a record", undefined, {
      purpose: "verification"
    });
    await manager.stage(record.id!, goal);
    expect(await readFile(ignoreFile(rootPath, record.id!), "utf-8")).toBe(
      "base-index.json\n"
    );
  });
});
