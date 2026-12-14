/**
 * model_delete of an element the active changeset itself adds unstages the add and the
 * relationships naming it, as `dr delete` does (#2046): nothing of the element is left staged.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";

const parse = (result: any) => JSON.parse(result.content[0].text);
const BASE = "motivation.goal.base";
const NEW = "motivation.goal.new";

let rootPath: string;

async function staged(): Promise<string[]> {
  const shown = parse(await changesetShowHandler({ changesetId: "c", rootPath, detail: "full" }));
  return shown.changes.map((c: any) => `${c.type} ${c.elementId}`);
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-delete-staged-add-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Delete staged add", version: "0.1.0" });
  await modelAddHandler({ layer: "motivation", type: "goal", name: "base", attributes: { priority: "high" }, rootPath });
  await changesetCreateHandler({ name: "c", rootPath });
  await modelAddHandler({ layer: "motivation", type: "goal", name: "new", attributes: { priority: "high" }, rootPath });
  await relationshipAddHandler({ source: NEW, predicate: "aggregates", target: BASE, rootPath });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("model_delete of an element the changeset adds", () => {
  it("unstages the add and its relationships and says so", async () => {
    expect(await staged()).toEqual([`add ${NEW}`, `relationship-add ${NEW}::aggregates::${BASE}`]);

    const result = parse(await modelDeleteHandler({ id: NEW, rootPath } as any));

    expect(result).toMatchObject({ status: "staged", id: NEW, unstagedAdd: true });
    expect(await staged()).toEqual([]);
  });

  it("does the same in a list, and a list sent again is unchanged", async () => {
    const first = parse(await modelDeleteHandler({ ids: [NEW], rootPath } as any));
    expect(first.counts?.staged ?? first.staged).toBeDefined();
    expect(await staged()).toEqual([]);

    const again = parse(await modelDeleteHandler({ ids: [NEW], rootPath } as any));
    expect(JSON.stringify(again)).toContain("unchanged");
    expect(await staged()).toEqual([]);
  });

  it("still stages a delete for an element of the base model", async () => {
    const result = parse(await modelDeleteHandler({ id: BASE, force: true, rootPath } as any));

    expect(result.unstagedAdd).toBeUndefined();
    expect(await staged()).toEqual([
      `add ${NEW}`,
      `relationship-add ${NEW}::aggregates::${BASE}`,
      `delete ${BASE}`,
      `relationship-delete ${NEW}::aggregates::${BASE}`,
    ]);
  });
});
