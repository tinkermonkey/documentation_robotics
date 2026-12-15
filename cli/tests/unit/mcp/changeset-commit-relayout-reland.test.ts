/**
 * changeset_commit lands on a file an earlier dr wrote without re-laying it out or refusing (#2118;
 * it refused before, #1651); and on a committed changeset whose changes are not in the base, says
 * so and offers reland: true (#1662).
 */

import { describe, it, expect } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
});
