/**
 * #1714: the model_add an unplanned element carries is valid as sent: it passes model_add's input
 * schema and stages into the active plan with its required attributes (a test sketch's status).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import { ChangesetGraph } from "../../../src/core/changeset-graph.js";
import { Model } from "../../../src/core/model.js";
import { builtFromGraph, planFromChangeset, verifyChangeset } from "../../../src/core/changeset-verify.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler, modelAddTool } from "../../../src/mcp/tools/model-add.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

const SKETCH = "testing.testcasesketch.exports-an-empty-list";
const FN = "application.applicationfunction.export-orders";

let rootPath: string;

function changeset(changes: Change[]): Changeset {
  return new Changeset({
    id: "as-built-id",
    name: "as-built",
    created: "2026-11-01T00:00:00Z",
    modified: "2026-11-01T00:00:00Z",
    status: "staged",
    baseSnapshot: "x",
    changes: changes.map((c, i) => ({ ...c, sequenceNumber: i })),
  });
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-take-built-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Take Built Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("takeBuilt on an unplanned element (#1714)", () => {
  it("is a model_add that passes model_add's input validation and stages with the built attributes", async () => {
    const emptyModel = {
      getLayerNames: () => [],
      getBaseLayer: async () => undefined,
      relationships: { getAll: () => [] },
    } as unknown as Model;
    const element = (id: string, name: string, attributes: Record<string, unknown>): Change => {
      const [layer, type] = id.split(".");
      return { type: "add", elementId: id, layerName: layer, after: { id, path: id, layer_id: layer, type, name, attributes } };
    };
    const built = builtFromGraph(
      await ChangesetGraph.build(
        emptyModel,
        changeset([
          element(FN, "export-orders", {}),
          element(SKETCH, "Exports an empty list", { status: "draft" }),
          {
            type: "relationship-add",
            elementId: `${SKETCH}::tests::${FN}`,
            layerName: "testing",
            after: { source: SKETCH, predicate: "tests", target: FN, layer: "testing" },
          },
        ])
      )
    );
    const plan = planFromChangeset(changeset([element(FN, "export-orders", {})]));
    const calls = verifyChangeset(plan, built).elements.unplanned.find((u) => u.id === SKETCH)!.takeBuilt!;
    const add = calls.find((c) => c.tool === "model_add")!;

    expect(z.object(modelAddTool.inputSchema).safeParse({ ...add.arguments, rootPath }).success).toBe(true);

    // Sent as it is into a plan that has the planned element: the element stages with its status and the link follows.
    await changesetCreateHandler({ name: "plan", rootPath });
    expect((await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-orders", rootPath })).isError).toBeFalsy();
    const sent = await modelAddHandler({ ...(add.arguments as any), rootPath });
    expect(sent.isError).toBeFalsy();
    const link = calls.find((c) => c.tool === "relationship_add")!;
    expect((await relationshipAddHandler({ ...(link.arguments as any), rootPath })).isError).toBeFalsy();
  });
});

describe("takeBuilt on an unplanned delete (#1979)", () => {
  it("is a ready model_delete for an element the as-built changeset deletes and the plan keeps", () => {
    const STALE = "testing.testcasesketch.a-renamed-test";
    const gone = {
      id: STALE,
      layer: "testing",
      type: "testcasesketch",
      name: "a renamed test",
      attributes: {},
      change: "deleted" as const,
    };
    const built = { label: "as-built", kind: "changeset" as const, elements: [], relationships: [], changedElements: [gone], changedRelationships: [], notes: [] };
    const plan = planFromChangeset(changeset([]));
    const unplanned = verifyChangeset(plan, built as never).elements.unplanned.find((u) => u.id === STALE);
    expect(unplanned?.change).toBe("deleted");
    expect(unplanned?.takeBuilt).toEqual([expect.objectContaining({ tool: "model_delete", arguments: { ids: [STALE] } })]);
  });
});
