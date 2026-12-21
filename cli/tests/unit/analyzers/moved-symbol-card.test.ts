/**
 * A symbol the model already has an element for, moved to another file, is not offered as a new
 * element beside it (#2260). The element names the symbol in a file the code no longer has it in
 * (a candidate delete); the card for the symbol in its new file carries that as `movedFrom`, says
 * "the symbol moved" and points at the element's update. Evidence only: nothing is matched,
 * updated, staged or deleted until the agent decides, and a bulk acceptance of deletes leaves the
 * element alone.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planElements } from "../../../src/analyzers/extraction-plan.js";
import { acceptedDeletes } from "../../../src/analyzers/suggestions.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);

const OLD = "src/relationship-staging.ts";
const NEW = "src/cardinality.ts";

const element = (type: string, name: string, file: string, symbol: string, layer = "application") => ({
  id: `${layer}.${type}.${name}`,
  layer,
  type,
  name,
  status: "active",
  attributes: {},
  sourceReference: { provenance: "manual", locations: [{ file, symbol }] },
});
const model = (...elements: ReturnType<typeof element>[]) => ({ elements: new Map(elements.map((e) => [e.id, e])), getRelationship: () => undefined }) as any;

/** A function the node mapping suggests is an application function: a suggested card. */
const fn = (name: string, file: string, tier0: any = { kind: "decide", layer: "application", type: "applicationfunction", rule: "node-mapping:Function", confidence: "medium" }) =>
  ({
    qualifiedName: `p.${file}.${name}`,
    card: { id: `${file}:${name}`, label: "Function", name, qualified_name: `p.${file}.${name}`, file_path: file, start_line: 1, end_line: 9 },
    facts: { decorator_names: [] },
    tier0,
  }) as any;

const extraction = (symbols: any[], fileSymbols: Record<string, string[]>) =>
  ({
    analyzer: "cbm",
    project: "p",
    config: CONFIG,
    symbols,
    edges: [],
    fileSymbols,
    routes: [],
    summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
  }) as unknown as ExtractionGraph;

// relationship-staging.ts is still there, without the symbol; cardinality.ts has it now.
const MOVED = extraction([fn("cardinalityConflict", NEW)], { [OLD]: ["stageRelationship"], [NEW]: ["cardinalityConflict"] });
const options = { fileExists: () => true, fileText: (file: string) => (file === OLD ? "export function stageRelationship() {}" : null) };

describe("a symbol the model has an element for, moved to another file (#2260)", () => {
  const existing = model(element("applicationfunction", "cardinality-conflict", OLD, "cardinalityConflict"));

  it("is a card that points at the element's update, not a suggested add", () => {
    const plan = planElements(MOVED, existing, options);
    expect(plan.adds).toEqual([]);
    expect(plan.undecided).toHaveLength(1);
    const card = plan.undecided[0];
    // Still a card with its suggestion: the agent decides. Never matched, staged or hidden.
    expect(card.kind).toBe("ambiguous");
    expect(card.suggestion?.as).toBe("application.applicationfunction");
    expect(card.movedFrom).toEqual([
      { id: "application.applicationfunction.cardinality-conflict", type: "application.applicationfunction", file: OLD, symbol: "cardinalityConflict", evidence: "symbol-missing" },
    ]);
    expect(card.reason).toContain("May be application.applicationfunction.cardinality-conflict (names it in");
    expect(card.reason).toContain(`model_update application.applicationfunction.cardinality-conflict with sourceFile ${NEW} and sourceSymbol "cardinalityConflict"`);
    expect(plan.updates).toEqual([]);
    expect(plan.suggestedUpdates).toEqual([]);
  });

  it("names the card on the element's candidate delete, which a bulk acceptance leaves alone", () => {
    const plan = planElements(MOVED, existing, options);
    expect(plan.candidateDeletes).toHaveLength(1);
    const [d] = plan.candidateDeletes;
    expect(d.movedTo).toEqual([{ cardId: `${NEW}:cardinalityConflict`, file: NEW }]);
    expect(d.detail).toContain("may be it moved");
    expect(acceptedDeletes([{ all: true }], plan.candidateDeletes).accepted).toEqual([]);
    expect(acceptedDeletes([{ ids: [d.id] }], plan.candidateDeletes).accepted.map((x) => x.id)).toEqual([d.id]);
  });

  it("says the same for a file the range deleted", () => {
    const changes = { changed: new Set([NEW]), deleted: new Map<string, string | null>([[OLD, null]]) } as any;
    const plan = planElements(extraction([fn("cardinalityConflict", NEW)], { [NEW]: ["cardinalityConflict"] }), existing, { ...options, changes });
    expect(plan.undecided[0].movedFrom?.[0]).toMatchObject({ file: OLD, evidence: "file-deleted" });
  });

  it("pairs the element at the new path when the range renamed its file: a suggested move of its location (#2107)", () => {
    const changes = { changed: new Set([NEW]), deleted: new Map<string, string | null>([[OLD, NEW]]) } as any;
    const plan = planElements(extraction([fn("cardinalityConflict", NEW)], { [NEW]: ["cardinalityConflict"] }), existing, { ...options, changes });
    expect(plan.adds).toEqual([]);
    expect(plan.updates).toEqual([]);
    expect(plan.undecided).toEqual([]);
    expect(plan.candidateDeletes).toEqual([]);
    expect(plan.suggestedUpdates.map((u) => [u.id, (u.fields.source_reference as any)?.locations])).toEqual([
      ["application.applicationfunction.cardinality-conflict", [{ file: NEW, symbol: "cardinalityConflict" }]],
    ]);
  });

  it("is a plain suggested add when the model has no element of that symbol", () => {
    const plan = planElements(MOVED, model(element("applicationfunction", "other", OLD, "somethingElse")), options);
    expect(plan.undecided.map((c) => [c.kind, c.movedFrom])).toEqual([["suggested", undefined]]);
  });

  it("leaves a card alone when the element is of another type, or the old file still has the symbol", () => {
    const retyped = planElements(MOVED, model(element("applicationservice", "cardinality-conflict", OLD, "cardinalityConflict")), options);
    expect(retyped.undecided.map((c) => c.kind)).toEqual(["suggested"]);
    const stillThere = planElements(MOVED, existing, { ...options, fileText: () => "export function cardinalityConflict() {}" });
    expect(stillThere.undecided.map((c) => c.kind)).toEqual(["suggested"]);
    expect(stillThere.candidateDeletes).toEqual([]);
  });

  it("is a card too when the agent's own rule (a bulk acceptance of suggestions) decides the symbol", () => {
    const rule = { kind: "decide", layer: "application", type: "applicationfunction", rule: "project:accept-functions", confidence: "high" };
    const plan = planElements(extraction([fn("cardinalityConflict", NEW, rule)], { [OLD]: ["stageRelationship"], [NEW]: ["cardinalityConflict"] }), existing, options);
    // Not staged beside the element: a card with the evidence, and the element's candidate delete names it.
    expect(plan.adds).toEqual([]);
    expect(plan.undecided.map((c) => [c.kind, c.movedFrom?.[0]?.id])).toEqual([["ambiguous", "application.applicationfunction.cardinality-conflict"]]);
    expect(plan.candidateDeletes[0].movedTo).toEqual([{ cardId: `${NEW}:cardinalityConflict`, file: NEW }]);
    expect(acceptedDeletes([{ all: true }], plan.candidateDeletes).accepted).toEqual([]);
    // Another symbol under the same rule is still an add.
    const other = planElements(extraction([fn("somethingNew", NEW, rule)], { [OLD]: ["stageRelationship"], [NEW]: ["somethingNew"] }), existing, options);
    expect(other.adds.map((a) => a.symbol.card.name)).toEqual(["somethingNew"]);
  });

  it("does not compare a card that has no type with an element of any type", () => {
    const untyped = fn("cardinalityConflict", NEW, null);
    const plan = planElements(extraction([untyped], { [OLD]: ["stageRelationship"], [NEW]: ["cardinalityConflict"] }), model(element("entity", "cardinality-conflict", OLD, "cardinalityConflict", "data-model")), options);
    expect(plan.undecided.every((c) => !c.movedFrom)).toBe(true);
  });
});
