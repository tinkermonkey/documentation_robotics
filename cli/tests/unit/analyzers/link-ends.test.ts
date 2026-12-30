/**
 * Whose call it is (#2367, #2387): the element whose source names the symbol, then the one that stands for its whole file,
 * never one whose code is in another file; and a call made by a closure or a rejected private helper is its modelled caller's.
 */

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONFIG as FAKE_CONFIG, fakeGraph, type FakeNode } from "../../helpers/fake-cbm-graph.js";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { collectExtraction, extractionConfigFrom, type ExtractedEdge, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { changedSymbolNames, linkTouchesRange, planRelationships, sameFileElements } from "../../../src/analyzers/extraction-plan.js";
import { titleNames } from "../../../src/analyzers/link-ends.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";
import { getValidRelationships } from "../../../src/generated/relationship-index.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);
const hasTriple = (id: string) => {
  const p = id.split(".");
  return p.length === 5 && getValidRelationships(`${p[0]}.${p[1]}`, p[2], `${p[3]}.${p[4]}`).length > 0;
};

const RUN = "application.applicationfunction.run";
const SAVE = "application.applicationfunction.save";
const PARSE = "application.applicationfunction.parse";
const A = "src/a.ts";
const B = "src/b.ts";

interface Fn {
  name: string;
  file: string;
  lines: [number, number];
  nested?: boolean;
  visibility?: string;
}
const qn = (f: { name: string; file: string }) => `p.${f.file.replace(/\.ts$/, "").replaceAll("/", ".")}.${f.name}`;
const symbol = (f: Fn) => ({
  qualifiedName: qn(f),
  card: { label: "Function", name: f.name, file_path: f.file, start_line: f.lines[0], end_line: f.lines[1], parent_class: null },
  triage: { visibility: f.visibility ?? "exported", ...(f.nested ? { nested: true } : {}) },
  tier0: null,
});
const end = (f: { name: string; file: string }) => ({ qualifiedName: qn(f), name: f.name, file: f.file });
const call = (from: { name: string; file: string }, to: { name: string; file: string }, evidence: Record<string, unknown> = { strategy: "import_map", confidence: 0.95, candidates: 1 }, type = "CALLS", line?: number) =>
  ({ type, from: end(from), to: end(to), evidence, ...(line ? { line } : {}) }) as unknown as ExtractedEdge;

type El = { id: string; file: string; symbol?: string };
const typeOf = (id: string) => ({ layer: id.split(".")[0], type: id.split(".")[1] });

function plan(fns: Fn[], edges: ExtractedEdge[], els: El[], elementOf: Record<string, string>, options: Record<string, unknown> = {}) {
  const live = new Map(els.map((e) => [e.id, { ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, ...(e.symbol ? { symbol: e.symbol } : {}) }] } }]));
  const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols: fns.map(symbol), edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
  const byQn = new Map(fns.flatMap((f) => (elementOf[f.name] ? [[qn(f), elementOf[f.name]] as const] : [])));
  return planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, byQn, new Map(els.map((e) => [e.id, typeOf(e.id)])), hasTriple, undefined, options as any);
}
const pairs = (r: { relationships: Array<{ source: string; target: string }> }) => r.relationships.map((x) => `${x.source} > ${x.target}`);

const run: Fn = { name: "run", file: A, lines: [10, 40] };
const save: Fn = { name: "save", file: B, lines: [1, 9] };
const parse: Fn = { name: "parse", file: B, lines: [11, 19] };

describe("a call rolls up only to an element with code in the callee's file (#2367)", () => {
  const helper: Fn = { name: "helper", file: B, lines: [21, 29] };

  it("does not take the element of a symbol in another file that has the callee's parent name", () => {
    // `src/b.ts` and a symbol `b` of `src/index.ts` can have one qualified name.
    const namesake = { ...symbol({ name: "b", file: "src/index.ts", lines: [1, 2] }), qualifiedName: "p.src.b" };
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols: [symbol(run), namesake], edges: [call(run, helper)], fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    const els = new Map([[RUN, typeOf(RUN)], [SAVE, typeOf(SAVE)]]);
    const r = planRelationships(extraction, { elements: new Map(), getRelationship: () => undefined } as any, new Map([[qn(run), RUN], ["p.src.b", SAVE]]), els, hasTriple);
    expect(pairs(r)).toEqual([]);
    expect(r.unmodelledCalls.map((u) => u.callee)).toEqual(["src.b.helper"]);
  });

  it("takes the element sourced at the callee's whole file, and says so", () => {
    const r = plan([run, helper], [call(run, helper)], [{ id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B }], { run: RUN });
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
    expect(r.relationships[0].evidence?.rolledUpEnds).toEqual([{ symbol: "src.b.helper", element: SAVE, as: "file", in: B }]);
  });

  it("takes the element that names the callee before the one sourced at the file", () => {
    const r = plan([run, save], [call(run, save)], [{ id: RUN, file: A, symbol: "run" }, { id: PARSE, file: B }, { id: SAVE, file: B, symbol: "save" }], { run: RUN });
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
    expect(r.relationships[0].evidence?.rolledUpEnds).toBeUndefined();
  });
});

describe("a direct call into modelled code is a suggested link (#2387)", () => {
  const FEATURE = "product.feature.a-first";

  it("is the function's when a feature names the same function and was matched to it", () => {
    const els = [{ id: FEATURE, file: A, symbol: "run" }, { id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B, symbol: "save" }];
    expect(pairs(plan([run, save], [call(run, save)], els, { run: FEATURE, save: SAVE }))).toEqual([`${RUN} > ${SAVE}`]);
  });

  it("is the function's when a closure inside it makes the call, and the evidence names the function", () => {
    const inner: Fn = { name: "inner", file: A, lines: [20, 25], nested: true, visibility: "local" };
    const r = plan([run, inner, save], [call(inner, save)], [{ id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B, symbol: "save" }], { run: RUN, save: SAVE });
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
    expect(r.relationships[0].evidence?.rolledUpEnds).toEqual([{ symbol: "src.a.inner", element: RUN, as: "container", in: "src.a.run" }]);
  });

  it("keeps a call the range changed among the sites shown, however many older ones there are", () => {
    const inners = [1, 2, 3, 4].map((n): Fn => ({ name: `inner${n}`, file: A, lines: [10 + n * 4, 12 + n * 4], nested: true, visibility: "local" }));
    const els = [{ id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B, symbol: "save" }];
    const r = plan([run, ...inners, save], inners.map((i) => call(i, save)), els, { run: RUN, save: SAVE }, { seeds: new Set([qn(inners[3])]) });
    expect(r.relationships[0].evidence?.sites.map((s) => s.from)).toContain(qn(inners[3]));
    expect(r.relationships[0].evidence?.sites).toHaveLength(3);
  });
});

describe("the changed symbols of a since run (#2137)", () => {
  const testCase = { qualifiedName: "p.src.a.test::loads", card: { label: "TestCase", name: "loads", file_path: "src/a.test.ts", start_line: 10, end_line: 14 } };
  const fn = { qualifiedName: "p.src.a.load", card: { label: "Function", name: "load", file_path: "src/a.ts", start_line: 1, end_line: 5 } };
  const hunks = new Map([["src/a.test.ts", [[12, 12] as [number, number]]], ["src/a.ts", [[2, 2] as [number, number]]]]);

  it("adds a changed test case, which the analyzer never names, to the symbols it does", () => {
    const seeds = changedSymbolNames([testCase, fn] as never, { seeds: new Set(), hunks });
    expect([...seeds!]).toEqual([testCase.qualifiedName]);
    const link = { evidence: { kind: "edge:CALLS", edges: 1, sites: [{ from: testCase.qualifiedName, fromFile: "src/a.test.ts", to: fn.qualifiedName, toFile: "src/a.ts" }] } };
    expect(linkTouchesRange(link as never, { seeds, changed: new Set(["src/a.test.ts"]) })).toBe(true);
  });

  it("leaves out a test case the range did not touch, and gives nothing when the analyzer gave nothing", () => {
    const elsewhere = new Map([["src/a.test.ts", [[30, 30] as [number, number]]]]);
    expect([...changedSymbolNames([testCase] as never, { seeds: new Set(["x"]), hunks: elsewhere })!]).toEqual(["x"]);
    expect(changedSymbolNames([testCase] as never, { hunks })).toBeUndefined();
  });
});

describe("who makes a call, by the line it is on (#2387)", () => {
  const FIRST = "application.applicationfunction.first";
  const SECOND = "application.applicationfunction.second";
  const strong = { strategy: "import_map", confidence: 0.95, candidates: 1 };
  const first: Fn = { name: "first", file: A, lines: [1, 9] };
  const second: Fn = { name: "second", file: A, lines: [11, 19] };
  // The index keeps one node for the two closures named step: the last one's lines, the calls of both.
  const step: Fn = { name: "step", file: A, lines: [12, 14], nested: true, visibility: "local" };
  const els = [{ id: FIRST, file: A, symbol: "first" }, { id: SECOND, file: A, symbol: "second" }, { id: SAVE, file: B, symbol: "save" }, { id: PARSE, file: B, symbol: "parse" }];
  const own = { first: FIRST, second: SECOND, save: SAVE, parse: PARSE };

  it("gives each call of two closures with one name to the function it is written in", () => {
    const r = plan([first, second, step, save, parse], [call(step, save, strong, "CALLS", 3), call(step, parse, strong, "CALLS", 13)], els, own);
    expect(pairs(r).sort()).toEqual([`${FIRST} > ${SAVE}`, `${SECOND} > ${PARSE}`]);
  });

  it("gives a usage, which has no line, to nobody when the closure's name is shared", () => {
    const ORDER = "application.dataobject.order";
    const order: Fn = { name: "Order", file: B, lines: [21, 29] };
    const usage = { type: "USAGE", from: end(step), to: end(order), imported: true } as unknown as ExtractedEdge;
    const of = (...edges: ExtractedEdge[]) => pairs(plan([first, second, step, order, parse], [usage, ...edges], [...els, { id: ORDER, file: B, symbol: "Order" }], { ...own, Order: ORDER }));
    expect(of()).toEqual([`${SECOND} > ${ORDER}`]);
    expect(of(call(step, parse, strong, "CALLS", 3))).toEqual([`${FIRST} > ${PARSE}`]);
  });

  it("gives a top-level function no call that a closure of its name makes elsewhere in the file", () => {
    const check: Fn = { name: "second", file: A, lines: [11, 19] };
    expect(pairs(plan([first, check, save], [call(check, save, strong, "CALLS", 5)], els, own))).toEqual([`${FIRST} > ${SAVE}`]);
  });

  it("keeps the calls of a top-level function whose name a later closure has", () => {
    // `step` is a top-level function and a closure of `second`: the index has the closure's lines.
    const STEP = "application.applicationfunction.step";
    const r = plan([second, step, save, parse], [call(step, save, strong, "CALLS", 3), call(step, parse, strong, "CALLS", 13)], [...els, { id: STEP, file: A, symbol: "step" }], { ...own, step: STEP });
    expect(pairs(r).sort()).toEqual([`${SECOND} > ${PARSE}`, `${STEP} > ${SAVE}`]);
  });

  it("gives a call the index leaves on the file to the function around its line", () => {
    const file = { name: "a.ts", file: A };
    expect(pairs(plan([first, save], [call(file, save, strong, "CALLS", 5)], els, own))).toEqual([`${FIRST} > ${SAVE}`]);
    expect(pairs(plan([first, save], [call(file, save, strong, "CALLS", 50)], els, own))).toEqual([]);
  });

  it("keeps a call for the element that names a variable holding the function", () => {
    // `export const handler = createHandler()`: the index gives handler the calls of the function createHandler returns.
    const HANDLER = "application.applicationservice.handler";
    const handler = { name: "handler", file: A };
    const r = plan([first, save], [call(handler, save, strong, "CALLS", 5)], [...els, { id: HANDLER, file: A, symbol: "handler" }], own);
    expect(pairs(r)).toEqual([`${SAVE} > ${HANDLER}`]);
    expect(r.relationships[0].evidence?.sites[0].writtenIn).toBe(qn(first));
    for (const changed of [qn(handler), qn(first)]) expect(linkTouchesRange(r.relationships[0], { seeds: new Set([changed]), changed: new Set() })).toBe(true);
  });

  it("does not take a variable whose name ends its file's name for the file", () => {
    const TS = "application.applicationservice.ts";
    const ts = { name: "ts", file: A };
    expect(pairs(plan([first, save], [call(ts, save, strong, "CALLS", 5)], [...els, { id: TS, file: A, symbol: "ts" }], own))).toEqual([`${SAVE} > ${TS}`]);
  });

  it("counts such a call as the range's when the function around it changed", () => {
    const file = { name: "a.ts", file: A };
    const touched = (caller: { name: string; file: string }, changed: Fn) => plan([first, second, step, save], [call(caller, save, strong, "CALLS", 3)], els, own).relationships.map((r) => linkTouchesRange(r, { seeds: new Set([qn(changed)]), changed: new Set() }));
    expect(touched(file, first)).toEqual([true]);
    expect(touched(step, first)).toEqual([true]);
    expect(touched(step, second)).toEqual([false]);
  });

  it("gives a closure's call in a method to the class, when the method is no element", () => {
    const SVC = "application.applicationservice.svc";
    const live = new Map([[SVC, { ...typeOf(SVC), id: SVC, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: A, symbol: "Svc" }] } }]]);
    const cls = { ...symbol({ name: "Svc", file: A, lines: [1, 30] }), card: { label: "Class", name: "Svc", file_path: A, start_line: 1, end_line: 30, parent_class: null } };
    const go = { ...symbol({ name: "Svc.go", file: A, lines: [5, 20] }), card: { label: "Method", name: "go", file_path: A, start_line: 5, end_line: 20, parent_class: "src.a.Svc" } };
    const inner: Fn = { name: "Svc.go.inner", file: A, lines: [6, 9], nested: true };
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols: [cls, go, symbol(inner), symbol(save)], edges: [call(inner, save, strong, "CALLS", 7)], fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    const r = planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, new Map([[qn({ name: "Svc", file: A }), SVC], [qn(save), SAVE]]), new Map([SVC, SAVE].map((id) => [id, typeOf(id)])), hasTriple);
    expect(pairs(r)).toEqual([`${SAVE} > ${SVC}`]);
  });

  it("reads the element of a renamed file at its new path", () => {
    const old = [{ id: "product.feature.a-first", file: "src/old.ts", symbol: "run" }, { id: RUN, file: "src/old.ts", symbol: "run" }, { id: SAVE, file: B, symbol: "save" }];
    const r = plan([run, save], [call(run, save)], old, { run: "product.feature.a-first", save: SAVE }, { renames: new Map([["src/old.ts", A]]) });
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
  });

  it("does not depend on the order of the elements when one of them names both ends", () => {
    const ONE = "application.applicationservice.one";
    const TWO = "application.applicationservice.two";
    const of = (ids: string[]) => {
      const locations: Record<string, Array<{ file: string; symbol: string }>> = { [ONE]: [{ file: A, symbol: "run" }, { file: B, symbol: "save" }], [TWO]: [{ file: B, symbol: "save" }] };
      const live = new Map(ids.map((id) => [id, { ...typeOf(id), id, status: "unchanged", attributes: {}, sourceReference: { locations: locations[id] } }]));
      const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols: [run, save].map(symbol), edges: [call(run, save)], fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
      return pairs(planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, new Map([[qn(run), ONE]]), new Map(ids.map((id) => [id, typeOf(id)])), hasTriple));
    };
    expect(of([ONE, TWO])).toEqual([`${ONE} > ${TWO}`]);
    expect(of([TWO, ONE])).toEqual(of([ONE, TWO]));
  });
});

describe("elements that stand for one function alike (#2387)", () => {
  it("take its calls in the same way whatever the order of the model", () => {
    const [ONE, TWO] = ["application.applicationservice.one", "application.applicationservice.two"];
    const of = (...ids: string[]) => pairs(plan([run, save], [call(run, save)], [...ids.map((id) => ({ id, file: A, symbol: "run" })), { id: SAVE, file: B, symbol: "save" }], { run: ids[0], save: SAVE }));
    expect(of(ONE, TWO)).toEqual([`${SAVE} > ${ONE}`]);
    expect(of(TWO, ONE)).toEqual(of(ONE, TWO));
  });
});

describe("a since run whose caller is in a file the range left alone (#2387)", () => {
  const node = (name: string, file: string, lines: [number, number], source = `export function ${name}() {\n}`): FakeNode => ({ label: "Function", name, qualified_name: qn({ name, file }), file_path: file, start_line: lines[0], end_line: lines[1], source });
  const typed = (callee: string) => ({ strategy: "import_map", confidence: 0.95, candidates: 1, callee });
  const text = ["export function run() {", "  const step = () => save();", "  step();", "  priv();", "}", "function priv() {", "  parse();", "}"].join("\n");
  const els = [{ id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B, symbol: "save" }, { id: PARSE, file: B, symbol: "parse" }];

  it("reads the function around a closure and the caller of a rejected helper there", async () => {
    const root = mkdtempSync(join(tmpdir(), "dr-callers-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, A), text);
      const graph = fakeGraph({
        nodes: [node("run", A, [1, 5]), node("step", A, [2, 2], "const step = () => save();"), node("priv", A, [6, 8], "function priv() {"), node("save", B, [1, 3]), node("parse", B, [5, 7])],
        edges: [
          { type: "CALLS", from: qn({ name: "step", file: A }), to: qn(save), evidence: typed("save"), line: 2 },
          { type: "CALLS", from: qn({ name: "run", file: A }), to: qn({ name: "priv", file: A }), evidence: typed("priv"), line: 4 },
          { type: "CALLS", from: qn({ name: "priv", file: A }), to: qn(parse), evidence: typed("parse"), line: 7 },
        ],
      });
      const extraction = await collectExtraction(graph, FAKE_CONFIG, "cbm", { sourceRoot: root, files: new Set([B]) });
      expect(extraction.symbols.map((s) => s.card.name).sort()).toEqual(["parse", "save"]);
      const live = new Map(els.map((e) => [e.id, { ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, symbol: e.symbol }] } }]));
      const r = planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, new Map([[qn(save), SAVE], [qn(parse), PARSE]]), new Map(els.map((e) => [e.id, typeOf(e.id)])), hasTriple, undefined, { notElements: new Set([`${A}#priv`]) });
      expect(r.relationships.map((x) => `${x.source} > ${x.target} ${x.evidence?.kind}`).sort()).toEqual([`${RUN} > ${PARSE} edge:CALL_VIA_HELPER`, `${RUN} > ${SAVE} edge:CALLS`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a since run whose changed file calls from a closure in a method (#2387)", () => {
  it("reads the call the index leaves on the file, when the callee's file is unchanged", async () => {
    const GO = "application.applicationfunction.go";
    const root = mkdtempSync(join(tmpdir(), "dr-file-calls-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, A), ["export function go() {", "  [1].map(() => parse());", "}"].join("\n"));
      const graph = fakeGraph({
        nodes: [
          { label: "Function", name: "go", qualified_name: qn({ name: "go", file: A }), file_path: A, start_line: 1, end_line: 3, source: "export function go() {" },
          { label: "File", name: "a.ts", qualified_name: "p.src.a.ts.__file__", file_path: A },
          { label: "Function", name: "parse", qualified_name: qn(parse), file_path: B, start_line: 11, end_line: 19, source: "export function parse() {" },
        ],
        edges: [{ type: "CALLS", from: "p.src.a.ts.__file__", to: qn(parse), evidence: { strategy: "import_map", confidence: 0.95, candidates: 1, callee: "parse" }, line: 2 }],
      });
      const extraction = await collectExtraction(graph, FAKE_CONFIG, "cbm", { sourceRoot: root, files: new Set([A]) });
      const at = [{ id: GO, file: A, symbol: "go" }, { id: PARSE, file: B, symbol: "parse" }];
      const live = new Map(at.map((e) => [e.id, { ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, symbol: e.symbol }] } }]));
      const r = planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, new Map([[qn({ name: "go", file: A }), GO]]), new Map(at.map((e) => [e.id, typeOf(e.id)])), hasTriple);
      expect(pairs(r)).toEqual([`${GO} > ${PARSE}`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a since run whose caller file has a top-level function and a closure of one name (#2387)", () => {
  it("gives each its own calls, as a run over every file does", async () => {
    const C = "src/c.ts";
    const [STEP, SECOND, OTHER] = ["step", "second", "other"].map((n) => `application.applicationfunction.${n}`);
    const node = (name: string, file: string, start: number, end: number, source: string): FakeNode => ({ label: "Function", name, qualified_name: qn({ name, file }), file_path: file, start_line: start, end_line: end, source });
    const edge = (from: string, callee: string, file: string, line: number) => ({ type: "CALLS", from: qn({ name: from, file: A }), to: qn({ name: callee, file }), evidence: { strategy: "import_map", confidence: 0.95, candidates: 1, callee }, line });
    const root = mkdtempSync(join(tmpdir(), "dr-namesakes-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, A), ["export function step() {", "  other();", "}", "export function second() {", "  const step = () => parse();", "  step();", "}"].join("\n"));
      const graph = () => fakeGraph({
        nodes: [node("step", A, 5, 5, "const step = () => parse();"), node("second", A, 4, 7, "export function second() {"), node("parse", B, 1, 3, "export function parse() {"), node("other", C, 1, 3, "export function other() {")],
        edges: [edge("step", "other", C, 2), edge("step", "parse", B, 5)],
      });
      const ids: Record<string, string> = { step: STEP, second: SECOND, parse: PARSE, other: OTHER };
      const files: Record<string, string> = { step: A, second: A, parse: B, other: C };
      const live = new Map(Object.entries(ids).map(([name, id]) => [id, { ...typeOf(id), id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: files[name], symbol: name }] } }]));
      const links = async (scope?: string[]) => {
        const extraction = await collectExtraction(graph(), FAKE_CONFIG, "cbm", { sourceRoot: root, ...(scope ? { files: new Set(scope) } : {}) });
        const own = new Map(extraction.symbols.map((s) => [s.qualifiedName, ids[s.card.name]]));
        return pairs(planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, own, new Map([...live.keys()].map((id) => [id, typeOf(id)])), hasTriple)).sort();
      };
      expect(await links()).toEqual([`${SECOND} > ${PARSE}`, `${STEP} > ${OTHER}`]);
      expect(await links([B])).toEqual([`${SECOND} > ${PARSE}`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a call made through a private helper that is no element (#2387)", () => {
  const helper: Fn = { name: "changedFields", file: A, lines: [50, 60], visibility: "private" };
  const els = [{ id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B, symbol: "save" }];
  const edges = [call(run, helper), call(helper, save, { strategy: "import_map", confidence: 0.75, candidates: 1 })];
  const rejected = { notElements: new Set([`${A}#changedFields`]) };

  it("belongs to the modelled function that calls the helper, marked as its own kind", () => {
    const r = plan([run, helper, save], edges, els, { run: RUN, save: SAVE }, rejected);
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
    expect(r.relationships[0].evidence).toMatchObject({ kind: "edge:CALL_VIA_HELPER", via: ["src.a.changedFields"], confidence: 0.75 });
    expect(r.relationships[0].evidence?.sites.map((s) => [s.from, s.to])).toEqual([[qn(run), qn(helper)], [qn(helper), qn(save)]]);
  });

  it("is not suggested for an exported one", () => {
    expect(pairs(plan([run, { ...helper, visibility: "exported" }, save], edges, els, { run: RUN, save: SAVE }, rejected))).toEqual([]);
  });

  it("adds nothing to a pair a direct call links", () => {
    const r = plan([run, helper, save], [...edges, call(run, save)], els, { run: RUN, save: SAVE }, rejected);
    expect(r.relationships.map((x) => x.evidence?.kind)).toEqual(["edge:CALLS"]);
  });

  it("is nobody's when more than three modelled functions share the helper", () => {
    const callers = [1, 2, 3, 4].map((n): Fn => ({ name: `use${n}`, file: A, lines: [100 * n, 100 * n + 9] }));
    const id = (f: Fn) => `application.applicationfunction.${f.name}`;
    const of = (n: number) => {
      const some = callers.slice(0, n);
      const all = [...some.map((f) => ({ id: id(f), file: A, symbol: f.name })), { id: SAVE, file: B, symbol: "save" }];
      return plan([...some, helper, save], [...some.map((f) => call(f, helper)), edges[1]], all, { save: SAVE, ...Object.fromEntries(some.map((f) => [f.name, id(f)])) }, rejected);
    };
    expect(of(3).relationships).toHaveLength(3);
    expect(of(4).relationships).toEqual([]);
    expect(of(3).helperCallsLeftOut).toEqual([]);
    expect(of(4).helperCallsLeftOut).toEqual([{ helper: "src.a.changedFields", why: "shared", callers: callers.map(id), callerCount: 4, reaches: [SAVE] }]);
  });
});

describe("a call made in a private method (#2774)", () => {
  const MODEL = "application.applicationcomponent.model";
  const method = (name: string, lines: [number, number], visibility: string) => ({
    qualifiedName: `p.src.a.Model.${name}`,
    card: { label: "Method", name, file_path: A, start_line: lines[0], end_line: lines[1], parent_class: "p.src.a.Model" },
    triage: { visibility },
    tier0: null as unknown,
  });
  const at = (name: string) => ({ name: `Model.${name}`, file: A });
  const cls = { qualifiedName: "p.src.a.Model", card: { label: "Class", name: "Model", file_path: A, start_line: 1, end_line: 99, parent_class: null }, triage: { visibility: "exported" }, tier0: null };
  const MANIFEST = "application.applicationfunction.save-manifest";
  const els: El[] = [{ id: MODEL, file: A, symbol: "Model" }, { id: MANIFEST, file: A, symbol: "Model.saveManifest" }, { id: SAVE, file: B, symbol: "save" }];
  const planned = (write: ReturnType<typeof method>) => {
    const live = new Map(els.map((e) => [e.id, { ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, symbol: e.symbol }] } }]));
    const symbols = [cls, method("saveManifest", [10, 20], "public"), write, symbol(save)];
    const edges = [call(at("saveManifest"), at("writeManifest")), call(at("writeManifest"), save)];
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols, edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    const elementOf = new Map([["p.src.a.Model", MODEL], ["p.src.a.Model.saveManifest", MANIFEST], [qn(save), SAVE]]);
    return planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, elementOf, new Map(els.map((e) => [e.id, typeOf(e.id)])), hasTriple);
  };

  it("counts as the modelled method's that calls it, though its class is modelled", () => {
    const r = planned(method("writeManifest", [30, 40], "private"));
    const link = r.relationships.find((x) => x.source === MANIFEST && x.target === SAVE);
    expect(link?.evidence).toMatchObject({ kind: "edge:CALL_VIA_HELPER", via: ["src.a.Model.writeManifest"] });
    // A public one is a method of its own to decide on: its calls are the class's.
    expect(pairs(planned(method("writeManifest", [30, 40], "public")))).not.toContain(`${MANIFEST} > ${SAVE}`);
  });

  it("rolls up through a private function nobody has decided on, and not through one that is to be an element", () => {
    const helper = method("writeManifest", [30, 40], "private");
    expect(pairs(planned(helper))).toContain(`${MANIFEST} > ${SAVE}`);
    const suggested = { ...helper, tier0: { kind: "decide", rule: "x", layer: "application", type: "applicationfunction" } };
    expect(pairs(planned(suggested))).not.toContain(`${MANIFEST} > ${SAVE}`);
    const narrowed = { ...helper, tier0: { kind: "narrow", rule: "x", candidates: [{ layer: "ux", type: "view" }] } };
    expect(pairs(planned(narrowed))).not.toContain(`${MANIFEST} > ${SAVE}`);
    // The same for a plain function of the file.
    const fn: Fn = { name: "changedFields", file: A, lines: [50, 60], visibility: "private" };
    const r = plan([run, fn, save], [call(run, fn), call(fn, save)], [{ id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B, symbol: "save" }], { run: RUN, save: SAVE });
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
  });
});

describe("a shared handler a test case names (#2774)", () => {
  it("stays the subject of the cases whose title names it", () => {
    const BRIEF = "application.applicationfunction.changeset-brief-handler";
    const handler: Fn = { name: "changesetBriefHandler", file: B, lines: [1, 9] };
    const cases = ["changeset_brief > keeps to its budget", "a plan > is cut short", "x > y", "z"].map((title, i) => {
      const file = `tests/t${i}.test.ts`;
      return { id: `testing.testcasesketch.c${i}`, file, title, name: title };
    });
    const symbols = [symbol(handler), ...cases.map((c) => ({ ...symbol({ name: c.title, file: c.file, lines: [1, 5] }), qualifiedName: qn(c), card: { label: "TestCase", name: c.title, file_path: c.file, start_line: 1, end_line: 5, parent_class: null } }))];
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols, edges: cases.map((c) => call(c, handler)), fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    const els: El[] = [{ id: BRIEF, file: B, symbol: "changesetBriefHandler" }, ...cases.map((c) => ({ id: c.id, file: c.file, symbol: c.title }))];
    const live = new Map(els.map((e) => [e.id, { ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, symbol: e.symbol }] } }]));
    const r = planRelationships(extraction, { elements: live, getRelationship: () => undefined } as any, new Map([[qn(handler), BRIEF], ...cases.map((c) => [qn(c), c.id] as [string, string])]), new Map(els.map((e) => [e.id, typeOf(e.id)])), hasTriple);
    expect(pairs(r)).toEqual([`testing.testcasesketch.c0 > ${BRIEF}`]);
    expect(r.sharedTestHelpers).toEqual([{ id: BRIEF, files: 4 }]);
  });

  it("confirms a link the model holds, whatever the title says and however many files call it", () => {
    const LOAD = "application.applicationfunction.load";
    const OWNER = "application.applicationcomponent.store";
    const load: Fn = { name: "load", file: "src/store.ts", lines: [1, 9] };
    const cases = [0, 1, 2].map((i) => ({ id: `testing.testcasesketch.c${i}`, file: i ? `tests/t${i}.test.ts` : "tests/store.test.ts", name: `case ${i}` }));
    const symbols = [symbol(load), ...cases.map((c) => ({ ...symbol({ ...c, lines: [1, 5] }), card: { label: "TestCase", name: c.name, file_path: c.file, start_line: 1, end_line: 5, parent_class: null } }))];
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols, edges: cases.map((c) => call(c, load)), fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    const els: El[] = [{ id: LOAD, file: load.file, symbol: "load" }, { id: OWNER, file: load.file }, ...cases.map((c) => ({ id: c.id, file: c.file, symbol: c.name }))];
    const live = new Map(els.map((e) => [e.id, { ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, ...(e.symbol ? { symbol: e.symbol } : {}) }] } }]));
    const held = [[cases[1].id, LOAD], [cases[0].id, OWNER]].map(([source, target]) => ({ source, predicate: "tests", target, status: "unchanged" }));
    const model = { elements: live, relationships: () => held, getRelationship: (a: string, q: string, b: string) => held.find((r) => r.source === a && r.predicate === q && r.target === b) } as any;
    const r = planRelationships(extraction, model, new Map([[qn(load), LOAD], ...cases.map((c) => [qn(c), c.id] as [string, string])]), new Map(els.map((e) => [e.id, typeOf(e.id)])), hasTriple, undefined, { includePresent: true, matchInferredPresent: true });
    // store.test.ts is named after store.ts, so its call counts too: the link to the file's owner is still confirmed beside it.
    expect(pairs(r)).toEqual([`${cases[0].id} > ${LOAD}`]);
    expect(r.present!.map((x) => `${x.source} > ${x.target} ${x.edge}`).sort()).toEqual([`${cases[0].id} > ${OWNER} TEST_FILE_NAME`, `${cases[1].id} > ${LOAD} CALLS`]);
  });

  it("leaves a case's calls into another package as they were", () => {
    const shared: Fn = { name: "setupShared", file: "packages/a/src/h.ts", lines: [1, 9] };
    const other: Fn = { name: "other", file: "packages/b/src/o.ts", lines: [1, 9] };
    const SHARED = "application.applicationfunction.setup-shared";
    const OTHER = "application.applicationfunction.other";
    const planned = (title: string, held: string[] = [], inModel = true) => {
      const cases = [title, "y", "z"].map((name, i) => ({ id: `testing.testcasesketch.c${i}`, file: `packages/a/tests/t${i}.test.ts`, name }));
      const symbols = [symbol(shared), symbol(other), ...cases.map((c) => ({ ...symbol({ ...c, lines: [1, 5] }), card: { label: "TestCase", name: c.name, file_path: c.file, start_line: 1, end_line: 5, parent_class: null } }))];
      const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols, edges: [...cases.map((c) => call(c, shared)), call(cases[0], other)], fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
      const els = [{ id: SHARED, file: shared.file, symbol: shared.name }, { id: OTHER, file: other.file, symbol: other.name }, ...cases.map((c) => ({ id: c.id, file: c.file, symbol: c.name }))];
      const live = new Map((inModel ? els : []).map((e) => [e.id, { ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, symbol: e.symbol }] } }]));
      const links = held.map((target) => ({ source: cases[0].id, predicate: "tests", target, status: "unchanged" }));
      const model = { elements: live, relationships: () => links, getRelationship: (a: string, q: string, b: string) => links.find((r) => r.source === a && r.predicate === q && r.target === b) } as any;
      const r = planRelationships(extraction, model, new Map([[qn(shared), SHARED], [qn(other), OTHER], ...cases.map((c) => [qn(c), c.id] as [string, string])]), new Map(els.map((e) => [e.id, typeOf(e.id)])), hasTriple, undefined, { includePresent: true });
      return { suggested: r.relationships.map((x) => x.target).sort(), present: r.present!.map((x) => x.target).sort() };
    };
    expect(planned("x")).toEqual({ suggested: [OTHER], present: [] });
    expect(planned("x", [SHARED])).toEqual({ suggested: [OTHER], present: [SHARED] });
    expect(planned("x", [SHARED, OTHER])).toEqual({ suggested: [], present: [OTHER, SHARED] });
    // Named by its title, also while the element is only planned by this run.
    expect(planned("setup_shared works").suggested).toEqual([OTHER, SHARED]);
    expect(planned("setup_shared works", [], false).suggested).toEqual([OTHER, SHARED]);
  });

  it("counts the project's test files for a method called on an instance, not only the run's", () => {
    const load: Fn = { name: "load", file: B, lines: [1, 9] };
    const c = { id: "testing.testcasesketch.c", file: "tests/t.test.ts", name: "case" };
    const LOAD = "application.applicationfunction.load";
    const planned = (files: number) => {
      const symbols = [symbol(load), { ...symbol({ ...c, lines: [1, 5] }), card: { label: "TestCase", name: c.name, file_path: c.file, start_line: 1, end_line: 5, parent_class: null } }];
      const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols, edges: [call(c, load)], fileSymbols: {}, routes: [], summary: {}, methodTestFiles: new Map([[qn(load), files]]) } as unknown as ExtractionGraph;
      return planRelationships(extraction, { elements: new Map(), getRelationship: () => undefined } as any, new Map([[qn(load), LOAD], [qn(c), c.id]]), new Map([[LOAD, typeOf(LOAD)], [c.id, typeOf(c.id)]]), hasTriple);
    };
    expect(pairs(planned(2))).toEqual([`${c.id} > ${LOAD}`]);
    expect(pairs(planned(3))).toEqual([]);
    expect(planned(3).sharedTestHelpers).toEqual([{ id: LOAD, files: 3 }]);
  });

  it("is named by its words in a row, never by one word alone", () => {
    expect(titleNames("changeset_brief names > keeps to 15 KB", "changesetBriefHandler")).toBe(true);
    expect(titleNames("inCliTerms on a named call", "inCliTerms")).toBe(true);
    expect(titleNames("Storage.load > reads", "Storage.load")).toBe(true);
    expect(titleNames("codebase_verify answers", "createCodebaseVerifyHandler")).toBe(true);
    expect(titleNames("builds a test model", "createTestModel")).toBe(false);
    expect(titleNames("loads a model", "load")).toBe(false);
    expect(titleNames("we load what storage has", "Storage.load")).toBe(false);
    expect(titleNames("a brief of the changeset", "changesetBriefHandler")).toBe(false);
  });
});

describe("a helper's calls beyond the ones that link (#2387)", () => {
  const h = (n: number): Fn => ({ name: `h${n}`, file: A, lines: [50 + n * 10, 55 + n * 10], visibility: "private" });
  const els = [{ id: RUN, file: A, symbol: "run" }, { id: SAVE, file: B, symbol: "save" }];
  const chain = (n: number) => {
    const hs = Array.from({ length: n }, (_, i) => h(i + 1));
    const edges = [call(run, hs[0]), ...hs.slice(1).map((x, i) => call(hs[i], x)), call(hs[n - 1], save)];
    return plan([run, ...hs, save], edges, els, { run: RUN, save: SAVE }, { notElements: new Set(hs.map((x) => `${A}#${x.name}`)) });
  };

  it("are followed through three helpers, and said to be left out past them", () => {
    expect(pairs(chain(3))).toEqual([`${RUN} > ${SAVE}`]);
    expect(pairs(chain(4))).toEqual([]);
    expect(chain(4).helperCallsLeftOut).toEqual([{ helper: "src.a.h4", why: "deep", callers: [RUN], callerCount: 1, reaches: [SAVE] }]);
  });

  it("are not listed for a chain of helpers no element calls", () => {
    const hs = [h(1), h(2), h(3), h(4)];
    const r = plan([...hs, save], [...hs.slice(1).map((x, i) => call(hs[i], x)), call(hs[3], save)], els, { save: SAVE }, { notElements: new Set(hs.map((x) => `${A}#${x.name}`)) });
    expect(r.helperCallsLeftOut).toEqual([]);
  });

  it("name the far caller when a near one is linked", () => {
    const FAR = "application.applicationfunction.far";
    const far: Fn = { name: "far", file: A, lines: [42, 45] };
    const hs = [h(1), h(2), h(3), h(4)];
    const edges = [call(far, hs[0]), ...hs.slice(1).map((x, i) => call(hs[i], x)), call(run, hs[3]), call(hs[3], save)];
    const r = plan([run, far, ...hs, save], edges, [...els, { id: FAR, file: A, symbol: "far" }], { run: RUN, far: FAR, save: SAVE }, { notElements: new Set(hs.map((x) => `${A}#${x.name}`)) });
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
    expect(r.helperCallsLeftOut).toEqual([{ helper: "src.a.h4", why: "deep", callers: [FAR], callerCount: 1, reaches: [SAVE] }]);
  });

  it("name what a shared helper calls that no element names", () => {
    const fns = [1, 2, 3, 4].map((i): Fn => ({ name: `u${i}`, file: A, lines: [i * 10, i * 10 + 5] }));
    const id = (f: Fn) => `application.applicationfunction.${f.name}`;
    const r = plan([...fns, h(1), parse], [...fns.map((f) => call(f, h(1))), call(h(1), parse)], fns.map((f) => ({ id: id(f), file: A, symbol: f.name })), Object.fromEntries(fns.map((f) => [f.name, id(f)])), { notElements: new Set([`${A}#h1`]) });
    expect(r.helperCallsLeftOut).toEqual([{ helper: "src.a.h1", why: "shared", callers: fns.map(id), callerCount: 4, reaches: [], unmodelled: ["src.b.parse"] }]);
  });

  it("are not listed as left out for a caller the link is suggested for some other way", () => {
    const fns = [1, 2, 3, 4].map((i): Fn => ({ name: `u${i}`, file: A, lines: [i * 10, i * 10 + 5] }));
    const id = (f: Fn) => `application.applicationfunction.${f.name}`;
    const of = (...direct: Fn[]) =>
      plan([...fns, h(1), save], [...fns.map((f) => call(f, h(1))), call(h(1), save), ...direct.map((f) => call(f, save))], [...fns.map((f) => ({ id: id(f), file: A, symbol: f.name })), els[1]], { ...Object.fromEntries(fns.map((f) => [f.name, id(f)])), save: SAVE }, { notElements: new Set([`${A}#h1`]) }).helperCallsLeftOut;
    expect(of(fns[0])).toMatchObject([{ callers: fns.slice(1).map(id), callerCount: 3, reaches: [SAVE] }]);
    expect(of(...fns)).toEqual([]);
  });

  it("are not listed as left out for a link the model holds", () => {
    const fns = [1, 2, 3, 4].map((i): Fn => ({ name: `u${i}`, file: A, lines: [i * 10, i * 10 + 5] }));
    const id = (f: Fn) => `application.applicationfunction.${f.name}`;
    const all = [...fns, save];
    const live = new Map(all.map((f) => [id(f), { ...typeOf(id(f)), id: id(f), status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: f.file, symbol: f.name }] } }]));
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols: [...all, h(1)].map(symbol), edges: [...fns.map((f) => call(f, h(1))), call(h(1), save)], fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    const of = (held: string[]) =>
      planRelationships(extraction, { elements: live, getRelationship: (a: string, _p: string, b: string) => (held.includes(a) && b === SAVE ? { status: "unchanged" } : undefined) } as any, new Map(all.map((f) => [qn(f), id(f)])), new Map(all.map((f) => [id(f), typeOf(id(f))])), hasTriple, undefined, { notElements: new Set([`${A}#h1`]) }).helperCallsLeftOut;
    expect(of([id(fns[0])])).toMatchObject([{ callers: fns.slice(1).map(id), reaches: [SAVE] }]);
    expect(of(fns.map(id))).toEqual([]);
  });

  it("list an element that shares the helper and is what it calls", () => {
    const fns = [1, 2, 3, 4].map((i): Fn => ({ name: `u${i}`, file: A, lines: [i * 10, i * 10 + 5] }));
    const id = (f: Fn) => `application.applicationfunction.${f.name}`;
    const r = plan([...fns, h(1)], [...fns.map((f) => call(f, h(1))), call(h(1), fns[0])], fns.map((f) => ({ id: id(f), file: A, symbol: f.name })), Object.fromEntries(fns.map((f) => [f.name, id(f)])), { notElements: new Set([`${A}#h1`]) });
    expect(r.helperCallsLeftOut).toMatchObject([{ callers: fns.slice(1).map(id), reaches: [id(fns[0])] }]);
  });

  it("say nothing of another element that names a caller the helper calls back", () => {
    const fns = [1, 2, 3, 4].map((i): Fn => ({ name: `u${i}`, file: A, lines: [i * 10, i * 10 + 5] }));
    const id = (f: Fn) => `application.applicationfunction.${f.name}`;
    const FEAT = "application.applicationservice.feat";
    const at = [...fns.map((f) => ({ id: id(f), file: A, symbol: f.name })), { id: FEAT, file: A, symbol: "u1" }];
    const r = plan([...fns, h(1)], [...fns.map((f) => call(f, h(1))), call(h(1), fns[0])], at, Object.fromEntries(fns.map((f) => [f.name, id(f)])), { notElements: new Set([`${A}#h1`]) });
    expect(r.helperCallsLeftOut).toMatchObject([{ callers: fns.slice(1).map(id), reaches: [id(fns[0])] }]);
  });

  it("find the model's link for a component a helper renders, which is no plain call", () => {
    const comps = [1, 2, 3, 4, 5].map((i): Fn => ({ name: `c${i}`, file: A, lines: [i * 10, i * 10 + 5] }));
    const id = (f: Fn) => `application.applicationcomponent.${f.name}`;
    const [part, users] = [comps[4], comps.slice(0, 4)];
    const live = new Map(comps.map((f) => [id(f), { ...typeOf(id(f)), id: id(f), status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: f.file, symbol: f.name }] } }]));
    const edges = [...users.map((f) => call(f, h(1))), call(h(1), part, { strategy: "lsp_ts_jsx", confidence: 0.95, candidates: 1 })];
    const extraction = { analyzer: "cbm", project: "p", config: CONFIG, symbols: [...comps, h(1)].map(symbol), edges, fileSymbols: {}, routes: [], summary: {} } as unknown as ExtractionGraph;
    const of = (held: boolean) =>
      planRelationships(extraction, { elements: live, getRelationship: (a: string, p: string, b: string) => (held && p === "composes" && b === id(part) && a !== b ? { status: "unchanged" } : undefined) } as any, new Map(comps.map((f) => [qn(f), id(f)])), new Map(comps.map((f) => [id(f), typeOf(id(f))])), hasTriple, undefined, { notElements: new Set([`${A}#h1`]) }).helperCallsLeftOut;
    expect(of(false)).toMatchObject([{ callers: users.map(id), reaches: [id(part)] }]);
    expect(of(true)).toEqual([]);
  });

  it("leave out a name of one or two letters matched by name", () => {
    const fns = [1, 2, 3, 4].map((i): Fn => ({ name: `u${i}`, file: A, lines: [i * 10, i * 10 + 5] }));
    const id = (f: Fn) => `application.applicationfunction.${f.name}`;
    const x: Fn = { name: "x", file: B, lines: [1, 2] };
    const r = plan([...fns, h(1), x], [...fns.map((f) => call(f, h(1))), call(h(1), x, { strategy: "unique_name", confidence: 0.95, candidates: 1 })], fns.map((f) => ({ id: id(f), file: A, symbol: f.name })), Object.fromEntries(fns.map((f) => [f.name, id(f)])), { notElements: new Set([`${A}#h1`]) });
    expect(r.helperCallsLeftOut).toEqual([]);
  });

  it("are followed fast in a file of thousands of helpers", () => {
    const hs = Array.from({ length: 2000 }, (_, i) => h(i));
    const t = performance.now();
    plan([run, ...hs, save], [call(run, hs[0]), ...hs.slice(1).map((x, i) => call(hs[i], x)), call(hs[1999], save)], els, { run: RUN, save: SAVE }, { notElements: new Set(hs.map((x) => `${A}#${x.name}`)) });
    expect(performance.now() - t).toBeLessThan(5000);
  });

  it("end in a cycle of helpers, with the link", () => {
    const [h1, h2] = [h(1), h(2)];
    const r = plan([run, h1, h2, save], [call(run, h1), call(h1, h2), call(h2, h1), call(h2, save)], els, { run: RUN, save: SAVE }, { notElements: new Set([`${A}#h1`, `${A}#h2`]) });
    expect(pairs(r)).toEqual([`${RUN} > ${SAVE}`]);
  });

  it("are listed as the modelled caller's when no element names what they reach", () => {
    const r = plan([run, h(1), parse], [call(run, h(1)), call(h(1), parse)], els, { run: RUN }, { notElements: new Set([`${A}#h1`]) });
    expect(r.unmodelledCalls).toEqual([{ callee: "src.b.parse", file: B, calls: 1, callers: [RUN], callerCount: 1 }]);
  });
});

describe("a name that happens to match is no call (#2387)", () => {
  const byName = { strategy: "unique_name", confidence: 0.75, candidates: 1 };
  const x = { name: "x", file: "src/components/view.ts" };
  const kind = { name: "kind", file: "src/components/view.ts" };

  it("leaves out reads and writes matched by name, and calls to one or two letters, and counts them", () => {
    const els = [{ id: RUN, file: A, symbol: "run" }];
    const r = plan([run], [call(run, x, byName), call(run, kind, byName, "WRITES"), call(run, kind, byName)], els, { run: RUN });
    expect(r.unmodelledCalls.map((u) => [u.callee, u.calls, u.nameOnlyCalls])).toEqual([["src.components.view.kind", 1, 1]]);
    expect(r.unmodelledNameMatches).toBe(2);
  });
});

describe("the element suggested for a symbol beside others in its file (#2763)", () => {
  const near = (els: El[], symbolName: string) => {
    const live = els.map((e) => ({ ...typeOf(e.id), id: e.id, status: "unchanged", attributes: {}, sourceReference: { locations: [{ file: e.file, symbol: e.symbol }] } }));
    return sameFileElements(live as any, A, symbolName, ["application.applicationfunction"]);
  };
  const LINES: El = { id: "application.applicationfunction.dot-dr-decision-lines", file: A, symbol: "dotDrDecisionLines" };
  const HELD: El = { id: "application.applicationfunction.held-note", file: A, symbol: "heldNote" };

  it("is none when several share the file and no name says which", () => {
    expect(near([LINES, HELD], "acceptedLinks")).toEqual([]);
  });

  it("is the one whose symbol's name extends the new one's, and says so", () => {
    expect(near([LINES, HELD], "heldNoteShort")).toEqual([expect.objectContaining({ id: HELD.id, why: "its heldNote and heldNoteShort share a name" })]);
  });

  it("is the only one of its type in the file, and says so", () => {
    expect(near([LINES], "acceptedLinks")).toEqual([expect.objectContaining({ id: LINES.id, why: "the only application.applicationfunction in the file" })]);
  });
});
