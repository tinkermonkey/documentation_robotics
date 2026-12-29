/**
 * A planned link counts as missing only when the code graph could have shown it: an `accesses` link to
 * a shape the function never names (#2707), a use written in a closure or a data shape named as a member
 * type (#2734), a link to software the project runs (#2722), and `tests` links through a handler factory
 * (#2729) or carried over by a sketch rename (#2713). Each with the side where the link is really absent.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import {
  applyLinkEvidence,
  compactVerifyReport,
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

async function run(root: string, changes: Change[], built: BuiltSide, find?: CallPathFinder, base: BuiltRelationship[] = [], symbolLines?: SymbolLinesFinder) {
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

  it("leaves a link missing when the function names the shape, or holds none of it", async () => {
    const report = await verify([
      ["named", "Rejection"],
      ["both", "Rejection"],
      ["absent", "Deletion"],
      ["absent", "Read"],
      ["passes", "Deletion"],
    ]);
    expect(report.relationships.missing).toHaveLength(5);
    expect(report.relationships.unverifiable).toEqual([]);
  });

  it("leaves a link missing when a union doesn't show which of its members the function holds", async () => {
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
      "narrows deleted",
    ]);
    expect(report.relationships.missing).toHaveLength(3);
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

  it("leaves a depends-on missing when the function only holds a value of the target, or declares it", async () => {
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
    expect(report.relationships.missing).toHaveLength(2);
    expect(report.relationships.unverifiable).toEqual([]);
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

  it("leaves a link missing when the function or the shape can't be read", async () => {
    const root = await project({ "src/shapes.ts": SHAPES, "src/code.ts": CODE, "src/shape.json": "{}" });
    const elements: Sourced[] = [fn("built"), ["data-model.objectschema.json", "src/shape.json", "Rejection"], ["data-model.objectschema.gone", "src/gone.ts", "Rejection"]];
    const report = await run(
      root,
      [...elements.map((e) => element("add", e)), ...elements.slice(1).map((e) => rel("relationship-add", elements[0][0], "accesses", e[0]))],
      builtOf(elements)
    );
    expect(report.relationships.missing).toHaveLength(2);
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
    expect(report.relationships.unverifiable.map((u) => u.planned.source)).toEqual([fn("listed")[0], fn("table")[0], fn("Card")[0]]);
    expect(report.relationships.unverifiable[2].reason).toContain("Card names codeOf only inside a function no name holds");
    expect(report.relationships.unverifiable[0].reason).toContain("listed names codeOf only inside each");
    expect(report.relationships.unverifiable[1].reason).toContain("table names codeOf only inside run");
    expect(report.relationships.missing.map((m) => m.planned.source)).toEqual([fn("Button")[0]]);
  });

  it("leaves a link missing when no closure names the target, or the graph could show the call", async () => {
    const report = await verify([
      ["reader", "depends-on", "unused"],
      ["createHandler", "realizes", "unused"],
      ["anonymous", "depends-on", "ignored"],
      // A function expression with no name of its own: the graph gives its call to the function itself.
      ["reader", "uses", "fileOf"],
      // Only a predicate the called end is the subject of reads the call the other way round.
      ["store", "depends-on", "createHandler"],
      // `serves` runs from the called end: this call shows that store serves createHandler, not the reverse.
      ["createHandler", "serves", "store"],
    ]);
    expect(report.relationships.missing).toHaveLength(6);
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

  it("leaves a link missing when no member's type names the target", async () => {
    const report = await verify([
      // Named nowhere; only as a property's name; only as what the shape extends.
      ["Reading", "references", "Unnamed"],
      ["Lookalike", "references", "Unnamed"],
      ["Holder", "references", "Base"],
      ["FactoryCall", "references", "Reading"],
      // A class that names the shape in no field or parameter property of its own.
      ["Plain", "references", "FactoryCall"],
    ]);
    expect(report.relationships.missing).toHaveLength(5);
    expect(report.relationships.unverifiable).toEqual([]);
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

  it("leaves a link missing when its end is not such software, or wasn't built", async () => {
    const lacking = await verify([[BARE[0], "uses", RUNNER[0]]], builtWith(BARE));
    expect(lacking.relationships.missing).toHaveLength(1);
    expect(lacking.relationships.missing[0].reason).toContain(`${BARE[0]} has no source reference`);
    const unbuilt = await verify([[GIT[0], "serves", RUNNER[0]]], builtWith());
    expect(unbuilt.relationships.missing).toHaveLength(1);
    expect(unbuilt.relationships.missing[0].reason).toContain(`endpoint ${GIT[0]} not found in the build`);
  });

  it("asks for the source reference as before when the built side is not extraction's", async () => {
    const plan = planFromChangeset(changeset([rel("relationship-add", GIT[0], "serves", RUNNER[0])]));
    const report = verifyChangeset(plan, builtWith(GIT));
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.relationships.missing[0].reason).toContain(`${GIT[0]} has no source reference`);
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
