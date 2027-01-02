/** `madeOn` on a staged change (#2775): kept wherever a change is copied, and harmless where it is absent. */
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Changeset, compactChange, type StagedChange } from "../../../src/core/changeset.js";
import { changesetRevisionToken } from "../../../src/core/changeset-graph.js";
import { asItLands, mergeStagedChange, plannedMoves, takerOf } from "../../../src/core/landing-merge.js";
import { changeContent } from "../../../src/core/landed-part-records.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { standInId } from "../../../src/utils/id-generator.js";

const ID = "product.feature.thing";
const element = (over: Record<string, unknown> = {}) => ({ id: "uuid-thing", path: ID, type: "feature", name: "Thing", attributes: {}, ...over });
const other = element({ id: "uuid-other", path: "product.feature.other", name: "Other" });
const update = (over: Partial<StagedChange> = {}): StagedChange => ({
  type: "update",
  elementId: ID,
  layerName: "product",
  before: element(),
  after: element({ name: "Other" }),
  timestamp: "2026-01-01T00:00:00.000Z",
  sequenceNumber: 0,
  ...over,
});

async function withStorage(run: (storage: StagedChangesetStorage, id: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "dr-made-on-"));
  try {
    const storage = new StagedChangesetStorage(root);
    const created = await storage.create("plan", "plan", "The plan", "sha256:none");
    await run(storage, created.id!);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const { sequenceNumber: _sequence, ...edit } = update();
const staged = { ...edit, madeOn: other };

describe("madeOn on a staged change", () => {
  it("is kept through a save, a load and a fold", async () => {
    await withStorage(async (storage, id) => {
      await storage.addChanges(id, [staged]);
      await storage.addChanges(id, [{ ...edit, before: staged.after, after: element({ name: "Again" }) }]);
      const { changes } = (await storage.load(id))!;
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ madeOn: other, before: { name: "Thing" }, after: { name: "Again" } });
    });
  });

  it("is kept in the tombstone of an unstaged change", () => {
    expect(compactChange(update({ madeOn: other })).madeOn).toBe(other);
    expect("madeOn" in compactChange(update())).toBe(false);
  });

  it("tells two changes apart in the revision token and a landed part's hash, and leaves those without it as they were", () => {
    const plan = (change: StagedChange) => new Changeset({ id: "plan", name: "plan", created: "", modified: "", changes: [change], status: "staged" } as any);
    expect(changesetRevisionToken(plan(update({ madeOn: other })))).not.toBe(changesetRevisionToken(plan(update())));
    expect(changeContent(update({ madeOn: other }))).not.toBe(changeContent(update()));
    expect(changeContent(update())).not.toContain("madeOn");
  });

  // A later version may write it on every change; here it says something only where the element is another.
  it("is no replacement where it is the element the change edits or deletes, by its own stored id or a stand-in", () => {
    const own = update({ madeOn: element(), after: element({ description: "the plan's" }) });
    const standIn = update({ madeOn: element({ id: standInId("uuid-thing", ID) }) });
    for (const change of [own, standIn, update({ type: "delete", after: undefined, madeOn: element() }), update()]) expect(takerOf(change)).toBeUndefined();
    expect(takerOf(update({ madeOn: other }))).toBe(other);
    // A swap an older version landed leaves one element with an id that stands in for the other's. Their names differ.
    const swapped = { ...other, id: standInId("uuid-thing", String(other.path)) };
    expect(takerOf(update({ madeOn: swapped }))).toBe(swapped);
    expect(plannedMoves([own])).toEqual([]);

    const base = element({ attributes: { status: "live" } });
    expect(asItLands(own, base)).toBe(own);
    expect(mergeStagedChange(own, base).record).toEqual(mergeStagedChange(update({ after: own.after }), base).record);
    // Nor where `before` is no element: nothing says which one the update found.
    expect(takerOf(update({ before: { file: "src/a.ts" }, madeOn: other }))).toBeUndefined();
  });

  it("is kept on an ordinary update that another folds into, on a delete and on a link", async () => {
    await withStorage(async (storage, id) => {
      const ends = { source: element(), target: other };
      const link = { type: "relationship-add" as const, elementId: `${ID}::serves::${other.path}`, layerName: "product", after: { source: ID, predicate: "serves", target: other.path }, timestamp: edit.timestamp, madeOn: ends };
      await storage.addChanges(id, [{ ...edit, madeOn: element() }]);
      await storage.addChanges(id, [{ ...edit, before: edit.after, after: element({ name: "Again" }) }]);
      await storage.addChanges(id, [{ ...edit, type: "delete", elementId: other.path, before: other, after: undefined, madeOn: other }]);
      await storage.addChanges(id, [link]);
      const { changes } = (await storage.load(id))!;
      expect(changes.map((c) => c.madeOn)).toEqual([element(), other, ends]);
    });
  });
});
