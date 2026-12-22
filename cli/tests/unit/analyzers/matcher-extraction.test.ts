/**
 * codebase_extract pairs through the one matcher (#2351): a test file renamed in the range pairs its
 * sketch at the new path (#2107), a test whose title changed is offered as the sketch's rename, not a
 * delete and an add (#2057), and a route read without its router's prefix pairs with the model's
 * operation (#2159). Evidence only: a suggested update or a card, never a staged change.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planElements, type CodeChanges } from "../../../src/analyzers/extraction-plan.js";
import { acceptedDeletes } from "../../../src/analyzers/suggestions.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);

const element = (layer: string, type: string, name: string, file: string, symbol: string, attributes: Record<string, unknown> = {}) => ({
  id: `${layer}.${type}.${name}`,
  layer,
  type,
  name,
  status: "active",
  attributes,
  sourceReference: { provenance: "extracted", locations: [{ file, symbol }] },
});
const model = (...elements: ReturnType<typeof element>[]) => ({ elements: new Map(elements.map((e) => [e.id, e])), getRelationship: () => undefined }) as any;

const SKETCH_RULE = { kind: "decide", layer: "testing", type: "testcasesketch", rule: "node-mapping:TestCase", confidence: "medium" };
const testCase = (title: string, file: string) =>
  ({
    qualifiedName: `p.${file}.${title}`,
    card: { id: `${file}:${title}`, label: "TestCase", name: title, qualified_name: `p.${file}.${title}`, file_path: file, start_line: 1, end_line: 9 },
    facts: { decorator_names: [] },
    tier0: SKETCH_RULE,
  }) as any;

const extraction = (symbols: any[], titles: Record<string, string[]>, extra: Partial<ExtractionGraph> = {}) =>
  ({
    analyzer: "cbm",
    project: "p",
    config: CONFIG,
    symbols,
    edges: [],
    fileSymbols: titles,
    routes: [],
    testFiles: Object.keys(titles),
    testCaseTitles: titles,
    testSuiteTitles: {},
    summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
    ...extra,
  }) as unknown as ExtractionGraph;

describe("a test file renamed in the range (#2107)", () => {
  const OLD = "tests/old-name.test.ts";
  const NEW = "tests/new-name.test.ts";
  const TITLE = "staging > keeps the order";
  const existing = model(element("testing", "testcasesketch", "keeps-the-order", OLD, TITLE));
  const changes: CodeChanges = { changed: new Set([NEW]), deleted: new Map([[OLD, NEW]]) };

  it("pairs the sketch with its test at the new path: a suggested move of the location, not a delete and an add", () => {
    const plan = planElements(extraction([testCase(TITLE, NEW)], { [NEW]: [TITLE] }), existing, { fileExists: () => true, changes });
    expect(plan.adds).toEqual([]);
    expect(plan.candidateDeletes).toEqual([]);
    const update = [...plan.updates, ...plan.suggestedUpdates].find((u) => u.id === "testing.testcasesketch.keeps-the-order");
    expect(update?.fields.source_reference).toMatchObject({ locations: [{ file: NEW, symbol: TITLE }] });
    expect((update?.fields.source_reference as any).locations).toHaveLength(1);
  });

  it("moves the location of a test the rename left unchanged: a pure rename has no hunks", () => {
    const pure: CodeChanges = { ...changes, hunks: new Map() };
    const plan = planElements(extraction([testCase(TITLE, NEW)], { [NEW]: [TITLE] }), existing, { fileExists: () => true, changes: pure });
    expect(plan.unchanged).toBe(0);
    const update = [...plan.updates, ...plan.suggestedUpdates].find((u) => u.id === "testing.testcasesketch.keeps-the-order");
    expect((update?.fields.source_reference as any)?.locations).toEqual([{ file: NEW, symbol: TITLE }]);
  });

  it("offers the renamed title when the file and the title both changed", () => {
    const renamed = "staging > keeps the order of the changes";
    const plan = planElements(extraction([testCase(renamed, NEW)], { [NEW]: [renamed] }), existing, { fileExists: () => true, changes });
    expect(plan.adds).toEqual([]);
    const [d] = plan.candidateDeletes;
    expect(d.evidence).toBe("file-renamed");
    expect(d.renamedTo).toEqual([{ file: NEW, symbol: renamed, why: "near" }]);
    expect(plan.undecided.find((c) => c.symbol === renamed)?.renamedFrom).toEqual([{ id: d.id, file: OLD, symbol: TITLE, why: "near" }]);
  });
});

describe("a test whose title changed (#2057)", () => {
  const FILE = "ux/src/components/proposals/__tests__/ProposalReview.test.tsx";
  const OLD = "gold mode > shows the note of an element not in gold (a spurious candidate), not of one in gold";
  const NEW = "gold mode > shows the note of an element not in gold (a spurious candidate), not a gold element's tier note";
  const existing = model(element("testing", "testcasesketch", "gold-notes-show-for-a-spurious-candidate", FILE, OLD));
  const plan = () => planElements(extraction([testCase(NEW, FILE)], { [FILE]: [NEW] }), existing, { fileExists: () => true });

  it("lists the sketch's candidate delete with the test it was probably renamed to", () => {
    const [d] = plan().candidateDeletes;
    expect(d.id).toBe("testing.testcasesketch.gold-notes-show-for-a-spurious-candidate");
    expect(d.renamedTo).toEqual([{ file: FILE, symbol: NEW, why: "near" }]);
    expect(d.detail).toContain(`model_update ${d.id} with sourceFile ${FILE} and sourceSymbol "${NEW}"`);
  });

  it("cards the new test as that sketch renamed, not a second sketch, and stages nothing", () => {
    const p = plan();
    expect(p.adds).toEqual([]);
    const card = p.undecided.find((c) => c.symbol === NEW)!;
    expect(card.kind).toBe("ambiguous");
    expect(card.renamedFrom?.[0].id).toBe("testing.testcasesketch.gold-notes-show-for-a-spurious-candidate");
    expect(card.reason).toContain("renamed");
  });

  it("is left out of a bulk acceptance of deletes; its id still takes it", () => {
    const p = plan();
    expect(acceptedDeletes([{ all: true }], p.candidateDeletes).accepted).toEqual([]);
    expect(acceptedDeletes([{ ids: [p.candidateDeletes[0].id] }], p.candidateDeletes).accepted).toHaveLength(1);
  });

  it("offers the one unpaired test beside the one sketch whose title is gone, however different the titles", () => {
    const sketch = model(element("testing", "testcasesketch", "survives-a-one-node-drag", FILE, "pins > survives a one-node drag"));
    const other = "pins > other pins move only where a gap needs room, nothing overlaps";
    const p = planElements(extraction([testCase(other, FILE)], { [FILE]: [other] }), sketch, { fileExists: () => true });
    expect(p.candidateDeletes[0].renamedTo).toEqual([{ file: FILE, symbol: other, why: "only-unpaired" }]);
  });
});

describe("a route read without its router's prefix (#2159)", () => {
  const FILE = "local-server/adapters/web/review_routes.py";
  const route = (method: string, routePath: string) =>
    ({
      qualifiedName: `p.__route__${method}__${routePath}`,
      card: { id: `${FILE}:${method} ${routePath}`, label: "Route", name: `__route__${method}__${routePath}`, qualified_name: `p.__route__${method}__${routePath}`, file_path: FILE, start_line: 3, end_line: 3 },
      facts: { decorator_names: [] },
      tier0: { kind: "decide", layer: "api", type: "operation", rule: "route", confidence: "high" },
    }) as any;
  const text = 'router = APIRouter(prefix="/api")\n@router.get("/review-value")\ndef get_review_value(): ...\n@router.get("")\ndef list_mappings(): ...';

  it("pairs with the operation the model names by its full path, an empty path being the prefix itself (#2074)", () => {
    const existing = model(
      element("api", "operation", "get-review-value", FILE, "GET /api/review-value", { http_method: "GET", http_path: "/api/review-value" }),
      element("api", "operation", "list-mappings", FILE, "GET /api", { http_method: "GET", http_path: "/api" })
    );
    const plan = planElements(extraction([route("GET", "/review-value"), route("GET", "/")], {}), existing, { fileExists: () => true, fileText: () => text });
    expect(plan.adds).toEqual([]);
    expect(plan.candidateDeletes).toEqual([]);
    expect(plan.elementOf.get(`p.__route__GET__/review-value`)).toBe("api.operation.get-review-value");
    expect(plan.elementOf.get(`p.__route__GET__/`)).toBe("api.operation.list-mappings");
  });
});
