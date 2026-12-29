import { describe, expect, it } from "bun:test";
import { acceptedDeletes, acceptedLinks, fileMatches, linkKey } from "../../../src/analyzers/suggestions.js";
import type { CandidateDelete, PlannedRelationship } from "../../../src/analyzers/extraction-plan.js";

const link = (source: string, predicate: string, target: string, kind: string, extra: Partial<NonNullable<PlannedRelationship["evidence"]>> = {}, file = "src/a.ts"): PlannedRelationship => ({
  source,
  predicate,
  target,
  sourceLayer: "application",
  targetLayer: "application",
  edge: kind.replace("edge:", ""),
  evidence: { kind, edges: 1, sites: [{ from: "A", fromFile: file, to: "B", toFile: "src/b.ts" }], sourceFiles: [file], ...extra },
});

const SUGGESTED = [
  link("application.applicationfunction.a", "depends-on", "application.applicationfunction.b", "edge:CALLS", { confidence: 0.95 }),
  link("application.applicationfunction.c", "depends-on", "application.applicationfunction.b", "edge:CALLS", { confidence: 0.4 }, "src/c/c.ts"),
  link("testing.testcasesketch.t", "tests", "application.applicationfunction.b", "edge:TEST_FILE_NAME", {}, "tests/b.test.ts"),
];

describe("accepting suggested links (#1492)", () => {
  it("accepts by every condition an item gives, and nothing for an item with none", () => {
    expect(acceptedLinks([{ edge: "CALLS", minConfidence: 0.9 }], SUGGESTED).accepted.map(linkKey)).toEqual([linkKey(SUGGESTED[0])]);
    expect(acceptedLinks([{ predicate: "tests" }], SUGGESTED).accepted).toHaveLength(1);
    expect(acceptedLinks([{ files: "src/c/**" }], SUGGESTED).accepted.map(linkKey)).toEqual([linkKey(SUGGESTED[1])]);
    expect(acceptedLinks([{ files: "tests" }], SUGGESTED).accepted).toHaveLength(1);
    expect(acceptedLinks([{ keys: [linkKey(SUGGESTED[2])] }], SUGGESTED).accepted).toHaveLength(1);
    expect(acceptedLinks([{ all: true }], SUGGESTED).accepted).toHaveLength(3);
    const none = acceptedLinks([{}, { predicate: "serves" }], SUGGESTED);
    expect(none.accepted).toEqual([]);
    expect(none.empty).toEqual([0]);
    expect(none.unmatched).toEqual([1]);
  });

  it("#2768: `all` beside other conditions accepts only what they select", () => {
    expect(acceptedLinks([{ all: true, minConfidence: 0.9 }], SUGGESTED).accepted.map(linkKey)).toEqual([linkKey(SUGGESTED[0])]);
    expect(acceptedLinks([{ all: true, files: "tests" }], SUGGESTED).accepted.map(linkKey)).toEqual([linkKey(SUGGESTED[2])]);
    expect(acceptedLinks([{ all: true, predicate: "serves" }], SUGGESTED)).toMatchObject({ accepted: [], unmatched: [0] });
  });

  it("a suggestion with no recorded confidence is not matched by minConfidence", () => {
    expect(acceptedLinks([{ minConfidence: 0.1 }], SUGGESTED).accepted).toHaveLength(2);
  });

  it("matches files as a path, a folder or a glob", () => {
    expect(fileMatches("src/a/b.ts", ["src/a"])).toBe(true);
    expect(fileMatches("src/a/b.ts", ["src/**/*.ts"])).toBe(true);
    expect(fileMatches("src/ab/b.ts", ["src/a"])).toBe(false);
  });
});

describe("accepting suggested deletes (#1492)", () => {
  const d = (id: string, evidence: CandidateDelete["evidence"], file: string): CandidateDelete => ({ id, layer: "application", type: "applicationcomponent", file, evidence, detail: "" });
  const DELETES = [d("application.applicationcomponent.x", "file-deleted", "src/x.ts"), d("application.applicationcomponent.y", "reference-never-matched", "src/y.ts")];

  it("accepts by evidence, files or ids, and an item with none accepts nothing", () => {
    expect(acceptedDeletes([{ evidence: "file-deleted" }], DELETES).accepted.map((x) => x.id)).toEqual(["application.applicationcomponent.x"]);
    expect(acceptedDeletes([{ files: "src/y.ts" }], DELETES).accepted.map((x) => x.id)).toEqual(["application.applicationcomponent.y"]);
    expect(acceptedDeletes([{ ids: ["application.applicationcomponent.y"] }], DELETES).accepted).toHaveLength(1);
    expect(acceptedDeletes([{ all: true }], DELETES).accepted).toHaveLength(2);
    expect(acceptedDeletes([{}], DELETES)).toMatchObject({ accepted: [], empty: [0] });
  });

  it("#2768: `all` beside other conditions accepts only the deletes they select", () => {
    expect(acceptedDeletes([{ all: true, evidence: "file-deleted" }], DELETES).accepted.map((x) => x.id)).toEqual(["application.applicationcomponent.x"]);
    expect(acceptedDeletes([{ all: true, ids: ["application.applicationcomponent.y"] }], DELETES).accepted.map((x) => x.id)).toEqual(["application.applicationcomponent.y"]);
    expect(acceptedDeletes([{ all: true, files: "src/none.ts" }], DELETES).accepted).toEqual([]);
  });

  it("#2768: a delete taken by id alone still has to meet the item's other conditions", () => {
    const planned = { ...d("application.applicationservice.c4", "symbol-missing", "src/c4.ts"), plannedUpdate: true as const };
    expect(acceptedDeletes([{ ids: [planned.id], files: "src/x.ts" }], [planned]).accepted).toEqual([]);
    expect(acceptedDeletes([{ ids: [planned.id], files: "src/c4.ts" }], [planned]).accepted).toHaveLength(1);
  });

  it("leaves a delete of an element the plan updates out of every item but its own id (#1712)", () => {
    const renamed = { ...d("application.applicationservice.c4", "symbol-missing", "src/c4.ts"), plannedUpdate: true as const };
    const all = [...DELETES, renamed];
    expect(acceptedDeletes([{ all: true }], all).accepted.map((x) => x.id)).not.toContain(renamed.id);
    expect(acceptedDeletes([{ files: "src/c4.ts" }], all).accepted).toEqual([]);
    expect(acceptedDeletes([{ ids: [renamed.id] }], all).accepted.map((x) => x.id)).toEqual([renamed.id]);
  });

  it("holds back the likely renames and moves an item's conditions name, so the answer can say why they were left out (#2588)", () => {
    const renamed = { ...d("testing.testcasesketch.old-title", "symbol-missing", "tests/a.test.ts"), renamedTo: [{ file: "tests/a.test.ts", symbol: "new title", why: "near" as const }] };
    const moved = { ...d("application.applicationfunction.moved", "symbol-missing", "src/m.ts"), movedTo: [{ cardId: "card-m", file: "src/n.ts" }] };
    const planned = { ...d("application.applicationservice.c4", "symbol-missing", "src/c4.ts"), plannedUpdate: true as const };
    const all = [...DELETES, renamed, moved, planned];
    const everything = acceptedDeletes([{ all: true }], all);
    expect(everything.accepted.map((x) => x.id)).toEqual(DELETES.map((x) => x.id));
    expect(everything.heldBack.map((x) => x.id)).toEqual([renamed.id, moved.id, planned.id]);
    expect(everything.unmatched).toEqual([]);
    // Only the ones an item's conditions hold for are held back.
    expect(acceptedDeletes([{ files: "tests/**" }], all).heldBack.map((x) => x.id)).toEqual([renamed.id]);
    expect(acceptedDeletes([{ evidence: "file-deleted" }], all).heldBack).toEqual([]);
    // An id takes it: then it is accepted, not held back, even when another item's conditions also name it.
    const byId = acceptedDeletes([{ all: true }, { ids: [moved.id] }], all);
    expect(byId.accepted.map((x) => x.id)).toContain(moved.id);
    expect(byId.heldBack.map((x) => x.id)).toEqual([renamed.id, planned.id]);
    // All of them likely renames: all matches none, and holds every one back.
    const onlyRenames = acceptedDeletes([{ all: true }], [renamed, moved]);
    expect(onlyRenames).toMatchObject({ accepted: [], matched: [0], unmatched: [0] });
    expect(onlyRenames.heldBack).toHaveLength(2);
  });
});
