/**
 * A call to a symbol no element names rolls up only to what contains the symbol (#2019): its class or
 * module, or an element sourced at its whole file. Another function or class that happens to share the
 * file contains nothing of it, so the call is listed as unmodelled for the agent to decide.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractedEdge, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planRelationships } from "../../../src/analyzers/extraction-plan.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";
import { getValidRelationships } from "../../../src/generated/relationship-index.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);
const hasTriple = (id: string) => {
  const p = id.split(".");
  return p.length === 5 && getValidRelationships(`${p[0]}.${p[1]}`, p[2], `${p[3]}.${p[4]}`).length > 0;
};

const FN = { layer: "application", type: "applicationfunction" };
const CASE = { layer: "testing", type: "testcasesketch" };

const CHECK = "application.applicationfunction.completeness-suite-check";
const FETCH = "application.applicationfunction.fetch-corpora";
// Elements for a module and for a class: the call-to-link mapping runs between functions, so the tests give them that type.
const MODULE = "application.applicationfunction.corpora-module";
const CLASS = "application.applicationfunction.clone-store";

const CHECK_FILE = "cli/scripts/classify-eval/completeness.ts";
const CORPORA_FILE = "cli/scripts/classify-eval/corpora.ts";

const end = (qualifiedName: string, file: string) => ({ qualifiedName, name: qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1), file });
const calls = (from: ReturnType<typeof end>, to: ReturnType<typeof end>): ExtractedEdge => ({ type: "CALLS", from, to, evidence: { strategy: "import_map", confidence: 0.95, candidates: 1 } }) as ExtractedEdge;

/** An element the model already has, sourced at a file (and a symbol, unless it stands for the whole file). */
const existing = (...els: Array<{ id: string; layer: string; type: string; file: string; symbol?: string }>) =>
  ({
    elements: new Map(
      els.map((e) => [e.id, { id: e.id, layer: e.layer, type: e.type, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, ...(e.symbol ? { symbol: e.symbol } : {}) }] } }])
    ),
    getRelationship: () => undefined,
  }) as any;

function plan(edges: ExtractedEdge[], model: any, elementOf: Map<string, string>, elements: Map<string, { layer: string; type: string }>, symbols: any[] = []) {
  const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols, edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
  return planRelationships(extraction, model, elementOf, elements, hasTriple);
}
const triples = (r: { relationships: Array<{ source: string; predicate: string; target: string }> }) => r.relationships.map((x) => `${x.source} ${x.predicate} ${x.target}`);

const MAIN = end("p.cli.scripts.classify-eval.completeness.main", CHECK_FILE);
const elementOf = new Map([["p.cli.scripts.classify-eval.completeness.main", CHECK]]);
const elements = new Map([
  [CHECK, FN],
  [FETCH, FN],
  [MODULE, FN],
  [CLASS, FN],
]);

describe("a call to a symbol no element names (#2019)", () => {
  // completeness.ts `main` calls `inspectClone` in corpora.ts; the one element sourced to corpora.ts is `fetch-corpora`.
  const inspectClone = end("p.cli.scripts.classify-eval.corpora.inspectClone", CORPORA_FILE);
  const model = existing({ id: FETCH, ...FN, file: CORPORA_FILE, symbol: "fetchCorpora" });

  it("suggests no link to another function that only shares the callee's file, and lists the callee as unmodelled", () => {
    const r = plan([calls(MAIN, inspectClone)], model, elementOf, elements);
    expect(triples(r)).toEqual([]);
    expect(r.unmodelledCalls).toEqual([{ callee: "cli.scripts.classify-eval.corpora.inspectClone", file: CORPORA_FILE, calls: 1, callers: [CHECK], callerCount: 1 }]);
  });

  it("does the same when the element sharing the file is one this run adds", () => {
    const fetch = { qualifiedName: "p.cli.scripts.classify-eval.corpora.fetchCorpora", card: { label: "Function", name: "fetchCorpora", file_path: CORPORA_FILE, parent_class: null }, tier0: null };
    const r = plan([calls(MAIN, inspectClone)], { elements: new Map(), getRelationship: () => undefined } as any, new Map([...elementOf, [fetch.qualifiedName, FETCH]]), elements, [fetch]);
    expect(triples(r)).toEqual([]);
    expect(r.unmodelledCalls.map((u) => u.callee)).toEqual(["cli.scripts.classify-eval.corpora.inspectClone"]);
  });

  it("counts the calls and the elements that make them", () => {
    const other = end("p.cli.scripts.classify-eval.other.run", "cli/scripts/classify-eval/other.ts");
    const both = new Map([...elementOf, ["p.cli.scripts.classify-eval.other.run", FETCH]]);
    const r = plan([calls(MAIN, inspectClone), calls(MAIN, inspectClone), calls(other, inspectClone)], model, both, elements);
    expect(r.unmodelledCalls).toEqual([expect.objectContaining({ calls: 3, callerCount: 2, callers: [FETCH, CHECK].sort() })]);
  });

  it("#2430: says how many calls only a name matches, lists those callees last, and leaves builtins out", () => {
    const named = (to: ReturnType<typeof end>, imported?: true): ExtractedEdge =>
      ({ type: "CALLS", from: MAIN, to, evidence: { strategy: "unique_name", confidence: 0.75, candidates: 1 }, ...(imported ? { imported } : {}) }) as ExtractedEdge;
    const lines = end("p.tests.lines-fixture.lines", "tests/lines-fixture.ts");
    const append = end("p.builtins.list.append", "<python-builtins>");
    const r = plan([named(lines), named(lines), named(append), calls(MAIN, inspectClone)], model, elementOf, elements);
    expect(r.unmodelledCalls.map((u) => [u.callee, u.calls, u.nameOnlyCalls])).toEqual([
      ["cli.scripts.classify-eval.corpora.inspectClone", 1, undefined],
      ["tests.lines-fixture.lines", 2, 2],
    ]);
    // A name match from a file that imports the callee's is that callee.
    expect(plan([named(lines, true)], model, elementOf, elements).unmodelledCalls[0].nameOnlyCalls).toBeUndefined();
    // So is a call C#'s types resolved, which needs no import.
    const typed = { ...named(lines), evidence: { strategy: "cs_static_typed", confidence: 0.95, candidates: 1 } };
    expect(plan([typed], model, elementOf, elements).unmodelledCalls[0].nameOnlyCalls).toBeUndefined();
  });

  it("leaves out a call within one file, a test's call, and a call from code no element stands for", () => {
    const sameFile = end("p.cli.scripts.classify-eval.completeness.helper", CHECK_FILE);
    const testCase = end("p.cli.scripts.classify-eval.completeness.test.case", "cli/tests/completeness.test.ts");
    const withTest = new Map([...elementOf, [testCase.qualifiedName, "testing.testcasesketch.completeness"]]);
    const r = plan(
      [calls(MAIN, sameFile), calls(testCase, inspectClone), calls(end("p.cli.scripts.classify-eval.nobody.run", "cli/scripts/classify-eval/nobody.ts"), inspectClone)],
      model,
      withTest,
      new Map([...elements, ["testing.testcasesketch.completeness", CASE]])
    );
    expect(r.unmodelledCalls).toEqual([]);
  });
});

describe("a call to a symbol that has an element, or that an element contains", () => {
  const model = existing({ id: FETCH, ...FN, file: CORPORA_FILE, symbol: "fetchCorpora" }, { id: MODULE, ...FN, file: CORPORA_FILE });

  it("links a callee that is itself an element, with nothing rolled up", () => {
    const fetchCorpora = end("p.cli.scripts.classify-eval.corpora.fetchCorpora", CORPORA_FILE);
    const r = plan([calls(MAIN, fetchCorpora)], model, elementOf, elements);
    expect(triples(r)).toEqual([expect.stringContaining(`${CHECK} `)]);
    expect(triples(r)[0]).toContain(FETCH);
    expect(r.relationships[0].evidence?.rolledUp).toBeUndefined();
    expect(r.relationships[0].evidence?.rolledUpEnds).toBeUndefined();
    expect(r.unmodelledCalls).toEqual([]);
  });

  it("rolls a callee up to the element that stands for its whole module, and the evidence says so", () => {
    const inspectClone = end("p.cli.scripts.classify-eval.corpora.inspectClone", CORPORA_FILE);
    const r = plan([calls(MAIN, inspectClone)], model, elementOf, elements);
    expect(triples(r)).toEqual([expect.stringContaining(MODULE)]);
    expect(r.relationships[0].evidence).toMatchObject({
      rolledUp: true,
      rolledUpEnds: [{ symbol: "cli.scripts.classify-eval.corpora.inspectClone", element: MODULE, as: "file", in: CORPORA_FILE }],
    });
    expect(r.unmodelledCalls).toEqual([]);
  });

  it("rolls a method up to the class that has an element, and the evidence names the class", () => {
    const classModel = existing({ id: CLASS, ...FN, file: CORPORA_FILE, symbol: "CloneStore" }, { id: FETCH, ...FN, file: CORPORA_FILE, symbol: "fetchCorpora" });
    const inspect = end("p.cli.scripts.classify-eval.corpora.CloneStore.inspect", CORPORA_FILE);
    const r = plan([calls(MAIN, inspect)], classModel, elementOf, elements);
    expect(triples(r)).toEqual([expect.stringContaining(CLASS)]);
    expect(r.relationships[0].evidence).toMatchObject({
      rolledUp: true,
      rolledUpEnds: [{ symbol: "cli.scripts.classify-eval.corpora.CloneStore.inspect", element: CLASS, as: "container", in: "cli.scripts.classify-eval.corpora.CloneStore" }],
    });
  });

  it("does not roll a top-level function up to a class that only shares its file", () => {
    const classModel = existing({ id: CLASS, ...FN, file: CORPORA_FILE, symbol: "CloneStore" });
    const inspectClone = end("p.cli.scripts.classify-eval.corpora.inspectClone", CORPORA_FILE);
    const r = plan([calls(MAIN, inspectClone)], classModel, elementOf, elements);
    expect(triples(r)).toEqual([]);
    expect(r.unmodelledCalls.map((u) => u.callee)).toEqual(["cli.scripts.classify-eval.corpora.inspectClone"]);
  });
});

describe("a test's call into code no element stands for", () => {
  it("still counts as a test of the element that owns the file, marked as inferred in the evidence", () => {
    const TEST_CASE = "testing.testcasesketch.completeness";
    const testCase = end("p.cli.tests.completeness.case", "cli/tests/completeness.test.ts");
    const inspectClone = end("p.cli.scripts.classify-eval.corpora.inspectClone", CORPORA_FILE);
    const model = existing({ id: FETCH, ...FN, file: CORPORA_FILE, symbol: "fetchCorpora" });
    const r = plan([calls(testCase, inspectClone)], model, new Map([[testCase.qualifiedName, TEST_CASE]]), new Map([...elements, [TEST_CASE, CASE]]));
    expect(triples(r)).toEqual([`${TEST_CASE} tests ${FETCH}`]);
    expect(r.relationships[0].evidence?.rolledUpEnds).toEqual([expect.objectContaining({ element: FETCH, as: "file-owner" })]);
  });
});
