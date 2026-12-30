/**
 * Unit tests for what changeset_verify says it did not check: a subset's own counts (#1346), a plan
 * applied before its build (#1307) and a plan that changes only descriptions (#1383).
 */

import { describe, it, expect } from "bun:test";
import { adoptVerifiedSourceReferences } from "../../../src/core/source-reference-adoption.js";
import { Changeset } from "../../../src/core/changeset.js";
import {
  checkDescriptionOnlyPlan,
  compactVerifyReport,
  confidenceOf,
  isDescriptionOnlyPlan,
  narrowVerifyReport,
  verifyChangeset,
  type BuiltElement,
  type BuiltSide,
  type CompactVerifyReport,
  type Plan,
  type PlannedElementChange,
  unreferencedPlannedAdds,
  type VerifySectionsReport,
} from "../../../src/core/changeset-verify.js";

function planned(id: string, extra: Partial<PlannedElementChange> = {}): PlannedElementChange {
  const [layer, type, ...rest] = id.split(".");
  return { id, layer, type, name: rest.join("."), attributes: {}, op: "add", ...extra };
}

function built(id: string, extra: Partial<BuiltElement> = {}): BuiltElement {
  const [layer, type, ...rest] = id.split(".");
  return { id, layer, type, name: rest.join("."), attributes: {}, ...extra };
}

function changesetSide(elements: BuiltElement[], rels: BuiltSide["relationships"] = []): BuiltSide {
  return {
    label: "as-built",
    kind: "changeset",
    elements,
    relationships: rels,
    changedElements: elements.filter((e) => e.change),
    changedRelationships: rels.filter((r) => r.change),
    notes: [],
  };
}

describe("a subset's counts (#1346)", () => {
  // Three slices: the api slice is built, the data-model slice is not.
  const plan: Plan = {
    label: "plan",
    elements: [planned("api.operation.a"), planned("api.operation.b"), planned("data-model.objectschema.c"), planned("data-model.objectschema.d")],
    relationships: [],
    notes: [],
  };
  const side = changesetSide([built("api.operation.a", { change: "added" }), built("api.operation.b", { change: "added" })]);
  const report = verifyChangeset(plan, side);

  it("the whole plan has two elements missing, and no verdict (#1579)", () => {
    expect(report).not.toHaveProperty("verdict");
    expect(report).not.toHaveProperty("verdictText");
    expect(report.summary.elements.missing).toBe(2);
  });

  it("with ids, the counts cover the subset and the whole plan's sit beside them", () => {
    const narrowed = narrowVerifyReport(report, { ids: ["api.operation.a", "api.operation.b"] });
    expect(narrowed).not.toHaveProperty("verdict");
    expect(narrowed.summary.elements).toMatchObject({ planned: 2, matched: 2, missing: 0 });
    expect(narrowed.notes[0]).toContain("For the 2 ids given");
    expect(narrowed.subset?.planned.elements).toBe(2);
    expect(narrowed.wholePlan).not.toHaveProperty("verdict");
    expect(narrowed.wholePlan?.summary.elements.missing).toBe(2);
  });

  it("with layers, a slice that is not built counts its elements as missing", () => {
    const narrowed = narrowVerifyReport(report, { layers: ["data-model"] });
    expect(narrowed.summary.elements).toMatchObject({ planned: 2, missing: 2 });
  });

  it("every planned element is in one list, so the subset counts add up to the whole", () => {
    const parts = ["api", "data-model"].map((layer) => narrowVerifyReport(report, { layers: [layer] }).summary.elements.planned);
    expect(parts[0] + parts[1]).toBe(report.summary.elements.planned);
  });

  it("layers narrows the changed-file leads too, and says the files with no element are not narrowed (#2817)", () => {
    const lead = (id: string) => ({ id, files: ["src/a.ts"], reading: "changed" as const });
    const withLeads = {
      ...report,
      onChangedFiles: [lead("api.operation.x"), lead("data-model.objectschema.y")],
      unreferencedChangedFiles: [{ file: "src/new.ts", reading: "new" as const }],
    };
    const compact = compactVerifyReport(withLeads, { layers: ["data-model"] }) as CompactVerifyReport;
    expect(compact.onChangedFiles).toMatchObject({ total: 1, first: [lead("data-model.objectschema.y")] });
    expect(compact.unreferencedChangedFiles).toMatchObject({ total: 1 });
    expect(compact.subset?.note).toContain("files no element names");
    // None of the slice's: the header leaves the leads out, and a sections call doesn't claim the plan has none.
    const none = compactVerifyReport(withLeads, { layers: ["ux"] }) as CompactVerifyReport;
    expect(none.onChangedFiles).toBeUndefined();
    const listed = compactVerifyReport(withLeads, { sections: ["onChangedFiles"], layers: ["ux"] }) as VerifySectionsReport;
    expect(JSON.stringify(listed)).not.toContain("No onChangedFiles");
  });

  it("ids that name nothing planned say so, not that the plan is empty", () => {
    const narrowed = narrowVerifyReport(report, { ids: ["api.operation.nope"] });
    expect(narrowed.summary.elements.planned).toBe(0);
    expect(narrowed.notes.join(" ")).toContain("No planned change touches");
    expect(narrowed.notes.join(" ")).toContain("wholePlan");
  });

  it("a slice carries the whole plan's notes, which may concern its items (review)", () => {
    const clean = verifyChangeset({ ...plan, elements: [planned("api.operation.a")] }, changesetSide([built("api.operation.a", { change: "added" })]));
    // verifyChangesetInModel adds notes for items the lists don't show (e.g. an element the agent staged).
    const noted = { ...clean, notes: ["1 of the matches rests on elements extraction didn't stage (builtByAgent): confirm them in the code."] };
    const narrowed = narrowVerifyReport(noted, { ids: ["api.operation.a"] });
    expect(narrowed.notes).toContain(noted.notes[0]);
    expect(narrowed.notes.join(" ")).toContain("The whole plan's notes (notes) may concern items in this slice.");
    // A report with no notes has no such pointer in its slice.
    expect(narrowVerifyReport(clean, { ids: ["api.operation.a"] }).notes.join(" ")).not.toContain("may concern items in this slice");
  });

  it("ids that match only unplanned changes say so, not that the plan is empty (review)", () => {
    const extra = changesetSide([built("api.operation.a", { change: "added" }), built("api.operation.z", { change: "added" })]);
    const rep = verifyChangeset({ ...plan, elements: [planned("api.operation.a")] }, extra);
    const narrowed = narrowVerifyReport(rep, { ids: ["api.operation.z"] });
    expect(narrowed.notes.join(" ")).toContain("1 unplanned element change(s)");
  });

  it("both entry points narrow: the compact report and sections", () => {
    const compact = compactVerifyReport(report, { ids: ["api.operation.a"] }) as CompactVerifyReport;
    expect(compact.summary.elements.missing).toBe(0);
    expect(compact.wholePlan?.summary.elements.missing).toBe(2);
    const sections = compactVerifyReport(report, { sections: ["missing"], layers: ["api"] }) as VerifySectionsReport;
    expect(sections.summary.elements.missing).toBe(0);
    expect(sections.wholePlan?.summary.elements.planned).toBe(4);
    const whole = compactVerifyReport(report, {}) as CompactVerifyReport;
    expect(whole.subset).toBeUndefined();
    expect(whole.summary.elements.missing).toBe(2);
  });
});

describe("a plan applied before its build (#1307)", () => {
  const plan: Plan = {
    label: "plan",
    elements: [planned("application.applicationservice.exporter", { description: "Exports." })],
    relationships: [{ source: "application.applicationservice.exporter", predicate: "serves", target: "product.feature.export", op: "add" }],
    notes: [],
  };
  const base = [built("application.applicationservice.exporter"), built("product.feature.export")];

  it("does not match a planned add with itself in the base: it is unverifiable, and a note says why", () => {
    const side = changesetSide(base, [{ source: "application.applicationservice.exporter", predicate: "serves", target: "product.feature.export" }]);
    const report = verifyChangeset(plan, side);
    expect(report.elements.matched).toHaveLength(0);
    expect(report.elements.missing).toHaveLength(0);
    expect(report.elements.unverifiable[0].reason).toContain("already in the base model");
    expect(report.relationships.matched).toHaveLength(0);
    expect(report.relationships.unverifiable[0].reason).toContain("already in the base model");
    expect(report.summary.elements).toMatchObject({ matched: 0, missing: 0, unverifiable: 1 });
    expect(confidenceOf(report).because.join(" ")).toContain("alreadyInBase");
    expect(report.alreadyInBase).toEqual({ elements: 1, relationships: 1, planCommitted: false });
  });

  it("says a link already in the base as that, not as the plan having been applied", () => {
    const side = changesetSide(
      [built("application.applicationservice.exporter", { change: "added" }), built("product.feature.export")],
      [{ source: "application.applicationservice.exporter", predicate: "serves", target: "product.feature.export" }]
    );
    const report = verifyChangeset(plan, side);
    expect(report.alreadyInBase).toEqual({ elements: 0, relationships: 1, planCommitted: false });
    const because = confidenceOf(report).because.join(" ");
    expect(because).toContain("1 planned link(s) already in the base unchanged by the build (alreadyInBase)");
    expect(because).not.toContain("applied before");
    expect(because).not.toContain("plan matching itself");
    expect(because).not.toContain("extraction can't see");
    expect(report.relationships.unverifiable[0].reason).not.toContain("applied before");
  });

  it("matches it against the as-built changeset's new element by its source symbol", () => {
    const withReference = planned("application.applicationservice.exporter", {
      sourceReference: { provenance: "manual", locations: [{ file: "src/export.ts", symbol: "runExport" }] },
    });
    const side = changesetSide([
      ...base,
      built("application.applicationservice.run-export", {
        change: "added",
        sourceReference: { provenance: "extracted", locations: [{ file: "src/export.ts", symbol: "runExport" }] },
      }),
    ]);
    const report = verifyChangeset({ ...plan, elements: [withReference], relationships: [] }, side);
    expect(report.elements.matched).toHaveLength(1);
    expect(report.elements.matched[0].built).toBe("application.applicationservice.run-export");
    expect(report.alreadyInBase).toBeUndefined();
  });

  it("still matches by id when the as-built changeset itself adds the element", () => {
    const side = changesetSide([built("application.applicationservice.exporter", { change: "added" })]);
    const report = verifyChangeset({ ...plan, relationships: [] }, side);
    expect(report.elements.matched).toHaveLength(1);
    expect(report.alreadyInBase).toBeUndefined();
  });

  it("lists a planned add with no source reference anywhere as unreferenced, and adopt counts it apart from 'nothing to copy'", async () => {
    const only = { ...plan, relationships: [] };
    const side = changesetSide(base);
    const report = verifyChangeset(only, side);
    const unreferenced = unreferencedPlannedAdds(only, report, side);
    expect(unreferenced).toEqual([{ planned: "application.applicationservice.exporter", result: "unverifiable" }]);
    // A match with no reference on either side is unreferenced too.
    const matched = changesetSide([built("application.applicationservice.exporter", { change: "added" })]);
    expect(unreferencedPlannedAdds(only, verifyChangeset(only, matched), matched)).toEqual([
      { planned: "application.applicationservice.exporter", result: "matched" },
    ]);

    const result = await adoptVerifiedSourceReferences({} as any, {} as any, {
      planned: new Changeset({ id: "p", name: "plan", created: "", modified: "", status: "staged", baseSnapshot: "x", changes: [] }),
      report: { sourceReferences: { missing: [], unreferenced, next: "" } },
      sameChangesetHint: "",
    });
    expect(result.adopted).toHaveLength(0);
    expect(result.unreferenced).toEqual({ count: 1, ids: ["application.applicationservice.exporter"] });
    expect(result.next).toContain("nothing to copy");
    expect(result.next).toContain("1 planned element(s) have no source reference anywhere");
  });
});

describe("a confirmed id that needs no copy (#2489)", () => {
  const empty = { matched: [], divergent: [], missing: [], unverifiable: [], unplanned: [], deletionsNotDone: [] };
  const EXACT = "data-model.objectschema.link-filter";
  const PROBABLE = "application.applicationfunction.parse-link";
  const UPDATE = "application.applicationservice.exporter";
  const elements = {
    ...empty,
    matched: [
      { planned: EXACT, built: EXACT, op: "add" as const, match: "exact" as const },
      { planned: PROBABLE, built: "application.applicationfunction.parse-links", op: "add" as const, match: "probable" as const },
    ],
    unverifiable: [{ planned: UPDATE, layer: "application", type: "applicationservice", name: "exporter", op: "update" as const, reason: "x" }],
  } as any;

  const adopt = (ids: string[]) =>
    adoptVerifiedSourceReferences({} as any, {} as any, {
      planned: new Changeset({ id: "p", name: "plan", created: "", modified: "", status: "staged", baseSnapshot: "x", changes: [] }),
      report: { sourceReferences: { missing: [], next: "" }, elements },
      confirmed: ids,
      sameChangesetHint: "",
    });

  it("names an id verify matched exactly, with nothing to copy, under alreadyPresent with the reason, not under unknownIds", async () => {
    const result = await adopt([EXACT, UPDATE]);
    expect(result.unknownIds).toBeUndefined();
    expect(result.unknownIdReasons).toBeUndefined();
    expect(result.alreadyPresent?.map((a) => a.planned)).toEqual([EXACT, UPDATE]);
    expect(result.alreadyPresent?.every((a) => "reason" in a && a.reason.includes("nothing to copy"))).toBe(true);
    // The answer names the ids: it is not a bare "nothing to copy".
    expect(result.next).toContain(`2 confirmed id(s) needed no copy`);
    expect(result.next).toContain(EXACT);
  });

  it("leaves a probable match with nothing to copy in unknownIds, with what to do: whether it is the element is the agent's to confirm", async () => {
    const result = await adopt([PROBABLE]);
    expect(result.alreadyPresent ?? []).toEqual([]);
    expect(result.unknownIds).toEqual([PROBABLE]);
    expect(result.unknownIdReasons?.[0].reason).toContain("model_update");
  });

  it("keeps an id verify did not compare in unknownIds, beside the ones that need no copy", async () => {
    const result = await adopt([EXACT, "application.applicationcomponent.nope"]);
    expect(result.unknownIds).toEqual(["application.applicationcomponent.nope"]);
    expect(result.unknownIdReasons?.map((r) => r.id)).toEqual(["application.applicationcomponent.nope"]);
    expect(result.alreadyPresent?.map((a) => a.planned)).toEqual([EXACT]);
  });
});

describe("a plan that changes only descriptions (#1383)", () => {
  const update = (id: string, ref?: { file: string; symbol?: string }): PlannedElementChange =>
    planned(id, {
      op: "update",
      description: "new text",
      changedFields: ["description"],
      ...(ref ? { sourceReference: { provenance: "extracted" as const, locations: [ref] } } : {}),
    });

  it("is recognised only when every change is a description update", () => {
    expect(isDescriptionOnlyPlan({ label: "p", elements: [update("a.b.c")], relationships: [], notes: [] })).toBe(true);
    expect(isDescriptionOnlyPlan({ label: "p", elements: [planned("a.b.c")], relationships: [], notes: [] })).toBe(false);
    expect(isDescriptionOnlyPlan({ label: "p", elements: [{ ...update("a.b.c"), changedFields: ["description", "name"] }], relationships: [], notes: [] })).toBe(false);
    expect(isDescriptionOnlyPlan({ label: "p", elements: [], relationships: [], notes: [] })).toBe(false);
  });

  it("checks that source files changed and symbols are still declared, and lists what is off", () => {
    const plan: Plan = {
      label: "p",
      elements: [
        update("application.applicationservice.ok", { file: "src/a.ts", symbol: "doIt" }),
        update("application.applicationservice.stale", { file: "src/b.ts", symbol: "gone" }),
        update("application.applicationservice.bare"),
      ],
      relationships: [],
      notes: [],
    };
    const check = checkDescriptionOnlyPlan(plan, {
      buildFiles: [
        { file: "src/a.ts", text: "export function doIt() {\n  return 1;\n}\n" },
        { file: "src/b.ts", text: "export const other = 1;\n" },
      ],
      changedFiles: new Set(["src/a.ts"]),
      rangeKnown: true,
    });
    expect(check.counts).toMatchObject({ filesChanged: 1, filesUnchanged: 1, symbolsFound: 1, symbolsNotFound: 1 });
    expect(check.withoutSourceReference).toEqual(["application.applicationservice.bare"]);
    expect(check.attention).toHaveLength(1);
    expect(check.attention[0]).toContain("application.applicationservice.stale");
  });

  it("finds a method whose parameter list runs past its first line (#2149)", () => {
    const storage = [
      "export class StagedChangesetStorage {",
      "  async save(changeset: Changeset): Promise<void> {",
      "    await write(changeset);",
      "  }",
      "",
      "  async create(",
      "    name: string,",
      "    description?: string,",
      "    options: { validate: boolean } = { validate: true }",
      "  ): Promise<Changeset> {",
      "    return build(name, description, options);",
      "  }",
      "}",
      "",
    ].join("\n");
    const plan: Plan = {
      label: "p",
      elements: [
        update("application.applicationfunction.save", { file: "src/storage.ts", symbol: "StagedChangesetStorage.save" }),
        update("application.applicationfunction.create", { file: "src/storage.ts", symbol: "StagedChangesetStorage.create" }),
        update("application.applicationfunction.remove", { file: "src/storage.ts", symbol: "StagedChangesetStorage.remove" }),
      ],
      relationships: [],
      notes: [],
    };
    const check = checkDescriptionOnlyPlan(plan, { buildFiles: [{ file: "src/storage.ts", text: storage }], changedFiles: new Set(["src/storage.ts"]), rangeKnown: true });
    // The one real miss stands out: create is found as save is.
    expect(check.counts).toMatchObject({ symbolsFound: 2, symbolsNotFound: 1 });
    expect(check.attention).toHaveLength(1);
    expect(check.attention[0]).toContain("StagedChangesetStorage.remove");
    expect(check.attention[0]).not.toContain("create");
  });
});
