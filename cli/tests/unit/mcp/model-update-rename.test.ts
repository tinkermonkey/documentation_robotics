/**
 * model_update's newId renames an element's id with its relationships and source reference (#1594),
 * and an `attributes` that drops required keys says to use attributePatch (#1589).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelShowHandler } from "../../../src/mcp/tools/model-show.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";

const parse = (result: any) => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const errorOf = (result: any) => {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0].text);
};

const GOAL = "motivation.goal.faster-checkout";
const OLD = "application.applicationservice.checkout";
const NEW = "application.applicationservice.order-checkout";

let rootPath: string;

const addBase = async () => {
  parse(await modelAddHandler({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" }, rootPath } as any));
  parse(
    await modelAddHandler({
      layer: "application",
      type: "applicationservice",
      name: "checkout",
      description: "Takes the order",
      attributes: { serviceType: "synchronous" },
      sourceFile: "src/checkout.ts",
      rootPath,
    } as any)
  );
  parse(await relationshipAddHandler({ source: OLD, predicate: "realizes", target: GOAL, rootPath } as any));
};

const activeChanges = async () => {
  const model = await Model.load(rootPath, { lazyLoad: true });
  return (await new StagingAreaManager(rootPath, model).getActive())!.changes.map((c: any) => `${c.type} ${c.elementId}`);
};

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-rename-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Rename Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("model_update type change moves the id (#1663)", () => {
  it("gives a staged element its new type's id and moves its relationships", async () => {
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "triage", rootPath } as any));
    parse(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "helper", rootPath } as any));
    parse(await relationshipAddHandler({ source: "application.applicationfunction.triage", predicate: "depends-on", target: "application.applicationfunction.helper", rootPath } as any));

    const result = parse(await modelUpdateHandler({ id: "application.applicationfunction.triage", type: "applicationservice", attributes: { serviceType: "synchronous" }, rootPath } as any));
    expect(result).toMatchObject({ id: "application.applicationservice.triage", renamedFrom: "application.applicationfunction.triage" });
    expect((await activeChanges()).sort()).toEqual([
      "add application.applicationfunction.helper",
      "add application.applicationservice.triage",
      "relationship-add application.applicationservice.triage::depends-on::application.applicationfunction.helper",
    ]);
    const shown = parse(await modelShowHandler({ id: "application.applicationservice.triage", rootPath } as any));
    expect(shown.element.type ?? shown.element.id).toContain("applicationservice");
  });
});

describe("model_update: a rename undone in the same plan (#2563)", () => {
  const storedId = async (id: string) => {
    clearModelCache();
    return (await Model.load(rootPath, { lazyLoad: false })).getElementById(id)!.id;
  };
  const land = async () => {
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(rootPath, model);
    await manager.commit(model, (await manager.getActive())!.id!, { validate: true });
    clearModelCache();
    return Model.load(rootPath, { lazyLoad: false });
  };

  it("leaves no change at all, and the element keeps its stored id", async () => {
    await addBase();
    const before = await storedId(OLD);
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await modelUpdateHandler({ id: OLD, newId: NEW, rootPath } as any));
    const back = parse(await modelUpdateHandler({ id: NEW, newId: OLD, rootPath } as any));
    expect(back).toMatchObject({ status: "staged", id: OLD, restored: true, relationshipsMoved: 1 });
    expect(await activeChanges()).toEqual([]);
    const shown = parse(await modelShowHandler({ id: OLD, rootPath } as any));
    expect(shown.element.id).toBe(before);
    expect(shown.relationships.outgoing).toMatchObject([{ predicate: "realizes", target: GOAL, status: "unchanged" }]);
  });

  it("keeps what really changed as one update, which lands on the stored element", async () => {
    await addBase();
    const before = await storedId(OLD);
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await modelUpdateHandler({ id: OLD, name: "Order Checkout", renameId: true, rootPath } as any));
    parse(await modelUpdateHandler({ id: NEW, newId: OLD, description: "Takes the order twice", clearSourceReference: true, rootPath } as any));
    expect(await activeChanges()).toEqual([`update ${OLD}`]);

    const landed = await land();
    const element = landed.getElementById(OLD)!;
    expect(element).toMatchObject({ id: before, name: "Order Checkout", description: "Takes the order twice" });
    expect(element.getSourceReference()).toBeUndefined();
    expect(landed.getElementById(NEW)).toBeUndefined();
    expect(landed.relationships.find(OLD, GOAL, "realizes")).toHaveLength(1);
  });

  it("carries nothing of a deleted element whose id another element takes", async () => {
    await addBase();
    parse(await modelAddHandler({ layer: "application", type: "applicationservice", name: "bare", attributes: { serviceType: "batch" }, rootPath } as any));
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    // By its stored id: the delete is taken back however it was named.
    parse(await modelDeleteHandler({ id: await storedId(OLD), rootPath } as any));
    const taken = parse(await modelUpdateHandler({ id: "application.applicationservice.bare", newId: OLD, rootPath } as any));
    expect(taken).toMatchObject({ id: OLD, restored: true });
    parse(await modelUpdateHandler({ id: OLD, name: "Checkout", rootPath } as any));
    expect(parse(await modelShowHandler({ id: OLD, rootPath } as any)).element.description).toBeFalsy();

    const element = (await land()).getElementById(OLD)!;
    expect(element.description).toBeFalsy();
    expect(element.attributes).toEqual({ serviceType: "batch" });
    expect(element.getSourceReference()).toBeUndefined();
  });

  it("restores after a chain of renames, keeping relationships added and removed on the way", async () => {
    await addBase();
    parse(await modelAddHandler({ layer: "motivation", type: "goal", name: "fewer-errors", attributes: { priority: "low" }, rootPath } as any));
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await modelUpdateHandler({ id: OLD, newId: NEW, rootPath } as any));
    parse(await relationshipAddHandler({ source: NEW, predicate: "realizes", target: "motivation.goal.fewer-errors", rootPath } as any));
    parse(await modelUpdateHandler({ id: NEW, newId: "application.applicationservice.till", rootPath } as any));
    parse(await modelUpdateHandler({ id: "application.applicationservice.till", newId: OLD, rootPath } as any));
    expect(await activeChanges()).toEqual([`relationship-add ${OLD}::realizes::motivation.goal.fewer-errors`]);
  });
});

describe("model_update newId (#1594)", () => {
  it("stages a model element's rename as delete + add, moving its relationship and source reference", async () => {
    await addBase();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const result = parse(await modelUpdateHandler({ id: OLD, name: "Order Checkout", newId: NEW, rootPath } as any));
    expect(result).toMatchObject({ status: "staged", id: NEW, renamedFrom: OLD, relationshipsMoved: 1 });
    expect(result.changedFields).toContain("id");

    expect(await activeChanges()).toEqual([
      `delete ${OLD}`,
      `add ${NEW}`,
      `relationship-delete ${OLD}::realizes::${GOAL}`,
      `relationship-add ${NEW}::realizes::${GOAL}`,
    ]);
    const shown = parse(await modelShowHandler({ id: NEW, rootPath } as any));
    expect(shown.element).toMatchObject({ name: "Order Checkout", description: "Takes the order" });
    expect(JSON.stringify(shown)).toContain("src/checkout.ts");
    expect(errorOf(await modelShowHandler({ id: OLD, rootPath } as any)).error).toContain("not found");
  });

  it("lands: the model has the element under the new id, its relationship moved, validating clean", async () => {
    await addBase();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await modelUpdateHandler({ id: OLD, newId: NEW, rootPath } as any));
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(rootPath, model);
    await manager.commit(model, (await manager.getActive())!.id!, { validate: true });
    clearModelCache();
    const landed = await Model.load(rootPath, { lazyLoad: false });
    expect(landed.getElementById(NEW)).toBeDefined();
    expect(landed.getElementById(OLD)).toBeUndefined();
    expect(landed.relationships.find(NEW, GOAL, "realizes")).toHaveLength(1);
    expect(landed.relationships.find(OLD, GOAL, "realizes")).toHaveLength(0);
  });

  it("renames an element the changeset itself adds: the old add is unstaged, nothing of the old id stays", async () => {
    await addBase();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await modelAddHandler({ layer: "application", type: "applicationservice", name: "billing", attributes: { serviceType: "synchronous" }, rootPath } as any));
    parse(await relationshipAddHandler({ source: "application.applicationservice.billing", predicate: "realizes", target: GOAL, rootPath } as any));

    parse(await modelUpdateHandler({ id: "application.applicationservice.billing", newId: "application.applicationservice.invoicing", rootPath } as any));
    const changes = await activeChanges();
    expect(changes).toEqual(["add application.applicationservice.invoicing", `relationship-add application.applicationservice.invoicing::realizes::${GOAL}`]);
  });

  it("renames in the model itself when no changeset is active", async () => {
    await addBase();
    const result = parse(await modelUpdateHandler({ id: OLD, newId: NEW, rootPath } as any));
    expect(result).toMatchObject({ status: "updated", id: NEW, renamedFrom: OLD, relationshipsMoved: 1 });
    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    expect(model.getElementById(NEW)).toBeDefined();
    expect(model.getElementById(OLD)).toBeUndefined();
    expect(model.relationships.find(NEW, GOAL, "realizes")).toHaveLength(1);
    expect(model.relationships.find(OLD, GOAL, "realizes")).toHaveLength(0);
  });

  it("refuses a new id in another layer or type, taken, or malformed, before staging anything", async () => {
    await addBase();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const before = await activeChanges();
    for (const [newId, expected] of [
      ["api.operation.checkout", "keep the element's layer and type"],
      [GOAL, "keep the element's layer and type"],
      ["application.applicationservice.", "keep the element's layer and type"],
      ["application.applicationservice.Bad_Name", "not a valid element id"],
    ] as const) {
      expect(errorOf(await modelUpdateHandler({ id: OLD, name: "x", newId, rootPath } as any)).error).toContain(expected);
    }
    parse(await modelAddHandler({ layer: "application", type: "applicationservice", name: "order-checkout", attributes: { serviceType: "synchronous" }, rootPath } as any));
    expect(errorOf(await modelUpdateHandler({ id: OLD, newId: NEW, rootPath } as any)).error).toContain("already an element");
    expect(await activeChanges()).toEqual([...before, `add ${NEW}`]);
  });

  it("reports the same id as unchanged", async () => {
    await addBase();
    expect(parse(await modelUpdateHandler({ id: OLD, newId: OLD, rootPath } as any)).status).toBe("no-op");
  });

  it("warns that the id no longer matches a changed name, and says how to rename it", async () => {
    await addBase();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const result = parse(await modelUpdateHandler({ id: OLD, name: "Order Checkout", rootPath } as any));
    expect(result.warnings.join("\n")).toContain(`newId: ${NEW}`);
  });
});

describe("model_update attributes replaces them all (#1589)", () => {
  it("refused for a missing required key, it names the dropped ones and attributePatch", async () => {
    await addBase();
    const error = errorOf(await modelUpdateHandler({ id: GOAL, attributes: { documentation: "x" }, rootPath } as any));
    expect(error.error).toContain("fail schema validation");
    expect(error.suggestions.join("\n")).toContain("priority would be dropped");
    expect(error.suggestions.join("\n")).toContain("attributePatch");
  });

  it("lists the attributes it dropped and points at attributePatch (#1808)", async () => {
    await addBase();
    parse(await modelUpdateHandler({ id: GOAL, attributePatch: { documentation: "x" }, rootPath } as any));
    const result = parse(await modelUpdateHandler({ id: GOAL, attributes: { priority: "low" }, rootPath } as any));
    expect(result.attributesDropped).toEqual(["documentation"]);
    expect(result.note).toContain("attributePatch");
    const kept = parse(await modelUpdateHandler({ id: GOAL, attributes: { priority: "high" }, rootPath } as any));
    expect(kept.attributesDropped).toBeUndefined();
    expect(kept.note).toBeUndefined();
  });

  it("attributePatch changes one attribute without restating the required ones", async () => {
    await addBase();
    parse(await modelUpdateHandler({ id: GOAL, attributePatch: { documentation: "x" }, rootPath } as any));
    const shown = parse(await modelShowHandler({ id: GOAL, rootPath } as any));
    expect(shown.element.attributes).toMatchObject({ priority: "high", documentation: "x" });
  });
});
