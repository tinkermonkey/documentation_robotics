/** `renamedFrom` on a staged change (#2775): kept wherever a change is copied, and harmless where it is absent. */
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Changeset, compactChange, type StagedChange } from "../../../src/core/changeset.js";
import { changesetRevisionToken } from "../../../src/core/changeset-graph.js";
import { changeContent } from "../../../src/core/landed-part-records.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";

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
  const root = await mkdtemp(join(tmpdir(), "dr-renamed-from-"));
  try {
    const storage = new StagedChangesetStorage(root);
    const created = await storage.create("plan", "plan", "The plan", "sha256:none");
    await run(storage, created.id!);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const { sequenceNumber: _sequence, ...edit } = update();
const staged = { ...edit, renamedFrom: other };

describe("renamedFrom on a staged change", () => {
  it("is kept through a save, a load and a fold", async () => {
    await withStorage(async (storage, id) => {
      await storage.addChange(id, staged);
      await storage.addChange(id, { ...edit, before: staged.after, after: element({ name: "Again" }) });
      const { changes } = (await storage.load(id))!;
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ renamedFrom: other, before: { name: "Thing" }, after: { name: "Again" } });
    });
  });

  it("is kept in the tombstone of an unstaged change", () => {
    expect(compactChange(update({ renamedFrom: other })).renamedFrom).toBe(other);
    expect("renamedFrom" in compactChange(update())).toBe(false);
  });

  it("tells two changes apart in the revision token and a landed part's hash, and leaves those without it as they were", () => {
    const plan = (change: StagedChange) => new Changeset({ id: "plan", name: "plan", created: "", modified: "", changes: [change], status: "staged" } as any);
    expect(changesetRevisionToken(plan(update({ renamedFrom: other })))).not.toBe(changesetRevisionToken(plan(update())));
    expect(changeContent(update({ renamedFrom: other }))).not.toBe(changeContent(update()));
    expect(changeContent(update())).not.toContain("renamedFrom");
  });
});
