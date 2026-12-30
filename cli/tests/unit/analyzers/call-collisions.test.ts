/**
 * Name collisions in the call graph (#1326): the index resolves a field write, a usage or a call
 * by name, so a dict key `"pts"` or a local `P()` lands on `Xform.pts` in a file that never
 * touches `Xform`. The shapes are cabinet-sheets' (Python) and the same in TypeScript.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractedEdge, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planRelationships, weakCallKeys } from "../../../src/analyzers/extraction-plan.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";
import { getValidRelationships } from "../../../src/generated/relationship-index.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(
  tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]),
  Object.values(CBM.edges_by_type),
  Object.values(CBM.nodes_by_label),
  DEFAULT_CALL_GATE
);
const hasTriple = (id: string) => {
  const p = id.split(".");
  return p.length === 5 && getValidRelationships(`${p[0]}.${p[1]}`, p[2], `${p[3]}.${p[4]}`).length > 0;
};
const model = { elements: new Map(), getRelationship: () => undefined } as any;

const end = (qualifiedName: string, file: string) => ({ qualifiedName, name: qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1), file });
function plan(edges: ExtractedEdge[], elementOf: Map<string, string>, elements: Map<string, { layer: string; type: string }>) {
  const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols: [], edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
  return planRelationships(extraction, model, elementOf, elements, hasTriple);
}
const triples = (r: { relationships: Array<{ source: string; predicate: string; target: string }> }) => r.relationships.map((x) => `${x.source} ${x.predicate} ${x.target}`);

describe("a member of a class the caller's file never refers to (Python, cabinet-sheets)", () => {
  const PANEL = "application.applicationfunction.normalize-panel";
  const XFORM = "application.dataobject.occurrence-transform";
  const elementOf = new Map([
    ["p.sheets.normalize.panel", PANEL],
    ["p.sheets.assembly.Xform", XFORM],
  ]);
  const elements = new Map([
    [PANEL, { layer: "application", type: "applicationfunction" }],
    [XFORM, { layer: "application", type: "dataobject" }],
  ]);
  const writes = (file = "sheets/normalize.py", evidence?: ExtractedEdge["evidence"]): ExtractedEdge => ({
    type: "WRITES",
    from: end("p.sheets.normalize.panel", file),
    to: end("p.sheets.assembly.Xform.pts", "sheets/assembly.py"),
    ...(evidence ? { evidence } : {}),
  });

  it("#2823: suggests nothing for an assignment to a local variable, from a module that does import Xform", () => {
    const imports: ExtractedEdge = { type: "IMPORTS", from: end("p.sheets.normalize.py", "sheets/normalize.py"), to: end("p.sheets.assembly.Xform", "sheets/assembly.py") };
    const r = plan([imports, { ...writes(), bareName: true }], elementOf, elements);
    expect(r.relationships).toEqual([]);
    expect(r.weakCallPairs).toEqual([expect.objectContaining({ source: PANEL, target: XFORM, edge: "WRITES", reason: "name-matched" })]);
  });

  it("stages nothing for a WRITES onto Xform.pts from a module that never imports Xform, and lists it", () => {
    const r = plan([writes()], elementOf, elements);
    expect(r.relationships).toEqual([]);
    expect(r.weakCalls).toBe(1);
    expect(r.weakCallPairs).toEqual([expect.objectContaining({ source: PANEL, predicate: "accesses", target: XFORM, edge: "WRITES", reason: "member-of-unreferenced-class" })]);
  });

  it("stages the link when the caller's file imports the class", () => {
    const imports: ExtractedEdge = { type: "IMPORTS", from: end("p.sheets.normalize.py", "sheets/normalize.py"), to: end("p.sheets.assembly.Xform", "sheets/assembly.py") };
    const r = plan([imports, writes()], elementOf, elements);
    expect(triples(r)).toContain(`${PANEL} accesses ${XFORM}`);
    expect(r.weakCalls).toBe(0);
  });

  it("stages the link when the caller's file imports the class's module (the IMPORTS edge ends at the module, as in TypeScript)", () => {
    const imports: ExtractedEdge = { type: "IMPORTS", from: end("p.sheets.normalize.py", "sheets/normalize.py"), to: end("p.sheets.assembly", "sheets/assembly.py") };
    expect(triples(plan([imports, writes()], elementOf, elements))).toContain(`${PANEL} accesses ${XFORM}`);
    const other: ExtractedEdge = { type: "IMPORTS", from: end("p.sheets.normalize.py", "sheets/normalize.py"), to: end("p.sheets.util", "sheets/util.py") };
    expect(plan([other, writes()], elementOf, elements).relationships).toEqual([]);
  });

  it("stages the link when a USAGE edge names the class itself", () => {
    const usage: ExtractedEdge = { type: "USAGE", from: end("p.sheets.normalize.panel", "sheets/normalize.py"), to: end("p.sheets.assembly.Xform", "sheets/assembly.py") };
    expect(triples(plan([usage, writes()], elementOf, elements))).toContain(`${PANEL} accesses ${XFORM}`);
  });

  it("stages the link when the caller is in the class's own file", () => {
    const r = plan([writes("sheets/assembly.py")], elementOf, elements);
    expect(triples(r)).toContain(`${PANEL} accesses ${XFORM}`);
  });

  it("believes a call the analyzer resolved through types, even from a file that never names the class", () => {
    const call: ExtractedEdge = {
      type: "CALLS",
      from: end("p.sheets.normalize.panel", "sheets/normalize.py"),
      to: end("p.sheets.assembly.Xform.pts", "sheets/assembly.py"),
      evidence: { strategy: "lsp_method", confidence: 0.9, candidates: 1, callee: "xf.pts", calleeImportance: 3 },
    };
    expect(triples(plan([call], elementOf, elements))).toContain(`${PANEL} accesses ${XFORM}`);
  });

  it("lists a confident but name-only call (unique_name 0.75) to a member of an unreferenced class", () => {
    const call: ExtractedEdge = {
      type: "CALLS",
      from: end("p.sheets.normalize.panel", "sheets/normalize.py"),
      to: end("p.sheets.assembly.Xform.pts", "sheets/assembly.py"),
      evidence: { strategy: "unique_name", confidence: 0.75, candidates: 1, callee: "P", calleeImportance: 3 },
    };
    const r = plan([call], elementOf, elements);
    expect(r.relationships).toEqual([]);
    expect(r.weakCallPairs.map((w) => w.reason)).toEqual(["member-of-unreferenced-class"]);
  });
});

describe("the same shape in TypeScript", () => {
  const RENDER = "application.applicationfunction.render-panel";
  const CAMERA = "application.dataobject.iso-camera";
  const elementOf = new Map([
    ["p.src.render.renderPanel", RENDER],
    ["p.src.camera.Camera", CAMERA],
  ]);
  const elements = new Map([
    [RENDER, { layer: "application", type: "applicationfunction" }],
    [CAMERA, { layer: "application", type: "dataobject" }],
  ]);
  const usage: ExtractedEdge = { type: "USAGE", from: end("p.src.render.renderPanel", "src/render.ts"), to: end("p.src.camera.Camera.pts", "src/camera.ts") };

  it("leaves out a usage of Camera.pts from a file that never imports Camera, then stages it once the file does", () => {
    const without = plan([usage], elementOf, elements);
    expect(without.relationships).toEqual([]);
    expect(without.weakCallPairs).toHaveLength(1);
    const withImport = plan([{ type: "IMPORTS", from: end("p.src.render", "src/render.ts"), to: end("p.src.camera.Camera", "src/camera.ts") }, usage], elementOf, elements);
    expect(triples(withImport)).toContain(`${RENDER} accesses ${CAMERA}`);
  });
});

describe("the direction of serves from a call", () => {
  const CLI = "application.applicationcomponent.sheets-cli";
  const INSPECT = "application.applicationservice.inspect";
  const elementOf = new Map([
    ["p.sheets.cli.main", CLI],
    ["p.sheets.inspect.run", INSPECT],
  ]);
  const elements = new Map([
    [CLI, { layer: "application", type: "applicationcomponent" }],
    [INSPECT, { layer: "application", type: "applicationservice" }],
  ]);

  it("runs from the called service to its caller (provider to consumer), never from the caller", () => {
    const call: ExtractedEdge = {
      type: "CALLS",
      from: end("p.sheets.cli.main", "sheets/cli.py"),
      to: end("p.sheets.inspect.run", "sheets/inspect.py"),
      evidence: { strategy: "import_map", confidence: 0.9, candidates: 1, callee: "run", calleeImportance: 3 },
    };
    const r = plan([call], elementOf, elements);
    expect(triples(r)).toEqual([`${INSPECT} serves ${CLI}`]);
  });
});

describe("a call the index resolved into another language (#1642)", () => {
  const A = "application.applicationfunction.make-taxonomy";
  const B = "application.applicationfunction.ontology-fixture";
  const elementOf = new Map([
    ["p.web.make.createTaxonomy", A],
    ["p.tests.fixtures.ontology", B],
  ]);
  const elements = new Map([
    [A, { layer: "application", type: "applicationfunction" }],
    [B, { layer: "application", type: "applicationfunction" }],
  ]);
  const call = (toFile: string): ExtractedEdge => ({ type: "CALLS", from: end("p.web.make.createTaxonomy", "web/make.ts"), to: end("p.tests.fixtures.ontology", toFile) });

  it("suggests nothing for a TypeScript call that landed on a Python function, and keeps one inside a language", () => {
    expect(plan([call("tests/fixtures.py")], elementOf, elements).relationships).toEqual([]);
    expect(triples(plan([call("web/fixtures.tsx")], elementOf, elements))).toEqual([`${A} depends-on ${B}`]);
  });
});

describe("a write to a member of a class that has no element, in a file with one element (#1665)", () => {
  // context-studio #1867: RuleScope.ids (a dataclass property) and RuleEffect live in effect.py; only RuleEffect is modelled.
  // dr_drift._plan_schemes and ListRelationshipsTool touch something named `ids`, not a rule effect.
  const SCHEMA = "data-model.objectschema.rule-effect";
  const PLAN = "application.applicationfunction.plan-schemes";
  const EFFECT_FILE = "local-server/domain/mapping/effect.py";
  const elementOf = new Map([
    ["p.local-server.domain.mapping.effect.RuleEffect", SCHEMA],
    ["p.local-server.dr_drift._plan_schemes", PLAN],
  ]);
  const elements = new Map([
    [SCHEMA, { layer: "data-model", type: "objectschema" }],
    [PLAN, { layer: "application", type: "applicationfunction" }],
  ]);
  const symbols = [
    { qualifiedName: "p.local-server.domain.mapping.effect.RuleEffect", card: { file_path: EFFECT_FILE, name: "RuleEffect", label: "Class" } },
    { qualifiedName: "p.local-server.domain.mapping.effect.RuleScope", card: { file_path: EFFECT_FILE, name: "RuleScope", label: "Class" } },
    { qualifiedName: "p.local-server.domain.mapping.effect.RuleScope.ids", card: { file_path: EFFECT_FILE, name: "ids", label: "Method", parent_class: "RuleScope" } },
  ];
  const write = (strategy: string): ExtractedEdge => ({
    type: "WRITES",
    from: end("p.local-server.dr_drift._plan_schemes", "local-server/dr_drift.py"),
    to: end("p.local-server.domain.mapping.effect.RuleScope.ids", EFFECT_FILE),
    evidence: { strategy, confidence: 0.75, candidates: 1, callee: "ids", calleeImportance: 3 },
  });
  // An element the model sources at the whole of effect.py: it stands for the module, so its members count as its own.
  const wholeFileModel = {
    elements: new Map([[SCHEMA, { id: SCHEMA, layer: "data-model", type: "objectschema", status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: EFFECT_FILE }] } }]]),
    getRelationship: () => undefined,
  } as any;
  const run = (edges: ExtractedEdge[], existing = model, elementMap = elementOf) => {
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols, edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    return planRelationships(extraction, existing, elementMap, elements, hasTriple);
  };
  const imports: ExtractedEdge = { type: "IMPORTS", from: end("p.local-server.dr_drift.py", "local-server/dr_drift.py"), to: end("p.local-server.domain.mapping.effect", EFFECT_FILE) };

  it("does not link the class that only shares the file with the member's class, and says the member is unmodelled (#2019)", () => {
    // Extraction marks the edge `imported` from the same import (cards/extract.ts).
    const r = run([{ ...write("unique_name"), imported: true }, imports]);
    expect(triples(r).filter((t) => t.includes(SCHEMA))).toEqual([]);
    expect(r.unmodelledCalls).toEqual([expect.objectContaining({ callee: "local-server.domain.mapping.effect.RuleScope.ids", file: EFFECT_FILE, calls: 1, callers: [PLAN], callerCount: 1 })]);
  });

  it("does not link the schema the file as a whole stands for from a name-only write to another class's member", () => {
    const r = run([write("unique_name")], wholeFileModel, new Map([["p.local-server.dr_drift._plan_schemes", PLAN]]));
    expect(triples(r).filter((t) => t.includes(SCHEMA))).toEqual([]);
    expect(r.weakCallPairs.map((w) => w.reason)).toEqual(["member-of-unreferenced-class"]);
  });

  it("links it when the caller's file imports the class's module, and the evidence says the member was rolled up to the file", () => {
    const r = run([imports, write("unique_name")], wholeFileModel, new Map([["p.local-server.dr_drift._plan_schemes", PLAN]]));
    const link = r.relationships.find((x) => x.target === SCHEMA || x.source === SCHEMA);
    expect(link).toBeDefined();
    expect(link!.evidence).toMatchObject({
      rolledUp: true,
      rolledUpEnds: [{ symbol: "local-server.domain.mapping.effect.RuleScope.ids", element: SCHEMA, as: "file", in: EFFECT_FILE }],
    });
  });
});


describe("a test sketch's links rest on its own case's calls (#1642)", () => {
  // context-studio #1922: two cases in one Python test file, only the first has a sketch.
  const SKETCH = "testing.testcasesketch.test-the-offline-ontology-embeds-without-the-model";
  const REGISTRY = "application.applicationservice.pipeline-registry";
  const FILE = "tests/test_extraction_benchmark_replay.py";
  const elementOf = new Map([
    ["p.tests.test_extraction_benchmark_replay.test_the_offline_ontology_embeds_without_the_model", SKETCH],
    ["p.src.pipeline.registry.PipelineRegistry", REGISTRY],
  ]);
  const elements = new Map([
    [SKETCH, { layer: "testing", type: "testcasesketch" }],
    [REGISTRY, { layer: "application", type: "applicationservice" }],
  ]);
  const symbols = [
    { qualifiedName: "p.tests.test_extraction_benchmark_replay.test_the_offline_ontology_embeds_without_the_model", card: { file_path: FILE, name: "test_the_offline_ontology_embeds_without_the_model", label: "Function" } },
    { qualifiedName: "p.tests.test_extraction_benchmark_replay.test_a_new_default_configuration_does_not_move_the_default_benchmark", card: { file_path: FILE, name: "test_a_new_default_configuration_does_not_move_the_default_benchmark", label: "Function" } },
  ];
  const call = (fromName: string): ExtractedEdge => ({
    type: "CALLS",
    from: end(`p.tests.test_extraction_benchmark_replay.${fromName}`, FILE),
    to: end("p.src.pipeline.registry.PipelineRegistry", "src/pipeline/registry.py"),
    evidence: { strategy: "lsp_py_import", confidence: 0.95, candidates: 1, callee: "PipelineRegistry", calleeImportance: 3 },
  });
  const run = (edges: ExtractedEdge[]) =>
    planRelationships({ analyzer: "cbm", project: "p", config: CONFIG, symbols, edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph, model, elementOf, elements, hasTriple);

  it("gives the sketch no link from another case's call, and keeps one from its own", () => {
    expect(triples(run([call("test_a_new_default_configuration_does_not_move_the_default_benchmark")])).filter((t) => t.includes(SKETCH))).toEqual([]);
    expect(triples(run([call("test_the_offline_ontology_embeds_without_the_model")]))).toContain(`${SKETCH} tests ${REGISTRY}`);
  });
});

describe("a call from another file onto a function declared inside a function (#2478)", () => {
  // argument-vocabulary.ts has a z.enum `error` callback inside sectionsArgument; every console.error() / logger.error() in the repo
  // was read as a call to it. Code outside its file can't name it: the match is by name alone.
  const RUN = "application.applicationfunction.run-scripts";
  const elementOf = new Map([["p.scripts.run.main", RUN]]);
  const elements = new Map([[RUN, { layer: "application", type: "applicationfunction" }]]);
  const NESTED = "p.src.vocab.sectionsArgument.error";
  const call = (callerFile = "scripts/run.ts"): ExtractedEdge => ({
    type: "CALLS",
    from: end("p.scripts.run.main", callerFile),
    to: end(NESTED, "src/vocab.ts"),
    evidence: { strategy: "unique_name", confidence: 0.38, candidates: 1, callee: "console.error", calleeImportance: 2 },
  });
  const symbols = (nested: boolean) => [{ qualifiedName: NESTED, card: { file_path: "src/vocab.ts", name: "error", label: "Function" }, ...(nested ? { triage: { nested: true } } : {}) }];
  const run = (edges: ExtractedEdge[], nested: boolean) =>
    planRelationships({ analyzer: "cbm", project: "p", config: CONFIG, symbols: symbols(nested), edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph, model, elementOf, elements, hasTriple);

  it("is listed as an unmodelled call when the callee is a plain function (what the index says)", () => {
    expect(run([call()], false).unmodelledCalls).toEqual([expect.objectContaining({ callee: "src.vocab.sectionsArgument.error", calls: 1 })]);
  });

  it("is a name-only match, not an unmodelled call, when the callee is declared inside a function", () => {
    expect(run([call()], true).unmodelledCalls).toEqual([]);
    expect(weakCallKeys({ edges: [call()], config: CONFIG, symbols: symbols(true) as never }).has(`p.scripts.run.main\n${NESTED}`)).toBe(true);
    expect(weakCallKeys({ edges: [call()], config: CONFIG, symbols: symbols(false) as never }).size).toBe(0);
  });

  it("still counts a call from the nested function's own file", () => {
    const own: ExtractedEdge = { ...call("src/vocab.ts"), from: end("p.scripts.run.main", "src/vocab.ts") };
    expect(weakCallKeys({ edges: [own], config: CONFIG, symbols: symbols(true) as never }).size).toBe(0);
  });
});
