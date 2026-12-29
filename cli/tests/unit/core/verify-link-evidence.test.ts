/**
 * A planned link counts as missing only on evidence that the code lacks it (#2803): an end the build doesn't have, or code
 * that was read and doesn't use the other end. Every other link the build doesn't show is listed to check, with what the
 * code says: an `accesses` link to a shape the function never names (#2707), a use written in a closure or a data shape
 * named as a member type (#2734), an initializer (#2759), a link to software the project runs (#2722), and `tests` links
 * through a handler factory (#2729) or carried over by a sketch rename (#2713). Each with the side where the link is really absent.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import {
  applyLinkEvidence,
  compactVerifyReport,
  confidenceOf,
  planFromChangeset,
  verifyChangeset,
  type BuiltRelationship,
  type BuiltSide,
  type CallPathFinder,
  type SymbolLinesFinder,
} from "../../../src/core/changeset-verify.js";
import { loadExtractionCoverage } from "../../../src/core/extraction-observability.js";

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

/** A temporary project holding these files. Each test takes its own: the file's tests may run together. */
async function project(files: Record<string, string>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "link-evidence-")));
  roots.push(root);
  const tsconfig = JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true } });
  for (const [file, text] of Object.entries({ "tsconfig.json": tsconfig, ...files })) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), text);
  }
  return root;
}

const changeset = (changes: Change[]) =>
  new Changeset({
    id: "plan-id",
    name: "plan",
    created: "2026-11-01T00:00:00Z",
    modified: "2026-11-01T00:00:00Z",
    status: "staged",
    baseSnapshot: "x",
    changes: changes.map((c, i) => ({ ...c, sequenceNumber: i })),
  });

/** An element of the plan and the build: its id and the code it names. */
type Sourced = [id: string, file: string, symbol: string];
const snapshot = ([id, file, symbol]: Sourced) => {
  const [layer, type, ...rest] = id.split(".");
  return { id, path: id, layer_id: layer, type, name: rest.join("."), attributes: {}, source_reference: { provenance: "extracted", locations: [{ file, symbol }] } };
};
const element = (kind: "add" | "delete", sourced: Sourced): Change => ({
  type: kind,
  elementId: sourced[0],
  layerName: sourced[0].split(".")[0],
  ...(kind === "add" ? { after: snapshot(sourced) } : { before: snapshot(sourced) }),
});
const rel = (kind: "relationship-add" | "relationship-delete", source: string, predicate: string, target: string): Change => {
  const record = { source, predicate, target, layer: source.split(".")[0] };
  return { type: kind, elementId: `${source}::${predicate}::${target}`, layerName: record.layer, ...(kind === "relationship-add" ? { after: record } : { before: record }) };
};

/** The build: these elements, and the relationships it has among them. */
const builtOf = (elements: Sourced[], relationships: BuiltRelationship[] = []): BuiltSide => ({
  label: "as-built",
  kind: "snapshot",
  elements: elements.map((sourced) => {
    const { id, layer_id, type, name, source_reference } = snapshot(sourced);
    return { id, layer: layer_id, type, name, attributes: {}, sourceReference: source_reference as never };
  }),
  relationships,
  notes: [],
});

/** A code graph that has every symbol of the build, and no calls between them. */
const NO_CALLS: CallPathFinder = async (pairs) => pairs.map(() => null);
const hasAllOf =
  (built: BuiltSide): SymbolLinesFinder =>
  async (files) =>
    new Map(
      files.map((file) => [
        file,
        built.elements.flatMap((e) => e.sourceReference?.locations ?? []).flatMap((l) => (l.file === file && l.symbol ? [{ qualifiedName: l.symbol, name: l.symbol.split(".").pop()!, start: 1, end: 1 }] : [])),
      ])
    );

async function run(root: string, changes: Change[], built: BuiltSide, find: CallPathFinder = NO_CALLS, base: BuiltRelationship[] = [], symbolLines: SymbolLinesFinder = hasAllOf(built)) {
  const plan = planFromChangeset(changeset(changes));
  const report = verifyChangeset(plan, built);
  await applyLinkEvidence(report, plan, built, root, { callPaths: find, symbolLines, baseRelationships: async () => base });
  return report;
}

describe("an accesses link to a shape the function never names (#2707)", () => {
  const SHAPES = [
    "export interface Rejection { asked: string; why?: string }",
    "export type Read = { state: 'names'; line: number } | { state: 'lacks' };",
    "export interface Deletion { planned: string; built: string }",
    "export interface Report { deletions?: Deletion[] }",
    "export interface Probe { inFile(site: string): Read }",
    "export type Aliased = Rejection;",
  ].join("\n");
  const CODE = [
    'import type { Aliased, Probe, Rejection, Report } from "./shapes.js";',
    // Builds object literals typed through an alias.
    "export function built(names: string[]): Map<string, Aliased> {",
    "  const found = new Map<string, Aliased>();",
    "  for (const name of names) found.set(name, { asked: name });",
    "  return found;",
    "}",
    // Takes an injected call's result, an inferred type.
    "export function inferred(probe: Probe) {",
    "  const read = probe.inFile('a');",
    "  return read.state;",
    "}",
    // Pushes a literal onto a report's list.
    "export function pushed(report: Report) {",
    "  (report.deletions ??= []).push({ planned: 'a', built: 'b' });",
    "}",
    // Names the shape in closures only: the graph gives the use to the closure.
    "export function closed(names: string[]) {",
    "  const one = (asked: string): Rejection => ({ asked });",
    "  return names.map(one);",
    "}",
    // Names it itself as well as in a closure.
    "export function both(names: string[]): Rejection[] {",
    "  const one = (asked: string): Rejection => ({ asked });",
    "  return names.map(one);",
    "}",
    // Names the shape: the graph could show it.
    "export function named(one: Rejection) {",
    "  return { asked: one.asked };",
    "}",
    // Touches none of the shapes, though the file names them and it has fields of their names.
    "export function absent(planned: string) {",
    "  return { planned, built: planned.length, state: 'names' };",
    "}",
    // Passes on a report that holds the list, without the list.
    "export function passes(report: Report) {",
    "  return String(report);",
    "}",
  ].join("\n");
  const fn = (name: string): Sourced => [`application.applicationfunction.${name}`, "src/code.ts", name];
  const shape = (name: string): Sourced => [`data-model.objectschema.${name.toLowerCase()}`, "src/shapes.ts", name];

  async function verify(pairs: Array<[fn: string, shape: string]>) {
    const root = await project({ "src/shapes.ts": SHAPES, "src/code.ts": CODE });
    const elements = [...new Set(pairs.map(([f]) => f))].map(fn).concat([...new Set(pairs.map(([, s]) => s))].map(shape));
    const changes = [...elements.map((e) => element("add", e)), ...pairs.map(([f, s]) => rel("relationship-add", fn(f)[0], "accesses", shape(s)[0]))];
    return run(root, changes, builtOf(elements));
  }

  it("lists a link whose function builds or takes the shape unnamed, with the line and the files", async () => {
    const report = await verify([
      ["built", "Rejection"],
      ["inferred", "Read"],
      ["pushed", "Deletion"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.summary.relationships).toMatchObject({ planned: 3, missing: 0, unverifiable: 3 });
    const reasons = report.relationships.unverifiable.map((u) => u.reason);
    expect(reasons[0]).toContain("built holds Rejection without naming it (src/code.ts:");
    expect(reasons[1]).toContain("inferred holds Read without naming it (src/code.ts:8, `probe.inFile");
    expect(reasons[2]).toContain("pushed holds Deletion without naming it (src/code.ts:12,");
    expect(report.relationships.unverifiable[0].files).toEqual(["src/code.ts", "src/shapes.ts"]);
    expect(compactVerifyReport(report as never).unverifiable.join("\n")).toContain("read src/code.ts and src/shapes.ts to confirm it");
  });

  it("lists a link whose function names the shape only inside a closure", async () => {
    const report = await verify([["closed", "Rejection"]]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("closed names Rejection only inside one (src/code.ts:");
  });

  it("lists a link whose function names the shape, though the build has no such link (#2803)", async () => {
    const report = await verify([
      ["named", "Rejection"],
      ["both", "Rejection"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    const reasons = report.relationships.unverifiable.map((u) => u.reason);
    expect(reasons[0]).toContain("named names Rejection (src/code.ts:");
    expect(reasons[1]).toContain("both names Rejection (src/code.ts:");
    expect(reasons[0]).toContain("though the build has no such link");
    expect(report.summary.relationships).toMatchObject({ missing: 0, unverifiable: 2, notFoundInBuild: 2 });
  });

  it("reads a link as missing when the function was read and holds none of the shape", async () => {
    const report = await verify([
      ["absent", "Deletion"],
      ["absent", "Read"],
      ["passes", "Deletion"],
    ]);
    expect(report.relationships.missing).toHaveLength(3);
    expect(report.relationships.missing[0].reason).toContain("absent (src/code.ts) was read, and doesn't use Deletion");
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.summary.relationships.notFoundInBuild).toBeUndefined();
  });

  it("lists a link when a union doesn't show which of its members the function holds", async () => {
    const shapes = [
      "export interface Created { kind: 'created'; at: number }",
      "export interface Deleted { kind: 'deleted'; why: string }",
      "export type Event = Created | Deleted;",
    ].join("\n");
    const code = [
      'import type { Event } from "./shapes.js";',
      "declare function emit(e: Event): void;",
      "export function creates() {",
      "  emit({ kind: 'created', at: 1 });",
      "}",
      // Takes the union and does nothing with it.
      "export function ignores(e: Event) {",
      "  return 1;",
      "}",
      "export function passesOn(e: Event) {",
      "  emit(e);",
      "}",
      // Narrowed: here it holds the one member.
      "export function narrows(e: Event) {",
      "  return e.kind === 'deleted' ? String(e) : '';",
      "}",
    ].join("\n");
    const root = await project({ "src/shapes.ts": shapes, "src/code.ts": code });
    const elements = [fn("creates"), fn("ignores"), fn("passesOn"), fn("narrows"), shape("Created"), shape("Deleted")];
    const links: Array<[string, string]> = [
      ["creates", "Created"],
      ["creates", "Deleted"],
      ["ignores", "Deleted"],
      ["passesOn", "Deleted"],
      ["narrows", "Deleted"],
    ];
    const report = await run(
      root,
      [...elements.map((e) => element("add", e)), ...links.map(([f, s]) => rel("relationship-add", fn(f)[0], "accesses", shape(s)[0]))],
      builtOf(elements)
    );
    expect(report.relationships.unverifiable.map((u) => `${u.planned.source.split(".").pop()} ${u.planned.target.split(".").pop()}`)).toEqual([
      "creates created",
      "ignores deleted",
      "passesOn deleted",
      "narrows deleted",
    ]);
    // It builds the other member, and that is all it holds.
    expect(report.relationships.missing.map((m) => `${m.planned.source.split(".").pop()} ${m.planned.target.split(".").pop()}`)).toEqual(["creates deleted"]);
  });

  it("holds a generic result's argument and an optional enum", async () => {
    const shapes = [
      "export interface Rejection { asked: string }",
      "export type Result<T> = { ok: true; value: T } | { ok: false; error: string };",
      "export enum Color { Red, Blue }",
      "export interface Brush { c?: Color }",
    ].join("\n");
    const code = [
      'import type { Brush, Rejection, Result } from "./shapes.js";',
      "declare function load(): Result<Rejection>;",
      "export function loads() {",
      "  const r = load();",
      "  return r.ok;",
      "}",
      "export function paints(h: Brush) {",
      "  return h.c;",
      "}",
    ].join("\n");
    const root = await project({ "src/shapes.ts": shapes, "src/code.ts": code });
    const elements = [fn("loads"), fn("paints"), shape("Rejection"), shape("Color")];
    const report = await run(
      root,
      [...elements.map((e) => element("add", e)), rel("relationship-add", fn("loads")[0], "accesses", shape("Rejection")[0]), rel("relationship-add", fn("paints")[0], "accesses", shape("Color")[0])],
      builtOf(elements)
    );
    expect(report.relationships.missing).toEqual([]);
  });

  it("lists a depends-on when the function only holds a value of the target, or declares it", async () => {
    const root = await project({
      "src/shapes.ts": "export class Store {}\n",
      "src/code.ts": [
        'import type { Store } from "./shapes.js";',
        "export function passes(ctx: { db: Store }) {",
        "  return ctx.db;",
        "}",
        "export function make() {",
        "  function helper() {}",
        "  return 1;",
        "}",
      ].join("\n"),
    });
    const store: Sourced = ["application.applicationcomponent.store", "src/shapes.ts", "Store"];
    const helper: Sourced = ["application.applicationfunction.helper", "src/code.ts", "helper"];
    const elements = [fn("passes"), fn("make"), store, helper];
    const report = await run(
      root,
      [...elements.map((e) => element("add", e)), rel("relationship-add", fn("passes")[0], "depends-on", store[0]), rel("relationship-add", fn("make")[0], "depends-on", helper[0])],
      builtOf(elements)
    );
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("passes names Store (src/code.ts:2, `Store`)");
    expect(report.relationships.unverifiable[1].reason).toContain("make declares helper");
  });

  it("lists a depends-on whose call is written inside a closure, and reads an overload's body", async () => {
    const root = await project({
      "src/util.ts": "export function parse(text: string) {\n  return text;\n}\nexport function other() {}\n",
      "src/shapes.ts": SHAPES,
      "src/code.ts": [
        'import { parse } from "./util.js";',
        'import type { Probe } from "./shapes.js";',
        "export function reader() {",
        "  const read = (text: string) => parse(text);",
        "  return { read };",
        "}",
        "export function over(probe: Probe): string;",
        "export function over(probe: Probe, twice: boolean): string;",
        "export function over(probe: Probe) {",
        "  return probe.inFile('a').state;",
        "}",
      ].join("\n"),
    });
    const util = (name: string): Sourced => [`application.applicationfunction.${name}`, "src/util.ts", name];
    const elements = [fn("reader"), fn("over"), util("parse"), util("other"), shape("Read")];
    const report = await run(
      root,
      [
        ...elements.map((e) => element("add", e)),
        rel("relationship-add", fn("reader")[0], "depends-on", util("parse")[0]),
        rel("relationship-add", fn("reader")[0], "depends-on", util("other")[0]),
        rel("relationship-add", fn("over")[0], "accesses", shape("Read")[0]),
      ],
      builtOf(elements)
    );
    expect(report.relationships.missing.map((m) => m.planned.target)).toEqual([util("other")[0]]);
    expect(report.relationships.unverifiable[0].reason).toContain("reader names parse only inside read (src/code.ts:4)");
    expect(report.relationships.unverifiable[1].reason).toContain("over holds Read without naming it (src/code.ts:10,");
  });

  it("follows a path alias a solution-style tsconfig keeps in the config it references", async () => {
    const root = await project({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }] }),
      "tsconfig.app.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", paths: { "@/*": ["./src/*"] } } }),
      "src/shapes.ts": SHAPES,
      "src/code.ts": 'import type { Probe } from "@/shapes";\nexport function inferred(probe: Probe) {\n  return probe.inFile("a");\n}\n',
    });
    const elements = [fn("inferred"), shape("Read")];
    const report = await run(
      root,
      [...elements.map((e) => element("add", e)), rel("relationship-add", fn("inferred")[0], "accesses", shape("Read")[0])],
      builtOf(elements)
    );
    expect(report.relationships.missing).toEqual([]);
  });

  it("lists a link when the function or the shape can't be read, with why", async () => {
    const root = await project({ "src/shapes.ts": SHAPES, "src/code.ts": CODE, "src/shape.json": "{}" });
    const elements: Sourced[] = [fn("built"), ["data-model.objectschema.json", "src/shape.json", "Rejection"], ["data-model.objectschema.gone", "src/gone.ts", "Rejection"]];
    const report = await run(
      root,
      [...elements.map((e) => element("add", e)), ...elements.slice(1).map((e) => rel("relationship-add", elements[0][0], "accesses", e[0]))],
      builtOf(elements)
    );
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable).toHaveLength(2);
    for (const { reason, files } of report.relationships.unverifiable) {
      expect(reason).toContain("so nothing shows whether the code has this link");
      expect(files).toContain("src/code.ts");
    }
  });
});

/** A handler made by a factory, the function it calls, and one it has nothing to do with. */
const SOURCES = {
  "src/triage.ts": "export function planCoverage(x: number) {\n  return x;\n}\nexport function unrelated() {\n  return 0;\n}\n",
  "src/handler.ts": [
    'import { planCoverage } from "./triage.js";',
    "export function createHandler(deps: number) {",
    "  return (x: number) => planCoverage(x + deps);",
    "}",
    "export function createOther() {",
    "  return () => 1;",
    "}",
  ].join("\n"),
};
const COVERAGE: Sourced = ["application.applicationfunction.plan-coverage", "src/triage.ts", "planCoverage"];
const UNRELATED: Sourced = ["application.applicationfunction.unrelated", "src/triage.ts", "unrelated"];
const sketch = (slug: string, title: string): Sourced => [`testing.testcasesketch.${slug}`, "tests/handler.test.ts", title];

describe("a use written in a closure (#2734)", () => {
  const CODE = [
    "export function codeOf(id: string) { return id; }",
    "export function fileOf(id: string) { return id; }",
    "export function store(id: string) { return id; }",
    "export function unused(id: string) { return id; }",
    "export function ignored(id: string) { return id; }",
    // What a function returns: arrows held by the returned object's properties.
    "export function reader() {",
    "  return {",
    "    symbolOf: (id: string) => codeOf(id),",
    "    fileOf: function (id: string) { return fileOf(id); },",
    "    named: function going(id: string) { return store(id); },",
    "  };",
    "}",
    "export function createHandler() {",
    "  const handler = (id: string) => store(id);",
    "  return handler;",
    "}",
    // Wrapped, and by the holder's own name: the graph knows it as the holder.
    "function wrap<T>(value: T) { return value; }",
    "export const Button = wrap(function Button(id: string) { return codeOf(id); });",
    // A named callback has a name of its own.
    "export function listed(ids: string[]) { return ids.map(function each(id) { return codeOf(id); }); }",
    // Held outside any function: the graph gives an unnamed function expression's call to the module.
    "export const table = { run: function (id: string) { return codeOf(id); } };",
    // A callback outside any function: the graph gives its call to the module.
    "export const Card = wrap((id: string) => codeOf(id));",
    // An arrow no name holds: the graph gives its call to the function itself.
    "export function anonymous() {",
    "  return (id: string) => ignored(id);",
    "}",
  ].join("\n");
  const fn = (name: string): Sourced => [`application.applicationfunction.${name.toLowerCase()}`, "src/code.ts", name];

  async function verify(links: Array<[source: string, predicate: string, target: string]>) {
    const root = await project({ "src/code.ts": CODE });
    const elements = [...new Set(links.flatMap(([s, , t]) => [s, t]))].map(fn);
    const changes = [...elements.map((e) => element("add", e)), ...links.map(([s, p, t]) => rel("relationship-add", fn(s)[0], p, fn(t)[0]))];
    return run(root, changes, builtOf(elements));
  }

  it("lists a call a returned object's function makes, with the property, the line and the file", async () => {
    const report = await verify([
      ["reader", "depends-on", "codeOf"],
      // A function expression with a name of its own is known by it.
      ["reader", "uses", "store"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    const reasons = report.relationships.unverifiable.map((u) => u.reason);
    expect(reasons[0]).toContain("reader names codeOf only inside symbolOf (src/code.ts:8)");
    expect(reasons[1]).toContain("reader names store only inside going (src/code.ts:10)");
    expect(report.relationships.unverifiable[0].files).toEqual(["src/code.ts"]);
  });

  it("lists a link a nested handler's call shows, whichever way the predicate runs", async () => {
    const report = await verify([
      ["createHandler", "realizes", "store"],
      ["store", "realizes", "createHandler"],
      ["store", "serves", "createHandler"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    for (const { reason } of report.relationships.unverifiable) {
      expect(reason).toContain("createHandler names store only inside handler (src/code.ts:14)");
    }
    expect(report.relationships.unverifiable).toHaveLength(3);
  });

  it("keeps the near match when the built side holds another link between the two", async () => {
    const root = await project({ "src/code.ts": CODE });
    const elements = [fn("reader"), fn("codeOf")];
    const near = { source: fn("reader")[0], predicate: "accesses", target: fn("codeOf")[0] };
    // Both ends predate the plan, so the built link between them may too.
    const report = await run(root, [rel("relationship-add", near.source, "depends-on", near.target)], builtOf(elements, [near]));
    const [entry] = report.relationships.unverifiable;
    expect(entry.reason).toContain("may predate the change");
    expect(entry.candidates).toEqual([near]);
  });

  it("reads a function expression by where the graph puts its uses", async () => {
    const report = await verify([
      ["listed", "depends-on", "codeOf"],
      ["table", "depends-on", "codeOf"],
      ["Button", "depends-on", "codeOf"],
      ["Card", "depends-on", "codeOf"],
    ]);
    expect(report.relationships.unverifiable.map((u) => u.planned.source)).toEqual([fn("listed")[0], fn("table")[0], fn("Button")[0], fn("Card")[0]]);
    expect(report.relationships.unverifiable[3].reason).toContain("Card names codeOf only inside a function no name holds");
    expect(report.relationships.unverifiable[0].reason).toContain("listed names codeOf only inside each");
    expect(report.relationships.unverifiable[1].reason).toContain("table names codeOf only inside run");
    // The graph knows this one by the holder's own name, so it could have shown the call: named, not in a closure.
    expect(report.relationships.unverifiable[2].reason).toContain("Button names codeOf (src/code.ts:");
    expect(report.relationships.missing).toEqual([]);
  });

  it("lists a call the graph could have shown, with its line (#2803)", async () => {
    const report = await verify([
      ["anonymous", "depends-on", "ignored"],
      // A function expression with no name of its own: the graph gives its call to the function itself.
      ["reader", "uses", "fileOf"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("anonymous names ignored (src/code.ts:");
    expect(report.relationships.unverifiable[1].reason).toContain("reader names fileOf (src/code.ts:9");
  });

  it("reads a link as missing when no closure names the target, or the call runs the other way", async () => {
    const report = await verify([
      ["reader", "depends-on", "unused"],
      ["createHandler", "realizes", "unused"],
      // Only a predicate the called end is the subject of reads the call the other way round.
      ["store", "depends-on", "createHandler"],
      // `serves` runs from the called end: this call shows that store serves createHandler, not the reverse.
      ["createHandler", "serves", "store"],
    ]);
    expect(report.relationships.missing).toHaveLength(4);
    expect(report.relationships.missing[1].reason).toContain("were read, and neither uses the other");
    expect(report.relationships.unverifiable).toEqual([]);
  });
});

describe("a data shape that names another as a member type (#2734)", () => {
  const SHAPES = [
    "export interface FactoryCall { name: string }",
    "export interface Base { id: string }",
    "export interface Unnamed { name: string }",
    "export type Reading = { found: false } | { found: true; factories: FactoryCall[] };",
    "export interface Holder extends Base { calls?: Map<string, FactoryCall>; FactoryCall?: string }",
    "export interface Lookalike { Unnamed: string; names: string[] }",
    // Declared twice: the second declaration's member counts.
    "export interface Merged { a: string }",
    "export interface Merged { last: FactoryCall }",
    // A class's fields and parameter properties are its members; what its methods do is the methods' use.
    "export class Cart { items: FactoryCall[] = []; }",
    "export class Line { constructor(public call: FactoryCall) {} }",
    "export class Plain extends Cart { constructor(call: FactoryCall) { super(); } unnamed = new Array<string>(); make(one: FactoryCall): FactoryCall { return one; } }",
    // Typed by what it is constructed as, an index signature, a type parameter's constraint.
    "export class Made { calls = new Map<string, FactoryCall>(); }",
    "export class Indexed { [key: string]: FactoryCall; }",
    "export interface Bounded<T extends FactoryCall> { v: T }",
  ].join("\n");
  const shape = (name: string): Sourced => [`data-model.objectschema.${name.toLowerCase()}`, "src/shapes.ts", name];

  async function verify(links: Array<[source: string, predicate: string, target: string]>) {
    const root = await project({ "src/shapes.ts": SHAPES });
    const elements = [...new Set(links.flatMap(([s, , t]) => [s, t]))].map(shape);
    const changes = [...elements.map((e) => element("add", e)), ...links.map(([s, p, t]) => rel("relationship-add", shape(s)[0], p, shape(t)[0]))];
    return run(root, changes, builtOf(elements));
  }

  it("lists the link with the member, the line and the file", async () => {
    const report = await verify([
      ["Reading", "references", "FactoryCall"],
      ["Holder", "composes", "FactoryCall"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("Reading names FactoryCall as a member type (src/shapes.ts:4, `factories: FactoryCall[]`)");
    expect(report.relationships.unverifiable[1].reason).toContain("Holder names FactoryCall as a member type (src/shapes.ts:5, `calls?: Map<string, FactoryCall>`)");
    expect(report.relationships.unverifiable[0].files).toEqual(["src/shapes.ts"]);
  });

  it("lists a member of a class, a parameter property and a merged interface's second declaration", async () => {
    const report = await verify([
      ["Cart", "references", "FactoryCall"],
      ["Line", "references", "FactoryCall"],
      ["Merged", "references", "FactoryCall"],
      ["Made", "references", "FactoryCall"],
      ["Indexed", "references", "FactoryCall"],
      ["Bounded", "references", "FactoryCall"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    const reasons = report.relationships.unverifiable.map((u) => u.reason);
    expect(reasons[0]).toContain("Cart names FactoryCall as a member type (src/shapes.ts:9, `items: FactoryCall[] = []`)");
    expect(reasons[1]).toContain("Line names FactoryCall as a member type (src/shapes.ts:10, `public call: FactoryCall`)");
    expect(reasons[2]).toContain("Merged names FactoryCall as a member type (src/shapes.ts:8, `last: FactoryCall`)");
    expect(reasons).toHaveLength(6);
  });

  it("reads a link as missing when the shape names the target nowhere", async () => {
    const report = await verify([
      // Named nowhere; only as a property's name.
      ["Reading", "references", "Unnamed"],
      ["Lookalike", "references", "Unnamed"],
      ["FactoryCall", "references", "Reading"],
    ]);
    expect(report.relationships.missing).toHaveLength(3);
    expect(report.relationships.unverifiable).toEqual([]);
  });

  it("lists a link when the shape names the target other than as a member's type (#2803)", async () => {
    const report = await verify([
      // Only as what the shape extends; only in a class's constructor and methods.
      ["Holder", "references", "Base"],
      ["Plain", "references", "FactoryCall"],
    ]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("Holder names Base (src/shapes.ts:5");
    expect(report.relationships.unverifiable[1].reason).toContain("Plain names FactoryCall (src/shapes.ts:11");
  });
});

describe("a planned link the build doesn't show, and what the code says of it (#2803)", () => {
  const CODE = [
    "export function codeOf(id: string) { return id; }",
    "export class Dep {}",
    "declare function inject<T>(type: new () => T): T;",
    // Initializers: no function makes these calls (#2759).
    "export class Holder {",
    "  private dep = inject(Dep);",
    '  private code = codeOf("x");',
    "  run() { return [this.dep, this.code]; }",
    "}",
    "export const registry = { fn: codeOf };",
    "declare function makeClient(read: typeof codeOf): unknown;",
    "export const client = makeClient(codeOf);",
    "export interface Shape { id: string }",
    // A type only a function nested in a closure names (#2759).
    "export function outer() {",
    "  return () => {",
    "    function inner(one: Shape) { return one; }",
    "    return inner;",
    "  };",
    "}",
    "function helper(id: string) { return codeOf(id); }",
    "export function through(id: string) { return helper(id); }",
    "export function alone() { return 1; }",
    "type Ref = { shape: Shape };",
    "export interface Wide { ref: Ref }",
  ].join("\n");
  const FILES = { "src/code.ts": CODE, "src/tool.py": "def other():\n    return 1\n" };
  const at = (name: string, type = "applicationfunction", file = "src/code.ts"): Sourced => [
    `${type === "objectschema" ? "data-model" : "application"}.${type}.${name.toLowerCase()}`,
    file,
    name,
  ];
  const DEP = at("Dep", "applicationcomponent");
  const HOLDER = at("Holder", "applicationcomponent");
  const SHAPE = at("Shape", "objectschema");
  const OTHER = at("other", "applicationfunction", "src/tool.py");

  async function verify(links: Array<[source: Sourced, predicate: string, target: Sourced]>, built?: (elements: Sourced[]) => BuiltSide) {
    const root = await project(FILES);
    const elements = [...new Map(links.flatMap(([s, , t]) => [s, t]).map((e) => [e[0], e])).values()];
    const changes = [...elements.map((e) => element("add", e)), ...links.map(([s, p, t]) => rel("relationship-add", s[0], p, t[0]))];
    return run(root, changes, (built ?? builtOf)(elements));
  }

  it("lists a use in a class field's or a constant's initializer, with the line and the file (#2759)", async () => {
    const report = await verify([
      [HOLDER, "depends-on", DEP],
      [HOLDER, "depends-on", at("codeOf")],
      [at("registry"), "depends-on", at("codeOf")],
      [at("client"), "depends-on", at("codeOf")],
    ]);
    expect(report.relationships.missing).toEqual([]);
    const reasons = report.relationships.unverifiable.map((u) => u.reason);
    expect(reasons).toHaveLength(4);
    [5, 6, 9, 11].forEach((line, i) => expect(reasons[i]).toContain(`(src/code.ts:${line}`));
    expect(report.relationships.unverifiable[0].files).toEqual(["src/code.ts"]);
  });

  it("lists a type only a function nested in a closure names (#2759)", async () => {
    const report = await verify([[at("outer"), "accesses", SHAPE]]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("(src/code.ts:15");
  });

  it("lists a use a function reaches through another of its file", async () => {
    const report = await verify([
      [at("through"), "depends-on", at("codeOf")],
      [at("Wide", "objectschema"), "references", SHAPE],
    ]);
    expect(report.relationships.missing).toEqual([]);
    const [call, member] = report.relationships.unverifiable.map((u) => u.reason);
    expect(call).toContain("may use codeOf through helper, which it names");
    expect(member).toContain("may use Shape through Ref, which it names");
  });

  it("lists a link of a kind no rule names, whatever its code shows", async () => {
    const report = await verify([
      [at("alone"), "specializes", at("codeOf")],
      [at("alone"), "triggers", at("codeOf")],
    ]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable).toHaveLength(2);
    expect(report.relationships.unverifiable[0]).toMatchObject({ notFoundInBuild: true, files: ["src/code.ts"] });
    expect(report.relationships.unverifiable[0].reason).toContain("no rule says which code would show a specializes link");
  });

  it("lists a link whose code is in a language that isn't read", async () => {
    const report = await verify([
      [OTHER, "depends-on", at("codeOf")],
      [at("alone"), "depends-on", OTHER],
    ]);
    expect(report.relationships.missing).toEqual([]);
    for (const { reason } of report.relationships.unverifiable) expect(reason).toContain("src/tool.py");
  });

  it("reads a link as missing when an end is not in the build", async () => {
    const report = await verify([[at("through"), "depends-on", at("codeOf")]], (elements) => builtOf(elements.slice(0, 1)));
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.relationships.missing[0].reason).toContain(`endpoint ${at("codeOf")[0]} not found in the build`);
  });

  it("reads the code of a link whose end the build has without the plan's update to it", async () => {
    const [CODE_OF, THROUGH, ALONE] = [at("codeOf"), at("through"), at("alone")];
    const before = snapshot(CODE_OF);
    const update: Change = { type: "update", elementId: CODE_OF[0], layerName: "application", before, after: { ...before, attributes: { kind: "async" } } };
    const links = [THROUGH, ALONE].map((source) => rel("relationship-add", source[0], "depends-on", CODE_OF[0]));
    const report = await run(await project(FILES), [element("add", THROUGH), element("add", ALONE), update, ...links], builtOf([CODE_OF, THROUGH, ALONE]));
    expect(report.elements.missing.map((m) => m.reason)).toEqual(["the element exists but the build does not carry the planned update"]);
    expect(report.relationships.unverifiable.map((u) => u.planned.source)).toEqual([THROUGH[0]]);
    expect(report.relationships.missing.map((m) => m.reason)).toEqual([expect.stringContaining("alone (src/code.ts) was read, and doesn't use codeOf")]);
  });

  it("reads that end's code where the build has it, not where the plan's update left it", async () => {
    const moved = at("through");
    const stale: Sourced = [moved[0], "src/old.ts", "through"];
    const before = snapshot(stale);
    const update: Change = { type: "update", elementId: stale[0], layerName: "application", before, after: { ...before, attributes: { kind: "async" } } };
    const renamed: Sourced = [`${moved[0]}x`, "src/code.ts", "through"];
    const built = builtOf([renamed, at("codeOf")]);
    built.elements[0].name = before.name;
    const root = await project({ ...FILES, "src/old.ts": "export function through() { return 1; }" });
    const report = await run(root, [element("add", at("codeOf")), update, rel("relationship-add", stale[0], "depends-on", at("codeOf")[0])], built);
    expect(report.elements.missing.map((m) => m.built)).toEqual([renamed[0]]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("may use codeOf through helper");
  });

  it("reads a link as missing when the code that would show it was read and doesn't use the other end", async () => {
    const report = await verify([[at("alone"), "depends-on", at("codeOf")]]);
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.relationships.missing[0].reason).toContain("alone (src/code.ts) was read, and doesn't use codeOf");
  });

  it("counts the listed links apart, says so in the confidence and names each on a line of its own", async () => {
    const report = await verify([
      [at("alone"), "specializes", at("codeOf")],
      [at("through"), "depends-on", at("codeOf")],
    ]);
    expect(report.summary.relationships).toMatchObject({ missing: 0, unverifiable: 2, notFoundInBuild: 2 });
    expect(confidenceOf(report).because.join("; ")).toContain("2 planned link(s) the build doesn't show, and nothing shows the code lacks");
    const lines = compactVerifyReport(report as never).unverifiable;
    expect(lines[0]).toContain(`${at("alone")[0]} --specializes--> ${at("codeOf")[0]}`);
    expect(lines[1]).toContain(`${at("through")[0]} --depends-on--> ${at("codeOf")[0]}`);
  });
});

describe("what keeps a link from being read as missing (#2803)", () => {
  const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, module: "ESNext", moduleResolution: "Bundler", target: "ESNext", allowJs: true, experimentalDecorators: true } });
  /** One link from `run` to the target, read from these files. */
  const read = async (files: Record<string, string>, target: Sourced, options: { predicate?: string; run?: Sourced; find?: CallPathFinder; lines?: SymbolLinesFinder } = {}) => {
    const root = await project({ "tsconfig.json": TSCONFIG, ...files });
    const user = options.run ?? ["application.applicationfunction.run", Object.keys(files)[0], "run"];
    const link = rel("relationship-add", user[0], options.predicate ?? "accesses", target[0]);
    const report = await run(root, [element("add", user), element("add", target), link], builtOf([user, target]), options.find, [], options.lines);
    return { missing: report.relationships.missing.map((m) => m.reason), listed: report.relationships.unverifiable.filter((u) => u.notFoundInBuild).map((u) => u.reason) };
  };
  const SAVE: Sourced = ["application.applicationfunction.save", "src/s.ts", "save"];
  const USER: Sourced = ["data-model.objectschema.user", "src/s.ts", "User"];
  const S = "export function save() { return 1; }\nexport interface User { name: string }\nexport class Account { name = ''; }\n";
  const ACCOUNT: Sourced = ["data-model.objectschema.account", "src/s.ts", "Account"];

  const cases: Array<[what: string, files: Record<string, string>, target: Sourced, why: string]> = [
    ["an untyped parameter", { "src/a.js": "export function run(user) { return user.name; }" }, ACCOUNT, "holds user, which has no type"],
    ["an untyped member taken apart", { "src/a.js": "export function run({ user }) { return user; }" }, ACCOUNT, "which has no type"],
    ["a value read from text", { "src/a.ts": "export function run(t: string) { const u = JSON.parse(t); return u.name; }" }, USER, "holds u, which has no type"],
    ["a value read from text and passed on", { "src/a.ts": "export function run(t: string) { return JSON.parse(t); }" }, USER, "holds JSON.parse(t), which has no type"],
    ["a value read from text and put in another", { "src/a.ts": "export function run(t: string) { return { user: JSON.parse(t) }; }" }, USER, "holds JSON.parse(t), which has no type"],
    ["a table another file fills", { "src/a.ts": 'import { table } from "./h.js";\nexport function run(k: string) { return table.get(k)!(); }', "src/h.ts": 'import { save } from "./s.js";\nexport const table = new Map<string, () => number>();\ntable.set("a", save);' }, SAVE, "through table"],
    ["a value read from text and given to what takes the shape", { "src/a.ts": 'import { store } from "./h.js";\nexport function run(t: string) { store(JSON.parse(t)); }', "src/h.ts": 'import type { User } from "./s.js";\nexport function store(u: User) { void u; }' }, USER, "holds JSON.parse(t), which has no type"],
    ["a value read from text and returned untyped", { "src/a.ts": "export async function run(t: string): Promise<any[]> { return JSON.parse(t); }" }, USER, "has no type"],
    ["a function given to an object it then calls", { "src/a.ts": 'import { save } from "./s.js";\nimport { bus } from "./h.js";\nbus.on("saved", save);\nexport function run() { return bus.emit("saved"); }', "src/h.ts": "class Bus { fns = new Map<string, () => number>();\n on(name: string, fn: () => number) { this.fns.set(name, fn); }\n emit(name: string) { return this.fns.get(name)!(); } }\nexport const bus = new Bus();" }, SAVE, "through bus"],
    ["a list of untyped values", { "src/a.ts": "export function run(rows: any[]) { return rows.length; }" }, USER, "holds rows, which has no type"],
    ["an overload's signature that may name it", { "src/a.ts": 'import type { save } from "./s.js";\nexport function run(f: typeof save): void;\nexport function run(f: unknown): void { void f; }' }, SAVE, "only as a type"],
    ["a table filled call by call", { "src/a.ts": 'import { save } from "./s.js";\nconst table = new Map<string, () => number>();\ntable.set("a", save);\nexport function run(k: string) { return table.get(k)!(); }' }, SAVE, "through table"],
    ["a kind of the shape", { "src/a.ts": 'import { admin } from "./b.js";\nexport function run() { return admin().name; }', "src/b.ts": 'import type { User } from "./s.js";\ninterface Admin extends User { level: number }\nexport function admin(): Admin { return { name: "", level: 1 }; }' }, USER, "a kind of User"],
    ["a member assigned later", { "src/a.ts": 'import { save } from "./s.js";\nexport class Store { h: () => number;\n constructor() { this.h = save; }\n run() { return this.h(); } }' }, SAVE, "through h"],
    ["a table of another file's own functions", { "src/a.ts": 'import { table } from "./h.js";\nexport function run(k: "a") { return table[k](); }', "src/h.ts": 'import { save } from "./s.js";\nfunction onA() { return save(); }\nexport const table = { a: onA };' }, SAVE, "through onA"],
    ["an overload's signature", { "src/a.ts": 'import type { User } from "./s.js";\nexport function run(u: User): string;\nexport function run(u: any): string { return String(u); }' }, USER, "run names User"],
    ["a type query through a namespace", { "src/a.ts": 'import * as ns from "./s.js";\nexport function run(f: typeof ns.save) { return f; }' }, SAVE, "only as a type"],
    ["a private method", { "src/a.ts": 'import { save } from "./s.js";\nexport class Store { run() { return this.#h(); }\n #h() { return save(); } }' }, SAVE, "through #h"],
    ["a destructured module value", { "src/a.ts": 'import * as store from "./s.js";\nconst { save: keep } = store;\nexport function run() { return keep(); }' }, SAVE, "through keep"],
    ["a variable assigned later", { "src/a.ts": 'import { save } from "./s.js";\nlet keep: () => number;\nkeep = save;\nexport function run() { return keep(); }' }, SAVE, "through keep"],
    ["a table in another file", { "src/a.ts": 'import { table } from "./h.js";\nexport function run(k: "a") { return table[k](); }', "src/h.ts": 'import { save } from "./s.js";\nexport const table = { a: save };' }, SAVE, "through table"],
    ["a base class in another file", { "src/a.ts": 'import { Base } from "./h.js";\nexport class run extends Base {}', "src/h.ts": 'import { save } from "./s.js";\nexport class Base { go() { return save(); } }' }, SAVE, "through Base"],
    ["a module loaded by its path", { "src/a.ts": 'export function run() { return new Worker(new URL("./s.ts", import.meta.url)); }' }, SAVE, "loads src/s.ts"],
    ["an import that doesn't resolve", { "src/a.ts": 'import keep from "@/gone/x";\nexport function run() { return keep(); }' }, SAVE, "doesn't resolve"],
    [
      "a package of the project read as its build",
      {
        "packages/app/a.ts": 'import { keep } from "@acme/s";\nexport function run() { return keep(); }',
        "packages/app/package.json": '{ "name": "@acme/app" }',
        "node_modules/@acme/s/package.json": '{ "name": "@acme/s", "types": "index.d.ts" }',
        "node_modules/@acme/s/index.d.ts": "export declare function keep(): number;",
        "src/package.json": '{ "name": "@acme/s" }',
      },
      SAVE,
      "doesn't lead to its source",
    ],
    [
      "a type of its name from another package's build",
      {
        "src/a.ts": 'import { load } from "@acme/mid";\nexport function run() { return load(); }',
        "node_modules/@acme/mid/package.json": '{ "name": "@acme/mid", "types": "index.d.ts" }',
        "node_modules/@acme/mid/index.d.ts": "interface User { name: string }\nexport declare function load(): User;",
      },
      USER,
      "holds a User that the type checker doesn't tie to src/s.ts",
    ],
    [
      "a type read from a value",
      { "src/a.ts": 'import { load } from "./t.js";\nexport function run() { return load().port; }', "src/t.ts": "export function load() { return { port: 1 }; }\nexport type Settings = ReturnType<typeof load>;" },
      ["data-model.objectschema.settings", "src/t.ts", "Settings"],
      "written in terms of",
    ],
    ["a pattern that takes the shape apart", { "src/a.ts": 'import { ctx } from "./c.js";\nexport function run() { const { user: { name } } = ctx(); return name; }', "src/c.ts": 'import type { User } from "./s.js";\nexport function ctx(): { user: User } { return { user: { name: "" } }; }' }, USER, "holds User without naming it"],
    ["an interface the class implements", { "src/a.ts": 'import type { Keeper } from "./k.js";\nexport function run(k: Keeper) { return k.keep(); }', "src/k.ts": "export interface Keeper { keep(): void }\nexport class FileKeeper implements Keeper { keep() {} }" }, ["application.applicationcomponent.file-keeper", "src/k.ts", "FileKeeper"], "Keeper"],
  ];
  for (const [what, files, target, why] of cases) {
    it(`lists a use through ${what}`, async () => {
      const owner = /class run/.test(Object.values(files)[0]) ? "run" : /class Store/.test(Object.values(files)[0]) ? "Store.run" : "run";
      const { missing, listed } = await read({ "src/s.ts": S, ...files }, target, { run: ["application.applicationfunction.run", Object.keys(files)[0], owner] });
      expect(missing).toEqual([]);
      expect(listed[0]).toContain(why);
    });
  }

  const APART = { "src/a.ts": 'import { other } from "./b.js";\nexport function run() { return other(); }', "src/b.ts": "export function other() { return 2; }", "src/s.ts": S };
  it("reads it as missing when the code graph has both ends and no calls lead there", async () => {
    expect((await read(APART, SAVE)).missing[0]).toContain("run (src/a.ts) was read, and doesn't use save");
  });

  it("lists it when the calls were not followed: no index answered, or it lacks an end", async () => {
    const unasked = await read(APART, SAVE, { find: async () => Promise.reject(new Error("no index")) });
    expect([unasked.missing, unasked.listed[0].includes("no code index of the code as it is now answered")]).toEqual([[], true]);
    const empty = await read(APART, SAVE, { lines: async (files) => new Map(files.map((f) => [f, []])) });
    expect([empty.missing, empty.listed[0].includes("the code index doesn't have run of src/a.ts")]).toEqual([[], true]);
  });

  it("lists it when the search of the calls gave up at its limit", async () => {
    const gaveUp = await read(APART, SAVE, { find: async (pairs) => pairs.map((p) => (p.sayGaveUp ? [] : null)) });
    expect([gaveUp.missing, gaveUp.listed[0].includes("run leads to more code than one search reads")]).toEqual([[], true]);
  });

  it("reads a component that uses a style sheet or an image as any other", async () => {
    const files = { "src/a.ts": 'import css from "./a.module.css";\nimport logo from "@/logo.svg";\nexport function run() { return [css, logo]; }', "src/a.module.css": "", "src/s.ts": S };
    expect((await read(files, SAVE)).missing).toHaveLength(1);
  });

  it("reads a function whose only untyped values are a caught error or a library's as any other", async () => {
    const files = { "src/a.ts": 'import { list } from "not-installed";\nexport function run(p: Promise<number>) { list().map((f) => f.name); return p.catch((e) => (e ? 1 : 0)); }', "src/s.ts": S };
    expect((await read(files, USER)).missing).toHaveLength(1);
  });

  it("reads a function whose untyped value is given another type where it stands as any other", async () => {
    for (const body of ["const c: C = JSON.parse(t); return c.port;", "return (JSON.parse(t) as C).port;", "const out = []; out.push(t.length); return out;"]) {
      const files = { "src/a.ts": `interface C { port: number }\nexport function run(t: string) { ${body} }`, "src/s.ts": S };
      expect([body, (await read(files, USER)).missing.length]).toEqual([body, 1]);
    }
  });

  it("doesn't take the arguments of any method as held by what it is called on", async () => {
    const files = { "src/a.ts": 'import { save } from "./s.js";\nexport function other() { return JSON.stringify(save()); }\nexport function run(n: number) { return JSON.stringify(n); }', "src/s.ts": S };
    expect((await read(files, SAVE)).missing).toHaveLength(1);
  });

  it("lists it when the plan names code of an end that can't be read", async () => {
    const root = await project({ "tsconfig.json": TSCONFIG, ...APART, "src/c.py": "def more(): pass", "src/d.ts": "export const d = 1;", "src/more/m.ts": "export const m = 1;", "src/e.ts": "export interface Keeper { keep(): void }" });
    const RUN: Sourced = ["application.applicationfunction.run", "src/a.ts", "run"];
    for (const [location, why] of [[{ file: "src/c.py", symbol: "more" }, "src/c.py is not TypeScript"], [{ file: "src/e.ts", symbol: "Keeper.keep" }, "declares no Keeper.keep that can be read"], [{ file: "src/d.ts" }, "a file with no symbol"], [{ file: "src/more" }, "a file with no symbol"]] as const) {
      const planned = element("add", RUN);
      (planned.after as any).source_reference.locations.push(location);
      const report = await run(root, [planned, element("add", SAVE), rel("relationship-add", RUN[0], "accesses", SAVE[0])], builtOf([RUN, SAVE]));
      expect([report.relationships.missing.length, report.relationships.unverifiable[0].reason.includes(why)]).toEqual([0, true]);
    }
  });

  it("follows the calls from the end the predicate says would make them", async () => {
    const back: CallPathFinder = async (pairs) => pairs.map((p) => (p.from.symbol === "save" ? ["src/s.ts#save", "src/b.ts#other", "src/a.ts#run"] : null));
    const { missing, listed } = await read(APART, SAVE, { predicate: "serves", find: back });
    expect(missing).toEqual([]);
    expect(listed[0]).toContain("calls lead there: src/s.ts#save -> src/b.ts#other -> src/a.ts#run");
  });

  it("reads the code the plan names beside what the build matched", async () => {
    const root = await project({ "tsconfig.json": TSCONFIG, ...APART, "src/c.ts": 'import { save } from "./s.js";\nexport function more() { return save(); }' });
    const RUN: Sourced = ["application.applicationfunction.run", "src/a.ts", "run"];
    const planned = element("add", RUN);
    (planned.after as any).source_reference.locations.push({ file: "src/c.ts", symbol: "more" }, { file: "src/gone.ts", symbol: "gone" });
    const report = await run(root, [planned, element("add", SAVE), rel("relationship-add", RUN[0], "accesses", SAVE[0])], builtOf([RUN, SAVE]));
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain("more names save (src/c.ts:2");
  });
});

describe("a link to software the project runs (#2722)", () => {
  type Unsourced = [id: string, attributes?: Record<string, unknown>];
  const GIT: Unsourced = ["technology.systemsoftware.git"];
  const HOSTED: Unsourced = ["application.applicationcomponent.payments", { type: "external" }];
  const OTEL: Unsourced = ["technology.technologyservice.collector"];
  const RUNNER: Sourced = ["application.applicationcomponent.runner", "src/runner.ts", "Runner"];
  const BARE: Unsourced = ["application.applicationcomponent.bare", { type: "internal" }];

  const unsourced = ([id, attributes = {}]: Unsourced) => {
    const [layer, type, ...rest] = id.split(".");
    return { id, layer, type, name: rest.join("."), attributes };
  };

  /** A plan that only links elements the build already holds. */
  async function verify(links: Array<[source: string, predicate: string, target: string]>, built: BuiltSide) {
    const plan = planFromChangeset(changeset(links.map(([s, p, t]) => rel("relationship-add", s, p, t))));
    return verifyChangeset(plan, built, { observability: (await loadExtractionCoverage("cbm"))! });
  }
  const builtWith = (...software: Unsourced[]): BuiltSide => {
    const built = builtOf([RUNNER]);
    return { ...built, elements: [...built.elements, ...software.map(unsourced)] };
  };

  it("lists the link as unverifiable, with the reason and the other end's file", async () => {
    const report = await verify([[GIT[0], "serves", RUNNER[0]]], builtWith(GIT));
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable).toHaveLength(1);
    const [entry] = report.relationships.unverifiable;
    expect(entry.reason).toContain("technology.systemsoftware.git is software the project runs, with no source reference");
    expect(entry.reason).toContain("read src/runner.ts to confirm it");
    expect(entry.files).toEqual(["src/runner.ts"]);
    expect(report.summary.relationships).toMatchObject({ missing: 0, unverifiable: 1 });
  });

  it("still says an element that should have a source reference lacks one", async () => {
    const report = await verify([[GIT[0], "serves", BARE[0]]], builtWith(GIT, BARE));
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain(`${BARE[0]} has no source reference, so extraction can't place it`);
    expect(report.relationships.unverifiable[0].reason).not.toContain(`${GIT[0]}, ${BARE[0]}`);
  });

  it("lists a link whose end should have a source reference, and reads one whose end wasn't built as missing", async () => {
    const lacking = await verify([[BARE[0], "uses", RUNNER[0]]], builtWith(BARE));
    expect(lacking.relationships.missing).toEqual([]);
    expect(lacking.relationships.unverifiable[0]).toMatchObject({ notFoundInBuild: true });
    expect(lacking.relationships.unverifiable[0].reason).toContain(`${BARE[0]} has no source reference`);
    const unbuilt = await verify([[GIT[0], "serves", RUNNER[0]]], builtWith());
    expect(unbuilt.relationships.missing).toHaveLength(1);
    expect(unbuilt.relationships.missing[0].reason).toContain(`endpoint ${GIT[0]} not found in the build`);
  });

  it("asks for the source reference as before when the built side is not extraction's", async () => {
    const plan = planFromChangeset(changeset([rel("relationship-add", GIT[0], "serves", RUNNER[0])]));
    const report = verifyChangeset(plan, builtWith(GIT));
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable[0].reason).toContain(`${GIT[0]} has no source reference`);
  });

  it("keeps the near match when the built side holds another link between the two", async () => {
    const built = { ...builtWith(GIT), relationships: [{ source: GIT[0], predicate: "accesses", target: RUNNER[0] }] };
    const report = await verify([[GIT[0], "serves", RUNNER[0]]], built);
    const [entry] = report.relationships.unverifiable;
    expect(entry.reason).toContain("A relationship between the same elements exists, but it may predate the change");
    expect(entry.candidates).toEqual([{ source: GIT[0], predicate: "accesses", target: RUNNER[0] }]);
  });

  it("applies to software services and external components alike", async () => {
    const report = await verify(
      [
        [HOSTED[0], "serves", RUNNER[0]],
        [OTEL[0], "serves", RUNNER[0]],
      ],
      builtWith(HOSTED, OTEL)
    );
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable).toHaveLength(2);
  });
});

describe("a tests link the build doesn't show", () => {
  const TEST = [
    'import { beforeEach, describe, expect, it } from "bun:test";',
    'import { createHandler, createOther } from "../src/handler.js";',
    'import { planCoverage } from "../src/triage.js";',
    "const run = (x: number) => createHandler(1)(x);",
    'describe("handler", () => {',
    "  let made: (x: number) => number;",
    "  beforeEach(() => {",
    "    made = createHandler(2);",
    "  });",
    '  it("runs through a helper", () => expect(run(1)).toBe(2));',
    '  it("runs what a hook made", () => expect(made(1)).toBe(3));',
    '  it("calls it directly", () => expect(planCoverage(1)).toBe(1));',
    '  it("calls another factory", () => expect(createOther()()).toBe(1));',
    "});",
  ].join("\n");

  async function verify(title: string, target: Sourced, find?: CallPathFinder, symbolLines?: SymbolLinesFinder) {
    const root = await project({ ...SOURCES, "tests/handler.test.ts": TEST });
    const test = sketch("case", title);
    const report = await run(
      root,
      [element("add", test), element("add", target), rel("relationship-add", test[0], "tests", target[0])],
      builtOf([test, target]),
      find,
      [],
      symbolLines
    );
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.testsToCheck).toHaveLength(1);
    return report.relationships.testsToCheck![0];
  }

  it("says the test calls what a factory returns, through a helper or a hook, with the files (#2729)", async () => {
    for (const title of ["handler > runs through a helper", "handler > runs what a hook made"]) {
      const entry = await verify(title, COVERAGE);
      expect(entry.reason).toStartWith("not found in the build. The test calls what createHandler returns (tests/handler.test.ts:");
      expect(entry.reason).toContain("createHandler refers to planCoverage: read the test for the call");
      expect(entry.files).toEqual(["tests/handler.test.ts", "src/triage.ts"]);
    }
  });

  it("finds the factory's link to the target through the call graph", async () => {
    const DEEP: Sourced = ["application.applicationfunction.deep", "src/deep.ts", "deep"];
    const asked: unknown[] = [];
    const entry = await verify("handler > runs through a helper", DEEP, async (pairs) => {
      asked.push(...pairs);
      return pairs.map(() => ["src/handler.ts#createHandler", "src/triage.ts#planCoverage", "src/deep.ts#deep"]);
    });
    expect(asked).toEqual([{ from: { file: "src/handler.ts", symbol: "createHandler" }, to: { file: "src/deep.ts", symbol: "deep" } }]);
    expect(entry.reason).toContain("calls join createHandler to it: src/handler.ts#createHandler -> ");
  });

  it("says the graph shows no path when the factory has nothing to do with the target", async () => {
    const DEEP: Sourced = ["application.applicationfunction.deep", "src/deep.ts", "deep"];
    const entry = await verify("handler > calls another factory", DEEP, async (pairs) => pairs.map(() => null), async (files) =>
      new Map(files.map((f) => [f, ["deep", "createOther", "createHandler"].map((name) => ({ qualifiedName: name, name, start: 1, end: 2 }))]))
    );
    expect(entry.reading).toBe("no-path");
    expect(entry.reason).toBe(
      "not found in the build. Nothing in the test case refers to deep, and the code graph shows no path of calls to it from what the case calls (looked for 5 calls and 300 symbols deep): read the test for how it gets there, such as a tool or route called by its name"
    );
    expect(entry.files).toEqual(["tests/handler.test.ts", "src/deep.ts"]);
  });

  it("keeps each link in one list when the call graph can't be asked, and says so", async () => {
    const DEEP: Sourced = ["application.applicationfunction.deep", "src/deep.ts", "deep"];
    const shape: Sourced = ["data-model.objectschema.read", "src/shapes.ts", "Read"];
    const holder: Sourced = ["application.applicationfunction.holds", "src/holds.ts", "holds"];
    const root = await project({
      ...SOURCES,
      "src/shapes.ts": "export type Read = { line: number };\n",
      "src/holds.ts": 'import type { Read } from "./shapes.js";\ndeclare function read(): Read;\nexport function holds() {\n  return read();\n}\n',
      "tests/handler.test.ts": TEST,
    });
    const test = sketch("case", "handler > runs through a helper");
    const elements = [test, DEEP, holder, shape];
    const report = await run(
      root,
      [...elements.map((e) => element("add", e)), rel("relationship-add", test[0], "tests", DEEP[0]), rel("relationship-add", holder[0], "accesses", shape[0])],
      builtOf(elements),
      async () => {
        throw new Error("no index");
      }
    );
    expect(report.notes).toContain("The code graph was not asked for the calls behind tests links: no index");
    expect(report.summary.relationships).toMatchObject({ missing: 0, unverifiable: 1 });
    expect(report.relationships.missing).toEqual([]);
    expect(compactVerifyReport(report as never).testsToCheck![0]).toEndWith("(read tests/handler.test.ts, src/deep.ts)");
  });

  it("says where a case refers to the target, and when the file has no such case", async () => {
    expect((await verify("handler > calls it directly", COVERAGE)).reason).toBe(
      "not found in the build. The test case refers to planCoverage (tests/handler.test.ts:12): read the test to confirm the link"
    );
    expect((await verify("handler > gone", COVERAGE)).reason).toContain('tests/handler.test.ts has no test case titled "handler > gone"');
  });
});

describe("a tests link a sketch rename carried over (#2713)", () => {
  const OLD = sketch("old-title", "handler > old title");
  const NEW = sketch("new-title", "handler > new title");
  const test = (body: string) =>
    ['import { it, expect } from "bun:test";', 'import { planCoverage, unrelated } from "../src/triage.js";', 'describe("handler", () => {', `  it("new title", () => expect(${body}).toBe(1));`, "});"].join("\n");

  async function verify(body: string, options: { held: "built" | "base" | "nowhere"; renamed?: boolean } = { held: "built" }) {
    const root = await project({ ...SOURCES, "tests/handler.test.ts": test(body) });
    const plan = [
      ...(options.renamed === false ? [] : [element("delete", OLD), rel("relationship-delete", OLD[0], "tests", COVERAGE[0])]),
      element("add", NEW),
      rel("relationship-add", NEW[0], "tests", COVERAGE[0]),
    ];
    // The build added the new sketch without the old one's link; the old sketch and its link are still there,
    // or gone from the build and held by the base model, or nowhere.
    const link = { source: OLD[0], predicate: "tests", target: COVERAGE[0] };
    const built = builtOf(options.held === "built" ? [OLD, NEW, COVERAGE, UNRELATED] : [NEW, COVERAGE, UNRELATED], options.held === "built" ? [link] : []);
    return run(root, plan, built, undefined, options.held === "base" ? [link] : []);
  }

  it("is a probable match when the link is held under the old id and the renamed case still refers to the target", async () => {
    for (const held of ["built", "base"] as const) {
      const report = await verify("planCoverage(1)", { held });
      expect(report.relationships.testsToCheck).toEqual([]);
      const carried = report.relationships.matched.filter((m) => m.op === "add");
      expect(carried).toEqual([expect.objectContaining({ built: { source: OLD[0], predicate: "tests", target: COVERAGE[0] }, match: "probable" })]);
      expect(carried[0].reason).toContain(`carried over by the rename of ${OLD[0]}`);
      expect(report.summary.relationships).toMatchObject({ probable: 1 });
      expect(report.summary.relationships.testsToCheck).toBeUndefined();
    }
  });

  it("is listed to check when the renamed case no longer refers to the target", async () => {
    const report = await verify("unrelated()");
    expect(report.relationships.matched.filter((m) => m.op === "add")).toEqual([]);
    expect(report.relationships.testsToCheck![0].reason).toContain(`The rename of ${OLD[0]} carried this link over. Nothing in the test case refers to planCoverage`);
  });

  it("is listed to check when nothing holds the old link", async () => {
    const report = await verify("planCoverage(1)", { held: "nowhere" });
    expect(report.relationships.matched.filter((m) => m.op === "add")).toEqual([]);
    expect(report.relationships.testsToCheck![0].reason).toContain("carried this link over. The test case refers to planCoverage (tests/handler.test.ts:4)");
  });

  it("is listed, not matched, when the case is found only by a title pattern", async () => {
    const root = await project({
      ...SOURCES,
      "tests/handler.test.ts": [
        'import { it, expect } from "bun:test";',
        'import { planCoverage } from "../src/triage.js";',
        "it.each([1])(`%s`, (x) => expect(planCoverage(x)).toBe(1));",
      ].join("\n"),
    });
    const named: Sourced = [NEW[0], "tests/handler.test.ts", "rejects bad input"];
    const report = await run(
      root,
      [element("delete", OLD), rel("relationship-delete", OLD[0], "tests", COVERAGE[0]), element("add", named), rel("relationship-add", named[0], "tests", COVERAGE[0])],
      builtOf([named, COVERAGE]),
      undefined,
      [{ source: OLD[0], predicate: "tests", target: COVERAGE[0] }]
    );
    expect(report.relationships.matched.filter((m) => m.op === "add")).toEqual([]);
    expect(report.relationships.testsToCheck![0].reason).toContain("the title only matches as a pattern");
  });

  it("is not taken for carried when the plan renames nothing", async () => {
    const report = await verify("planCoverage(1)", { held: "built", renamed: false });
    expect(report.relationships.matched.filter((m) => m.op === "add")).toEqual([]);
    expect(report.relationships.testsToCheck![0].reason).not.toContain("rename");
  });
});
