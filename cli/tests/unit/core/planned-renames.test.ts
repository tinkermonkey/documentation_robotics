/**
 * A rename in a plan is one change (#2742): the delete, the add and the links it moves are read together,
 * never as an element and its links the build failed to delete.
 */

import { describe, expect, it } from "bun:test";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import { compactVerifyReport, readCodeLeftByRenames, narrowVerifyReport, planFromChangeset, verifyChangeset, verifySections, type BuiltRelationship, type BuiltSide } from "../../../src/core/changeset-verify.js";
import { plannedRenames } from "../../../src/core/planned-renames.js";

const CREATED = "2026-10-01T00:00:00.000Z";
const FN = "application.applicationfunction.";

interface Shape {
  created?: string;
  file?: string;
  symbol?: string;
  description?: string;
}
const record = (id: string, { created = CREATED, file, symbol, description }: Shape) => {
  const [layer, type, ...rest] = id.split(".");
  return {
    id,
    path: id,
    layer_id: layer,
    type,
    name: rest.join("."),
    attributes: {},
    ...(description ? { description } : {}),
    ...(file ? { source_reference: { provenance: "extracted", locations: [{ file, symbol }] } } : {}),
    metadata: { created_at: created, updated_at: created, version: 1 },
  };
};
const add = (id: string, shape: Shape = {}): Change => ({ type: "add", elementId: id, layerName: id.split(".")[0], after: record(id, shape) });
const del = (id: string, shape: Shape = {}): Change => ({ type: "delete", elementId: id, layerName: id.split(".")[0], before: record(id, shape) });
const link = (type: "relationship-add" | "relationship-delete", source: string, predicate: string, target: string): Change => {
  const rel = { source, predicate, target, layer: source.split(".")[0] };
  return { type, elementId: `${source}::${predicate}::${target}`, layerName: rel.layer, ...(type === "relationship-add" ? { after: rel } : { before: rel }) };
};
const moveLink = (before: [string, string, string], after: [string, string, string]) => [link("relationship-delete", ...before), link("relationship-add", ...after)];

/** The plan, drawn over a base that had what it deletes. */
const planOf = (changes: Change[]) => ({
  ...planFromChangeset(
    new Changeset({
      id: "plan-id",
      name: "plan",
      created: CREATED,
      modified: CREATED,
      status: "staged",
      baseSnapshot: "x",
      changes: changes.map((c, i) => ({ ...c, sequenceNumber: i })),
    })
  ),
  baseElementIds: changes.filter((c) => c.type === "delete").map((c) => c.elementId),
});

/** An as-built changeset over a base with these elements: it changed `changed` of them, and staged `links`. */
const builtOf = (elements: Array<[string, Shape]>, relationships: BuiltRelationship[], changed: string[] = []): BuiltSide => {
  const all = elements.map(([id, shape]) => {
    const { layer_id, type, name, attributes, source_reference } = record(id, shape) as ReturnType<typeof record> & { source_reference?: never };
    return { id, layer: layer_id, type, name, attributes, ...(source_reference ? { sourceReference: source_reference } : {}), ...(changed.includes(id) ? { change: "added" as const } : {}) };
  });
  return {
    label: "as-built",
    kind: "changeset",
    elements: all,
    relationships,
    changedElements: all.filter((e) => e.change),
    changedRelationships: relationships.filter((r) => r.change),
    notes: [],
  };
};

const OLD = `${FN}read-viewer-record`;
const NEW = `${FN}read-viewer-state`;
const CODE = { file: "src/viewer.ts", symbol: "readViewerState" };
const USER = `${FN}open-viewer`;
const STORE = `${FN}read-file`;

describe("a planned rename", () => {
  const changes = [
    del(OLD, CODE),
    add(NEW, CODE),
    ...moveLink([USER, "depends-on", OLD], [USER, "depends-on", NEW]),
    ...moveLink([OLD, "depends-on", STORE], [NEW, "depends-on", STORE]),
  ];
  const built = builtOf(
    [[OLD, CODE], [USER, { file: "src/open.ts", symbol: "openViewer" }], [STORE, { file: "src/file.ts", symbol: "readFile" }]],
    [
      { source: USER, predicate: "depends-on", target: OLD },
      { source: OLD, predicate: "depends-on", target: STORE },
    ]
  );

  it("is one entry with its links, and none of it is missing or not done", () => {
    const report = verifyChangeset(planOf(changes), built);
    expect(report.renames).toEqual([
      {
        from: OLD,
        to: NEW,
        links: [
          { source: USER, predicate: "depends-on", target: NEW },
          { source: NEW, predicate: "depends-on", target: STORE },
        ],
        reason: expect.stringContaining("it names the same code"),
      },
    ]);
    expect(report.elements.deletionsNotDone).toEqual([]);
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.unverifiable).toMatchObject([{ planned: NEW, reason: expect.stringContaining(`the plan renames ${OLD}`) }]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.deletionsToCheck).toBeUndefined();
    expect(report.summary.elements).toMatchObject({ planned: 2, renamed: 1, unverifiable: 1 });
    expect(report.summary.relationships).toMatchObject({ planned: 4, renamed: 4 });
  });

  it("is a line in the compact report, a section of its own, and kept by a filter on either id", () => {
    const report = verifyChangeset(planOf(changes), built);
    const compact = compactVerifyReport(report) as { renames?: string[] };
    expect(compact.renames).toEqual([`${OLD} → ${NEW} (2 links moved)`]);
    expect(verifySections(report, ["renames"]).renames?.renames).toEqual(report.renames!);
    for (const id of [OLD, NEW]) {
      const slice = narrowVerifyReport(report, { ids: [id] });
      expect(slice.renames).toHaveLength(1);
      expect(slice.summary.elements).toMatchObject({ planned: 2, renamed: 1 });
      expect(slice.summary.relationships).toMatchObject({ planned: 4, renamed: 4 });
    }
    const other = narrowVerifyReport(report, { ids: ["application.applicationfunction.elsewhere"] });
    expect(other.renames).toBeUndefined();
    expect(other.summary.elements.planned).toBe(0);
  });

  it("matches a new id the build has, and still folds the old one", () => {
    const report = verifyChangeset(planOf(changes), builtOf([[NEW, CODE]], [], [NEW]));
    expect(report.elements.matched).toMatchObject([{ planned: NEW, op: "add" }]);
    expect(report.summary.elements).toMatchObject({ planned: 2, matched: 1, renamed: 1 });
  });

  it("compares a link the plan adds to the new id with the build's link under the old one", () => {
    const wanted = `${FN}write-log`;
    const more = [...changes, link("relationship-add", NEW, "depends-on", wanted), link("relationship-add", NEW, "depends-on", USER)];
    const base = builtOf(
      [[OLD, CODE], [USER, {}], [STORE, {}], [wanted, {}]],
      [{ source: OLD, predicate: "depends-on", target: wanted, change: "added" }]
    );
    const report = verifyChangeset(planOf(more), base);
    expect(report.relationships.matched).toMatchObject([{ planned: { source: NEW, target: wanted }, built: { source: OLD, target: wanted } }]);
    expect(report.relationships.unverifiable).toMatchObject([{ planned: { source: NEW, target: USER }, notFoundInBuild: true }]);
  });

  it("leaves a link the plan drops with the rename a planned delete", () => {
    const report = verifyChangeset(planOf([...changes, link("relationship-delete", OLD, "accesses", "data-model.objectschema.record")]), {
      ...built,
      relationships: [...built.relationships, { source: OLD, predicate: "accesses", target: "data-model.objectschema.record" }],
    });
    expect(report.relationships.deletionsToCheck).toMatchObject([{ planned: { source: OLD, predicate: "accesses" } }]);
    expect(report.renames![0].links).toHaveLength(2);
  });

  it("still compares the tests link of a renamed sketch, whose test can show it", () => {
    const [was, is] = ["testing.testcasesketch.old-title", "testing.testcasesketch.new-title"];
    const report = verifyChangeset(
      planOf([del(was), add(is), ...moveLink([was, "tests", STORE], [is, "tests", STORE]), ...moveLink(["testing.testcoveragetarget.files", "composes", was], ["testing.testcoveragetarget.files", "composes", is])]),
      builtOf([[was, {}], [STORE, {}]], [{ source: was, predicate: "tests", target: STORE }])
    );
    expect(report.renames![0].links).toEqual([
      { source: is, predicate: "tests", target: STORE, compared: true },
      { source: "testing.testcoveragetarget.files", predicate: "composes", target: is },
    ]);
    const { planned, renamed, matched, testsToCheck } = report.summary.relationships;
    expect({ planned, renamed, compared: matched + (testsToCheck ?? 0) }).toEqual({ planned: 4, renamed: 3, compared: 1 });
  });
});

describe("which delete became which add", () => {
  const renamesOf = (changes: Change[]) => plannedRenames(planOf(changes));

  it("reads several renames of elements created together by the links each moved", () => {
    const [a, b, a2, b2] = ["a", "b", "a2", "b2"].map((n) => FN + n);
    const { renames, unpaired } = renamesOf([
      del(a), del(b), add(b2), add(a2),
      ...moveLink([a, "depends-on", STORE], [a2, "depends-on", STORE]),
      ...moveLink([b, "depends-on", USER], [b2, "depends-on", USER]),
      ...moveLink([a, "triggers", b], [a2, "triggers", b2]),
    ]);
    expect(renames.map((r) => [r.from, r.to])).toEqual([[a, a2], [b, b2]]);
    expect(renames.flatMap((r) => r.links)).toHaveLength(3);
    expect(unpaired).toEqual([]);
  });

  it("falls back to the code named, then the description", () => {
    const { renames } = renamesOf([
      del(`${FN}a`, { file: "a.ts", symbol: "a" }), del(`${FN}b`, { description: "Reads b" }),
      add(`${FN}x`, { description: "Reads b" }), add(`${FN}y`, { file: "a.ts", symbol: "a" }),
    ]);
    expect(renames.map((r) => [r.from, r.to])).toEqual([[`${FN}a`, `${FN}y`], [`${FN}b`, `${FN}x`]]);
  });

  it("pairs by the code named before the links, which the plan may have moved from an element it deletes", () => {
    const [r, d, r2] = ["r", "d", "r2"].map((n) => FN + n);
    const merged = [
      ...moveLink([d, "depends-on", STORE], [r2, "depends-on", STORE]),
      ...moveLink([d, "depends-on", USER], [r2, "depends-on", USER]),
    ];
    const named = renamesOf([del(r, CODE), del(d, { file: "src/d.ts", symbol: "d" }), add(r2, CODE), ...merged]);
    expect(named.renames.map((x) => [x.from, x.to])).toEqual([[r, r2]]);
    // With no code to go by, links alone don't say which of two deletes one add replaces.
    expect(renamesOf([del(r), del(d), add(r2), ...merged])).toEqual({ renames: [], unpaired: [r, d].map((from) => ({ from, candidates: [r2] })) });
  });

  it("names the old code a rename left behind", () => {
    const plan = planOf([del(OLD, { file: "src/viewer.ts", symbol: "oldState" }), add(NEW, CODE)]);
    const left = (text: string) => {
      const report = verifyChangeset(plan, builtOf([[OLD, CODE], [NEW, CODE]], [], [NEW]));
      readCodeLeftByRenames(report, plan, () => text);
      return report;
    };
    const both = left("export function oldState() {}\nexport function readViewerState() {}\n");
    expect(both.renames![0].stillInCode).toEqual(["src/viewer.ts#oldState"]);
    expect((compactVerifyReport(both) as { renames?: string[] }).renames![0]).toContain("still in the code: src/viewer.ts#oldState");
    expect(left("export function readViewerState() {}\n").renames![0].stillInCode).toBeUndefined();
  });

  it("names an old helper left in a test folder", () => {
    const at = (symbol: string) => ({ file: "tests/helpers/run.ts", symbol });
    const plan = planOf([del(OLD, at("oldRun")), add(NEW, at("newRun"))]);
    const report = verifyChangeset(plan, builtOf([], []));
    readCodeLeftByRenames(report, plan, () => "export function oldRun() {}\nexport function newRun() {}\n");
    expect(report.renames![0].stillInCode).toEqual(["tests/helpers/run.ts#oldRun"]);
  });

  it("does not name a test case whose title was only written out", () => {
    const [was, is] = ["testing.testcasesketch.saves", "testing.testcasesketch.orders-saves"];
    const plan = planOf([del(was, { file: "tests/a.test.ts", symbol: "saves" }), add(is, { file: "tests/a.test.ts", symbol: "orders > saves" })]);
    const report = verifyChangeset(plan, builtOf([], []));
    readCodeLeftByRenames(report, plan, () => 'describe("orders", () => {\n  it("saves", () => {});\n});\n');
    expect(report.renames).toHaveLength(1);
    expect(report.renames![0].stillInCode).toBeUndefined();
    const priced = planOf([del(was, { file: "tests/a.test.ts", symbol: "charges $5" }), add(is, { file: "tests/a.test.ts", symbol: "charges five" })]);
    const read = verifyChangeset(priced, builtOf([], []));
    readCodeLeftByRenames(read, priced, () => 'it("charges five", () => {});\nit("charges nothing", () => {});\n');
    expect(read.renames![0].stillInCode).toBeUndefined();
  });

  it("leaves a tie as the deletes and adds it is staged as, and says so", () => {
    const changes = [del(`${FN}a`), del(`${FN}b`), add(`${FN}x`), add(`${FN}y`)];
    expect(renamesOf(changes)).toEqual({ renames: [], unpaired: [`${FN}a`, `${FN}b`].map((from) => ({ from, candidates: [`${FN}x`, `${FN}y`] })) });
    const report = verifyChangeset(planOf(changes), builtOf([[`${FN}a`, {}], [`${FN}b`, {}]], []));
    expect(report.renames).toBeUndefined();
    expect(report.elements.deletionsNotDone).toHaveLength(2);
    expect(report.notes.join("\n")).toContain("may be renames");
  });

  it("does not read an unrelated delete and add as a rename", () => {
    expect(renamesOf([del(OLD), add(NEW, { created: "2026-12-01T00:00:00.000Z" })])).toEqual({ renames: [], unpaired: [] });
  });
});
