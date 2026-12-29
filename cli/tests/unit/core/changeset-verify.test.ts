/**
 * Unit tests for changeset verify: planned vs as-built changesets, hand-built.
 */

import { describe, it, expect } from "bun:test";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import { ChangesetGraph } from "../../../src/core/changeset-graph.js";
import type { Model } from "../../../src/core/model.js";
import { verifyAgainstCode } from "../../../src/core/code-evidence.js";
import {
  builtFromGraph,
  builtFromSnapshot,
  normalizeName,
  planFromChangeset,
  applyCallPaths,
  confidenceOf,
  compactVerifyReport,
  verifyChangeset, narrowVerifyReport,
  type BuiltSide,
  type ObservabilityCheck,
  LIFECYCLE_FIELDS,
  sourceReferenceGaps,
} from "../../../src/core/changeset-verify.js";

/** A fake graph's files say nothing of a symbol it lacks. */
const lacks = () => ({ state: "lacks" as const });

/** An empty base model: enough for ChangesetGraph.build. */
const emptyModel = {
  getLayerNames: () => [],
  getBaseLayer: async () => undefined,
  relationships: { getAll: () => [] },
} as unknown as Model;

function changeset(name: string, changes: Change[]): Changeset {
  return new Changeset({
    id: `${name}-id`,
    name,
    created: "2026-11-01T00:00:00Z",
    modified: "2026-11-01T00:00:00Z",
    status: "staged",
    baseSnapshot: "x",
    changes: changes.map((c, i) => ({ ...c, sequenceNumber: i })),
  });
}

function addEl(
  id: string,
  extra: { name?: string; description?: string; attributes?: Record<string, unknown>; file?: string; symbol?: string; locations?: Array<{ file: string; symbol?: string }> } = {}
): Change {
  const [layer, type, ...rest] = id.split(".");
  return {
    type: "add",
    elementId: id,
    layerName: layer,
    after: {
      id,
      path: id,
      layer_id: layer,
      type,
      name: extra.name ?? rest.join("."),
      ...(extra.description ? { description: extra.description } : {}),
      attributes: extra.attributes ?? {},
      ...(extra.locations
        ? { source_reference: { provenance: "extracted", locations: extra.locations } }
        : extra.file
          ? { source_reference: { provenance: "extracted", locations: [{ file: extra.file, ...(extra.symbol ? { symbol: extra.symbol } : {}) }] } }
          : {}),
    },
  };
}

function updEl(id: string, before: Record<string, unknown>, after: Record<string, unknown>): Change {
  const [layer, type, ...rest] = id.split(".");
  const base = { id, path: id, layer_id: layer, type, name: rest.join(".") };
  return { type: "update", elementId: id, layerName: layer, before: { ...base, ...before }, after: { ...base, ...after } };
}

function delEl(id: string): Change {
  const [layer, type, ...rest] = id.split(".");
  return {
    type: "delete",
    elementId: id,
    layerName: layer,
    before: { id, path: id, layer_id: layer, type, name: rest.join("."), attributes: {} },
  };
}

function addRel(source: string, predicate: string, target: string): Change {
  return {
    type: "relationship-add",
    elementId: `${source}::${predicate}::${target}`,
    layerName: source.split(".")[0],
    after: { source, predicate, target, layer: source.split(".")[0] },
  };
}

function delRel(source: string, predicate: string, target: string): Change {
  return {
    type: "relationship-delete",
    elementId: `${source}::${predicate}::${target}`,
    layerName: source.split(".")[0],
    before: { source, predicate, target },
  };
}

async function asBuilt(changes: Change[]): Promise<BuiltSide> {
  return builtFromGraph(await ChangesetGraph.build(emptyModel, changeset("as-built", changes)));
}

const FN = "application.applicationfunction.export-orders";
const OP = "api.operation.export-orders";
const SVC = "application.applicationservice.checkout";

describe("normalizeName", () => {
  it("ignores case, kebab, snake, camel and whitespace", () => {
    for (const name of ["Export Orders", "export-orders", "exportOrders", "export_orders", "  EXPORT orders "]) {
      expect(normalizeName(name)).toBe("exportorders");
    }
  });
});

describe("planFromChangeset", () => {
  it("nets out add-then-delete, folds add-then-update into the add, and drops a restored relationship", () => {
    const plan = planFromChangeset(
      changeset("plan", [
        addEl(FN),
        updEl(FN, {}, { description: "Export as CSV", attributes: {} }),
        addEl("application.applicationfunction.scratch"),
        delEl("application.applicationfunction.scratch"),
        addRel(FN, "realizes", SVC),
        delRel(OP, "realizes", FN),
        addRel(OP, "realizes", FN),
      ])
    );
    expect(plan.elements).toHaveLength(1);
    expect(plan.elements[0]).toMatchObject({ id: FN, op: "add", description: "Export as CSV" });
    expect(plan.relationships).toEqual([{ source: FN, predicate: "realizes", target: SVC, op: "add" }]);
    expect(plan.notes).toEqual([]);
  });

  it("records the fields an update changes", () => {
    const plan = planFromChangeset(
      changeset("plan", [updEl(SVC, { attributes: { serviceType: "synchronous" } }, { attributes: { serviceType: "asynchronous" } })])
    );
    expect(plan.elements[0]).toMatchObject({ op: "update", changedFields: ["attributes.serviceType"] });
  });

  it("reports unreadable changes instead of dropping them silently", () => {
    const plan = planFromChangeset(
      changeset("plan", [
        { type: "add", elementId: FN, layerName: "application" },
        { type: "relationship-add", elementId: "garbage", layerName: "application" },
      ])
    );
    expect(plan.elements).toHaveLength(0);
    expect(plan.notes).toHaveLength(2);
    expect(plan.notes[0]).toContain("no element data");
    expect(plan.notes[1]).toContain("source, predicate and target");
  });
});

describe("verifyChangeset, a planned test file sketch (#1364)", () => {
  it("matches it as a group of the per-test sketches built in its file: neither missing nor unplanned", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl("testing.testcasesketch.loader-suite", { file: "t.test.ts" })]));
    const built = await asBuilt([
      addEl("testing.testcasesketch.loads", { file: "t.test.ts", symbol: "loader > loads" }),
      addEl("testing.testcasesketch.saves", { file: "t.test.ts", symbol: "loader > saves" }),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.unplanned).toEqual([]);
    expect(report.elements.matched).toHaveLength(1);
    expect(report.elements.matched[0]).toMatchObject({ match: "probable" });
    expect(report.elements.matched[0].reason).toContain("as a group");
  });
});

describe("verifyChangeset against an as-built changeset", () => {
  it("matches an identical build exactly", async () => {
    const changes = [addEl(FN), addEl(OP), addRel(OP, "realizes", FN)];
    const report = verifyChangeset(planFromChangeset(changeset("plan", changes)), await asBuilt(changes));
    // The report is evidence only: no one-word verdict and no sentence summarising it (#1579).
    expect(report).not.toHaveProperty("verdict");
    expect(report).not.toHaveProperty("verdictText");
    expect(report.elements.matched.map((m) => m.match)).toEqual(["exact", "exact"]);
    expect(report.relationships.matched).toHaveLength(1);
    expect(report.summary.elements).toMatchObject({ planned: 2, matched: 2, missing: 0, unplanned: 0, probable: 0 });
  });

  it("reports missing, unplanned and divergent elements", async () => {
    const plan = planFromChangeset(
      changeset("plan", [
        addEl(FN, { description: "Export orders as CSV", attributes: { kind: "batch" } }),
        addEl(OP),
      ])
    );
    const built = await asBuilt([
      addEl(FN, { description: "Export orders as JSON", attributes: { kind: "stream", extra: 1 } }),
      addEl("data-model.objectschema.order-export"),
    ]);
    const report = verifyChangeset(plan, built);

    expect(report.elements.missing.map((m) => m.planned)).toEqual([OP]);
    expect(report.elements.unplanned.map((u) => u.id)).toEqual(["data-model.objectschema.order-export"]);
    expect(report.elements.divergent).toHaveLength(1);
    // Only what the plan states is compared: the build's extra attribute is not a divergence. The
    // description is a note on the match, not a divergence.
    expect(report.elements.divergent[0].fields).toEqual([{ field: "attributes.kind", planned: "batch", built: "stream" }]);
    expect(report.elements.divergent[0].notes).toEqual([
      { field: "description", planned: "Export orders as CSV", built: "Export orders as JSON" },
    ]);
    // #1325: a ready call takes the built value; the description note is never offered.
    expect(report.elements.divergent[0].takeBuilt).toEqual([
      { field: "attributes.kind", tool: "model_update", arguments: { id: FN, attributePatch: { kind: "stream" } } },
    ]);
    expect(report.summary.elements).toMatchObject({ planned: 2, matched: 1, divergent: 1, missing: 1, unplanned: 1 });
  });

  it("D1: a description-only difference is a note on a match, not a divergence", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN, { description: "Exports orders as CSV for finance." })]));
    // Extraction writes placeholder text when the code has no docstring.
    const built = await asBuilt([addEl(FN, { description: "Function exportOrders in src/export.ts." })]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.divergent).toEqual([]);
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.matched[0].notes).toEqual([
      { field: "description", planned: "Exports orders as CSV for finance.", built: "Function exportOrders in src/export.ts." },
    ]);
    expect(report.notes.join(" ")).toContain("Descriptions are not compared");

    // A built element with no description at all: still a note, with both sides shown.
    const bare = verifyChangeset(plan, await asBuilt([addEl(FN)]));
    expect(bare.elements.matched[0].notes).toEqual([{ field: "description", planned: "Exports orders as CSV for finance.", built: null }]);
  });

  it("build-verify bug 5: a divergent field with no built value shows both sides, with null", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN, { attributes: { documentation: "Counts degrees." } })]));
    const report = verifyChangeset(plan, await asBuilt([addEl(FN)]));
    expect(report.elements.divergent[0].fields).toEqual([{ field: "attributes.documentation", planned: "Counts degrees.", built: null }]);
    // JSON keeps the key: "absent" reads differently from "same".
    expect(JSON.stringify(report.elements.divergent[0].fields[0])).toContain('"built":null');
    // The build has no value: taking it removes the attribute (a null in attributePatch).
    expect(report.elements.divergent[0].takeBuilt).toEqual([
      { field: "attributes.documentation", tool: "model_update", arguments: { id: FN, attributePatch: { documentation: null } } },
    ]);
  });

  it("#1714: an unplanned element carries a ready model_add and a relationship_add per link to the plan or the base", async () => {
    const SKETCH = "testing.testcasesketch.exports-an-empty-list";
    const SHARED = "data-model.objectschema.share-result";
    const added = addEl(SKETCH, {
      name: "Exports an empty list",
      description: "Nothing to export.",
      attributes: { status: "draft" },
      file: "tests/export.test.ts",
      symbol: "exports an empty list",
    });
    added.after = {
      ...added.after,
      source_reference: {
        provenance: "extracted",
        locations: [
          { file: "tests/export.test.ts", symbol: "exports an empty list" },
          { file: "tests/other.test.ts" },
        ],
        repository: { url: "https://example.com/r.git", commit: "a".repeat(40) },
      },
    };
    const plan = planFromChangeset(changeset("plan", [addEl(FN)]));
    const built = await asBuilt([
      addEl(FN),
      added,
      addEl(SHARED),
      addRel(SKETCH, "tests", FN),
      addRel(SKETCH, "tests", SHARED),
    ]);
    const report = verifyChangeset(plan, built);
    const sketch = report.elements.unplanned.find((u) => u.id === SKETCH)!;
    // model_add has no id: the name derives it (here to the built id). Source fields: the first location, plus the repository.
    expect(sketch.takeBuilt).toEqual([
      {
        field: "element",
        tool: "model_add",
        arguments: {
          layer: "testing",
          type: "testcasesketch",
          name: "Exports an empty list",
          description: "Nothing to export.",
          attributes: { status: "draft" },
          sourceFile: "tests/export.test.ts",
          sourceSymbol: "exports an empty list",
          sourceProvenance: "extracted",
          sourceRepoRemote: "https://example.com/r.git",
          sourceRepoCommit: "a".repeat(40),
        },
      },
      { field: "element", tool: "model_update", arguments: { id: SKETCH, addSourceLocation: { file: "tests/other.test.ts" } } },
      // Only the link to the planned element: the other end of the second is itself unplanned.
      { field: "relationship", tool: "relationship_add", arguments: { source: SKETCH, target: FN, predicate: "tests" } },
    ]);
    // The unplanned link carries its own ready relationship_add.
    const link = report.relationships.unplanned.find((u) => u.target === SHARED)!;
    expect(link.takeBuilt).toEqual([
      { field: "relationship", tool: "relationship_add", arguments: { source: SKETCH, target: SHARED, predicate: "tests" } },
    ]);
    // A link the element's takeBuilt already carries is sent once, there: the link says where (#2370).
    const carried = report.relationships.unplanned.find((u) => u.target === FN)!;
    expect(carried.takeBuilt).toBeUndefined();
    expect(carried.takeBuiltWith).toBe(SKETCH);
    // An element the build did not add (here: deleted) is offered nothing.
    const none = verifyChangeset(plan, await asBuilt([addEl(FN), delEl(SVC)]));
    expect(none.elements.unplanned.every((u) => u.takeBuilt === undefined)).toBe(true);
    // The compact report says unplanned items carry takeBuilt.
    expect(JSON.stringify(compactVerifyReport(report))).toContain("unplanned item in sections");
  });

  it("a compact answer over hundreds of unplanned items stays a few KB, and a link is offered once (#2370)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN)]));
    const COUNT = 300;
    const ids = Array.from({ length: COUNT }, (_, i) => `testing.testcasesketch.case-${i}`);
    const built = await asBuilt([addEl(FN), ...ids.map((id) => addEl(id)), ...ids.map((id) => addRel(id, "tests", FN))]);
    const report = verifyChangeset(plan, built);
    const compact = JSON.stringify(compactVerifyReport(report));
    expect(Buffer.byteLength(compact, "utf-8")).toBeLessThan(4 * 1024);
    // Counted, never hidden.
    expect(report.elements.unplanned).toHaveLength(COUNT);
    expect(report.relationships.unplanned).toHaveLength(COUNT);
    expect(compact).toContain(String(COUNT));
    // Each link's relationship_add rides on its element once; the link names the element that carries it.
    const calls = [...report.elements.unplanned, ...report.relationships.unplanned].flatMap((u) => u.takeBuilt ?? []).filter((c) => c.tool === "relationship_add");
    expect(calls).toHaveLength(COUNT);
    expect(report.relationships.unplanned.every((u) => u.takeBuilt === undefined && ids.includes(u.takeBuiltWith!))).toBe(true);
  });

  it("reports a planned deletion the build did not do, and accepts one it did", async () => {
    const base = [addEl(SVC), addEl(FN)];
    const plan = planFromChangeset(changeset("plan", [delEl(SVC), delEl(FN)]));
    const built = await asBuilt([...base, delEl(FN)]);
    // The as-built changeset adds and deletes FN here, which nets to nothing: FN is absent.
    const report = verifyChangeset(plan, built);
    expect(report.elements.deletionsNotDone).toEqual([{ planned: SVC, built: SVC }]);
    expect(report.elements.matched).toEqual([{ planned: FN, built: FN, op: "delete", match: "exact" }]);
  });

  it("reports a planned update the build does not carry as missing, with the fields", async () => {
    const plan = planFromChangeset(
      changeset("plan", [updEl(SVC, { attributes: { serviceType: "synchronous" } }, { attributes: { serviceType: "asynchronous" } })])
    );
    const built = await asBuilt([addEl(SVC, { attributes: { serviceType: "synchronous" } })]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing).toHaveLength(1);
    expect(report.elements.missing[0].reason).toContain("does not carry the planned update");
    expect(report.elements.missing[0].fields).toEqual([
      { field: "attributes.serviceType", planned: "asynchronous", built: "synchronous" },
    ]);
  });

  it("an update that rewrites a description the build rewrote in its own words is a note, not divergence (#1643)", async () => {
    const plan = planFromChangeset(
      changeset("plan", [updEl(SVC, { description: "Old text" }, { description: "The plan's new wording" })])
    );
    const built = await asBuilt([addEl(SVC, { description: "The build's own wording" })]);
    const report = verifyChangeset(plan, built);
    expect(report.summary.elements).toMatchObject({ divergent: 0, missing: 0, matched: 1 });
    expect(report.elements.matched[0].notes).toEqual([
      { field: "description", planned: "The plan's new wording", built: "The build's own wording" },
    ]);
  });

  it("pairs a plan element that has no source reference with the as-built one by id, and lists the reference to adopt (#1647)", async () => {
    const CMP = "application.applicationcomponent.claims-file-importer";
    const plan = planFromChangeset(changeset("plan", [addEl(CMP, { name: "ClaimsFileImporter" })]));
    const built = await asBuilt([addEl(CMP, { name: "claimsFileImporter", file: "src/claims/importer.ts", symbol: "ClaimsFileImporter" })]);
    const report = verifyChangeset(plan, built);
    expect(report.summary.elements).toMatchObject({ planned: 1, matched: 1, missing: 0 });
    expect(sourceReferenceGaps(plan, built, report).map((g) => g.planned)).toEqual([CMP]);
  });

  it("checks a planned update that removes an attribute or clears a description", async () => {
    const plan = planFromChangeset(
      changeset("plan", [
        updEl(SVC, { description: "Old text", attributes: { deprecated: true, kind: "x" } }, { attributes: { kind: "x" } }),
      ])
    );
    expect(plan.elements[0].changedFields?.sort()).toEqual(["attributes.deprecated", "description"]);

    const stale = await asBuilt([addEl(SVC, { description: "Old text", attributes: { deprecated: true, kind: "x" } })]);
    const report = verifyChangeset(plan, stale);
    expect(report.elements.missing).toHaveLength(1);
    expect(report.elements.missing[0].fields?.map((f) => f.field).sort()).toEqual(["attributes.deprecated", "description"]);
    expect(report.elements.missing[0].fields?.every((f) => f.planned === null)).toBe(true);

    // The plan changes the description, so it is checked (not a note).
    const half = await asBuilt([addEl(SVC, { description: "Old text", attributes: { kind: "x" } })]);
    const partial = verifyChangeset(plan, half);
    expect(partial.elements.divergent).toHaveLength(1);
    expect(partial.elements.divergent[0].fields).toEqual([{ field: "description", planned: null, built: "Old text" }]);

    const done = await asBuilt([addEl(SVC, { attributes: { kind: "x" } })]);
    const clean = verifyChangeset(plan, done);
    expect(clean.summary.elements).toMatchObject({ missing: 0, divergent: 0, unplanned: 0 });
  });

  it("matches a renamed element as probable, never exact, and says why", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN, { name: "Export Orders" })]));
    const built = await asBuilt([addEl("application.applicationfunction.exportorders", { name: "exportOrders" })]);
    const report = verifyChangeset(plan, built);
    expect(report.summary.elements).toMatchObject({ matched: 1, probable: 1, missing: 0 });
    expect(report.elements.matched).toHaveLength(1);
    expect(report.elements.matched[0]).toMatchObject({
      planned: FN,
      built: "application.applicationfunction.exportorders",
      match: "probable",
    });
    expect(report.elements.matched[0].reason).toContain("ignoring case and separators");
    expect(report.elements.unplanned).toHaveLength(0);
  });

  it("matches the same name built as another type as probable, with the type as a divergence", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN)]));
    const built = await asBuilt([addEl("application.applicationprocess.export-orders")]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.divergent).toHaveLength(1);
    expect(report.elements.divergent[0].match).toBe("probable");
    expect(report.elements.divergent[0].fields[0]).toEqual({
      field: "type",
      planned: "applicationfunction",
      built: "applicationprocess",
    });
  });

  it("matches by shared source file when names differ, and can be turned off", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN, { file: "src/orders/export.ts" })]));
    const built = await asBuilt([
      addEl("application.applicationfunction.csv-download", { file: "./src/orders/export.ts" }),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.divergent).toHaveLength(1);
    expect(report.elements.divergent[0].reason).toContain("src/orders/export.ts");
    expect(report.elements.divergent[0].fields.map((f) => f.field)).toEqual(["name"]);

    const off = verifyChangeset(plan, built, { matchBySource: false });
    expect(off.elements.missing.map((m) => m.planned)).toEqual([FN]);
    expect(off.elements.unplanned.map((u) => u.id)).toEqual(["application.applicationfunction.csv-download"]);
  });

  it("pairs on source file and symbol as an exact match, though the names differ (#1318, #1348)", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl("api.operation.put-file-op", { name: "Put a file", file: "src/server.ts", symbol: "putFile" })])
    );
    const built = await asBuilt([
      addEl("api.operation.get-file", { file: "src/server.ts", symbol: "getFile" }),
      addEl("api.operation.put-file", { file: "src/server.ts", symbol: "putFile" }),
      addEl("api.operation.delete-file", { file: "src/server.ts", symbol: "deleteFile" }),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing).toHaveLength(0);
    expect(report.elements.divergent).toHaveLength(0);
    expect(report.elements.matched[0]).toMatchObject({ planned: "api.operation.put-file-op", built: "api.operation.put-file", match: "exact" });
    // The name difference is a note, not a divergence.
    expect(report.elements.matched[0].notes?.map((f) => f.field)).toEqual(["name"]);
    expect(report.notes.join(" ")).toContain("paired by source file");
  });

  it("falls back to the file alone as probable when the symbols differ, and picks by description", async () => {
    const plan = planFromChangeset(
      changeset("plan", [
        addEl(FN, { file: "src/orders/export.ts", symbol: "plannedName", description: "Exports orders as a CSV download" }),
      ])
    );
    const built = await asBuilt([
      addEl("application.applicationfunction.import-orders", { file: "src/orders/export.ts", symbol: "importOrders", description: "Reads orders from a feed" }),
      addEl("application.applicationfunction.csv-download", { file: "src/orders/export.ts", symbol: "csvDownload", description: "Exports the orders as CSV for download" }),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.divergent[0]).toMatchObject({ planned: FN, built: "application.applicationfunction.csv-download", match: "probable" });
  });

  it("offers a same-type element with a like description as probable when the plan names no file (#1348)", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl("technology.artifact.server-entry-js", { description: "Server entry point script that starts the central server" })])
    );
    const built = await asBuilt([
      addEl("technology.artifact.serve-entry", { file: "src/serve-entry.ts", description: "Entry point script that starts the central server" }),
      addEl("technology.artifact.logger", { file: "src/log.ts", description: "Writes structured log lines" }),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.divergent[0]).toMatchObject({ planned: "technology.artifact.server-entry-js", built: "technology.artifact.serve-entry", match: "probable" });
    expect(report.elements.divergent[0].reason).toContain("description");
  });

  it("keeps the name difference of a description-only pair a divergence, not a source-file note", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl("technology.artifact.server-entry-js", { description: "Server entry point script that starts the central server" })]));
    const built = await asBuilt([addEl("technology.artifact.serve-entry", { file: "src/serve-entry.ts", description: "Entry point script that starts the central server" })]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.divergent[0]?.fields.map((f) => f.field)).toContain("name");
    expect(report.notes.join(" ")).not.toContain("paired by source file");
  });

  it("hands several fuzzy candidates to the agent as unverifiable, never missing (#1776)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN, { file: "src/orders/export.ts" })]));
    const built = await asBuilt([
      addEl("application.applicationfunction.csv-download", { file: "src/orders/export.ts" }),
      addEl("application.applicationfunction.json-download", { file: "src/orders/export.ts" }),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing).toHaveLength(0);
    expect(report.elements.unverifiable).toHaveLength(1);
    expect(report.elements.unverifiable[0].candidates?.sort()).toEqual([
      "application.applicationfunction.csv-download",
      "application.applicationfunction.json-download",
    ]);
    expect(report.elements.unverifiable[0].reason).toContain("read the code");
  });

  it("hands unplanned elements in the planned element's source file to the agent: a module against per-symbol cards, a renamed test sketch (#1776, #1725)", async () => {
    const plan = planFromChangeset(
      changeset("plan", [
        addEl("application.applicationcomponent.browse", { file: "src/browse/proxy.rs" }),
        addEl("testing.testcasesketch.shares-a-link", { file: "src/share.test.ts" }),
      ])
    );
    const built = await asBuilt([
      addEl("application.applicationfunction.fetch", { file: "src/browse/proxy.rs", symbol: "fetch" }),
      addEl("testing.testcasesketch.share-suite-shares-a-link-1a2b", { file: "src/share.test.ts" }),
    ]);
    const report = verifyChangeset(plan, built);
    const byId = new Map(report.elements.unverifiable.map((u) => [u.planned, u]));
    expect(report.elements.missing.map((m) => m.planned)).not.toContain("application.applicationcomponent.browse");
    expect(byId.get("application.applicationcomponent.browse")?.candidates).toEqual(["application.applicationfunction.fetch"]);
    expect(byId.get("application.applicationcomponent.browse")?.reason).toContain("missing only if the code lacks it");
  });

  it("stays missing when nothing the build changed is in the planned element's file", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl("application.applicationcomponent.browse", { file: "src/browse/proxy.rs" })]));
    const built = await asBuilt([addEl("application.applicationfunction.other", { file: "src/other.rs" })]);
    expect(verifyChangeset(plan, built).elements.missing.map((m) => m.planned)).toEqual(["application.applicationcomponent.browse"]);
  });

  it("an exact id match is never taken by another planned element's fuzzy match", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl("application.applicationfunction.exportorders"), addEl(FN)])
    );
    const built = await asBuilt([addEl(FN)]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.matched).toEqual([{ planned: FN, built: FN, op: "add", match: "exact" }]);
    expect(report.elements.missing.map((m) => m.planned)).toEqual(["application.applicationfunction.exportorders"]);
  });
});

describe("relationship matching", () => {
  it("matches relationships through renamed elements, as probable", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl(FN), addEl(OP), addRel(OP, "realizes", FN), addRel(FN, "realizes", SVC)])
    );
    const RENAMED_FN = "application.applicationfunction.order-export-fn";
    const built = await asBuilt([
      addEl(SVC),
      addEl(RENAMED_FN, { name: "export orders" }),
      addEl(OP),
      addRel(OP, "realizes", RENAMED_FN),
      addRel(RENAMED_FN, "realizes", SVC),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.missing).toHaveLength(0);
    expect(report.relationships.unplanned).toHaveLength(0);
    expect(report.relationships.matched).toHaveLength(2);
    for (const m of report.relationships.matched) {
      expect(m.match).toBe("probable");
      expect(m.reason).toContain(`${FN} → ${RENAMED_FN}`);
    }
    // The service existed already from the build's point of view only; it is unplanned.
    expect(report.elements.unplanned.map((u) => u.id)).toEqual([SVC]);
  });

  it("reports a different predicate or a reversed direction as divergent", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl(FN), addEl(OP), addRel(OP, "realizes", FN), addRel(FN, "serves", SVC)])
    );
    const built = await asBuilt([
      addEl(FN),
      addEl(OP),
      addRel(OP, "serves", FN),
      addRel(SVC, "serves", FN),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.divergent.map((d) => d.fields[0].field).sort()).toEqual(["direction", "predicate"]);
    // #1325: delete the planned relationship, add the built one.
    const byField = Object.fromEntries(report.relationships.divergent.map((d) => [d.fields[0].field, d.takeBuilt]));
    expect(byField.predicate).toEqual([
      { field: "predicate", tool: "relationship_delete", arguments: { source: OP, target: FN, predicate: "realizes" } },
      { field: "predicate", tool: "relationship_add", arguments: { source: OP, target: FN, predicate: "serves" } },
    ]);
    expect(byField.direction).toEqual([
      { field: "direction", tool: "relationship_delete", arguments: { source: FN, target: SVC, predicate: "serves" } },
      { field: "direction", tool: "relationship_add", arguments: { source: SVC, target: FN, predicate: "serves" } },
    ]);
    expect(report.relationships.unplanned).toHaveLength(0);
    expect(report.relationships.divergent.length).toBeGreaterThan(0);
  });

  it("never lets the fallback take a built relationship another planned one matches exactly", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl(FN), addEl(SVC), addRel(FN, "serves", SVC), addRel(FN, "uses", SVC)])
    );
    const built = await asBuilt([addEl(FN), addEl(SVC), addRel(FN, "uses", SVC)]);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.matched.map((m) => m.planned.predicate)).toEqual(["uses"]);
    expect(report.relationships.divergent).toHaveLength(0);
    expect(report.relationships.unverifiable.map((m) => m.planned.predicate)).toEqual(["serves"]);
  });

  it("lists a planned tests link the build doesn't show for the agent to check, not as missing (#1413)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN), addEl(SVC), addRel(FN, "tests", SVC), addRel(FN, "serves", SVC)]));
    const built = await asBuilt([addEl(FN), addEl(SVC)]);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.unverifiable.map((m) => m.planned.predicate)).toEqual(["serves"]);
    expect(report.relationships.testsToCheck?.map((m) => m.planned.predicate)).toEqual(["tests"]);
    expect(report.summary.relationships.testsToCheck).toBe(1);
  });

  it("lists a planned link or deletion extraction suggested and nobody decided for the agent to check, not as missing or not done (#1492)", async () => {
    const plan = planFromChangeset(changeset("plan", [addRel(FN, "serves", SVC), delEl(SVC)]));
    const built = await asBuilt([addEl(FN), addEl(SVC)]);
    // Without a record of suggestions the link is only not found in the build, and the deletion not done.
    const bare = verifyChangeset(plan, built);
    expect(bare.relationships.unverifiable.map((m) => m.planned.predicate)).toEqual(["serves"]);
    expect(bare.elements.deletionsNotDone).toEqual([{ planned: SVC, built: SVC }]);

    const report = verifyChangeset(plan, built, { suggested: { links: new Set([`${FN}::serves::${SVC}`]), deletes: new Set([SVC]) } });
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.elements.deletionsNotDone).toEqual([]);
    expect(report.relationships.suggestedToCheck?.map((m) => m.planned.predicate)).toEqual(["serves"]);
    expect(report.elements.deletionsToCheck).toEqual([{ planned: SVC, built: SVC }]);
    expect(report.summary.relationships.suggestedToCheck).toBe(1);
    expect(report.summary.elements.suggestedToCheck).toBe(1);
    expect(report.summary.relationships.missing).toBe(0);

    // A layer filter keeps the suggested items in the slice, counted and listed.
    const slice = narrowVerifyReport(report, { layers: ["application"] });
    expect(slice.relationships.suggestedToCheck).toHaveLength(1);
    expect(slice.elements.deletionsToCheck).toHaveLength(1);
    expect(slice.summary.relationships.suggestedToCheck).toBe(1);
    expect(slice.summary.relationships.planned).toBe(1);
  });

  it("a plan of only tests links to check is not read as an exact match (#1413)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN), addEl(SVC), addRel(FN, "tests", SVC)]));
    const report = verifyChangeset(plan, await asBuilt([addEl(FN), addEl(SVC)]));
    expect(report.relationships.missing).toHaveLength(0);
    expect(report.summary.relationships.testsToCheck).toBe(1);
    expect(confidenceOf(report).level).not.toBe("high");
  });

  it("without the build's changes, a pre-existing relationship is a candidate, not the build's version", () => {
    const plan = planFromChangeset(changeset("plan", [addRel(FN, "serves", SVC)]));
    const elements = [
      { id: FN, layer: "application", type: "applicationfunction", name: "export-orders", attributes: {} },
      { id: SVC, layer: "application", type: "applicationservice", name: "checkout", attributes: {} },
    ];
    const report = verifyChangeset(
      plan,
      builtFromSnapshot({ label: "base-like", elements, relationships: [{ source: FN, predicate: "uses", target: SVC }] })
    );
    expect(report.relationships.divergent).toHaveLength(0);
    expect(report.relationships.unverifiable).toHaveLength(1);
    expect(report.relationships.unverifiable[0].candidates).toEqual([{ source: FN, predicate: "uses", target: SVC }]);
    expect(report.relationships.unverifiable[0].reason).toContain("may predate");

    // When the plan adds an endpoint, a relationship on it can only come from the build: divergent.
    const planAdding = planFromChangeset(changeset("plan", [addEl(FN), addRel(FN, "serves", SVC)]));
    const withAdd = verifyChangeset(
      planAdding,
      builtFromSnapshot({ label: "base-like", elements, relationships: [{ source: FN, predicate: "uses", target: SVC }] })
    );
    expect(withAdd.relationships.divergent.map((d) => d.fields[0])).toEqual([
      { field: "predicate", planned: "serves", built: "uses" },
    ]);
  });

  it("reports missing and unplanned relationships, with absent endpoints named", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN), addEl(OP), addRel(OP, "realizes", FN)]));
    const built = await asBuilt([addEl(FN), addRel(FN, "realizes", SVC)]);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.missing).toHaveLength(1);
    expect(report.relationships.missing[0].reason).toContain(OP);
    expect(report.relationships.unplanned).toEqual([
      {
        source: FN,
        predicate: "realizes",
        target: SVC,
        change: "added",
        takeBuilt: [{ field: "relationship", tool: "relationship_add", arguments: { source: FN, target: SVC, predicate: "realizes" } }],
      },
    ]);
  });

  it("reports a planned relationship deletion that still exists", async () => {
    const plan = planFromChangeset(changeset("plan", [delRel(FN, "realizes", SVC), delRel(OP, "realizes", FN)]));
    const built = await asBuilt([addEl(FN), addEl(SVC), addRel(FN, "realizes", SVC)]);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.deletionsNotDone).toEqual([
      {
        planned: { source: FN, predicate: "realizes", target: SVC },
        built: { source: FN, predicate: "realizes", target: SVC },
      },
    ]);
    expect(report.relationships.matched.map((m) => m.op)).toEqual(["delete"]);
  });
});

describe("snapshot built side (extraction-shaped input)", () => {
  it("treats a snapshot as the built world, optionally as the build's changes", () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN), addRel(FN, "realizes", SVC)]));
    const elements = [
      { id: FN, layer: "application", type: "applicationfunction", name: "export-orders", attributes: {} },
      { id: OP, layer: "api", type: "operation", name: "export-orders", attributes: {} },
    ];
    const relationships = [{ source: FN, predicate: "realizes", target: SVC }];

    const world = verifyChangeset(plan, builtFromSnapshot({ label: "extraction", elements, relationships }));
    expect(world.summary.elements).toMatchObject({ missing: 0, divergent: 0 });
    expect(world.elements.unplanned).toHaveLength(0);

    const diff = verifyChangeset(
      plan,
      builtFromSnapshot({ label: "extraction", elements, relationships, allChanged: true })
    );
    expect(diff.elements.unplanned.map((u) => u.id)).toEqual([OP]);
    expect(diff.against.kind).toBe("snapshot");
  });

  it("counts nothing planned for a plan with no changes", () => {
    const report = verifyChangeset(
      planFromChangeset(changeset("plan", [])),
      builtFromSnapshot({ label: "x", elements: [], relationships: [] })
    );
    expect(report.summary.elements.planned).toBe(0);
    expect(report.summary.relationships.planned).toBe(0);
  });
});

// Regressions from the heimdall dogfood run (planning a layered DAG layout over `dr mcp`).
describe("dogfood regressions", () => {
  it("bug 4: a planned update whose attribute the build changed to other text is divergent, not missing", async () => {
    const plan = planFromChangeset(
      changeset("plan", [updEl(OP, { attributes: { kind: "a" } }, { attributes: { kind: "b" } })])
    );
    const built = await asBuilt([updEl(OP, { attributes: { kind: "a" } }, { attributes: { kind: "c" } })]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.divergent).toHaveLength(1);
    expect(report.elements.divergent[0]).toMatchObject({ planned: OP, built: OP, op: "update", match: "exact" });
    expect(report.elements.divergent[0].fields).toEqual([{ field: "attributes.kind", planned: "b", built: "c" }]);

    // The build did not touch the field at all: that is still missing.
    const untouched = await asBuilt([updEl(OP, {}, { attributes: { kind: "a" } })]);
    const missing = verifyChangeset(plan, untouched);
    expect(missing.elements.missing.map((m) => m.planned)).toEqual([OP]);
  });

  it("counts an exact id match with field differences as matched (with divergence)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN, { attributes: { format: "csv" } }), addEl(OP)]));
    const built = await asBuilt([addEl(FN, { attributes: { format: "json" } }), addEl(OP)]);
    const report = verifyChangeset(plan, built);
    expect(report.summary.elements).toMatchObject({ planned: 2, matched: 2, divergent: 1, missing: 0 });
  });

  it("treats lifecycle progress as a note, not a divergence; a move off the lifecycle still diverges", async () => {
    const TC = "testing.testcasesketch.layout";
    const plan = planFromChangeset(
      changeset("plan", [
        addEl(FN, { attributes: { status: "planned" } }),
        addEl(TC, { attributes: { status: "draft" } }),
        addEl(OP, { attributes: { status: "planned" } }),
      ])
    );
    const built = await asBuilt([
      addEl(FN, { attributes: { status: "delivered" } }),
      addEl(TC, { attributes: { status: "automated" } }),
      addEl(OP, { attributes: { status: "deprecated" } }),
    ]);
    const report = verifyChangeset(plan, built);
    expect(LIFECYCLE_FIELDS).toContain("attributes.status");
    expect(report.elements.matched.map((m) => m.planned).sort()).toEqual([FN, TC].sort());
    expect(report.elements.matched.find((m) => m.planned === FN)?.lifecycle).toEqual([
      { field: "attributes.status", planned: "planned", built: "delivered" },
    ]);
    expect(report.elements.divergent.map((d) => d.planned)).toEqual([OP]);
    expect(report.notes.join(" ")).toContain("Lifecycle progress");
    expect(report.notes.join(" ")).toContain(`${TC} attributes.status draft → automated`);
    // Going back a stage is a divergence too.
    const back = verifyChangeset(
      planFromChangeset(changeset("plan", [addEl(FN, { attributes: { status: "delivered" } })])),
      await asBuilt([addEl(FN, { attributes: { status: "planned" } })])
    );
    expect(back.elements.divergent).toHaveLength(1);
  });

  describe("bug 5: elements that existed before the plan are not candidates for a planned add", () => {
    const NEW_OP = "api.operation.layered-dag-layout";
    const existing = ["radial-tree-layout", "force-layout", "grid-layout"].map((name) => ({
      id: `api.operation.${name}`,
      layer: "api",
      type: "operation",
      name,
      attributes: {},
      sourceReference: { provenance: "extracted" as const, locations: [{ file: "src/index.ts" }] },
    }));
    const plan = () =>
      planFromChangeset(changeset("plan", [addEl(NEW_OP, { file: "src/index.ts" }), addEl(FN), addRel(NEW_OP, "realizes", FN)]));
    const base = (extra: typeof existing = [], rels: Array<{ source: string; predicate: string; target: string }> = []) =>
      builtFromSnapshot({
        label: "base model",
        elements: [
          ...existing,
          ...extra,
          { id: FN, layer: "application", type: "applicationfunction", name: "export-orders", attributes: {} },
        ],
        relationships: [{ source: "api.operation.radial-tree-layout", predicate: "realizes", target: SVC }, ...rels],
      });

    it("excludes elements in the plan's base index", () => {
      const p = plan();
      p.baseElementIds = [...existing.map((e) => e.id), SVC];
      const report = verifyChangeset(p, base());
      const missing = report.elements.missing.find((m) => m.planned === NEW_OP);
      expect(missing?.candidates).toBeUndefined();
      expect(missing?.reason).toBe("not found in the build by id, name or source file");
    });

    it("still finds the renamed build of the add, which the base index does not have", () => {
      const p = plan();
      p.baseElementIds = [...existing.map((e) => e.id), SVC];
      const renamed = { ...existing[0], id: "api.operation.sugiyama-layout", name: "sugiyama-layout" };
      const report = verifyChangeset(p, base([renamed]));
      expect(report.elements.divergent.find((d) => d.planned === NEW_OP)).toMatchObject({
        built: "api.operation.sugiyama-layout",
        match: "probable",
      });
    });

    it("without a base index, leaves out unchanged elements unrelated to the plan and says so", () => {
      const renamed = { ...existing[0], id: "api.operation.sugiyama-layout", name: "sugiyama-layout" };
      const report = verifyChangeset(
        plan(),
        base([renamed], [{ source: "api.operation.sugiyama-layout", predicate: "realizes", target: FN }])
      );
      expect(report.elements.divergent.find((d) => d.planned === NEW_OP)?.built).toBe("api.operation.sugiyama-layout");
      expect(report.notes.join(" ")).toContain("No base index was recorded");

      const none = verifyChangeset(plan(), base());
      const missing = none.elements.missing.find((m) => m.planned === NEW_OP);
      expect(missing?.candidates).toBeUndefined();
    });
  });
});

describe("verifying against a committed as-built changeset (PR #1021 review)", () => {
  const HELPER = "application.applicationfunction.barycenter-ordering";

  /** A base model that already holds what the committed as-built changeset landed. */
  function committedBase(changes: Change[]): Model {
    const byLayer = new Map<string, Record<string, unknown>[]>();
    const rels: Array<Record<string, unknown>> = [];
    for (const c of changes) {
      if (c.type === "add" && c.after) {
        byLayer.set(c.layerName, [...(byLayer.get(c.layerName) ?? []), c.after as Record<string, unknown>]);
      } else if (c.type === "relationship-add" && c.after) {
        rels.push(c.after as Record<string, unknown>);
      }
    }
    return {
      getLayerNames: () => [...byLayer.keys()],
      getBaseLayer: async (name: string) => ({
        listElements: () => (byLayer.get(name) ?? []).map((r) => ({ toJSON: () => r })),
      }),
      getBaseRelationships: () => rels,
      relationships: { getAll: () => rels },
    } as unknown as Model;
  }

  function committed(name: string, changes: Change[]): Changeset {
    const cs = changeset(name, changes);
    cs.status = "committed";
    return cs;
  }

  it("keeps a committed changeset's adds as adds, so its unplanned element is still reported", async () => {
    const builtChanges = [addEl(FN), addEl(OP), addEl(HELPER), addRel(OP, "realizes", FN)];
    const graph = await ChangesetGraph.build(committedBase(builtChanges), committed("as-built", builtChanges));

    expect(graph.alreadyInBase()).toEqual({ elements: [], relationships: [] });
    expect(graph.changedElements().map((e) => e.id).sort()).toEqual([FN, OP, HELPER].sort());
    expect(graph.changedRelationships()).toHaveLength(1);

    const plan = planFromChangeset(changeset("plan", [addEl(FN), addEl(OP), addRel(OP, "realizes", FN)]));
    const report = verifyChangeset(plan, builtFromGraph(graph));
    expect(report.elements.unplanned.map((u) => u.id)).toEqual([HELPER]);
    expect(report.summary.elements).toMatchObject({ matched: 2, missing: 0, unplanned: 1 });
    expect(report.relationships.matched).toHaveLength(1);
  });

  it("still counts a staged changeset's adds the base already has as alreadyInBase", async () => {
    const builtChanges = [addEl(FN), addEl(OP), addRel(OP, "realizes", FN)];
    const graph = await ChangesetGraph.build(committedBase(builtChanges), changeset("plan", builtChanges));
    expect(graph.alreadyInBase().elements.map((e) => e.id).sort()).toEqual([FN, OP].sort());
    expect(graph.alreadyInBase().relationships).toHaveLength(1);
    expect(graph.changedElements()).toEqual([]);
    expect(graph.changedRelationships()).toEqual([]);
  });
});

describe("unverifiable planned changes (D1)", () => {
  /** Extraction that sees the application layer only, and no relationship into motivation. */
  const appOnly: ObservabilityCheck = {
    element: (e) => (e.layer === "application" ? { observable: true } : { observable: false, reason: `no ${e.layer} rule` }),
    relationship: (s, _p, t) =>
      s.layer === "application" && t.layer === "application" ? { observable: true } : { observable: false, reason: "no edge" },
  };
  const GOAL = "motivation.goal.faster-checkout";

  it("counts what extraction can't see in no other category, and still reports what it can see as missing", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl(GOAL), addEl(FN), addEl(SVC), addRel(FN, "realizes", GOAL), addRel(FN, "serves", SVC)])
    );

    const matched = verifyChangeset(plan, await asBuilt([addEl(FN), addEl(SVC), addRel(FN, "serves", SVC)]), { observability: appOnly });
    expect(matched.elements.unverifiable).toEqual([
      { planned: GOAL, layer: "motivation", type: "goal", name: "faster-checkout", op: "add", reason: "no motivation rule" },
    ]);
    expect(matched.relationships.unverifiable.map((u) => u.planned.predicate)).toEqual(["realizes"]);
    expect(matched.summary.elements).toMatchObject({ planned: 3, matched: 2, missing: 0, unverifiable: 1 });
    expect(confidenceOf(matched).because.join(" ")).toContain("2 planned change(s) extraction can't see");

    const partial = verifyChangeset(plan, await asBuilt([addEl(FN)]), { observability: appOnly });
    expect(partial.elements.missing.map((m) => m.planned)).toEqual([SVC]);
    expect(partial.relationships.missing.map((m) => m.planned.predicate)).toEqual(["serves"]);

    // Without the check (a hand-written as-built side), everything planned counts.
    const unobserved = verifyChangeset(plan, await asBuilt([addEl(FN), addEl(SVC), addRel(FN, "serves", SVC)]));
    expect(unobserved.elements.missing.map((m) => m.planned)).toEqual([GOAL]);
  });

  it("matches an unobservable element the build does have, as usual", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(GOAL), addEl(FN)]));
    const report = verifyChangeset(plan, await asBuilt([addEl(GOAL), addEl(FN)]), { observability: appOnly });
    expect(report.elements.matched).toHaveLength(2);
    expect(report.elements.unverifiable).toEqual([]);
  });

  it("treats planned deletions and updates of what extraction can't see as unverifiable", async () => {
    const base = [addEl(GOAL, { attributes: { priority: "low" } }), addEl(FN)];
    const plan = planFromChangeset(
      changeset("plan", [updEl(GOAL, { attributes: { priority: "low" } }, { attributes: { priority: "high" } }), delEl(FN)])
    );
    const report = verifyChangeset(plan, await asBuilt(base), { observability: appOnly });
    expect(report.elements.unverifiable.map((u) => u.planned)).toEqual([GOAL]);
    expect(report.elements.deletionsNotDone).toEqual([{ planned: FN, built: FN }]);
  });

  it("compares an operation's path whatever its parameters are named, and its method ignoring case", async () => {
    const op = (path: string, method: string) =>
      addEl(OP, { attributes: { operationId: "getPets", summary: "Pets", tags: "pets", http_method: method, http_path: path } });
    const built = await asBuilt([op("/owners/{ownerId}/pets/{petId}", "GET")]);
    for (const [path, method] of [
      ["/owners/{}/pets/{}", "get"],
      ["/owners/{param}/pets/{param}/", "GET"],
      ["/owners/:id/pets/:pet", "Get"],
    ]) {
      const report = verifyChangeset(planFromChangeset(changeset("plan", [op(path, method)])), built);
      expect(report.elements.divergent).toEqual([]);
      expect(report.elements.missing).toEqual([]);
    }
    const other = verifyChangeset(planFromChangeset(changeset("plan", [op("/owners/{}/visits", "GET")])), built);
    expect(other.elements.divergent[0].fields.map((f) => f.field)).toEqual(["attributes.http_path"]);
  });

  it("says so when nothing in the plan can be checked", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(GOAL)]));
    const report = verifyChangeset(plan, await asBuilt([]), { observability: appOnly });
    expect(report.summary.elements).toMatchObject({ planned: 1, matched: 0, missing: 0, unverifiable: 1 });
    expect(report).not.toHaveProperty("verdict");
  });
});

describe("values extraction made up are not compared (#1349)", () => {
  const plan = () =>
    planFromChangeset(
      changeset("plan", [addEl(OP, { attributes: { http_method: "GET", http_path: "/orders/export", operationId: "exportOrders", summary: "Export orders", tags: "orders" } })])
    );
  const built = () =>
    asBuilt([addEl(OP, { attributes: { http_method: "GET", http_path: "/orders/export", operationId: "get-orders-export", summary: "GET /orders/export", tags: "orders" } })]);

  it("flags a planned operationId that differs from the one the code states", async () => {
    const report = verifyChangeset(plan(), await built());
    expect(report.elements.divergent.map((d) => d.fields.map((f) => f.field))).toEqual([["attributes.operationId", "attributes.summary"]]);
  });

  it("leaves the fields extraction made up out of the comparison, and says which it couldn't check", async () => {
    const report = verifyChangeset(plan(), await built(), { defaultedFields: new Map([[OP, new Map<string, unknown>([["operationId", "get-orders-export"], ["summary", "GET /orders/export"], ["tags", "orders"]])]]) });
    expect(report.elements.divergent).toEqual([]);
    expect(report.elements.matched).toHaveLength(1);
    expect(report.elements.matched[0].unverifiableFields?.map((f) => f.field)).toEqual(["attributes.operationId", "attributes.summary"]);
  });

  it("compares a field the build has since changed from the placeholder", async () => {
    const report = verifyChangeset(plan(), await built(), { defaultedFields: new Map([[OP, new Map<string, unknown>([["operationId", "was-a-placeholder"], ["summary", "GET /orders/export"]])]]) });
    expect(report.elements.divergent.map((d) => d.fields.map((f) => f.field))).toEqual([["attributes.operationId"]]);
  });
});

describe("symbol evidence and source-reference hints (#1429, #1253)", () => {
  const SCHEMA = "data-model.objectschema.text-edit";
  const declared = () => ({ file: "src/text_edits.py", symbol: "parse_text_edits", line: 12 });

  it("keeps an adopted element whose symbol is in the build out of missing, with its links (#1429)", async () => {
    const plan = planFromChangeset(
      changeset("plan", [
        addEl(SCHEMA, { file: "src/text_edits.py", symbol: "parse_text_edits" }),
        addEl(FN),
        addRel(FN, "accesses", SCHEMA),
      ])
    );
    const observed: ObservabilityCheck = { element: () => ({ observable: true }), relationship: () => ({ observable: true }) };
    const report = verifyChangeset(plan, await asBuilt([addEl(FN)]), { observability: observed, declaredSymbol: (e) => (e.id === SCHEMA ? declared() : null) });
    expect(report.elements.missing).toHaveLength(0);
    expect(report.elements.unverifiable[0]).toMatchObject({ planned: SCHEMA, declaredSymbol: { symbol: "parse_text_edits", line: 12 } });
    expect(report.relationships.missing).toHaveLength(0);
    expect(report.relationships.unverifiable).toHaveLength(1);
    expect(report.summary.elements.missing).toBe(0);
  });

  it("still reports it missing when the build has no such symbol", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(SCHEMA, { file: "src/text_edits.py", symbol: "parse_text_edits" })]));
    const observed: ObservabilityCheck = { element: () => ({ observable: true }), relationship: () => ({ observable: true }) };
    const report = verifyChangeset(plan, await asBuilt([]), { observability: observed, declaredSymbol: () => null });
    expect(report.elements.missing.map((m) => m.planned)).toEqual([SCHEMA]);
  });

  it("says a missing element has no source reference, and how to give it one (#1253)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN)]));
    const report = verifyChangeset(plan, await asBuilt([]));
    expect(report.elements.missing[0].reason).toContain("no source reference");
    expect(report.elements.missing[0].reason).toContain("model_update");
    const withFile = verifyChangeset(planFromChangeset(changeset("plan", [addEl(FN, { file: "src/a.ts" })])), await asBuilt([]));
    expect(withFile.elements.missing[0].reason).not.toContain("no source reference");
  });

  it("says a link the build doesn't show has an end with no source reference (#1253)", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl(FN, { file: "src/a.ts" }), addEl(SVC), addRel(FN, "serves", SVC)])
    );
    const report = verifyChangeset(plan, await asBuilt([addEl(FN, { file: "src/a.ts" }), addEl(SVC)]));
    expect(report.relationships.unverifiable[0].reason).toContain(`${SVC} has no source reference`);
  });
});

describe("applyCallPaths (#1464)", () => {
  const A = "application.applicationfunction.index-first";
  const B = "application.applicationfunction.settle-index-counts";
  const C = "application.applicationfunction.unrelated";

  async function run(find: (pairs: unknown[]) => Promise<Array<string[] | null>>) {
    const plan = planFromChangeset(
      changeset("plan", [
        addEl(A, { file: "src/a.ts", symbol: "indexFirst" }),
        addEl(B, { file: "src/b.ts", symbol: "settle" }),
        addEl(C, { file: "src/c.ts", symbol: "unrelated" }),
        addRel(A, "depends-on", B),
        addRel(A, "depends-on", C),
      ])
    );
    const built = await asBuilt([
      addEl(A, { file: "src/a.ts", symbol: "indexFirst" }),
      addEl(B, { file: "src/b.ts", symbol: "settle" }),
      addEl(C, { file: "src/c.ts", symbol: "unrelated" }),
    ]);
    const report = verifyChangeset(plan, built);
    // Both ends are built, and nothing read the code yet: to check, not missing (#2803).
    expect(report.relationships.unverifiable.map((u) => u.notFoundInBuild)).toEqual([true, true]);
    const moved = await applyCallPaths(report, plan, built, find as never);
    return { report, moved };
  }

  it("moves a link not found in the build whose ends the code graph connects into callPathsToCheck, with the path, and reworks the counts", async () => {
    const { report, moved } = await run(async (pairs) =>
      (pairs as Array<{ to: { symbol: string } }>).map((p) => (p.to.symbol === "settle" ? ["src/a.ts#indexFirst", "src/a.ts#closure", "src/b.ts#settle"] : null))
    );
    expect(moved).toBe(1);
    expect(report.relationships.unverifiable.map((m) => m.planned.target)).toEqual([C]);
    expect(report.relationships.callPathsToCheck![0]).not.toHaveProperty("notFoundInBuild");
    expect(report.relationships.callPathsToCheck).toEqual([
      expect.objectContaining({ planned: { source: A, predicate: "depends-on", target: B }, path: ["src/a.ts#indexFirst", "src/a.ts#closure", "src/b.ts#settle"] }),
    ]);
    expect(report.summary.relationships).toMatchObject({ planned: 2, missing: 0, unverifiable: 1, notFoundInBuild: 1, callPathsToCheck: 1 });
    expect(report).not.toHaveProperty("verdictText");
    const compact = compactVerifyReport(report as never);
    expect(compact.callPathsToCheck?.[0]).toContain("src/a.ts#closure");
    expect(compact.callPathsToCheckNote).toContain("Not missing");
  });

  it("changes nothing when no path is found", async () => {
    const { report, moved } = await run(async (pairs) => pairs.map(() => null));
    expect(moved).toBe(0);
    expect(report.relationships.unverifiable).toHaveLength(2);
    expect(report.relationships.callPathsToCheck).toBeUndefined();
  });
});

describe("applyCallPaths to a module element (#2479)", () => {
  const CALLER = "application.applicationfunction.normalize-tool-arguments";
  const MODULE = "application.applicationcomponent.argument-vocabulary";
  const OTHER = "application.applicationfunction.concept-target";

  async function run(
    find: (pairs: unknown[]) => Promise<Array<string[] | null>>,
    others: string[] = [],
    options: { predicate?: string; moduleSymbol?: string | null; otherSymbol?: string } = {}
  ) {
    const edits = [
      addEl(CALLER, { file: "src/strict-schema.ts", symbol: "normalizeToolArguments" }),
      // The element is the module, sourced to one symbol of it (or to the whole file, with no symbol).
      addEl(MODULE, { file: "src/argument-vocabulary.ts", ...(options.moduleSymbol === null ? {} : { symbol: options.moduleSymbol ?? "sharedArgument" }) }),
      ...others.map((id) => addEl(id, { file: "src/argument-vocabulary.ts", symbol: options.otherSymbol ?? "conceptTarget" })),
    ];
    const plan = planFromChangeset(changeset("plan", [...edits, addRel(CALLER, options.predicate ?? "depends-on", MODULE)]));
    const built = await asBuilt(edits);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.unverifiable).toHaveLength(1);
    const moved = await applyCallPaths(report, plan, built, find as never);
    return { report, moved };
  }

  const viaOtherExport = async (pairs: unknown[]) =>
    (pairs as Array<{ toAnyInFile?: boolean }>).map((p) =>
      p.toAnyInFile ? ["src/strict-schema.ts#normalizeToolArguments", "src/argument-vocabulary.ts#conceptTarget"] : null
    );

  it("lists a link whose caller reaches another export of the target's file under callPathsToCheck, not as missing", async () => {
    const { report, moved } = await run(viaOtherExport);
    expect(moved).toBe(1);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.callPathsToCheck).toEqual([
      expect.objectContaining({
        planned: { source: CALLER, predicate: "depends-on", target: MODULE },
        toFile: "src/argument-vocabulary.ts",
        path: ["src/strict-schema.ts#normalizeToolArguments", "src/argument-vocabulary.ts#conceptTarget"],
      }),
    ]);
    const reason = report.relationships.callPathsToCheck![0].reason;
    expect(reason).toContain("another symbol of src/argument-vocabulary.ts");
    expect(reason).toContain("it names sharedArgument");
    expect(reason).toContain("If the element stands for the module, the link holds");
    expect(report.summary.relationships).toMatchObject({ missing: 0, callPathsToCheck: 1 });
  });

  it("names the other element that names the symbol reached, since the call may be its link", async () => {
    const { report } = await run(viaOtherExport, [OTHER]);
    expect(report.relationships.callPathsToCheck![0].reason).toContain(`also named by ${OTHER}`);
  });

  it("asks for a path to any symbol of the file only after the symbol itself has none, and not for a file's own symbols", async () => {
    const asked: Array<{ toAnyInFile?: boolean }> = [];
    const { report } = await run(async (pairs) => {
      asked.push(...(pairs as Array<{ toAnyInFile?: boolean }>));
      return pairs.map(() => null);
    });
    expect(asked.map((p) => !!p.toAnyInFile)).toEqual([false, true]);
    // Nothing reached: the link stays listed to check, as before.
    expect(report.relationships.unverifiable).toHaveLength(1);
    expect(report.relationships.callPathsToCheck).toBeUndefined();
  });

  it("looks past the named symbol only for a depends-on: any other link stays not found in the build (#2485 review)", async () => {
    const { report, moved } = await run(viaOtherExport, [], { predicate: "serves" });
    expect(moved).toBe(0);
    expect(report.relationships.unverifiable).toHaveLength(1);
    expect(report.relationships.callPathsToCheck).toBeUndefined();
  });

  it("treats an element sourced to a whole file, with no symbol, as the module: any symbol of the file is a path to check", async () => {
    const asked: Array<{ to: { file: string; symbol: string }; toAnyInFile?: boolean }> = [];
    const { report, moved } = await run(
      async (pairs) => {
        asked.push(...(pairs as typeof asked));
        return (pairs as typeof asked).map(() => ["src/strict-schema.ts#normalizeToolArguments", "src/argument-vocabulary.ts#conceptTarget"]);
      },
      [],
      { moduleSymbol: null }
    );
    expect(moved).toBe(1);
    // The only search is the file's: there is no symbol to ask for first.
    expect(asked).toEqual([expect.objectContaining({ toAnyInFile: true, to: { file: "src/argument-vocabulary.ts", symbol: "" } })]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.callPathsToCheck![0]).toMatchObject({ toFile: "src/argument-vocabulary.ts" });
    expect(report.relationships.callPathsToCheck![0].reason).not.toContain("it names");
  });

  it("keeps what the first search found when the search for the rest of the file fails, and says so", async () => {
    const OTHER_CALLER = "application.applicationfunction.second-caller";
    const edits = [
      addEl(CALLER, { file: "src/strict-schema.ts", symbol: "normalizeToolArguments" }),
      addEl(OTHER_CALLER, { file: "src/other.ts", symbol: "other" }),
      addEl(MODULE, { file: "src/argument-vocabulary.ts", symbol: "sharedArgument" }),
    ];
    const plan = planFromChangeset(changeset("plan", [...edits, addRel(CALLER, "depends-on", MODULE), addRel(OTHER_CALLER, "depends-on", MODULE)]));
    const built = await asBuilt(edits);
    const report = verifyChangeset(plan, built);
    const find = async (pairs: unknown[]) => {
      if ((pairs as Array<{ toAnyInFile?: boolean }>).some((p) => p.toAnyInFile)) throw new Error("graph went away");
      // Only the first caller has a direct path to the symbol the element names.
      return (pairs as Array<{ from: { file: string } }>).map((p) => (p.from.file === "src/strict-schema.ts" ? ["a#x", "b#sharedArgument"] : null));
    };
    const moved = await applyCallPaths(report, plan, built, find as never);
    expect(moved).toBe(1);
    expect(report.relationships.callPathsToCheck).toHaveLength(1);
    expect(report.relationships.unverifiable).toHaveLength(1);
    expect(report.notes.join("\n")).toContain("graph went away");
  });

  it("finds the other element that names a method reached by its simple name", async () => {
    const { report } = await run(
      async (pairs) => (pairs as Array<{ toAnyInFile?: boolean }>).map((p) => (p.toAnyInFile ? ["src/strict-schema.ts#normalizeToolArguments", "src/argument-vocabulary.ts#conceptTarget"] : null)),
      [OTHER],
      { otherSymbol: "Vocabulary.conceptTarget" }
    );
    expect(report.relationships.callPathsToCheck![0].reason).toContain(`also named by ${OTHER}`);
  });

  it("keeps a path to the target's own symbol a plain call path", async () => {
    const { report } = await run(async (pairs) => pairs.map(() => ["src/strict-schema.ts#normalizeToolArguments", "src/argument-vocabulary.ts#sharedArgument"]));
    expect(report.relationships.callPathsToCheck![0]).not.toHaveProperty("toFile");
  });
});

describe("verifyAgainstCode (#1465)", () => {
  const A = "application.applicationfunction.index-first";
  const B = "application.applicationfunction.settle-index-counts";
  const C = "application.applicationfunction.moved-away";
  const D = "application.applicationfunction.no-source";

  const plan = () =>
    planFromChangeset(
      changeset("landed-plan", [
        addEl(A, { file: "src/a.ts", symbol: "indexFirst" }),
        addEl(B, { file: "src/b.ts", symbol: "settle" }),
        addEl(C, { file: "src/c.ts", symbol: "movedAway" }),
        addEl(D),
        addRel(A, "depends-on", B),
        addRel(A, "depends-on", C),
        addRel(A, "depends-on", D),
      ])
    );

  it("reports, per planned element and link, what the code shows, without a verdict", async () => {
    const report = await verifyAgainstCode(plan(), {
      inFile: lacks,
      symbols: async (sites) =>
        sites.map((s) =>
          s.symbol === "movedAway"
            ? { exact: null, elsewhere: ["src/utils/c.ts#movedAway"] }
            : { exact: { file: s.file, symbol: s.symbol, line: 4 }, elsewhere: [] }
        ),
      paths: async (pairs) => pairs.map((p) => (p.to.symbol === "settle" ? ["src/a.ts#indexFirst", "src/a.ts#closure", "src/b.ts#settle"] : null)),
    });
    expect(report.summary.elements).toEqual({ found: 2, elsewhere: 1, absent: 0, notChecked: 1 });
    expect(report.elements.find((e) => e.planned === C)).toMatchObject({ found: "elsewhere", candidates: ["src/utils/c.ts#movedAway"] });
    expect(report.elementsNotChecked).toEqual([expect.objectContaining({ planned: D })]);
    expect(report.summary.relationships).toEqual({ direct: 0, throughCalls: 1, none: 1, notChecked: 1 });
    expect(report.relationships[0]).toMatchObject({ reach: "throughCalls", path: ["src/a.ts#indexFirst", "src/a.ts#closure", "src/b.ts#settle"] });
    expect(report.relationshipsNotChecked[0].reason).toContain(D);
    expect(report).not.toHaveProperty("verdict");
    expect(report.note).toContain("not a verdict");
  });

  it("calls a one-call path direct", async () => {
    const report = await verifyAgainstCode(plan(), {
      inFile: lacks,
      symbols: async (sites) => sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: null }, elsewhere: [] })),
      paths: async (pairs) => pairs.map((p) => [`${p.from.file}#${p.from.symbol}`, `${p.to.file}#${p.to.symbol}`]),
    });
    expect(report.summary.relationships).toMatchObject({ direct: 2, throughCalls: 0 });
  });
});

describe("verifyAgainstCode for links the code graph can't see (#2102)", () => {
  const VIEW = "ux.view.orders";
  const SUB = "ux.subview.empty-state";
  const HOOK = "ux.dataconfig.use-things";
  const FN = "application.applicationfunction.caller";
  const found = async (sites: Array<{ file: string; symbol: string }>) =>
    sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: 1 }, elsewhere: [] }));
  const none = async (pairs: unknown[]) => pairs.map(() => null);
  const plan = () =>
    planFromChangeset(
      changeset("ui-plan", [
        addEl(VIEW, { file: "ux/Orders.tsx", symbol: "Orders" }),
        addEl(SUB, { file: "ux/EmptyState.tsx", symbol: "EmptyState" }),
        addEl(HOOK, { file: "ux/hooks.ts", symbol: "useThings" }),
        addEl(FN, { file: "ux/Caller.tsx", symbol: "Caller" }),
        addRel(VIEW, "composes", SUB),
        addRel(FN, "binds-to", HOOK),
      ])
    );

  it("lists a link no code edge maps to as not checked, not as reach none", async () => {
    const coverage = {
      relationship: (_s: unknown, predicate: string) =>
        predicate === "composes" ? { observable: false, reason: "the cbm edge mapping turns no code edge into ux.view composes ux.subview" } : { observable: true },
    };
    const report = await verifyAgainstCode(plan(), { inFile: lacks, symbols: found, paths: none }, { coverage: coverage as never });
    expect(report.relationshipsNotChecked.filter((n) => n.planned.predicate === "composes")).toEqual([
      expect.objectContaining({ planned: expect.objectContaining({ source: VIEW, target: SUB }), reason: expect.stringContaining("turns no code edge") }),
    ]);
    expect(report.relationships.map((r) => r.planned.predicate)).not.toContain("composes");
    expect(report.summary.relationships.notChecked).toBeGreaterThanOrEqual(1);
  });

  it("still probes a link only a call suggests, and reads a found path as evidence", async () => {
    const coverage = { relationship: () => ({ observable: false, inferredFromCall: true, reason: "a guess from a call" }) };
    const report = await verifyAgainstCode(plan(), {
      inFile: lacks, symbols: found,
      paths: async (pairs) => pairs.map((p) => [`${p.from.file}#${p.from.symbol}`, `${p.to.file}#${p.to.symbol}`]),
    }, { coverage: coverage as never });
    expect(report.summary.relationships).toMatchObject({ direct: 2, none: 0, notChecked: 0 });
  });

  it("marks a link to a hook not checked when no call path is found, since the graph holds no calls to hooks", async () => {
    const report = await verifyAgainstCode(plan(), { inFile: lacks, symbols: found, paths: none });
    const hook = report.relationshipsNotChecked.find((n) => n.planned.target === HOOK);
    expect(hook?.reason).toContain("hook");
    expect(report.relationships.find((r) => r.planned.target === HOOK)).toBeUndefined();
    // A non-hook link with no path stays none.
    expect(report.relationships.find((r) => r.planned.target === SUB)).toMatchObject({ reach: "none" });
  });

  it("keeps a hook link's call path when one is found", async () => {
    const report = await verifyAgainstCode(plan(), {
      inFile: lacks, symbols: found,
      paths: async (pairs) => pairs.map((p) => [`${p.from.file}#${p.from.symbol}`, `${p.to.file}#${p.to.symbol}`]),
    });
    expect(report.relationships.find((r) => r.planned.target === HOOK)).toMatchObject({ reach: "direct" });
  });
});

describe("verifyAgainstCode for a change the code graph can't read (#1965)", () => {
  const ROLE = "technology.node.web-role";
  const WORKFLOW = "technology.node.deploy-workflow";
  const TASK = "technology.node.no-file";

  const plan = () =>
    planFromChangeset(
      changeset("config-plan", [
        addEl(ROLE, { file: "ansible/roles/web/tasks/main.yml" }),
        addEl(WORKFLOW, { file: ".github/workflows/deploy.yml" }),
        addEl(TASK),
        addRel(ROLE, "depends-on", WORKFLOW),
      ])
    );
  const probe = {
    inFile: lacks,
    symbols: async () => [],
    paths: async () => [],
  };

  it("lists each element by the file to read, and says it is not drift", async () => {
    const report = await verifyAgainstCode(plan(), probe);
    expect(report.summary.elements).toEqual({ found: 0, elsewhere: 0, absent: 0, notChecked: 3 });
    expect(report.elementsNotChecked.find((e) => e.planned === ROLE)).toMatchObject({
      files: ["ansible/roles/web/tasks/main.yml"],
      reason: expect.stringContaining("names ansible/roles/web/tasks/main.yml but no symbol"),
    });
    expect(report.toRead).toEqual([
      { file: "ansible/roles/web/tasks/main.yml", elements: [ROLE] },
      { file: ".github/workflows/deploy.yml", elements: [WORKFLOW] },
    ]);
    expect(report.noSourceFile).toEqual([TASK]);
    const guidance = [report.interpret.rule, ...report.interpret.start].join("\n");
    expect(guidance).toContain("could look up none of this plan");
    expect(guidance).toContain("not drift and not missing");
    expect(guidance).toContain("Read each file in toRead (2)");
    // The way to settle it: references set from what was read, with no as-built changeset.
    expect(guidance).toContain("changeset_adopt_source_references");
    expect(guidance).toContain("no against is needed");
  });

  it("does not call a symbol absent from a file the graph holds no code for (a workflow's job)", async () => {
    const withSymbol = planFromChangeset(changeset("job-plan", [addEl(WORKFLOW, { file: ".github/workflows/deploy.yml", symbol: "deploy" })]));
    const report = await verifyAgainstCode(withSymbol, {
      inFile: lacks,
      symbols: async () => [{ exact: null, elsewhere: [], fileHoldsNoCode: true }],
      paths: async () => [],
    });
    expect(report.summary.elements).toEqual({ found: 0, elsewhere: 0, absent: 0, notChecked: 1 });
    expect(report.elements).toEqual([]);
    expect(report.toRead).toEqual([{ file: ".github/workflows/deploy.yml", elements: [WORKFLOW] }]);
    expect(report.elementsNotChecked[0].reason).toContain("holds no code symbols for .github/workflows/deploy.yml");
  });

  it("says an intent element with no file is to be checked by its links, not given a source reference", async () => {
    const report = await verifyAgainstCode(plan(), probe);
    expect(report.interpret.start.join(" ")).toContain("an intent element (motivation, business, product) has no file");
  });

  it("says nothing about reading files when everything was looked up", async () => {
    const found = planFromChangeset(changeset("code-plan", [addEl("application.applicationfunction.a", { file: "src/a.ts", symbol: "a" })]));
    const report = await verifyAgainstCode(found, {
      inFile: lacks,
      symbols: async (sites) => sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: 1 }, elsewhere: [] })),
      paths: async () => [],
    });
    expect(report.toRead).toBeUndefined();
    expect(report.interpret.start.join(" ")).not.toContain("toRead");
  });
});

describe("verifyAgainstCode with test sketches (#1684)", () => {
  const FILE = "tests/hooks.test.ts";
  const SEEN = "testing.testcasesketch.reads-hooks-json";
  const RENAMED = "testing.testcasesketch.renamed-test";
  const OTHER = "testing.testcasesketch.python-test";
  const FN = "application.applicationfunction.read-hooks";
  const plan = () =>
    planFromChangeset(
      changeset("sketches", [
        addEl(SEEN, { file: FILE, symbol: "plugin > reads hooks.json" }),
        addEl(RENAMED, { file: FILE, symbol: "plugin > was renamed" }),
        addEl(OTHER, { file: "tests/test_hooks.py", symbol: "test_reads" }),
        addEl(FN, { file: "src/hooks.ts", symbol: "readHooks" }),
        addRel(SEEN, "tests", FN),
        addRel(FN, "depends-on", FN),
      ])
    );

  it("looks a sketch up by file and title among the cases read, never as a symbol", async () => {
    const looked: string[] = [];
    const report = await verifyAgainstCode(plan(), {
      inFile: lacks,
      symbols: async (sites) => {
        looked.push(...sites.map((s) => s.symbol));
        return sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: 1 }, elsewhere: [] }));
      },
      paths: async (pairs) => pairs.map(() => ["a", "b"]),
      testTitles: async (files) => (files.includes(FILE) ? { [FILE]: { cases: ["plugin > reads hooks.json"], suites: ["plugin"] } } : {}),
    });
    // A Python sketch is a symbol the graph holds: looked up like any element (#2103).
    expect(looked.sort()).toEqual(["readHooks", "test_reads"]);
    expect(report.elements.find((e) => e.planned === SEEN)).toMatchObject({ found: "found" });
    expect(report.elements.some((e) => e.found === "absent" || e.found === "elsewhere")).toBe(false);
    const notChecked = Object.fromEntries(report.elementsNotChecked.map((e) => [e.planned, e.reason]));
    expect(notChecked[RENAMED]).toContain("none of its 1 test cases has this title");
    expect(OTHER in notChecked).toBe(false);
    expect(report.elements.find((e) => e.planned === OTHER)).toMatchObject({ found: "found" });
    expect(report.summary.elements).toEqual({ found: 3, elsewhere: 0, absent: 0, notChecked: 1 });
    // A link with a test case at an end can't be asked of the graph: not checked, not "none".
    expect(report.relationshipsNotChecked).toEqual([expect.objectContaining({ planned: expect.objectContaining({ source: SEEN }) })]);
    expect(report.summary.relationships.notChecked).toBe(1);
  });

  it("checks a tests link against the calls the case makes, with the line (#2398)", async () => {
    const probe = (calls: Array<{ file: string; title: string; callee: string; calleeQn: string; calleeFile: string | null; line: number | null; by: "byName" | "byLine" | "byFile" }>) => ({
      inFile: lacks,
      symbols: async (sites: Array<{ file: string; symbol: string }>) => sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: 1 }, elsewhere: [] })),
      paths: async (pairs: unknown[]) => pairs.map(() => ["a", "b"]),
      testTitles: async () => ({ [FILE]: { cases: ["plugin > reads hooks.json"], suites: ["plugin"] } }),
      testCalls: async () => calls,
    });
    const hit = await verifyAgainstCode(plan(), probe([{ file: FILE, title: "plugin > reads hooks.json", callee: "readHooks", calleeQn: "proj.src.hooks.readHooks", calleeFile: "src/hooks.ts", line: 42, by: "byName" }]));
    expect(hit.relationships.find((r) => r.planned.source === SEEN)).toMatchObject({ reach: "direct", line: 42 });
    expect(hit.relationshipsNotChecked.some((r) => r.planned.source === SEEN)).toBe(false);
    // No call to the tested symbol: still read the test, never "none".
    const miss = await verifyAgainstCode(plan(), probe([{ file: FILE, title: "plugin > reads hooks.json", callee: "other", calleeQn: "proj.src.hooks.other", calleeFile: "src/hooks.ts", line: 9, by: "byName" }]));
    expect(miss.relationships.some((r) => r.planned.source === SEEN)).toBe(false);
    expect(miss.relationshipsNotChecked.find((r) => r.planned.source === SEEN)?.reason).toContain("read the test for the call");
    // A call the graph gave the case by its file alone says nothing of this case, and another class's method of the name isn't the tested one.
    const byFile = await verifyAgainstCode(plan(), probe([{ file: FILE, title: "plugin > reads hooks.json", callee: "readHooks", calleeQn: "proj.src.hooks.readHooks", calleeFile: "src/hooks.ts", line: null, by: "byFile" }]));
    expect(byFile.relationships.some((r) => r.planned.source === SEEN)).toBe(false);
  });

  it("offers the titles no sketch names as a renamed test's candidates (#2375)", async () => {
    const probe = (cases: string[]) => ({
      inFile: lacks,
      symbols: async (sites: Array<{ file: string; symbol: string }>) => sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: 1 }, elsewhere: [] })),
      paths: async (pairs: unknown[]) => pairs.map(() => ["a", "b"]),
      testTitles: async () => ({ [FILE]: { cases, suites: [] as string[] } }),
    });
    // The one title no sketch names, beside the one sketch whose title is gone.
    const lone = await verifyAgainstCode(plan(), probe(["plugin > reads hooks.json", "plugin > something else entirely"]));
    const entry = lone.elementsNotChecked.find((e) => e.planned === RENAMED);
    expect(entry?.renamedTo).toEqual([{ file: FILE, symbol: "plugin > something else entirely", why: "only-unpaired" }]);
    expect(entry?.reason).toContain("may be it renamed");
    // A case a sketch already pairs with (as a trailing match) is not offered as another sketch's rename.
    const trailing = await verifyAgainstCode(plan(), probe(["plugin > reads hooks.json", "plugin > was renamed > a"].slice(0, 1)));
    expect(trailing.elementsNotChecked.find((e) => e.planned === RENAMED)?.renamedTo).toBeUndefined();
    // Two unnamed titles and none near: nothing is guessed.
    const many = await verifyAgainstCode(plan(), probe(["plugin > reads hooks.json", "x one", "y two"]));
    const none = many.elementsNotChecked.find((e) => e.planned === RENAMED);
    expect(none?.renamedTo).toBeUndefined();
    expect(none?.reason).toContain("a renamed test and a deleted one all read this way");
  });

  it("lists every sketch as not checked when the analyzer can't read test titles", async () => {
    const report = await verifyAgainstCode(plan(), {
      inFile: lacks,
      symbols: async (sites) => sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: 1 }, elsewhere: [] })),
      paths: async (pairs) => pairs.map(() => null),
    });
    expect(report.summary.elements).toMatchObject({ absent: 0, elsewhere: 0, notChecked: 2, found: 2 });
  });
});

describe("confidenceOf", () => {
  const counts = (over: Record<string, number> = {}) => ({ unverifiable: 0, probable: 0, ...over });
  const summary = (e = {}, r = {}) => ({ elements: counts(e), relationships: counts(r) }) as never;

  it("is high when nothing is left for the agent to confirm", () => {
    expect(confidenceOf({ summary: summary() })).toEqual({ level: "high", because: [] });
  });

  it("is medium, and says why, with probable matches and items to check", () => {
    const c = confidenceOf({ summary: summary({ probable: 2 }, { unverifiable: 1, callPathsToCheck: 3 }) });
    expect(c.level).toBe("medium");
    expect(c.because).toHaveLength(3);
  });

  it("is medium when extraction's blind spots were not applied, with its reason", () => {
    const c = confidenceOf({ summary: summary(), extraction: { applied: false, reason: "no record here" } });
    expect(c.level).toBe("medium");
    expect(c.because[0]).toContain("no record here");
  });

  it("is low when the report carries a warning", () => {
    const c = confidenceOf({ summary: summary(), warning: "code index is stale" });
    expect(c.level).toBe("low");
    expect(c.because[0]).toContain("stale");
  });
});

describe("what extraction can't see goes to the agent, not into missing (#1757, #1719, #1728, #1760)", () => {
  const UPDATED_OP = "api.operation.get-runners-connect";
  const GOAL = "motivation.goal.faster-checkout";
  const everything: ObservabilityCheck = {
    element: () => ({ observable: true }),
    relationship: () => ({ observable: true }),
    field: (_e, f) => f === "name",
  };

  it("an update of fields extraction never writes, with no as-built card, is unverifiable (#1757)", async () => {
    const plan = planFromChangeset(
      changeset("plan", [
        updEl(UPDATED_OP, { attributes: { summary: "old" } }, { attributes: { summary: "new" } }),
        addRel(UPDATED_OP, "realizes", GOAL),
      ])
    );
    const report = verifyChangeset(plan, await asBuilt([]), { observability: everything });
    expect(report.elements.missing).toHaveLength(0);
    expect(report.elements.unverifiable.map((u) => u.planned)).toEqual([UPDATED_OP]);
    expect(report.elements.unverifiable[0].reason).toContain("attributes.summary");
    expect(report.relationships.missing).toHaveLength(0);
    expect(report.relationships.unverifiable).toHaveLength(1);
  });

  it("an update of a field extraction does write stays missing when the build lacks the element", async () => {
    const plan = planFromChangeset(changeset("plan", [updEl(UPDATED_OP, { name: "a" }, { name: "b" })]));
    const report = verifyChangeset(plan, await asBuilt([]), { observability: everything });
    expect(report.elements.missing.map((m) => m.planned)).toEqual([UPDATED_OP]);
  });

  it("against the base, an add whose source reference names a symbol in the code is unverifiable, not missing (#1719)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN, { file: "src/a.ts", symbol: "exportOrders" })]));
    const report = verifyChangeset(plan, await asBuilt([]), {
      againstBase: true,
      declaredSymbol: () => ({ file: "src/a.ts", symbol: "exportOrders", line: 3 }),
    });
    expect(report.elements.missing).toHaveLength(0);
    expect(report.elements.unverifiable[0].reason).toContain("base model can't hold a staged plan's adds");
  });

  it("a relationship delete the plan's element delete carries out is done (#1728)", async () => {
    const plan = planFromChangeset(changeset("plan", [delEl(FN), delRel(FN, "serves", SVC)]));
    // The build lost the element but its snapshot still lists the link.
    const built = builtFromSnapshot({
      label: "built",
      elements: [{ id: SVC, layer: "application", type: "applicationservice", name: "checkout", attributes: {} }],
      relationships: [{ source: FN, predicate: "serves", target: SVC }],
    });
    const report = verifyChangeset(plan, built);
    expect(report.relationships.deletionsNotDone).toHaveLength(0);
    expect(report.relationships.matched[0].reason).toContain(FN);
  });

  it("a link into a dependsOn plan is unverifiable, naming the plan (#1760)", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(FN), addRel(FN, "serves", SVC)]));
    const report = verifyChangeset(plan, await asBuilt([addEl(FN)]), { dependencyElements: new Map([[SVC, "house-local"]]) });
    expect(report.relationships.missing).toHaveLength(0);
    expect(report.relationships.unverifiable[0].reason).toContain("house-local");
  });
});

describe("verifyAgainstCode with files the index holds stale (#2597)", () => {
  const A = "application.applicationfunction.in-stale-file";
  const B = "application.applicationfunction.in-current-file";
  const C = "application.applicationfunction.in-both";
  const REFRESH = 'codebase_index {"wait":30}';
  const stale = (...files: string[]) => ({ files: new Set(files), refresh: REFRESH, note: (touched: string[]) => `note: ${touched.join(",")}` });
  const found = async (sites: Array<{ file: string; symbol: string }>) => sites.map((s) => ({ exact: { file: s.file, symbol: s.symbol, line: 1 }, elsewhere: [] }));
  const absent = async (sites: Array<{ file: string; symbol: string }>) => sites.map(() => ({ exact: null, elsewhere: [] }));
  const plan = () =>
    planFromChangeset(
      changeset("stale-plan", [
        addEl(A, { file: "src/stale.ts", symbol: "inStale" }),
        addEl(B, { file: "src/current.ts", symbol: "inCurrent" }),
        addRel(A, "depends-on", B),
      ])
    );

  it("leaves a stale file the plan doesn't name out of the answer, and only names it", async () => {
    const asked: string[] = [];
    const report = await verifyAgainstCode(plan(), { inFile: lacks, symbols: async (s) => (asked.push(...s.map((x) => x.file)), found(s)), paths: async (p) => p.map(() => null) }, { stale: stale("src/unrelated.ts", "src/other.ts") });
    expect(report.summary.elements).toEqual({ found: 2, elsewhere: 0, absent: 0, notChecked: 0 });
    expect(report.summary.relationships).toMatchObject({ none: 1, notChecked: 0 });
    expect(report.staleIndex).toMatchObject({ refresh: REFRESH, total: 2, inPlan: { total: 0, first: [] }, outsidePlan: { total: 2, first: ["src/other.ts", "src/unrelated.ts"] } });
  });

  it("lists the plan's items in a stale file as not checked, with the refresh call, and never reads them as absent or none", async () => {
    const asked: string[] = [];
    const report = await verifyAgainstCode(plan(), { inFile: lacks, symbols: async (s) => (asked.push(...s.map((x) => x.file)), absent(s)), paths: async (p) => p.map(() => null) }, { stale: stale("src/stale.ts", "src/other.ts") });
    // The stale file's symbol is never asked of the graph; the current file's is, and is absent there.
    expect(asked).toEqual(["src/current.ts"]);
    expect(report.summary.elements).toEqual({ found: 0, elsewhere: 0, absent: 1, notChecked: 1 });
    expect(report.elementsNotChecked).toEqual([expect.objectContaining({ planned: A, kind: "staleIndex", files: ["src/stale.ts"], reason: expect.stringContaining(REFRESH) })]);
    // The link has an end only in a stale file: not looked up as a call path.
    expect(report.relationships).toEqual([]);
    expect(report.relationshipsNotChecked).toEqual([expect.objectContaining({ kind: "staleIndex", reason: expect.stringContaining(REFRESH) })]);
    expect(report.staleIndex).toMatchObject({ total: 2, inPlan: { total: 1, first: ["src/stale.ts"] }, outsidePlan: { total: 1, first: ["src/other.ts"] }, note: "note: src/stale.ts" });
    // Not a file the graph holds no symbols for: it is not in toRead, and the interpret block says to refresh.
    expect(report.toRead).toBeUndefined();
    expect(report.interpret.start.join(" ")).toContain(REFRESH);
    expect(report.interpret.start.join(" ")).toContain("neither missing nor drift");
  });

  it("looks an element with a location in a current file up there, and reads a miss as not checked when another location is stale", async () => {
    const two = planFromChangeset(changeset("two", [addEl(C, { locations: [{ file: "src/stale.ts", symbol: "inBoth" }, { file: "src/current.ts", symbol: "inBoth" }] })]));
    const hit = await verifyAgainstCode(two, { inFile: lacks, symbols: found, paths: async () => [] }, { stale: stale("src/stale.ts") });
    expect(hit.elements).toEqual([expect.objectContaining({ planned: C, found: "found", site: { file: "src/current.ts", symbol: "inBoth" } })]);
    const miss = await verifyAgainstCode(two, { inFile: lacks, symbols: absent, paths: async () => [] }, { stale: stale("src/stale.ts") });
    expect(miss.elements).toEqual([]);
    expect(miss.elementsNotChecked).toEqual([expect.objectContaining({ planned: C, kind: "staleIndex", files: ["src/stale.ts"] })]);
  });

  it("reads the plan as before when no file is stale", async () => {
    const report = await verifyAgainstCode(plan(), { inFile: lacks, symbols: found, paths: async (p) => p.map(() => null) });
    expect(report.staleIndex).toBeUndefined();
    expect(report.summary.elements).toMatchObject({ found: 2, notChecked: 0 });
  });
});
