/** What the changed code uses (#2721): which callees and programs are named, why, and in what order. */

import { describe, expect, it } from "bun:test";
import { COMMON_CALLERS, usedByChanged, type ChangedUsesInput } from "../../../src/analyzers/changed-uses.js";
import type { ExtractedEdge } from "../../../src/analyzers/cards/extract.js";
import type { ChangesetGraph, GraphElement } from "../../../src/core/changeset-graph.js";

const P = "proj";

function element(name: string, file?: string, symbol?: string, over: Partial<GraphElement> = {}): GraphElement {
  return {
    id: `application.applicationfunction.${name}`,
    layer: "application",
    type: "applicationfunction",
    name,
    attributes: {},
    status: "unchanged",
    ...(file ? { sourceReference: { locations: [{ file, ...(symbol ? { symbol } : {}) }] } } : {}),
    ...over,
  } as GraphElement;
}
const software = (name: string, description: string) =>
  element(name, undefined, undefined, { id: `technology.systemsoftware.${name}`, layer: "technology", type: "systemsoftware", description });

const qn = (file: string, name: string) => `${P}.${file.replace(/\.\w+$/, "").replace(/\//g, ".")}.${name}`;
const end = (file: string, name: string) => ({ qualifiedName: qn(file, name), name, file });
const call = (from: [string, string], to: [string, string]): ExtractedEdge => ({ type: "CALLS", from: end(...from), to: end(...to) });

interface Case {
  /** The changed files' text now, and the lines the range changed in each. */
  files: Record<string, { text: string; lines: number[] | "all" }>;
  edges?: ExtractedEdge[];
  elements: GraphElement[];
  /** Symbols with their lines, by file. */
  symbols?: Record<string, Array<[name: string, start: number, end: number]>>;
  callers?: Record<string, number>;
  exclude?: string[];
  /** Qualified names of symbols declared inside another function: a call onto one from another file is weak. */
  nested?: string[];
  /** The range's changes in files the pass doesn't read, by changed line. */
  outside?: Record<string, number[]>;
  stale?: string[];
  layers?: string[];
}

function uses(c: Case) {
  const input: ChangedUsesInput = {
    changes: {
      changed: new Set(Object.keys(c.files)),
      hunks: new Map(Object.entries(c.files).map(([f, v]) => [f, v.lines === "all" ? "all" : v.lines.map((l) => [l, l] as [number, number])])),
    },
    textOf: (file) => c.files[file]?.text,
    extraction: {
      project: P,
      edges: c.edges ?? [],
      config: { rules: [], edgeMappings: [] } as never,
      symbolLines: new Map(
        Object.entries(c.symbols ?? {}).map(([file, list]) => [file, list.map(([name, start, last]) => ({ qualifiedName: qn(file, name), name, start, end: last }))])
      ),
      callerCounts: new Map(Object.entries(c.callers ?? {})),
      symbols: (c.nested ?? []).map((qualifiedName) => ({ qualifiedName, triage: { nested: true } })) as never,
    },
    graph: { elements: new Map(c.elements.map((e) => [e.id, e])) } as unknown as ChangesetGraph,
    exclude: new Set(c.exclude ?? []),
    ...(c.stale ? { stale: new Set(c.stale) } : {}),
    ...(c.layers ? { layers: c.layers } : {}),
  };
  if (c.outside) {
    const outside = Object.entries(c.outside).map(([f, lines]) => [f, lines.map((l) => [l, l] as [number, number])] as const);
    input.range = { changed: new Set([...input.changes.changed, ...Object.keys(c.outside)]), hunks: new Map([...input.changes.hunks!, ...outside]) };
  }
  return usedByChanged(input);
}

const fnId = (name: string) => `application.applicationfunction.${name}`;
const ids = (c: Case) => uses(c).uses.map((u) => [u.id.split(".").pop(), u.why]);

const HELPERS = "src/helpers.ts";
const helpers = (...names: string[]) => names.map((n) => element(n, HELPERS, n));
const callsFromRun = (...names: string[]) => names.map((n) => call(["src/run.ts", "run"], [HELPERS, n]));

describe("usedByChanged (#2721)", () => {
  it("names a callee called on a changed line, and not one called elsewhere in the file", () => {
    const found = uses({
      files: { "src/run.ts": { text: "export function run() {\n  changed();\n  other();\n}\n", lines: [2] } },
      edges: callsFromRun("changed", "other"),
      elements: helpers("changed", "other"),
      symbols: { "src/run.ts": [["run", 1, 4]] },
    });
    expect(found.uses).toEqual([
      { id: "application.applicationfunction.changed", symbol: "changed", via: "run", viaFile: "src/run.ts", line: 2, why: "changedLine" },
    ]);
  });

  it("#2714: leaves out a call matched to another file's function by its name alone, and keeps one an import or the index ties", () => {
    const matched = { strategy: "unique_name", confidence: 0.75, candidates: 1, callee: "x", calleeImportance: 1 };
    const [local, imported, resolved, method, older] = callsFromRun("local", "imported", "resolved", "method", "older");
    method.to.qualifiedName = qn(HELPERS, "Helper.method");
    const edges: ExtractedEdge[] = [
      { ...local, evidence: matched },
      { ...imported, evidence: matched, imported: true },
      { ...resolved, evidence: { ...matched, strategy: "lsp_ts_import" } },
      { ...method, evidence: matched },
      older,
    ];
    const text = "export function run(local: () => void) {\n  local(); imported(); resolved(); h.method(); older();\n}\n";
    const found = ids({ files: { "src/run.ts": { text, lines: [2] } }, edges, elements: helpers("local", "imported", "resolved", "method", "older") });
    expect(found.map(([name]) => name).sort()).toEqual(["imported", "method", "older", "resolved"]);
    // The graph has no edge for `import()`, so in a file with one the name may be imported.
    const dynamic = "export async function run() {\n  const { local } = await import(\"./helpers.js\"); local();\n}\n";
    expect(ids({ files: { "src/run.ts": { text: dynamic, lines: [2] } }, edges: [edges[0]], elements: helpers("local") })).toEqual([["local", "changedLine"]]);
  });

  it("names a callee under a condition the range changed, though its own call line didn't change", () => {
    const text = "export function run(a: boolean, b: boolean) {\n  if (a && b) {\n    started();\n  }\n}\n";
    expect(ids({ files: { "src/run.ts": { text, lines: [2] } }, edges: callsFromRun("started"), elements: helpers("started") })).toEqual([["started", "condition"]]);
  });

  it("names a call made for what it does, under a guard that reads what a changed function returns (#2719)", () => {
    const run = "export function run() {\n  const why = disagreement();\n  if (!why) void startIndex();\n  if (!why) return value();\n  return 0;\n}\n";
    const found = ids({
      files: {
        "src/run.ts": { text: run, lines: [] },
        "src/session.ts": { text: "export function disagreement() {\n  return true;\n}\n", lines: [2] },
      },
      edges: callsFromRun("startIndex", "value"),
      elements: helpers("startIndex", "value"),
    });
    // `value` is computed under the guard, not run for its effect: it is the guard's own branch.
    expect(found).toEqual([["startIndex", "condition"]]);
  });

  it("names a call the graph holds on the file itself, whose node has no lines", () => {
    const run = "export function run(rootPath: string) {\n  const disagreement = session().checkoutDisagreement();\n  if (!disagreement) void startIndex(rootPath);\n}\n";
    const edge = call(["src/run.ts", "run"], [HELPERS, "startIndex"]);
    edge.from = { qualifiedName: qn("src/run.ts", "__file__"), name: "run.ts", file: "src/run.ts" };
    const found = ids({
      files: {
        "src/run.ts": { text: run, lines: [] },
        "src/session.ts": { text: "export class Session {\n  checkoutDisagreement() {\n    return true;\n  }\n}\n", lines: [3] },
      },
      edges: [edge],
      elements: helpers("startIndex"),
      symbols: { "src/run.ts": [["__file__", 0, 0]] },
    });
    expect(found).toEqual([["startIndex", "condition"]]);
  });

  it("does not take a built-in method of the same name for a changed function", () => {
    const run = "export function run(seen: Set<string>) {\n  if (!seen.has('x')) void log();\n}\n";
    const found = ids({
      files: {
        "src/run.ts": { text: run, lines: [] },
        "src/store.ts": { text: "export class Store {\n  has() {\n    return true;\n  }\n}\n", lines: [3] },
      },
      edges: callsFromRun("log"),
      elements: helpers("log"),
    });
    expect(found).toEqual([]);
  });

  it("leaves a reworded comment, and a call handed a function whose body changed, alone", () => {
    const text = "export function run() {\n  // calls each() over them\n  each((x) => {\n    return x + 1;\n  });\n}\n";
    expect(ids({ files: { "src/run.ts": { text, lines: [2, 4] } }, edges: callsFromRun("each"), elements: helpers("each") })).toEqual([]);
  });

  it("leaves out a callee whose own code changed, an element the run excludes, a test file's calls and a weak call", () => {
    const text = "export function run() {\n  edited();\n  excluded();\n  guessed();\n}\n";
    const found = uses({
      files: {
        "src/run.ts": { text, lines: [2, 3, 4] },
        "src/run.test.ts": { text: "run(() => tested());\n", lines: "all" },
        [HELPERS]: { text: "export function edited() {\n  return 1;\n}\n", lines: [2] },
      },
      edges: [...callsFromRun("edited", "excluded", "guessed"), call(["src/run.test.ts", "t"], [HELPERS, "tested"])],
      nested: [qn(HELPERS, "guessed")],
      elements: helpers("edited", "excluded", "guessed", "tested"),
      symbols: { [HELPERS]: [["edited", 1, 3]] },
      exclude: ["application.applicationfunction.excluded"],
    });
    expect(found.uses).toEqual([]);
  });

  it("puts conditions first, calls made for what they do next, and common helpers last with their callers", () => {
    const text = "export function run(a: boolean) {\n  const n = valueOf();\n  send();\n  log(n);\n  if (a) {\n    guarded();\n  }\n}\n";
    const found = uses({
      files: { "src/run.ts": { text, lines: [2, 3, 4, 5] } },
      edges: callsFromRun("valueOf", "send", "log", "guarded"),
      elements: helpers("valueOf", "send", "log", "guarded"),
      callers: { [qn(HELPERS, "log")]: COMMON_CALLERS + 1 },
    });
    expect(found.uses.map((u) => [u.symbol, u.why, u.callers])).toEqual([
      ["guarded", "condition", undefined],
      ["send", "changedLine", undefined],
      ["valueOf", "changedLine", undefined],
      ["log", "changedLine", COMMON_CALLERS + 1],
    ]);
  });

  it("names the system software element of a program run on a changed line, once", () => {
    const text = 'export function run() {\n  execFileSync("git", ["status"]);\n  spawn(\n    "claude",\n    []\n  );\n  pattern.exec("node");\n  execFileSync("git", ["log"]);\n}\n';
    const found = uses({
      files: { "src/run.ts": { text, lines: [2, 4, 7, 8] } },
      elements: [software("git", "Version control"), software("claude-code-cli", "claude, run by the chat"), software("node-js-runtime", "Runs the CLI")],
    });
    expect(found.uses).toEqual([
      { id: "technology.systemsoftware.claude-code-cli", program: "claude", via: "run", viaFile: "src/run.ts", line: 3, why: "changedLine" },
      { id: "technology.systemsoftware.git", program: "git", via: "run", viaFile: "src/run.ts", line: 2, why: "changedLine" },
    ]);
  });

  it("finds a call on a changed line by name in a language it has no syntax tree for", () => {
    const found = ids({
      files: { "app/run.py": { text: "def run():\n    send()\n    other()\n\ndef send_all():\n    pass\n", lines: [2, 5] } },
      edges: [call(["app/run.py", "run"], ["app/mail.py", "send"]), call(["app/run.py", "run"], ["app/mail.py", "other"])],
      elements: [element("send", "app/mail.py", "send"), element("other", "app/mail.py", "other")],
    });
    expect(found).toEqual([["send", "changedLine"]]);
  });

  it("says it has no reading when git could not give the changed lines", () => {
    const input = { changes: { changed: new Set(["src/run.ts"]), hunks: new Map(), hunksError: "fatal: bad object abc123" }, textOf: () => "", extraction: { project: P, edges: [], config: { rules: [], edgeMappings: [] } as never }, graph: { elements: new Map() } as never, exclude: new Set<string>() };
    expect(usedByChanged(input)).toEqual({ uses: [], notComputed: "fatal: bad object abc123" });
  });

  const RUN = "src/run.ts";
  const run = (text: string, lines: number[], names: string[]): Case => ({ files: { [RUN]: { text, lines } }, edges: callsFromRun(...names), elements: helpers(...names) });

  it("names every element that names a callee's symbol, in the run's layers", () => {
    const c = run("export function run() {\n  send();\n}\n", [2], ["send"]);
    c.elements = [element("first", HELPERS, "send", { id: "product.feature.first", layer: "product", type: "feature" }), element("send", HELPERS, "send")];
    expect(uses(c).uses.map((u) => u.id)).toEqual([fnId("send"), "product.feature.first"]);
    expect(uses({ ...c, layers: ["application"] }).uses.map((u) => u.id)).toEqual([fnId("send")]);
  });

  it("names a call made for what it does that an earlier exit's changed condition now lets through or stops", () => {
    const text = "export function run(a: string) {\n  if (!a || a === 'x') return;\n  announce();\n  const n = count(a);\n  return n;\n}\nexport function other(a: string) {\n  announce2();\n  if (a) {\n    return;\n  }\n}\n";
    expect(ids(run(text, [2, 9], ["announce", "count", "announce2"]))).toEqual([["announce", "condition"]]);
  });

  it("takes a promise's chain and a logical right side as made for what they do, under a guard that reads a changed function", () => {
    const text = "export function run(x: boolean) {\n  if (!busy()) {\n    void refresh().catch(log);\n  }\n  x || warm();\n  if (busy()) return;\n  send().then(done);\n}\nfunction busy() {\n  return true;\n}\n";
    const c = run(text, [10], ["refresh", "warm", "send"]);
    expect(ids(c)).toEqual([["refresh", "condition"], ["send", "condition"]]);
  });

  it("does not read a reworded comment in a guard's function as a changed one", () => {
    const text = "export function run() {\n  if (busy()) {\n    refresh();\n  }\n}\nfunction busy() {\n  // reworded\n  return true;\n}\n";
    const c = run(text, [7], ["refresh", "busy"]);
    c.symbols = { [RUN]: [["run", 1, 5], ["busy", 6, 9]] };
    c.edges = [...callsFromRun("refresh"), call([RUN, "run"], [RUN, "busy"])];
    expect(ids(c)).toEqual([]);
  });

  it("judges a callee's own code by the whole range, not the files a narrowed pass reads", () => {
    const c = run("export function run() {\n  edited();\n  kept();\n}\n", [2, 3], ["edited", "kept"]);
    c.symbols = { [HELPERS]: [["edited", 1, 3], ["kept", 4, 6]] };
    expect(ids({ ...c, outside: { [HELPERS]: [2] } })).toEqual([["kept", "changedLine"]]);
    // A changed file the index is behind on can't say which of its symbols changed.
    expect(ids({ ...c, outside: { [HELPERS]: [2] }, stale: [HELPERS] })).toEqual([]);
  });

  it("reads a file whose tree is too deep to walk by name on its changed lines", () => {
    const text = `const long = ${Array.from({ length: 20000 }, () => '"a"').join(" + ")};\nexport function run() {\n  send();\n}\n`;
    expect(ids(run(text, [3], ["send"]))).toEqual([["send", "changedLine"]]);
  });

  it("reads every condition of an else-if chain that leaves, and takes a logical left side as used", () => {
    const text = "export function run(a: boolean, b: boolean) {\n  if (a) return 1;\n  else if (b) return 2;\n  announce();\n}\nexport function other(x: boolean) {\n  if (x) {\n    ready() || warm();\n  }\n}\nfunction busy() {\n  return true;\n}\n";
    expect(ids(run(text, [3], ["announce"]))).toEqual([["announce", "condition"]]);
    const guarded = text.replace("if (x) {", "if (busy()) {");
    const c = run(guarded, [12], ["ready", "warm", "busy"]);
    c.symbols = { [RUN]: [["run", 1, 5], ["other", 6, 10], ["busy", 11, 13]] };
    c.edges = [call([RUN, "other"], [HELPERS, "ready"]), call([RUN, "other"], [HELPERS, "warm"]), call([RUN, "other"], [RUN, "busy"])];
    expect(ids(c)).toEqual([["warm", "condition"]]);
  });
});
