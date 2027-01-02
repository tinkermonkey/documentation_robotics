/**
 * Changeset review: verdict storage (review.yaml), origin, drop cascades, decision currency, and
 * delete blockers over the projected graph.
 */

import { describe, it, expect } from "bun:test";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import { StagedChangesetStorage, type StagedWrite } from "../../../src/core/staged-changeset-storage.js";
import {
  CHANGESET_ORIGIN_ENV,
  cancelPairMembers,
  cascadeDrops,
  danglingRelationshipAdds,
  decisionIsCurrent,
  deleteBlockers,
  readOrigin,
  readReview,
  resolveOrigin,
  reviewCounts,
  reviewForAgent,
  reviewRevision,
} from "../../../src/core/changeset-review.js";
import { ChangesetGraph } from "../../../src/core/changeset-graph.js";
import { unseenLinks } from "../../../src/core/link-plan.js";

const TS = "2026-11-13T00:00:00.000Z";

function add(id: string, sequenceNumber: number, uuid = `uuid-${id}`): Change {
  return {
    type: "add",
    elementId: id,
    layerName: id.split(".")[0],
    after: { id: uuid, path: id, type: id.split(".")[1], name: id.split(".")[2] },
    timestamp: TS,
    sequenceNumber,
  } as Change;
}

function relAdd(source: string, predicate: string, target: string, sequenceNumber: number): Change {
  return {
    type: "relationship-add",
    elementId: `${source}::${predicate}::${target}`,
    layerName: source.split(".")[0],
    after: { source, predicate, target, layer: source.split(".")[0] },
    timestamp: TS,
    sequenceNumber,
  } as Change;
}

function changesetWith(changes: Change[]): Changeset {
  const changeset = Changeset.create("review", undefined, "review", "base");
  changeset.changes = changes;
  return changeset;
}

describe("cascadeDrops", () => {
  const changeset = changesetWith([
    add("application.component.a", 0),
    add("application.component.b", 1),
    relAdd("application.component.a", "serves", "application.component.b", 2),
    // names the dropped element by UUID
    relAdd("application.component.b", "uses", "uuid-application.component.a", 3),
    { type: "update", elementId: "application.component.a", layerName: "application", after: { name: "A2" }, timestamp: TS, sequenceNumber: 4 } as Change,
    relAdd("application.component.b", "uses", "application.component.c", 5),
  ]);

  it("drops the changes that depend on a dropped add, by dotted id or UUID", () => {
    expect(cascadeDrops(changeset, [0])).toEqual({ dropped: [0, 2, 3, 4], unknown: [] });
  });

  it("does not cascade from a dropped relationship or update", () => {
    expect(cascadeDrops(changeset, [5, 4])).toEqual({ dropped: [4, 5], unknown: [] });
  });

  it("reports sequence numbers that name no staged change", () => {
    expect(cascadeDrops(changeset, [1, 42])).toEqual({ dropped: [1, 2, 3, 5], unknown: [42] });
  });
});

describe("decisions", () => {
  it("reads only well-formed decisions and computes lastReviewedRevision", () => {
    const review = readReview({
      decisions: {
        "1": { verdict: "keep", atRevision: 4, decidedAt: TS },
        "2": { verdict: "ask", note: "why?", atRevision: 6, decidedAt: TS },
        "3": { verdict: "maybe", atRevision: 9, decidedAt: TS },
        x: { verdict: "drop", atRevision: 9, decidedAt: TS },
      },
    });
    expect(Object.keys(review.decisions)).toEqual(["1", "2"]);
    expect(review.lastReviewedRevision).toBe(6);
    expect(readReview(undefined)).toEqual({ decisions: {} });
  });

  it("counts a decision only while its change is staged and not rewritten since", () => {
    const changeset = changesetWith([add("motivation.goal.a", 0), add("motivation.goal.b", 1), add("motivation.goal.c", 2)]);
    changeset.unstaged = [
      { sequence: 1, removedAt: 5, rewritten: true, change: add("motivation.goal.b", 1) },
      { sequence: 3, removedAt: 4, change: add("motivation.goal.d", 3) },
    ];
    changeset.lastSequence = 5;
    const review = readReview({
      decisions: {
        "0": { verdict: "keep", atRevision: 3, decidedAt: TS },
        "1": { verdict: "ask", atRevision: 3, decidedAt: TS }, // rewritten at 5: stale
        "2": { verdict: "ask", atRevision: 6, decidedAt: TS },
        "3": { verdict: "drop", atRevision: 3, decidedAt: TS }, // withdrawn
      },
    });
    expect(reviewRevision(changeset)).toBe(6);
    expect(decisionIsCurrent(changeset, 1, review.decisions["1"])).toBe(false);
    expect(reviewCounts(changeset, review)).toEqual({ decided: 2, total: 3, asked: 1 });

    const forAgent = reviewForAgent(changeset, review)!;
    expect(forAgent.decisions.map((d) => [d.sequence, d.current, d.elementId])).toEqual([
      [0, true, "motivation.goal.a"],
      [1, false, "motivation.goal.b"],
      [2, true, "motivation.goal.c"],
      [3, false, "motivation.goal.d"],
    ]);
    expect(reviewForAgent(changeset, { decisions: {} })).toBeUndefined();
  });
});

describe("reviewCounts (the viewer's panel definition)", () => {
  const del = (id: string, sequenceNumber: number): Change =>
    ({ type: "delete", elementId: id, layerName: id.split(".")[0], before: { path: id }, timestamp: TS, sequenceNumber }) as Change;
  const relDel = (key: string, sequenceNumber: number): Change =>
    ({ type: "relationship-delete", elementId: key, layerName: "application", timestamp: TS, sequenceNumber }) as Change;
  const keep = (atRevision = 9) => ({ verdict: "keep" as const, atRevision, decidedAt: TS });

  it("leaves cancel pairs (add then delete, relationship-add then relationship-delete) out of total", () => {
    const changeset = changesetWith([
      add("application.component.a", 0),
      add("application.component.b", 1),
      relAdd("application.component.b", "uses", "application.component.c", 2),
      del("application.component.a", 3),
      relDel("application.component.b::uses::application.component.c", 4),
    ]);
    changeset.lastSequence = 8;
    expect([...cancelPairMembers(changeset)].sort()).toEqual([0, 2, 3, 4]);
    expect(reviewCounts(changeset, readReview({ decisions: { "1": keep() } }))).toEqual({ decided: 1, total: 1, asked: 0 });
  });

  it("does not pair a delete that has blockers, nor a delete before the add", () => {
    const changeset = changesetWith([
      del("application.component.x", 0),
      add("application.component.x", 1),
      add("application.component.a", 2),
      del("application.component.a", 3),
    ]);
    changeset.lastSequence = 8;
    expect(cancelPairMembers(changeset, new Set([3])).size).toBe(0);
    expect(reviewCounts(changeset, { decisions: {} }, new Set([3]))).toEqual({ decided: 0, total: 4, asked: 0 });
  });

  it("counts the changes a dropped add cascades to as decided", () => {
    const changeset = changesetWith([
      add("application.component.a", 0),
      add("application.component.b", 1),
      relAdd("application.component.a", "serves", "application.component.b", 2),
    ]);
    changeset.lastSequence = 8;
    const review = readReview({
      decisions: { "0": { verdict: "drop", atRevision: 9, decidedAt: TS }, "1": { verdict: "ask", atRevision: 9, decidedAt: TS } },
    });
    expect(reviewCounts(changeset, review)).toEqual({ decided: 3, total: 3, asked: 1 });
  });
});

describe("origin", () => {
  it("is chat in DrBot's environment, else the caller's kind", () => {
    expect(resolveOrigin("plan", {})).toEqual({ kind: "plan" });
    expect(resolveOrigin("cli", { [CHANGESET_ORIGIN_ENV]: "chat" })).toEqual({ kind: "chat" });
  });

  it("ignores a malformed origin", () => {
    expect(readOrigin({ kind: "robot" })).toBeUndefined();
    expect(readOrigin("plan")).toBeUndefined();
    expect(readOrigin({ kind: "extract", detail: "x" })).toEqual({ kind: "extract", detail: "x" });
  });
});

/** A storage over its own temp directory (tests in this file may run concurrently). */
async function withStorage(fn: (storage: StagedChangesetStorage) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "dr-review-"));
  try {
    await fn(new StagedChangesetStorage(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("StagedChangesetStorage review and origin", () => {
  it("stores the origin in metadata.yaml and loads it back", () =>
    withStorage(async (storage) => {
      await storage.create("cs-1", "one", undefined, "base", { kind: "plan" });
      const metadata = yaml.parse(await readFile(join(storage.getChangesetPath("cs-1"), "metadata.yaml"), "utf-8"));
      expect(metadata.origin).toEqual({ kind: "plan" });
      const loaded = (await storage.load("cs-1"))!;
      expect(loaded.origin).toEqual({ kind: "plan" });
      // A save keeps it
      await storage.save(loaded);
      expect((await storage.load("cs-1"))!.origin).toEqual({ kind: "plan" });
    }));

  it("loads a changeset without origin or review.yaml", () =>
    withStorage(async (storage) => {
      await storage.create("cs-2", "two", undefined, "base");
      const loaded = (await storage.load("cs-2"))!;
      expect(loaded.origin).toBeUndefined();
      expect(loaded.review).toEqual({ decisions: {} });
    }));

  it("writes decisions to review.yaml under the lock and removes it when the last is cleared", () =>
    withStorage(async (storage) => {
      await storage.create("cs-3", "three", undefined, "base");
      await storage.addChanges("cs-3", [{ type: "add", elementId: "motivation.goal.a", layerName: "motivation", after: { id: "a" } }]);
      const reviewPath = join(storage.getChangesetPath("cs-3"), "review.yaml");

      const review = await storage.updateReview("cs-3", (_changeset, decisions) => ({
        ...decisions,
        "0": { verdict: "drop", note: "not now", atRevision: 1, decidedAt: TS },
    }));
    expect(review).toEqual({
      decisions: { "0": { verdict: "drop", note: "not now", atRevision: 1, decidedAt: TS } },
      lastReviewedRevision: 1,
    });
    expect((await storage.load("cs-3"))!.review.decisions["0"].verdict).toBe("drop");
    // A save of the changeset never touches review.yaml
    await storage.save((await storage.load("cs-3"))!);
    expect(existsSync(reviewPath)).toBe(true);

    await storage.updateReview("cs-3", () => ({}));
    expect(existsSync(reviewPath)).toBe(false);
    }));

  it("a rewrite after a decision marks it revised: recording the decision takes the revision (repro)", () =>
    withStorage(async (storage) => {
      await storage.create("cs-7", "seven", undefined, "base");
      for (const id of ["a", "b"]) {
        await storage.addChanges("cs-7", [{ type: "add", elementId: `motivation.goal.${id}`, layerName: "motivation", after: { id } }]);
      }
      await storage.addChanges("cs-7", [{
        type: "relationship-add",
        elementId: "motivation.goal.a::influences::motivation.goal.b",
        layerName: "motivation",
        after: { source: "motivation.goal.a", predicate: "influences", target: "motivation.goal.b" },
      }]);
      const before = (await storage.load("cs-7"))!;
      expect(reviewRevision(before)).toBe(3);

      const atRevision = reviewRevision(before);
      await storage.updateReview("cs-7", (_changeset, decisions) => ({
        ...decisions,
        ...Object.fromEntries([0, 1, 2].map((n) => [String(n), { verdict: "keep" as const, atRevision, decidedAt: TS }])),
      }));
      const reviewed = (await storage.load("cs-7"))!;
      expect(reviewed.review.lastReviewedRevision).toBe(3);
      expect(reviewRevision(reviewed)).toBe(4);
      expect(reviewCounts(reviewed, reviewed.review)).toEqual({ decided: 3, total: 3, asked: 0 });

      // An update folded into add A rewrites it in place.
      await storage.addChanges("cs-7", [], [
        { elementId: "motivation.goal.a", change: { type: "add", elementId: "motivation.goal.a", layerName: "motivation", after: { id: "a", description: "changed" } } },
      ]);
      const rewritten = (await storage.load("cs-7"))!;
      expect(rewritten.unstaged).toEqual([
        expect.objectContaining({ sequence: 0, removedAt: 4, rewritten: true }),
      ]);
      expect(4 > rewritten.review.decisions["0"].atRevision).toBe(true);
      expect(decisionIsCurrent(rewritten, 0, rewritten.review.decisions["0"])).toBe(false);
      expect(reviewCounts(rewritten, rewritten.review)).toEqual({ decided: 2, total: 3, asked: 0 });
    }));

  it.each([
    ["the element", { type: "update", elementId: "motivation.goal.a", before: { id: "a" }, after: { id: "a", description: "since" } }],
    ["a link of it", { type: "relationship-add", elementId: "motivation.goal.a::supports::motivation.goal.b", after: { source: "motivation.goal.a", predicate: "supports", target: "motivation.goal.b" } }],
  ] as const)("undoes nothing of a write where %s has been staged since", (_what, since) =>
    withStorage(async (storage) => {
      await storage.create("cs-9", "nine", undefined, "base");
      await storage.addChanges("cs-9", [{ type: "delete", elementId: "motivation.goal.a", layerName: "motivation", before: { id: "a" } }]);
      const write: Partial<StagedWrite> = {};
      await storage.addChanges("cs-9", [], [], ["motivation.goal.a"], undefined, write);
      await storage.addChanges("cs-9", [{ ...since, layerName: "motivation" }]);

      await expect(storage.undoWrite("cs-9", write as StagedWrite)).rejects.toThrow(`${since.elementId} has changed in the plan since`);
      const loaded = (await storage.load("cs-9"))!;
      expect(loaded.changes.map(({ type }) => type)).toEqual([since.type]);
      expect(loaded.unstaged.map(({ change }) => change.type)).toEqual(["delete"]);
    }));

  it("undoes nothing of a write where a change of the element it left has been unstaged since", () =>
    withStorage(async (storage) => {
      await storage.create("cs-10", "ten", undefined, "base");
      const moved = { type: "update", elementId: "motivation.goal.a", layerName: "motivation", before: { id: "a" }, after: { id: "b" }, madeOn: { id: "b", path: "motivation.goal.b" } } as const;
      await storage.addChanges("cs-10", [moved]);
      await storage.addChanges("cs-10", [{ type: "delete", elementId: "motivation.goal.a", layerName: "motivation", before: { id: "b" } }]);
      const write: Partial<StagedWrite> = {};
      await storage.addChanges("cs-10", [], [], [{ elementId: "motivation.goal.a", type: "delete" }], undefined, write);
      await storage.addChanges("cs-10", [], [], [{ elementId: "motivation.goal.a", type: "update" }]);

      await expect(storage.undoWrite("cs-10", write as StagedWrite)).rejects.toThrow("motivation.goal.a has changed in the plan since");
    }));

  it("undoes an edit where a link of the element was made since", () =>
    withStorage(async (storage) => {
      await storage.create("cs-11", "eleven", undefined, "base");
      await storage.addChanges("cs-11", [{ type: "update", elementId: "motivation.goal.a", layerName: "motivation", before: { id: "a" }, after: { id: "a", description: "edited" } }]);
      const write: Partial<StagedWrite> = {};
      await storage.addChanges("cs-11", [], [], ["motivation.goal.a"], undefined, write);
      await storage.addChanges("cs-11", [{ type: "relationship-add", elementId: "motivation.goal.a::supports::motivation.goal.b", layerName: "motivation", after: { source: "motivation.goal.a", predicate: "supports", target: "motivation.goal.b" } }]);

      expect(await storage.undoWrite("cs-11", write as StagedWrite)).toEqual([0]);
      expect((await storage.load("cs-11"))!.changes.map(({ type }) => type)).toEqual(["update", "relationship-add"]);
    }));

  it("undoes a write, keeping what was staged meanwhile", () =>
    withStorage(async (storage) => {
      await storage.create("cs-8", "eight", undefined, "base");
      for (const id of ["a", "b", "c"]) {
        await storage.addChanges("cs-8", [{ type: "add", elementId: `motivation.goal.${id}`, layerName: "motivation", after: { id } }]);
      }
      const write: Partial<StagedWrite> = {};
      await storage.addChanges("cs-8", [], [], ["motivation.goal.a", "motivation.goal.c"], undefined, write);
      // Staged by another process while the commit ran
      await storage.addChanges("cs-8", [{ type: "add", elementId: "motivation.goal.d", layerName: "motivation", after: { id: "d" } }]);

      expect(await storage.undoWrite("cs-8", write as StagedWrite)).toEqual([0, 2]);

      const loaded = (await storage.load("cs-8"))!;
      expect(loaded.changes.map((c) => [(c as any).sequenceNumber, c.elementId])).toEqual([
        [0, "motivation.goal.a"],
        [1, "motivation.goal.b"],
        [2, "motivation.goal.c"],
        [4, "motivation.goal.d"],
      ]);
      expect(loaded.unstaged).toEqual([]);
      expect(reviewRevision(loaded)).toBe(5);
    }));

  it("writes nothing when the update refuses", () =>
    withStorage(async (storage) => {
      await storage.create("cs-4", "four", undefined, "base");
      await expect(
        storage.updateReview("cs-4", () => {
          throw new Error("refused");
        })
      ).rejects.toThrow("refused");
      expect(existsSync(join(storage.getChangesetPath("cs-4"), "review.yaml"))).toBe(false);
    }));

  it("an unreadable review.yaml reads as no decisions", () =>
    withStorage(async (storage) => {
      await storage.create("cs-5", "five", undefined, "base");
      await writeFile(join(storage.getChangesetPath("cs-5"), "review.yaml"), "decisions: [unclosed", "utf-8");
      const warn = console.warn;
      console.warn = () => {};
      try {
        expect((await storage.load("cs-5"))!.review).toEqual({ decisions: {} });
      } finally {
        console.warn = warn;
      }
    }));

  it("removes changes by sequence number as one revision, keeping other changes to the same element", () =>
    withStorage(async (storage) => {
      await storage.create("cs-6", "six", undefined, "base");
      await storage.addChanges("cs-6", [{ type: "add", elementId: "motivation.goal.a", layerName: "motivation", after: { id: "a" } }]);
      await storage.addChanges("cs-6", [{ type: "update", elementId: "motivation.goal.a", layerName: "motivation", after: { id: "a", name: "A" } }]);
      await storage.addChanges("cs-6", [{ type: "add", elementId: "motivation.goal.b", layerName: "motivation", after: { id: "b" } }]);

      await storage.addChanges("cs-6", [], [], [
        { type: "update", elementId: "motivation.goal.a", sequenceNumber: 1 },
        { type: "add", elementId: "motivation.goal.b", sequenceNumber: 2 },
      ]);

      const loaded = (await storage.load("cs-6"))!;
      expect(loaded.changes.map((c) => [c.type, c.elementId])).toEqual([["add", "motivation.goal.a"]]);
      expect(loaded.unstaged.map((t) => [t.sequence, t.removedAt, t.rewritten])).toEqual([
        [1, 3, undefined],
        [2, 3, undefined],
      ]);
      expect(reviewRevision(loaded)).toBe(4);
    }));
});

describe("deleteBlockers", () => {
  /** A minimal model double: what ChangesetGraph.build reads. */
  function modelWith(elements: Array<{ path: string; id: string }>, relationships: Array<{ source: string; predicate: string; target: string }>) {
    const byLayer = new Map<string, Array<{ path: string; id: string }>>();
    for (const e of elements) {
      const layer = e.path.split(".")[0];
      byLayer.set(layer, [...(byLayer.get(layer) ?? []), e]);
    }
    return {
      getLayerNames: () => [...byLayer.keys()],
      getBaseLayer: async (name: string) => ({
        listElements: () =>
          (byLayer.get(name) ?? []).map((e) => ({
            ...e,
            toJSON: () => ({ id: e.id, path: e.path, type: e.path.split(".")[1], name: e.path.split(".")[2] }),
          })),
      }),
      getBaseRelationships: () => relationships.map((r) => ({ ...r, layer: r.source.split(".")[0] })),
    } as any;
  }

  it("lists the live relationships that still name a deleted element, by either id", async () => {
    const model = modelWith(
      [
        { path: "application.component.a", id: "uuid-a" },
        { path: "application.component.b", id: "uuid-b" },
        { path: "business.service.s", id: "uuid-s" },
      ],
      [
        { source: "uuid-a", predicate: "serves", target: "business.service.s" },
        { source: "application.component.b", predicate: "uses", target: "application.component.a" },
        { source: "application.component.b", predicate: "serves", target: "business.service.s" },
      ]
    );
    const changeset = changesetWith([
      {
        type: "delete",
        elementId: "application.component.a",
        layerName: "application",
        before: { id: "uuid-a", path: "application.component.a" },
        timestamp: TS,
        sequenceNumber: 0,
      } as Change,
      // the changeset deletes one of the two relationships itself
      {
        type: "relationship-delete",
        elementId: "application.component.b::uses::application.component.a",
        layerName: "application",
        before: { source: "application.component.b", predicate: "uses", target: "application.component.a" },
        timestamp: TS,
        sequenceNumber: 1,
      } as Change,
      {
        type: "delete",
        elementId: "application.component.b",
        layerName: "application",
        before: { id: "uuid-b" },
        timestamp: TS,
        sequenceNumber: 2,
      } as Change,
    ]);

    const blockers = deleteBlockers(await unseenLinks(model, changeset));

    expect(blockers.get(0)).toEqual([
      {
        relationshipId: "application.component.a::serves::business.service.s",
        direction: "out",
        otherElementId: "business.service.s",
        predicate: "serves",
      },
    ]);
    expect(blockers.get(2)).toEqual([
      {
        relationshipId: "application.component.b::serves::business.service.s",
        direction: "out",
        otherElementId: "business.service.s",
        predicate: "serves",
      },
    ]);
  });

  it("skips links between two deleted elements and links the changeset adds (those are dangling adds)", async () => {
    const model = modelWith(
      [
        { path: "application.component.a", id: "uuid-a" },
        { path: "application.component.b", id: "uuid-b" },
        { path: "application.component.c", id: "uuid-c" },
      ],
      [{ source: "application.component.a", predicate: "uses", target: "application.component.b" }]
    );
    const changeset = changesetWith([
      { type: "delete", elementId: "application.component.a", layerName: "application", before: { id: "uuid-a" }, timestamp: TS, sequenceNumber: 0 } as Change,
      { type: "delete", elementId: "application.component.b", layerName: "application", before: { id: "uuid-b" }, timestamp: TS, sequenceNumber: 1 } as Change,
      relAdd("application.component.c", "uses", "application.component.a", 2),
    ]);
    const graph = await ChangesetGraph.build(model, changeset);

    expect(deleteBlockers(await unseenLinks(model, changeset)).size).toBe(0);
    expect(danglingRelationshipAdds(graph, changeset)).toEqual([
      { sequence: 2, relationshipId: "application.component.c::uses::application.component.a", deletedElementId: "application.component.a" },
    ]);
  });
});
