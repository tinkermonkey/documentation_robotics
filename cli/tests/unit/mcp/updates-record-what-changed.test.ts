/**
 * Staged updates and landings record exactly what changed:
 * - a landed update bumps the base element's metadata.updated_at and version (#2136);
 * - a repeat update to one base element is one staged update, so changeset_show and changeset_brief
 *   count it the same (#2053);
 * - the brief's changedFields name a source-location change, with counts and the files that came and
 *   went (#2192);
 * - model_update's renameId renames to the id the new name derives, in one call (#2052);
 * - a direct base update (no changeset active) bumps the same metadata a landing does, and a repeat
 *   update staged outside MutationHandler folds into the first, whichever caller staged it (#2238).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { summarizeChangeset } from "../../../src/core/changeset-summary.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { deriveElementId } from "../../../src/utils/id-generator.js";

const parse = (result: any) => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const errorOf = (result: any) => {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0].text);
};

const SERVICE = "application.applicationservice.checkout";

let rootPath: string;

const addService = async () =>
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

const update = async (args: Record<string, unknown>) =>
  parse(await modelUpdateHandler({ id: SERVICE, ...args, rootPath } as any));

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-updates-record-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Updates Record Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a landed update bumps the element's metadata (#2136)", () => {
  it("sets updated_at to the landing time and increments version, keeping created_at", async () => {
    await addService();
    const baseline = (await (await Model.load(rootPath, { lazyLoad: false })).getBaseLayer("application"))!
      .getElement(SERVICE)!
      .getMetadata()!;
    expect(baseline.version).toBe(1);

    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    await update({ description: "Takes and confirms the order" });
    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("plan"))!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const landed = await manager.commit(model, plan.id!, { validate: false });
    expect(landed.committed).toBe(1);

    clearModelCache();
    const after = (await (await Model.load(rootPath, { lazyLoad: false })).getBaseLayer("application"))!.getElement(SERVICE)!;
    expect(after.description).toBe("Takes and confirms the order");
    const metadata = after.getMetadata()!;
    expect(metadata.version).toBe(2);
    expect(metadata.created_at).toBe(baseline.created_at);
    expect(Date.parse(metadata.updated_at!)).toBeGreaterThan(Date.parse(baseline.updated_at!));
  });
});

describe("repeat updates to one base element are one staged update (#2053)", () => {
  it("folds the second update into the first, so changeset_show and changeset_brief agree", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const first = await update({ description: "Takes and confirms the order" });
    expect(first.foldedIntoUpdate).toBeUndefined();
    const second = await update({ attributePatch: { serviceType: "asynchronous" } });
    expect(second.foldedIntoUpdate).toBe(true);
    expect(second.changedFields).toEqual(["attributes.serviceType"]);

    const shown = parse(await changesetShowHandler({ changeset: "plan", detail: "summary", rootPath }));
    expect(shown.totals.update).toBe(1);
    expect(shown.changes).toHaveLength(1);
    // The one update still says everything the element changed, against the base.
    expect(shown.changes[0].changedFields.sort()).toEqual(["attributes.serviceType", "description"]);

    const brief = parse(await changesetBriefHandler({ changeset: "plan", rootPath }));
    expect(brief.summary.elementsUpdated).toBe(shown.totals.update);

    // Landing applies it once, to the base element it was staged against.
    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const landed = await manager.commit(model, (await manager.load("plan"))!.id!, { validate: false });
    expect(landed.committed).toBe(1);
    clearModelCache();
    const element = (await (await Model.load(rootPath, { lazyLoad: false })).getBaseLayer("application"))!.getElement(SERVICE)!;
    expect(element.description).toBe("Takes and confirms the order");
    expect(element.attributes.serviceType).toBe("asynchronous");
    expect(element.getMetadata()!.version).toBe(2);
  });

  it("keeps a cleared source reference cleared when a later update folds into the one that cleared it", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    await update({ clearSourceReference: true });
    const second = await update({ description: "Takes and confirms the order" });
    expect(second.foldedIntoUpdate).toBe(true);

    const brief = parse(await changesetBriefHandler({ changeset: "plan", rootPath }));
    expect(brief.summary.elementsUpdated).toBe(1);

    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    await manager.commit(model, (await manager.load("plan"))!.id!, { validate: false });
    clearModelCache();
    const element = (await (await Model.load(rootPath, { lazyLoad: false })).getBaseLayer("application"))!.getElement(SERVICE)!;
    expect(element.description).toBe("Takes and confirms the order");
    expect(element.getSourceReference()).toBeUndefined();
  });

  it("reports the distinct elements for a changeset staged with two updates to one element", async () => {
    const summary = summarizeChangeset([
      { type: "update", elementId: SERVICE, layerName: "application", before: { name: "a" }, after: { name: "b" }, timestamp: "t", sequenceNumber: 1 },
      { type: "update", elementId: SERVICE, layerName: "application", before: { name: "b" }, after: { name: "c" }, timestamp: "t", sequenceNumber: 2 },
    ] as any);
    // One element is one update, however many entries an older version staged (#2319).
    expect(summary.totals.update).toBe(1);
    expect(summary.totals.updatedElements).toBe(1);
    expect(summary.totals.stagedEntries).toBe(2);
  });
});

describe("changeset_brief names a source-location change (#2192)", () => {
  it("lists source_reference in changedFields with the location counts and the locations added and removed", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    await update({ description: "Takes and confirms the order" });
    await update({ addSourceLocation: { file: "src/payment.ts", symbol: "charge" } });
    await update({ addSourceLocation: { file: "src/stock.ts" } });
    await update({ removeSourceLocation: { file: "src/checkout.ts" } });

    const full = parse(await changesetBriefHandler({ changeset: "plan", sections: ["changes"], rootPath }));
    const change = full.changes[0];
    const field = change.changedFields.find((f: any) => f.field === "source_reference");
    expect(field).toMatchObject({
      field: "source_reference",
      before: 1,
      after: 2,
      added: ["src/payment.ts#charge", "src/stock.ts"],
      removed: ["src/checkout.ts"],
    });
    expect(change.changedFields.map((f: any) => f.field)).toContain("description");

    // The compact brief carries the counts, so a reviewer needn't open the element.
    const compact = parse(await changesetBriefHandler({ changeset: "plan", rootPath }));
    const entry = compact.changes.find((c: any) => c.id === SERVICE);
    expect(entry.changedFields).toEqual(expect.arrayContaining(["description", "source_reference"]));
    expect(entry.sourceLocations).toMatchObject({ before: 1, after: 2, removed: ["src/checkout.ts"] });
  });

  it("leaves source_reference out when the update does not touch it", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    await update({ description: "Takes and confirms the order" });
    const full = parse(await changesetBriefHandler({ changeset: "plan", sections: ["changes"], rootPath }));
    expect(full.changes[0].changedFields.map((f: any) => f.field)).toEqual(["description"]);
  });
});

describe("model_update renameId (#2052)", () => {
  it("renames to the id the new name derives, with its source reference, in one call", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const result = await update({ name: "Order Checkout", renameId: true });
    expect(result).toMatchObject({
      status: "staged",
      id: "application.applicationservice.order-checkout",
      renamedFrom: SERVICE,
    });
    // No "id no longer matches" warning to act on: the id already matches.
    expect(result.warnings).toBeUndefined();
  });

  it("takes the hashed id of a long name without the caller copying it", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const name = `Checkout ${"takes the order and confirms it with every service it needs ".repeat(4)}`;
    const derived = deriveElementId("application", "applicationservice", name).id;
    expect(derived.length).toBeGreaterThan(60);
    const result = await update({ name, renameId: true });
    expect(result.id).toBe(derived);
  });

  it("does nothing to the id when the name derives the one it has", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const result = await update({ name: "Checkout", description: "Takes it", renameId: true });
    expect(result.id).toBe(SERVICE);
    expect(result.renamedFrom).toBeUndefined();
  });

  it("is refused without a name, and beside newId", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    expect(errorOf(await modelUpdateHandler({ id: SERVICE, renameId: true, rootPath } as any)).error).toContain("needs a name");
    expect(
      errorOf(
        await modelUpdateHandler({
          id: SERVICE,
          name: "Order Checkout",
          renameId: true,
          newId: "application.applicationservice.other",
          rootPath,
        } as any)
      ).error
    ).toContain("both say what the id becomes");
  });
});

const baseElement = async () => {
  clearModelCache();
  return (await (await Model.load(rootPath, { lazyLoad: false })).getBaseLayer("application"))!.getElement(SERVICE)!;
};

describe("a direct base update bumps the element's metadata (#2238)", () => {
  it("sets updated_at and increments version when no changeset is active, keeping created_at", async () => {
    await addService();
    const baseline = (await baseElement()).getMetadata()!;
    expect(baseline.version).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 5));

    const result = await update({ description: "Takes and confirms the order" });
    // The stamp is the record, not one of the fields the update changed
    expect(result.changedFields).toEqual(["description"]);

    const metadata = (await baseElement()).getMetadata()!;
    expect(metadata.version).toBe(2);
    expect(metadata.created_at).toBe(baseline.created_at);
    expect(Date.parse(metadata.updated_at!)).toBeGreaterThan(Date.parse(baseline.updated_at!));

    await update({ attributePatch: { serviceType: "asynchronous" } });
    expect((await baseElement()).getMetadata()!.version).toBe(3);
  });

  it("leaves the metadata alone when the update changes nothing", async () => {
    await addService();
    const baseline = (await baseElement()).getMetadata()!;
    await update({ description: "Takes the order" });
    expect((await baseElement()).getMetadata()).toEqual(baseline);
  });
});

describe("a repeat update staged outside MutationHandler is one staged update (#2238)", () => {
  /** What a caller that stages directly holds: the element as the base has it, and a changed copy. */
  const snapshots = async (changes: Record<string, unknown>) => {
    const element = await baseElement();
    const before = element.toJSON() as unknown as Record<string, unknown>;
    return { before, after: { ...structuredClone(before), ...changes } };
  };
  const updateChange = (before: Record<string, unknown>, after: Record<string, unknown>) => ({
    type: "update" as const,
    elementId: SERVICE,
    layerName: "application",
    before,
    after,
    timestamp: new Date().toISOString(),
  });

  /** changeset_show and changeset_brief count the plan's one element once, and the update says all it changed. */
  const expectOneUpdate = async (fields: Record<string, unknown>) => {
    const shown = parse(await changesetShowHandler({ changeset: "plan", detail: "summary", rootPath }));
    expect(shown.totals.update).toBe(1);
    expect(shown.changes).toHaveLength(1);
    const brief = parse(await changesetBriefHandler({ changeset: "plan", rootPath }));
    expect(brief.summary.elementsUpdated).toBe(shown.totals.update);

    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("plan"))!;
    const staged = plan.changes[0] as any;
    expect(staged.type).toBe("update");
    for (const [key, value] of Object.entries(fields)) expect(staged.after[key]).toEqual(value);
    return { manager, plan, model };
  };

  const stageFirst = async (manager: StagingAreaManager, planId: string) => {
    const { before, after } = await snapshots({ description: "Takes and confirms the order" });
    await manager.stage(planId, updateChange(before, after));
    return before;
  };

  it("StagingAreaManager.stage folds a second update (farm-sync-engine, codebase-extract)", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("plan"))!;
    const firstBefore = await stageFirst(manager, plan.id!);
    // The second update starts from the base too (it never saw the first), as a direct caller's does
    const { before, after } = await snapshots({ name: "checkout-v2" });
    await manager.stage(plan.id!, updateChange(before, after));

    const { plan: reread } = await expectOneUpdate({ description: "Takes and confirms the order", name: "checkout-v2" });
    expect((reread.changes[0] as any).before).toEqual(firstBefore);

    // Landing applies both fields once, and the element is version 2
    const landModel = await Model.load(rootPath, { lazyLoad: false });
    const landManager = new StagingAreaManager(landModel.rootPath, landModel);
    expect((await landManager.commit(landModel, plan.id!, { validate: false })).committed).toBe(1);
    const landed = await baseElement();
    expect(landed.description).toBe("Takes and confirms the order");
    expect(landed.name).toBe("checkout-v2");
    expect(landed.getMetadata()!.version).toBe(2);
  });

  it("StagingAreaManager.stageMany folds across calls and within one batch (workflow-step-insert, model-merge, codebase-extract)", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("plan"))!;
    const a = await snapshots({ description: "Takes and confirms the order" });
    const b = await snapshots({ name: "checkout-v2" });
    const c = await snapshots({ attributes: { ...((a.before.attributes as object) ?? {}), serviceType: "asynchronous" } });
    await manager.stageMany(plan.id!, [updateChange(a.before, a.after)]);
    // One batch holding two more updates of the same element
    await manager.stageMany(plan.id!, [updateChange(b.before, b.after), updateChange(c.before, c.after)]);

    await expectOneUpdate({
      description: "Takes and confirms the order",
      name: "checkout-v2",
      attributes: c.after.attributes,
    });
  });

  it("StagedChangesetStorage.addChanges folds within and across batches (upgrade-fills)", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("plan"))!;
    const storage = new StagedChangesetStorage(model.rootPath);
    const a = await snapshots({ description: "Takes and confirms the order" });
    const b = await snapshots({ name: "checkout-v2" });
    await storage.addChanges(plan.id!, [updateChange(a.before, a.after), updateChange(b.before, b.after)]);

    const { plan: reread } = await expectOneUpdate({ description: "Takes and confirms the order", name: "checkout-v2" });
    // The second update folded into one this batch had not saved yet: no revision for a version never on disk
    expect(reread.unstaged).toHaveLength(0);
    expect((reread.changes[0] as any).sequenceNumber).toBe(0);
  });

  it("keeps the sequence number and records the earlier version as a rewrite, as an unstage-and-restage would", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("plan"))!;
    await stageFirst(manager, plan.id!);
    const first = ((await manager.load("plan"))!.changes[0] as any).sequenceNumber;
    const { before, after } = await snapshots({ name: "checkout-v2" });
    await manager.stage(plan.id!, updateChange(before, after));

    const reread = (await manager.load("plan"))!;
    expect((reread.changes[0] as any).sequenceNumber).toBe(first);
    expect(reread.unstaged.some((t: any) => t.sequence === first && t.rewritten)).toBe(true);
  });

  it("does not fold an update into a delete, an add or an update of another element", async () => {
    await addService();
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("plan"))!;
    const { before, after } = await snapshots({ description: "Takes and confirms the order" });
    await manager.stage(plan.id!, updateChange(before, after));
    await manager.stage(plan.id!, { ...updateChange(before, after), elementId: "application.applicationservice.other" });
    await manager.stage(plan.id!, { type: "delete", elementId: SERVICE, layerName: "application", before, timestamp: "t" });
    // Now the element has an update and a delete: a further update stacks rather than guess
    await manager.stage(plan.id!, updateChange(before, { ...after, name: "x" }));

    const reread = (await manager.load("plan"))!;
    expect(reread.changes.map((c) => `${c.type}:${c.elementId}`)).toEqual([
      `update:${SERVICE}`,
      "update:application.applicationservice.other",
      `delete:${SERVICE}`,
      `update:${SERVICE}`,
    ]);
  });
});
