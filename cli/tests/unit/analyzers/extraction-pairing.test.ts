/**
 * Extraction pairs and offers the right cards (#2089, #2106, #2156, #2177, #2190). Every pairing here is evidence on a
 * card or a suggested update: nothing is staged until the agent decides.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { decisionKey, planElements, type UndecidedCard } from "../../../src/analyzers/extraction-plan.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import { planCoverage } from "../../../src/analyzers/triage.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);

const FILE = "src/pinned.ts";
const element = (type: string, name: string, locations: Array<{ file: string; symbol?: string }>, layer = "application") => ({
  id: `${layer}.${type}.${name}`,
  layer,
  type,
  name,
  status: "active",
  attributes: {},
  sourceReference: { provenance: "manual", locations },
});
const model = (...elements: ReturnType<typeof element>[]) => ({ elements: new Map(elements.map((e) => [e.id, e])), getRelationship: () => undefined }) as any;
const DECIDE = { kind: "decide", layer: "application", type: "applicationfunction", rule: "node-mapping:Function", confidence: "medium" };
const fn = (name: string, file = FILE, tier0: any = DECIDE) =>
  ({
    qualifiedName: `p.${file}.${name}`,
    card: { id: `${file}:${name}`, label: "Function", name, qualified_name: `p.${file}.${name}`, file_path: file, start_line: 1, end_line: 9 },
    facts: { decorator_names: [] },
    tier0,
  }) as any;
const extraction = (symbols: any[]) =>
  ({
    analyzer: "cbm",
    project: "p",
    config: CONFIG,
    symbols,
    edges: [],
    fileSymbols: { [FILE]: symbols.map((s) => s.card.name) },
    routes: [],
    summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
  }) as unknown as ExtractionGraph;
const options = { fileExists: () => true, fileText: () => null };
const AGENT = { ...DECIDE, rule: "project:decide-card-0" };

describe("an element claims every symbol its locations name (#2156)", () => {
  const existing = model(element("applicationfunction", "pinned-check", [{ file: FILE, symbol: "pinnedDragViolations" }, { file: FILE, symbol: "pinnedGapGrowth" }]));

  it("leaves no card ambiguous for the second symbol an element names", () => {
    const plan = planElements(extraction([fn("pinnedDragViolations"), fn("pinnedGapGrowth")]), existing, options);
    expect(plan.undecided).toEqual([]);
    expect(plan.adds).toEqual([]);
    expect(plan.elementOf.get(`p.${FILE}.pinnedGapGrowth`)).toBe("application.applicationfunction.pinned-check");
    expect(plan.elementOf.get(`p.${FILE}.pinnedDragViolations`)).toBe("application.applicationfunction.pinned-check");
  });
});

describe("two symbols of one name in one file (#2156)", () => {
  it("keep the one-to-one claim: the second is an ambiguous card for the agent", () => {
    const existing = model(element("applicationfunction", "wrapper", [{ file: FILE, symbol: "wrapper" }]));
    const a = fn("wrapper");
    const b = { ...fn("wrapper"), qualifiedName: `p.${FILE}.other.wrapper`, card: { ...fn("wrapper").card, id: "x2", qualified_name: `p.${FILE}.other.wrapper` } };
    const plan = planElements(extraction([a, b]), existing, options);
    expect(plan.undecided.map((c) => c.kind)).toEqual(["ambiguous"]);
  });
});

describe("a symbol beside an element of its type in one file (#2089, #2156)", () => {
  const existing = model(element("applicationfunction", "pinned-check", [{ file: FILE, symbol: "pinnedDragViolations" }]));

  it("is a card that names the element and the update that would add the location", () => {
    const plan = planElements(extraction([fn("pinnedGapGrowth", FILE, { ...DECIDE })]), existing, options);
    const card = plan.undecided[0];
    expect(card.sameFile).toEqual([{ id: "application.applicationfunction.pinned-check", type: "application.applicationfunction", symbols: ["pinnedDragViolations"], why: "the only application.applicationfunction in the file" }]);
    expect(card.reason).toContain(`model_update it with addSourceLocation: {file: "${FILE}", symbol: "pinnedGapGrowth"}`);
  });

  it("stages the add the agent decided, with the same evidence on it", () => {
    const plan = planElements(extraction([fn("pinnedGapGrowth", FILE, AGENT)]), existing, options);
    expect(plan.adds).toHaveLength(1);
    expect(plan.adds[0].sameFile?.map((n) => n.id)).toEqual(["application.applicationfunction.pinned-check"]);
  });

  it("says nothing for an element of another type", () => {
    const other = model(element("applicationservice", "pinned-service", [{ file: FILE, symbol: "x" }]));
    const plan = planElements(extraction([fn("pinnedGapGrowth", FILE, AGENT)]), other, options);
    expect(plan.adds[0].sameFile).toBeUndefined();
  });
});

describe("a card the plan names pairs with the element the plan updates (#2190)", () => {
  const existing = model(element("applicationfunction", "pinned-check", [{ file: FILE, symbol: "pinnedDragViolations" }, { file: FILE, symbol: "other" }]));
  const plannedBy = new Map([[decisionKey(FILE, "pinnedGapGrowth"), "application.applicationfunction.pinned-check"]]);

  it("updates the planned element rather than adding a second one under the card's name", () => {
    const plan = planElements(extraction([fn("pinnedDragViolations", FILE, AGENT), fn("other", FILE, AGENT), fn("pinnedGapGrowth", FILE, AGENT)]), existing, { ...options, plannedBy });
    expect(plan.adds).toEqual([]);
    expect(plan.updates.map((u) => u.id)).toContain("application.applicationfunction.pinned-check");
  });

  it("without the plan it is an add", () => {
    const plan = planElements(extraction([fn("pinnedGapGrowth", FILE, AGENT)]), existing, options);
    expect(plan.adds.map((a) => a.name)).toEqual(["pinnedGapGrowth"]);
  });

  it("does not retype: a decided type that differs from the element's is reported, not paired", () => {
    const service = { ...AGENT, type: "applicationservice" };
    const plan = planElements(extraction([fn("pinnedGapGrowth", FILE, service)]), existing, { ...options, plannedBy });
    expect(plan.updates).toEqual([]);
    expect(plan.adds).toHaveLength(1);
  });
});

const card = (symbol: string, file: string, extra: Partial<UndecidedCard> = {}): UndecidedCard => ({
  cardId: `${file}#${symbol}`,
  kind: "narrowed",
  label: "Function",
  symbol,
  file,
  lines: "1-2",
  qualifiedName: symbol,
  candidates: [],
  reason: "",
  ...extra,
});

describe("planCoverage (#2106, #2177)", () => {
  it("offers a changed card whose candidates include the planned type, when the plan gave the element no code", () => {
    const planned = [{ id: "ux.view.schema-graph-view", layer: "ux", type: "view", name: "Schema Graph View", locations: [] }];
    const cards = [
      card("SchemaGraphPage", "ux/src/routes/schema.tsx", { candidates: ["ux.view", "ux.component"], changedInRange: true }),
      card("describe block", "ux/src/routes/schema.test.tsx", { label: "TestSuite", candidates: ["ux.view"], changedInRange: true }),
      card("unrelated", "ux/src/routes/other.tsx", { candidates: ["api.operation"], changedInRange: true }),
      card("unchanged", "ux/src/routes/old.tsx", { candidates: ["ux.view"] }),
    ];
    const [item] = planCoverage(planned, new Map(), cards);
    expect(item.status).toBe("candidates");
    expect(item.candidates!.map((c) => c.symbol)).toEqual(["SchemaGraphPage"]);
  });

  it("covers an element the plan updates: staged, suggested, or none", () => {
    const planned = ["a", "b", "c"].map((n) => ({ id: `application.applicationfunction.${n}`, layer: "application", type: "applicationfunction", name: n, op: "update" as const, locations: [] }));
    const items = planCoverage(planned, new Map(), [], {
      staged: new Set(["application.applicationfunction.a"]),
      suggested: new Set(["application.applicationfunction.b"]),
    });
    expect(items.map((i) => [i.status, i.op])).toEqual([["staged", "update"], ["candidates", "update"], ["none", "update"]]);
    expect(items[1].suggestedUpdate).toBe(true);
  });
});
