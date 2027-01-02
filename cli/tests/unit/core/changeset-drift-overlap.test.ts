/**
 * What a landing warns about for drift: only a base change that overlaps a staged change
 * (`describeDrift`'s `overlapping`, read by `StagingAreaManager.detectDrift` and so by every commit).
 *
 * Drift does not refuse a commit (#1200), except where the plan and the base changed the same field
 * of an element (#2072): an update lands by merging the fields the plan changed onto the base's
 * edit. The base hash changes whenever any content in the model
 * does, so one landing moves every other staged changeset's hash. With a base index, that is drift
 * only when the base overlaps what the changeset stages; an edit to an element it neither edits
 * nor links to, or only links to (#1208), is content-free. An overlap lands with a warning that
 * says what landing does about it. Without a base index the two can't be told apart, so a changed
 * hash warns without a list.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE_INDEX_FILE, describeDrift, readBaseIndex } from "../../../src/core/changeset-base-index.js";
import { BaseSnapshotManager, CONTENT_SNAPSHOT_PREFIX } from "../../../src/core/base-snapshot-manager.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { ChangesetGraph } from "../../../src/core/changeset-graph.js";
import type { StagedChange } from "../../../src/core/changeset.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager, type CommitResult } from "../../../src/core/staging-area.js";
import { LandingConflictError } from "../../../src/core/landing-merge.js";

const FASTER = "motivation.goal.faster-checkout";
const CHEAPER = "motivation.goal.lower-costs";
const SPARE = "motivation.goal.fewer-returns";
const REQUIREMENT = "motivation.requirement.one-page-checkout";
const SERVICE = "application.applicationservice.order-export";
const REALIZES = { source: REQUIREMENT, predicate: "realizes", target: FASTER };

type Staged = Omit<StagedChange, "sequenceNumber">;

let rootPath: string;

function element(id: string, attributes: Record<string, unknown>, description = "") {
  const [layer, type, name] = id.split(".");
  return { id: randomUUID(), path: id, spec_node_id: `${layer}.${type}`, type, layer_id: layer, name, description, attributes };
}

const add = (e: ReturnType<typeof element>): Staged => ({ type: "add", elementId: e.path, layerName: e.layer_id, after: e });

const link = (type: "relationship-add" | "relationship-delete", rel: typeof REALIZES): Staged => {
  const data = { ...rel, layer: rel.source.split(".")[0], category: "structural" };
  return {
    type,
    elementId: `${rel.source}::${rel.predicate}::${rel.target}`,
    layerName: data.layer,
    ...(type === "relationship-add" ? { after: data } : { before: data }),
  };
};

/** A manager over the model as it is on disk now. */
async function fresh(): Promise<{ model: Model; manager: StagingAreaManager }> {
  const model = await Model.load(rootPath, { lazyLoad: false });
  return { model, manager: new StagingAreaManager(rootPath, model) };
}

/** The base element as a staged update or delete carries it. */
async function inBase(id: string): Promise<Record<string, unknown>> {
  const { model } = await fresh();
  return model.layers.get(id.split(".")[0])!.getElement(id)!.toJSON() as unknown as Record<string, unknown>;
}

async function reword(id: string, description: string): Promise<Staged> {
  const before = await inBase(id);
  return { type: "update", elementId: id, layerName: id.split(".")[0], before, after: { ...before, description } };
}

/** An update to one attribute: a field other than the description. */
async function reprioritize(id: string, priority: string): Promise<Staged> {
  const before = await inBase(id);
  return {
    type: "update",
    elementId: id,
    layerName: id.split(".")[0],
    before,
    after: { ...before, attributes: { ...(before.attributes as Record<string, unknown>), priority } },
  };
}

async function remove(id: string): Promise<Staged> {
  return { type: "delete", elementId: id, layerName: id.split(".")[0], before: await inBase(id) };
}

/** Creates a changeset staging these changes; returns its id. */
async function plan(name: string, changes: Staged[]): Promise<string> {
  const { manager } = await fresh();
  const id = (await manager.create(name)).id!;
  for (const change of changes) await manager.stage(id, change);
  return id;
}

/** Lands a changeset the setup needs in the base: its own landing is not what is under test. */
async function land(id: string): Promise<void> {
  const { model, manager } = await fresh();
  const result = await manager.commit(model, id, { validate: false });
  expect(result.failed).toBe(0);
}

/** The drift check a commit makes, and what describeDrift says overlaps. */
async function drift(id: string) {
  const { model, manager } = await fresh();
  const report = await manager.detectDrift(id);
  const described = await describeDrift(model, await ChangesetGraph.build(model, (await manager.load(id))!));
  return { report, overlapping: described.overlapping, counts: described.baseChanges?.counts };
}

/** Commits as a person would, with no force. Drift never refuses it, so it resolves to the result. */
async function commit(id: string): Promise<CommitResult> {
  const { model, manager } = await fresh();
  return manager.commit(model, id, { validate: false });
}

/** Whether the base has this relationship now. */
async function linked(rel: typeof REALIZES): Promise<boolean> {
  const { model } = await fresh();
  return model.getBaseRelationships().some((r) => r.source === rel.source && r.predicate === rel.predicate && r.target === rel.target);
}

async function exists(id: string): Promise<boolean> {
  const { model } = await fresh();
  return !!model.layers.get(id.split(".")[0])?.getElement(id);
}

beforeEach(async () => {
  const dir = join(tmpdir(), `dr-drift-overlap-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Drift Overlap Test", version: "0.1.0" });
  // The base every plan below is staged against: three goals, and a requirement realizing one.
  await land(
    await plan("seed", [
      add(element(FASTER, { priority: "high" }, "Checkout in under two minutes")),
      add(element(CHEAPER, { priority: "low" }, "Track costs")),
      add(element(SPARE, { priority: "low" }, "Fewer returns")),
      add(element(REQUIREMENT, { requirementType: "functional", priority: "high" })),
      link("relationship-add", REALIZES),
    ])
  );
});

afterEach(async () => {
  await rm(rootPath, { recursive: true, force: true });
});

describe("a base change the changeset does not overlap is content-free", () => {
  it.serial("an edit to an element it neither edits nor links to: not drift, and it lands with no warning", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    await land(await plan("reword", [await reword(CHEAPER, "Halve hosting costs")]));

    const { report, overlapping, counts } = await drift(id);
    expect(report).toMatchObject({ isDrifted: false, contentFree: true });
    expect(report.warnings[0]).toContain("nothing it stages overlaps the change");
    expect(report.warnings[0]).toContain("In the base since: 1 element(s) changed, none of them overlapping a staged change.");
    expect(overlapping).toEqual({ elements: [], relationships: [] });
    expect(counts).toMatchObject({ elementsChanged: 1 });
    const result = await commit(id);
    expect(result).toMatchObject({ committed: 1, failed: 0 });
    expect(result.driftWarning).toBeUndefined();
    expect(result.driftDetail).toBeUndefined();
  });

  it.serial("an edit to another element than the one it updates", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("reword-cheaper", [await reword(CHEAPER, "Halve hosting costs")]));

    expect((await drift(id)).report).toMatchObject({ isDrifted: false, contentFree: true });
    expect((await commit(id)).driftWarning).toBeUndefined();
  });

  it.serial("the removal of an element and of a relationship it does not touch", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    await land(await plan("drop", [link("relationship-delete", REALIZES), await remove(CHEAPER)]));

    const { report, overlapping, counts } = await drift(id);
    expect(counts).toMatchObject({ elementsRemoved: 1, relationshipsRemoved: 1 });
    expect(overlapping).toEqual({ elements: [], relationships: [] });
    expect(report).toMatchObject({ isDrifted: false, contentFree: true });
    expect(report.warnings[0]).toContain("1 element(s) removed, 1 relationship(s) removed");
    expect((await commit(id)).driftWarning).toBeUndefined();
  });

  it.serial("an edit elsewhere under a plan that stages a relationship and a delete", async () => {
    // Neither end of the staged relationship, nor the element it deletes, is the one the base rewords.
    const id = await plan("rewire", [
      link("relationship-add", { source: REQUIREMENT, predicate: "realizes", target: CHEAPER }),
      await remove(SPARE),
    ]);
    await land(await plan("reword", [await reword(FASTER, "Checkout in thirty seconds")]));

    const { report, overlapping } = await drift(id);
    expect(overlapping).toEqual({ elements: [], relationships: [] });
    expect(report).toMatchObject({ isDrifted: false, contentFree: true });
    expect((await commit(id)).driftWarning).toBeUndefined();
  });

  it.serial("an edit to an element it only links to is not an overlap (#1208)", async () => {
    // The end keeps its id, and with it its layer and type: the link is as right as it was.
    const id = await plan("export-orders", [
      add(element(SERVICE, { serviceType: "synchronous" })),
      link("relationship-add", { source: SERVICE, predicate: "realizes", target: FASTER }),
      link("relationship-delete", REALIZES),
    ]);
    await land(
      await plan("other-reword", [
        await reword(FASTER, "Checkout in thirty seconds"),
        {
          ...(await reword(REQUIREMENT, "One page")),
          after: { ...(await inBase(REQUIREMENT)), name: "single-page-checkout", attributes: { requirementType: "functional", priority: "low" } },
        },
      ])
    );

    const { report, overlapping, counts } = await drift(id);
    expect(counts).toMatchObject({ elementsChanged: 2 });
    expect(overlapping).toEqual({ elements: [], relationships: [] });
    expect(report).toMatchObject({ isDrifted: false, contentFree: true });
    const result = await commit(id);
    expect(result).toMatchObject({ committed: 3, failed: 0 });
    expect(result.driftWarning).toBeUndefined();
    expect(await linked({ source: SERVICE, predicate: "realizes", target: FASTER })).toBe(true);
  });
});

describe("a base change that overlaps a staged change warns, and the changeset still lands", () => {
  it.serial("an edit to another field of the element it updates (changed-in-base): landing merges both", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-priority", [await reprioritize(FASTER, "critical")]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(report.contentFree).toBeUndefined();
    expect(overlapping.elements).toMatchObject([
      { id: FASTER, reason: "changed-in-base", merge: { plan: ["description"], base: ["attributes.priority"], conflicts: [] } },
    ]);
    expect(overlapping.elements[0].consequence).toContain("landing merges them");

    const result = await commit(id);
    expect(result).toMatchObject({ committed: 1, failed: 0 });
    expect(result.driftWarning?.isDrifted).toBe(true);
    expect(result.driftDetail?.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    expect(result.merged).toMatchObject([{ elementId: FASTER, plan: ["description"], base: ["attributes.priority"], conflicts: [] }]);
    // The plan's description and the base's priority both stand.
    expect(await inBase(FASTER)).toMatchObject({
      description: "Checkout in under a minute",
      attributes: { priority: "critical" },
    });
  });

  it.serial("an update then a delete of an element the base edited is not a merge: the delete takes the base's edit with it", async () => {
    const id = await plan("reword-then-drop", [await reword(FASTER, "Checkout in under a minute"), await remove(FASTER)]);
    await land(await plan("other-priority", [await reprioritize(FASTER, "critical")]));

    const { overlapping } = await drift(id);
    expect(overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    expect(overlapping.elements[0].merge).toBeUndefined();
    expect(overlapping.elements[0].consequence).not.toContain("merges");
  });

  it.serial("an edit to the same field of the element it updates: landing is refused, names the field, and writes nothing", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));

    const { overlapping } = await drift(id);
    expect(overlapping.elements).toMatchObject([
      { id: FASTER, reason: "changed-in-base", merge: { plan: [], base: [], conflicts: ["description"] } },
    ]);
    expect(overlapping.elements[0].consequence).toContain("landing is refused");
    expect(overlapping.elements[0].resolve).toContain("again");

    const { model, manager } = await fresh();
    const refused = await manager.commit(model, id, { validate: false }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(LandingConflictError);
    expect((refused as LandingConflictError).message).toContain(FASTER);
    expect((refused as LandingConflictError).message).toContain("'description'");
    expect((refused as LandingConflictError).conflicts).toMatchObject([{ elementId: FASTER, conflicts: ["description"] }]);
    // Nothing landed, and the changeset is still staged.
    expect(await inBase(FASTER)).toMatchObject({ description: "Checkout in thirty seconds" });
    expect((await (await fresh()).manager.load(id))!.status).toBe("staged");
  });

  it.serial("a field both sides changed to the same value is no conflict", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in thirty seconds")]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));

    const result = await commit(id);
    expect(result).toMatchObject({ committed: 1, failed: 0 });
    expect(await inBase(FASTER)).toMatchObject({ description: "Checkout in thirty seconds" });
  });

  it.serial("two attributes changed on each side land together; one attribute on both sides is refused by its name", async () => {
    const both = await inBase(FASTER);
    const staged = await plan("attributes", [
      {
        type: "update",
        elementId: FASTER,
        layerName: "motivation",
        before: both,
        after: { ...both, attributes: { ...(both.attributes as object), priority: "medium", owner: "web-team" } },
      },
    ]);
    await land(
      await plan("base-attributes", [
        {
          type: "update",
          elementId: FASTER,
          layerName: "motivation",
          before: both,
          after: { ...both, attributes: { ...(both.attributes as object), horizon: "q3", priority: "critical" } },
        },
      ])
    );

    const { model, manager } = await fresh();
    const refused = await manager.commit(model, staged, { validate: false }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LandingConflictError);
    expect((refused as LandingConflictError).conflicts).toMatchObject([{ elementId: FASTER, conflicts: ["attributes.priority"] }]);
  });

  it.serial("a dry run reports the same overlaps and writes nothing", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-priority", [await reprioritize(FASTER, "critical")]));

    const { model, manager } = await fresh();
    const dryRun = await manager.commit(model, id, { validate: false, dryRun: true });
    expect(dryRun.driftWarning?.isDrifted).toBe(true);
    expect(dryRun.driftDetail?.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    expect(dryRun.merged).toMatchObject([{ elementId: FASTER, plan: ["description"], base: ["attributes.priority"] }]);
    expect(await inBase(FASTER)).toMatchObject({
      description: "Checkout in under two minutes",
      attributes: { priority: "critical" },
    });
  });

  it.serial("a dry run refuses a field both sides changed, as the landing would", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));

    const { model, manager } = await fresh();
    await expect(manager.commit(model, id, { validate: false, dryRun: true })).rejects.toBeInstanceOf(LandingConflictError);
  });

  it.serial("force is accepted and changes nothing: it does not land a field both sides changed", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-priority", [await reprioritize(FASTER, "critical")]));

    const { model, manager } = await fresh();
    const result = await manager.commit(model, id, { validate: false, force: true });
    expect(result).toMatchObject({ committed: 1, failed: 0 });
    expect(result.driftDetail?.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);

    const other = await plan("reword-again", [await reword(CHEAPER, "Halve hosting costs")]);
    await land(await plan("reword-cheaper", [await reword(CHEAPER, "Triple hosting costs")]));
    const again = await fresh();
    await expect(again.manager.commit(again.model, other, { validate: false, force: true })).rejects.toBeInstanceOf(LandingConflictError);
  });

  it.serial("the removal of the element it updates (removed-in-base): the landing is refused, and lands once the update is unstaged", async () => {
    const id = await plan("reword-cheaper", [await reword(CHEAPER, "Halve hosting costs")]);
    await land(await plan("drop", [await remove(CHEAPER)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: CHEAPER, reason: "removed-in-base" }]);
    expect(overlapping.elements[0].consequence).toContain("it is refused");

    const staged = async () => (await (await fresh()).manager.load(id))!;
    const before = await staged();
    await expect(commit(id)).rejects.toThrow(new RegExp(`the plan edits .*${CHEAPER}.*, and the base no longer has it`));
    expect(await exists(CHEAPER)).toBe(false);
    expect((await staged()).status).toBe("staged");
    expect((await staged()).changes).toEqual(before.changes);
  });

  it.serial("an edit to the element it deletes (changed-in-base): landing deletes it, the edit included", async () => {
    const id = await plan("drop-spare", [await remove(SPARE)]);
    await land(await plan("reword", [await reword(SPARE, "Halve the return rate")]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SPARE, reason: "changed-in-base" }]);
    expect(overlapping.elements[0].consequence).toContain("landing deletes it, the base's edit included");
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
    expect(await exists(SPARE)).toBe(false);
  });

  it.serial("the base no longer has the element it deletes (already-removed): the delete is skipped", async () => {
    const id = await plan("drop-spare", [await remove(SPARE)]);
    await land(await plan("drop-first", [await remove(SPARE)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SPARE, reason: "already-removed" }]);
    expect(await commit(id)).toMatchObject({ committed: 0, skipped: 1, failed: 0 });
  });

  it.serial("the base no longer has the relationship it deletes (already-removed)", async () => {
    const id = await plan("unlink", [link("relationship-delete", REALIZES)]);
    await land(await plan("unlink-first", [link("relationship-delete", REALIZES)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.relationships).toMatchObject([{ ...REALIZES, reason: "already-removed" }]);
    expect(overlapping.relationships[0].consequence).toContain("nothing to remove");
    expect((await commit(id)).driftDetail?.overlapping.relationships).toHaveLength(1);
    expect(await linked(REALIZES)).toBe(false);
  });

  it.serial("the base already has what it adds (already-in-base): the add is skipped", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }, "Mine"))]);
    await land(await plan("same-service", [add(element(SERVICE, { serviceType: "synchronous" }, "Theirs"))]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SERVICE, reason: "already-in-base" }]);
    expect(overlapping.elements[0].consequence).toContain("the staged add is skipped");
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
    expect(await inBase(SERVICE)).toMatchObject({ description: "Theirs" });
  });
});

describe("a staged change is compared with the base through what it was staged on", () => {
  it.serial("an update staged on the base as it is now is not an overlap, though the base changed since the changeset was created (#1239)", async () => {
    const id = await plan("reword-faster", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));
    // Staged after the base's edit, on the element as the base has it now.
    const { manager } = await fresh();
    await manager.stage(id, await reword(FASTER, "Checkout in ten seconds"));

    const { report, overlapping, counts } = await drift(id);
    expect(counts).toMatchObject({ elementsChanged: 1 });
    expect(overlapping).toEqual({ elements: [], relationships: [] });
    expect(report).toMatchObject({ isDrifted: false, contentFree: true });
    expect((await commit(id)).driftWarning).toBeUndefined();
    expect(await inBase(FASTER)).toMatchObject({ description: "Checkout in ten seconds" });
  });

  it.serial("an update restaged on the current base stops being changed-in-base", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));
    expect((await drift(id)).overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);

    const { manager } = await fresh();
    await manager.unstage(id, FASTER);
    await manager.stage(id, await reword(FASTER, "Checkout in thirty seconds, in one step"));

    const { report, overlapping } = await drift(id);
    expect(overlapping).toEqual({ elements: [], relationships: [] });
    expect(report).toMatchObject({ isDrifted: false, contentFree: true });
  });

  it.serial("without a base index a stale update is still found, from what it recorded", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await rm(join(rootPath, "documentation-robotics", "changesets", id, BASE_INDEX_FILE));
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
  });
});

describe("an overlap is found whatever ops the changeset stages for it, in any order", () => {
  it.serial("a delete then an add (a recreate) of an element the base changed (changed-in-base)", async () => {
    // The last op for the element is "add", and landing it replaces the base's edit and purges
    // the relationship the base gained on it.
    const id = await plan("recreate-faster", [
      link("relationship-delete", REALIZES),
      await remove(FASTER),
      add(element(FASTER, { priority: "high" }, "Checkout in one step")),
    ]);
    const influence = { source: REQUIREMENT, predicate: "influence", target: FASTER };
    await land(await plan("other", [await reword(FASTER, "Checkout in thirty seconds"), link("relationship-add", influence)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
    expect(await inBase(FASTER)).toMatchObject({ description: "Checkout in one step" });
    expect(await linked(influence)).toBe(false);
  });

  it.serial("a recreate of an element the base removed (removed-in-base): landing puts it back", async () => {
    const id = await plan("recreate-spare", [await remove(SPARE), add(element(SPARE, { priority: "low" }, "No returns"))]);
    await land(await plan("drop", [await remove(SPARE)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SPARE, reason: "removed-in-base" }]);
    expect(overlapping.elements[0].consequence).toContain("landing puts it back");
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
    expect(await exists(SPARE)).toBe(true);
  });

  it.serial("an update then a delete of an element the base removed (already-removed)", async () => {
    const id = await plan("retire-spare", [await reword(SPARE, "Retired"), await remove(SPARE)]);
    await land(await plan("drop", [await remove(SPARE)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SPARE, reason: "already-removed" }]);
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
  });

  it.serial("a delete then an add of a relationship the base removed (already-removed): landing puts it back", async () => {
    // As an older version staged them: this one takes the removal back when the link is asked for again.
    const id = await plan("relink", []);
    const now = new Date().toISOString();
    await new StagedChangesetStorage(rootPath).addChanges(id, [link("relationship-delete", REALIZES), link("relationship-add", REALIZES)].map((change) => ({ ...change, timestamp: now })));
    await land(await plan("unlink", [link("relationship-delete", REALIZES)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.relationships).toMatchObject([{ ...REALIZES, reason: "already-removed" }]);
    expect(overlapping.relationships[0].consequence).toContain("landing puts it back");
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
    expect(await linked(REALIZES)).toBe(true);
  });

  it.serial("an add then a delete of an element the base gained since (already-in-base): landing deletes the base's", async () => {
    const mine = element(SERVICE, { serviceType: "synchronous" });
    const id = await plan("try-service", [add(mine), { type: "delete", elementId: SERVICE, layerName: "application", before: mine }]);
    await land(await plan("same-service", [add(element(SERVICE, { serviceType: "synchronous" }))]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SERVICE, reason: "already-in-base" }]);
    expect(overlapping.elements[0].consequence).toContain("landing deletes the base's element");
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
    expect(await exists(SERVICE)).toBe(false);
  });
});

describe("a staged delete and the relationships the base gained since", () => {
  it.serial("a delete of an element the base has since linked (linked-in-base): landing purges the new relationship", async () => {
    const gained = { source: REQUIREMENT, predicate: "realizes", target: SPARE };
    const id = await plan("drop-spare", [await remove(SPARE)]);
    await land(await plan("link-spare", [link("relationship-add", gained)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SPARE, reason: "linked-in-base" }]);
    expect(overlapping.elements[0].consequence).toContain("landing deletes the element and that relationship with it");
    expect((await commit(id)).driftWarning?.isDrifted).toBe(true);
    expect(await linked(gained)).toBe(false);
  });

  it.serial("a delete of an element while the base gained a relationship elsewhere is content-free", async () => {
    const id = await plan("drop-spare", [await remove(SPARE)]);
    await land(await plan("link-cheaper", [link("relationship-add", { source: REQUIREMENT, predicate: "realizes", target: CHEAPER })]));

    const { report, overlapping } = await drift(id);
    expect(overlapping).toEqual({ elements: [], relationships: [] });
    expect(report).toMatchObject({ isDrifted: false, contentFree: true });
    expect((await commit(id)).driftWarning).toBeUndefined();
  });
});

describe("a staged relationship that names an end by an id only the removed element could resolve", () => {
  it.serial("is an overlap when the base removed that element (endpoint-removed-in-base)", async () => {
    const uuid = (await inBase(CHEAPER)).id as string;
    const id = await plan("link-by-uuid", [link("relationship-add", { source: REQUIREMENT, predicate: "realizes", target: uuid })]);
    await land(await plan("drop", [await remove(CHEAPER)]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.relationships).toHaveLength(1);
    expect(overlapping.relationships[0]).toMatchObject({ source: REQUIREMENT, reason: "endpoint-removed-in-base" });
    expect(overlapping.relationships[0].consequence).toContain("an element that no longer exists");
  });
});

describe("without a base index", () => {
  it.serial("a changed hash warns, also when nothing overlaps: the two can't be told apart, and it still lands", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    await rm(join(rootPath, "documentation-robotics", "changesets", id, BASE_INDEX_FILE));
    await land(await plan("reword", [await reword(CHEAPER, "Halve hosting costs")]));

    const { report, overlapping } = await drift(id);
    expect(report.isDrifted).toBe(true);
    expect(report.contentFree).toBeUndefined();
    expect(overlapping).toEqual({ elements: [], relationships: [] });

    const result = await commit(id);
    expect(result).toMatchObject({ committed: 1, failed: 0 });
    expect(result.driftWarning?.isDrifted).toBe(true);
    expect(result.driftDetail).toMatchObject({ baseIndex: "not-recorded", overlapping: { elements: [], relationships: [] } });
    expect(result.driftDetail?.warnings.join(" ")).toContain("No base index was recorded");
  });
});

describe("the base hash covers content and relationships only, with a version prefix (#1169)", () => {
  it.serial("a new changeset records a content snapshot, and a manifest-only change is not drift, with or without a base index", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    const { manager } = await fresh();
    expect((await manager.load(id))!.baseSnapshot).toStartWith(CONTENT_SNAPSHOT_PREFIX);
    await rm(join(rootPath, "documentation-robotics", "changesets", id, BASE_INDEX_FILE));

    // What a landing or an upgrade does to the manifest without touching any element.
    const { model } = await fresh();
    model.manifest.changeset_history = [...(model.manifest.changeset_history ?? []), { name: "elsewhere", committed_at: new Date().toISOString(), action: "committed" }];
    await model.saveManifest();

    const { report } = await drift(id);
    expect(report).toMatchObject({ isDrifted: false });
    expect(report.contentFree).toBeUndefined();
    expect(report.currentSnapshotId).toBe(report.baseSnapshotId);
  });

  it.serial("a relationship the base gained changes the hash", async () => {
    const snapshots = new BaseSnapshotManager();
    const before = await snapshots.captureSnapshot((await fresh()).model);
    await land(await plan("link", [link("relationship-add", { source: REQUIREMENT, predicate: "realizes", target: CHEAPER })]));
    const after = await snapshots.captureSnapshot((await fresh()).model);
    expect(after).not.toBe(before);
    // The same content hashes the same, whenever it is read.
    expect(await snapshots.captureSnapshot((await fresh()).model)).toBe(after);
  });

  it.serial("a hash recorded before the prefix is compared with one made the same way, never read as drift for its format", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    // As a changeset created by CLI 0.6.0 recorded it: the full snapshot, no prefix.
    const storage = new StagedChangesetStorage(rootPath);
    const changeset = (await storage.load(id))!;
    changeset.baseSnapshot = await new BaseSnapshotManager().captureFullSnapshot((await fresh()).model);
    expect(changeset.baseSnapshot).toStartWith("sha256:");
    await storage.save(changeset);

    const inStep = (await drift(id)).report;
    expect(inStep).toMatchObject({ isDrifted: false, baseSnapshotId: changeset.baseSnapshot, currentSnapshotId: changeset.baseSnapshot });

    // Another landing moves the full snapshot (its manifest history); the base index says it overlaps nothing.
    await land(await plan("reword", [await reword(CHEAPER, "Halve hosting costs")]));
    const moved = (await drift(id)).report;
    expect(moved).toMatchObject({ isDrifted: false, contentFree: true });
    expect(moved.currentSnapshotId).toStartWith("sha256:");
  });
});

describe("re-baselining a changeset (#1169)", () => {
  it.serial("returns what moved under it, and the base as it is now becomes its base", async () => {
    const id = await plan("drop-spare", [await remove(SPARE)]);
    await land(
      await plan("others", [
        link("relationship-add", { source: REQUIREMENT, predicate: "realizes", target: CHEAPER }),
        await reword(CHEAPER, "Halve hosting costs"),
      ])
    );
    expect((await drift(id)).report).toMatchObject({ isDrifted: false, contentFree: true });

    const { manager } = await fresh();
    const previous = (await manager.load(id))!.baseSnapshot;
    const result = await manager.rebaseline(id);

    expect(result.previousBaseSnapshot).toBe(previous);
    expect(result.baseSnapshot).not.toBe(previous);
    expect(result.before.baseChanges?.counts).toMatchObject({ elementsChanged: 1, relationshipsAdded: 1 });
    expect(result.after.overlapping).toEqual({ elements: [], relationships: [] });
    expect(result.after.baseChanges?.counts).toEqual({ elementsAdded: 0, elementsRemoved: 0, elementsChanged: 0, relationshipsAdded: 0, relationshipsRemoved: 0 });

    const after = await fresh();
    expect((await after.manager.load(id))!.baseSnapshot).toBe(result.baseSnapshot);
    expect(await after.manager.detectDrift(id)).toMatchObject({ isDrifted: false, baseSnapshotId: result.baseSnapshot });
    // A visible act: when, from which base and to which, and how many times.
    expect((await readBaseIndex(rootPath, id))!.rebaselined).toMatchObject({ from: previous, to: result.baseSnapshot, times: 1 });
    // The staged change is as it was.
    expect((await after.manager.load(id))!.changes).toHaveLength(1);
    expect((await commit(id)).driftWarning).toBeUndefined();
  });

  it.serial("does not hide a delete that would take a relationship the plan never saw: only the plan can clear it", async () => {
    const gained = { source: REQUIREMENT, predicate: "realizes", target: SPARE };
    const id = await plan("drop-spare", [await remove(SPARE)]);
    await land(await plan("link-spare", [link("relationship-add", gained)]));

    const result = await (await fresh()).manager.rebaseline(id);
    expect(result.before.overlapping.elements).toMatchObject([{ id: SPARE, reason: "linked-in-base" }]);
    expect(result.after.overlapping.elements).toMatchObject([{ id: SPARE, reason: "linked-in-base" }]);
    // The hash matches after the re-baseline, and the landing still warns about the relationship.
    const { report, overlapping } = await drift(id);
    expect(report.currentSnapshotId).toBe(report.baseSnapshotId);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: SPARE, reason: "linked-in-base" }]);

    // Staging the relationship's delete is the plan saying it goes too: that clears it.
    await (await fresh()).manager.stage(id, link("relationship-delete", gained));
    expect((await drift(id)).overlapping).toEqual({ elements: [], relationships: [] });
    expect((await commit(id)).driftWarning).toBeUndefined();
    expect(await linked(gained)).toBe(false);
  });

  it.serial("does not hide an update staged on older content: it stays changed-in-base until it is restaged", async () => {
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));

    const { manager } = await fresh();
    const result = await manager.rebaseline(id);
    expect(result.before.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    expect(result.after.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);

    // The hash now matches, and the landing is still refused for the field both sides changed.
    const { report, overlapping } = await drift(id);
    expect(report.currentSnapshotId).toBe(report.baseSnapshotId);
    expect(report.isDrifted).toBe(true);
    expect(overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    await expect(commit(id)).rejects.toBeInstanceOf(LandingConflictError);
  });

  it.serial("counts each re-baseline, and gives a changeset without a base index one", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    await rm(join(rootPath, "documentation-robotics", "changesets", id, BASE_INDEX_FILE));
    await land(await plan("reword", [await reword(CHEAPER, "Halve hosting costs")]));

    const first = await (await fresh()).manager.rebaseline(id);
    expect(first.before.baseIndex).toBe("not-recorded");
    expect(first.before.baseChanges).toBeUndefined();
    expect(first.after.baseIndex).toBe("recorded");
    expect((await drift(id)).report.isDrifted).toBe(false);

    await (await fresh()).manager.rebaseline(id);
    expect((await readBaseIndex(rootPath, id))!.rebaselined?.times).toBe(2);
  });

  it.serial("a preview returns what applying would, and writes nothing", async () => {
    const gained = { source: REQUIREMENT, predicate: "realizes", target: SPARE };
    const id = await plan("drop-spare", [await remove(SPARE)]);
    await land(await plan("link-spare", [link("relationship-add", gained)]));

    const previous = (await (await fresh()).manager.load(id))!.baseSnapshot;
    const preview = await (await fresh()).manager.rebaseline(id, { preview: true });
    expect(preview.applied).toBe(false);
    expect(preview.before.overlapping.elements).toMatchObject([{ id: SPARE, reason: "linked-in-base" }]);
    expect(preview.before.baseChanges?.counts).toMatchObject({ relationshipsAdded: 1 });
    expect(preview.after.overlapping.elements).toMatchObject([{ id: SPARE, reason: "linked-in-base" }]);
    expect(preview.after.baseChanges?.counts).toMatchObject({ relationshipsAdded: 0 });
    expect((await (await fresh()).manager.load(id))!.baseSnapshot).toBe(previous);
    expect((await readBaseIndex(rootPath, id))!.rebaselined).toBeUndefined();
    expect((await drift(id)).report.isDrifted).toBe(true);

    const applied = await (await fresh()).manager.rebaseline(id);
    expect(applied.applied).toBe(true);
    expect(applied.baseSnapshot).toBe(preview.baseSnapshot);
    expect(applied.before.overlapping).toEqual(preview.before.overlapping);
    expect(applied.after.overlapping).toEqual(preview.after.overlapping);
    expect(applied.after.baseChanges?.counts).toEqual(preview.after.baseChanges?.counts);
  });

  it.serial("is refused for a changeset that is no longer staged", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    await land(id);
    await expect((await fresh()).manager.rebaseline(id)).rejects.toThrow("only a staged changeset can be re-baselined");
  });
});

describe("one read of the base serves the drift checks of several changesets", () => {
  it.serial("gives each changeset the answer its own read gives, with the description the check made", async () => {
    const stale = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    const clean = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    const untouched = await plan("drop-spare", [await remove(SPARE)]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));
    const later = await plan("later", [await reword(CHEAPER, "Halve hosting costs")]);

    const { model, manager } = await fresh();
    const base = await manager.readBase();
    expect(base.contentSnapshot).toBe(await new BaseSnapshotManager().captureSnapshot(model));

    for (const id of [stale, clean, untouched, later]) {
      const changeset = (await manager.load(id))!;
      // The changeset in hand is checked as it is: no second read of it from disk.
      const shared = await manager.detectDrift(changeset, { base });
      const alone = await manager.detectDrift(id);
      expect({ ...shared, described: undefined }).toEqual({ ...alone, described: undefined });
      expect(shared.described?.overlapping).toEqual(alone.described?.overlapping);
    }

    const report = await manager.detectDrift(stale, { base });
    expect(report.isDrifted).toBe(true);
    expect(report.described?.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    // Overlaps are in `overlapping`; the description does not say them again in a line.
    expect(report.described?.warnings).toEqual([]);
    // In step with the base: nothing was described, because there was nothing to tell.
    expect((await manager.detectDrift(later, { base })).described).toBeUndefined();
  });

  it.serial("also compares a hash in the earlier format, hashing the model once for all of them", async () => {
    const id = await plan("export-orders", [add(element(SERVICE, { serviceType: "synchronous" }))]);
    const storage = new StagedChangesetStorage(rootPath);
    const changeset = (await storage.load(id))!;
    changeset.baseSnapshot = await new BaseSnapshotManager().captureFullSnapshot((await fresh()).model);
    await storage.save(changeset);

    const { manager } = await fresh();
    const base = await manager.readBase();
    expect(await base.snapshotLike(changeset.baseSnapshot)).toBe(changeset.baseSnapshot);
    expect(await manager.detectDrift(id, { base })).toMatchObject({ isDrifted: false, currentSnapshotId: changeset.baseSnapshot });
  });
});

describe("the lists of what changed in the base are a page, never a silent cut", () => {
  it.serial("limit and offset read every entry, and the counts and overlaps are whole on every page", async () => {
    const goals = Array.from({ length: 7 }, (_, i) => `motivation.goal.extra-${i}`);
    const id = await plan("reword-faster", [await reword(FASTER, "Checkout in under a minute")]);
    await land(
      await plan("others", [
        ...goals.map((goal) => add(element(goal, { priority: "low" }))),
        await reword(FASTER, "Checkout in thirty seconds"),
      ])
    );

    const { model, manager } = await fresh();
    const graph = await ChangesetGraph.build(model, (await manager.load(id))!);
    const first = await describeDrift(model, graph, undefined, { limit: 3 });
    expect(first.baseChanges!.elementsAdded).toEqual(goals.slice(0, 3));
    expect(first.baseChanges!.counts).toMatchObject({ elementsAdded: 7, elementsChanged: 1 });
    expect(first.baseChanges!.truncated).toBe(true);
    expect(first.baseChanges!.page).toMatchObject({ offset: 0, limit: 3, nextOffset: 3 });
    expect(first.baseChanges!.page.totals).toMatchObject({ elementsAdded: 7, elementsChanged: 1 });
    expect(first.baseChanges!.page.returned).toMatchObject({ elementsAdded: 3, elementsChanged: 1 });
    // The overlap is found on a page that does not list the changed element.
    const second = await describeDrift(model, graph, undefined, { limit: 3, offset: 3 });
    expect(second.baseChanges!.elementsAdded).toEqual(goals.slice(3, 6));
    expect(second.baseChanges!.elementsChanged).toEqual([]);
    expect(second.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    expect(second.baseChanges!.page.nextOffset).toBe(6);
    const last = await describeDrift(model, graph, undefined, { limit: 3, offset: 6 });
    expect(last.baseChanges!.elementsAdded).toEqual(goals.slice(6));
    expect(last.baseChanges!.page.nextOffset).toBeUndefined();

    const whole = await describeDrift(model, graph, undefined, { limit: 1000 });
    expect(whole.baseChanges!.elementsAdded).toEqual(goals);
    expect(whole.baseChanges!.truncated).toBe(false);
  });
});

describe("a staged change that records no element it was made on (review of PR 1272)", () => {
  /** A staged update of the element with no usable `before`: none at all, or one that is not an element. */
  async function rewordWithout(id: string, description: string, before?: Record<string, unknown>): Promise<Staged> {
    const base = await inBase(id);
    return { type: "update", elementId: id, layerName: id.split(".")[0], ...(before ? { before } : {}), after: { ...base, description } };
  }

  it.serial("is compared through the base index, and a re-baseline does not make a base edit read as current", async () => {
    const id = await plan("reword-faster", [await rewordWithout(FASTER, "Checkout in under a minute")]);
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));
    expect((await drift(id)).overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);

    const result = await (await fresh()).manager.rebaseline(id);
    expect(result.after.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    const after = await drift(id);
    expect(after.report.isDrifted).toBe(true);
    expect(after.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
    // Twice changes nothing.
    await (await fresh()).manager.rebaseline(id);
    expect((await drift(id)).overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
  });

  it.serial("without an earlier index, a re-baseline lists it as not checked rather than current", async () => {
    const id = await plan("reword-faster", [await rewordWithout(FASTER, "Checkout in under a minute")]);
    await rm(join(rootPath, "documentation-robotics", "changesets", id, BASE_INDEX_FILE));
    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));

    const before = await (await fresh()).manager.rebaseline(id, { preview: true });
    expect(before.before.notChecked?.elements).toEqual([FASTER]);
    await (await fresh()).manager.rebaseline(id);
    expect((await readBaseIndex(rootPath, id))!.unchecked).toEqual([FASTER]);

    const { model, manager } = await fresh();
    const described = await describeDrift(model, await ChangesetGraph.build(model, (await manager.load(id))!));
    expect(described.notChecked?.elements).toEqual([FASTER]);
    expect(described.notChecked?.sentence).toContain("a base edit to them would not be seen");
    expect(described.notChecked?.sentence).toContain(FASTER);
  });

  it.serial("an unchecked element is stated after every re-baseline, and a base edit after the first is caught (review 2)", async () => {
    // The reviewer's repro: no `before`, no base index, re-baseline, edit in the base, re-baseline twice more.
    const id = await plan("reword-faster", [await rewordWithout(FASTER, "Checkout in under a minute")]);
    await rm(join(rootPath, "documentation-robotics", "changesets", id, BASE_INDEX_FILE));
    await (await fresh()).manager.rebaseline(id);

    // In step with the base, and still not reported as no drift: it says what it could not check.
    let { report } = await drift(id);
    expect(report.currentSnapshotId).toBe(report.baseSnapshotId);
    expect(report.isDrifted).toBe(true);
    expect(report.described?.notChecked?.elements).toEqual([FASTER]);
    expect(report.warnings.join(" ")).toContain("could not be checked");

    await land(await plan("other-reword", [await reword(FASTER, "Checkout in thirty seconds")]));
    for (let i = 0; i < 2; i++) {
      await (await fresh()).manager.rebaseline(id);
      const now = await drift(id);
      // The content recorded at the first re-baseline stays the comparison: the edit since is found.
      expect(now.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
      expect(now.report.isDrifted).toBe(true);
    }
    expect((await readBaseIndex(rootPath, id))!.unchecked).toEqual([FASTER]);

    // The landing reports it.
    const result = await commit(id);
    expect(result.driftDetail?.overlapping.elements).toMatchObject([{ id: FASTER, reason: "changed-in-base" }]);
  });

  it.serial("a before that is not an element (farm sync's) is not read as a base edit", async () => {
    const id = await plan("sync", [await rewordWithout(CHEAPER, "Synced", { sourceFile: "src/costs.ts", syncSource: "codebase" })]);
    // Unedited in the base: no overlap (it used to read changed-in-base on every check).
    expect((await drift(id)).overlapping).toEqual({ elements: [], relationships: [] });
    // Edited in the base: the index tells.
    await land(await plan("other-reword", [await reword(CHEAPER, "Halve hosting costs")]));
    expect((await drift(id)).overlapping.elements).toMatchObject([{ id: CHEAPER, reason: "changed-in-base" }]);
  });
});

describe("what could not be checked is said, never left to read as no overlap", () => {
  it.serial("without a base index: the relationship changes that could not be checked, and the option to record one", async () => {
    const id = await plan("rewire", [link("relationship-add", { source: REQUIREMENT, predicate: "realizes", target: CHEAPER })]);
    await rm(join(rootPath, "documentation-robotics", "changesets", id, BASE_INDEX_FILE));
    await land(await plan("reword", [await reword(SPARE, "Halve the return rate")]));

    const { model, manager } = await fresh();
    const described = await describeDrift(model, await ChangesetGraph.build(model, (await manager.load(id))!));
    expect(described.overlapping).toEqual({ elements: [], relationships: [] });
    expect(described.notChecked).toMatchObject({ elements: [], relationships: 1 });
    expect(described.notChecked?.sentence).toContain("1 staged relationship change(s) were not checked");
    expect(described.notChecked?.sentence).toContain('rebaseline: "preview"');
    expect(described.notChecked?.sentence).toContain("rebaseline: true records a base index");

    // With an index, everything is checked and nothing is said.
    await manager.rebaseline(id);
    const after = await fresh();
    const again = await describeDrift(after.model, await ChangesetGraph.build(after.model, (await after.manager.load(id))!));
    expect(again.notChecked).toBeUndefined();
  });
});
