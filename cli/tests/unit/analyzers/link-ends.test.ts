/**
 * Whose call it is (#2367, #2387): the element whose source names the symbol, then the one that stands for its whole file,
 * never one whose code is in another file; and a call made by a closure or a rejected private helper is its modelled caller's.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractedEdge, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planRelationships, sameFileElements } from "../../../src/analyzers/extraction-plan.js";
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
const call = (from: { name: string; file: string }, to: { name: string; file: string }, evidence: Record<string, unknown> = { strategy: "import_map", confidence: 0.95, candidates: 1 }, type = "CALLS") =>
  ({ type, from: end(from), to: end(to), evidence }) as unknown as ExtractedEdge;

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

  it("is not suggested while the helper is undecided, nor for an exported one", () => {
    expect(pairs(plan([run, helper, save], edges, els, { run: RUN, save: SAVE }))).toEqual([]);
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
