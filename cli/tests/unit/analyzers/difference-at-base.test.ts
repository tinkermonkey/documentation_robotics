/** How each kind of thing a drift entry names is looked for in the base's version of its file (#2315). */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDifferenceAtBase } from "../../../src/analyzers/difference-at-base.js";

/** file → [at the base, now]. */
const FILES: Record<string, [string | null, string]> = {
  "schema.sql": ["CREATE TABLE users (id int);\n-- create table later\n", "CREATE TABLE users (id int);\nCREATE TABLE IF NOT EXISTS public.later (id int);\n"],
  "package.json": ['{"dependencies":{"kept":"1"}}', '{"dependencies":{"kept":"2","added":"1"},"scripts":{"start":"node ."}}'],
  "openapi.yaml": ["paths:\n  /a:\n    get: {}\n", "paths:\n  /a:\n    get: {}\n    post: {}\n"],
  "compose.yml": ["services:\n  db:\n    image: postgres\n", "services:\n  db:\n    image: postgres\n  cache:\n    image: redis\n"],
  "store.ts": ["export class Store {\n  save() {}\n}\n", "export class Store {\n  save() {}\n  load() {}\n}\n"],
  "app.py": ['@app.get("/old")\ndef old(): pass\n', '@app.get("/old")\ndef old(): pass\n@app.get("/new")\ndef new(): pass\n'],
  "new.ts": [null, "export function fresh() {}\n"],
};

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dr-at-base-"));
  for (const [file, [, now]] of Object.entries(FILES)) await writeFile(join(root, file), now);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const read = (fileAtBase?: (file: string) => string | null | undefined) =>
  readDifferenceAtBase({
    changes: { base: "abc", changed: new Set(Object.keys(FILES)), deleted: new Map(), ...(fileAtBase ? { fileAtBase } : {}) },
    codebaseRoot: root,
    projectRoot: root,
    elements: new Map(),
    modelAtBase: async () => ({ elements: new Map(), relationships: new Map() }),
  });

describe("whether an entry in the code only was there at the base", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["a table", { type: "data-store.collection", files: ["schema.sql"], symbol: "users" }, "present"],
    ["a new table", { type: "data-store.collection", files: ["schema.sql"], symbol: "public.later" }, "absent"],
    ["a dependency", { type: "technology.systemsoftware", files: ["package.json"], symbol: "kept" }, "present"],
    ["a new dependency", { type: "technology.systemsoftware", files: ["package.json"], symbol: "added" }, "absent"],
    ["a declared route", { http_method: "GET", http_path: "/a", source_file: "openapi.yaml", source_symbol: "GET /a" }, "present"],
    ["a new declared route", { http_method: "POST", http_path: "/a", source_file: "openapi.yaml", source_symbol: "POST /a" }, "absent"],
    ["a compose service", { type: "technology.systemsoftware", files: ["compose.yml"], symbol: "db" }, "present"],
    ["a new compose service", { type: "technology.systemsoftware", files: ["compose.yml"], symbol: "cache" }, "absent"],
    ["a method", { type: "data-store.accesspattern", files: ["store.ts"], symbol: "Store.save" }, "present"],
    ["a new method", { type: "data-store.accesspattern", files: ["store.ts"], symbol: "Store.load" }, "absent"],
    ["a decorated route", { http_method: "GET", http_path: "/old", source_file: "app.py", source_symbol: "old" }, "present"],
    ["a new decorated route", { http_method: "GET", http_path: "/new", source_file: "app.py", source_symbol: "new" }, "absent"],
    ["a manifest's own entry", { type: "technology.systemsoftware", files: ["package.json"], symbol: "dependencies.kept" }, "present"],
    ["a new manifest entry outside the dependencies", { type: "technology.systemsoftware", files: ["package.json"], symbol: "scripts.start" }, "absent"],
    ["a symbol of a new file", { type: "technology.systemsoftware", files: ["new.ts"], symbol: "fresh" }, "absent"],
    ["a name the reading can't find", { type: "technology.systemsoftware", files: ["store.ts"], symbol: "built-at-run-time" }, "unknown"],
  ];

  it.each(cases)("%s", async (_what, item, expected) => {
    const atBase = await read((file) => FILES[file]?.[0]);
    expect(atBase.mark("in_graph_only", { id: "x", ...item })?.difference_at_base).toBe(expected as "absent");
  });

  it("asks for the base's files together, before it reads one (#2748)", async () => {
    const asked: Array<{ together: string[] } | { one: string }> = [];
    await readDifferenceAtBase({
      changes: {
        base: "abc",
        changed: new Set(["store.ts", "new.ts"]),
        deleted: new Map([["gone.ts", null]]),
        readAtBase: (files) => asked.push({ together: [...files] }),
        fileAtBase: (file) => (asked.push({ one: file }), FILES[file]?.[0] ?? null),
      },
      codebaseRoot: root,
      projectRoot: root,
      elements: new Map(),
      modelAtBase: async () => ({ elements: new Map(), relationships: new Map() }),
    });
    expect(asked[0]).toEqual({ together: expect.arrayContaining(["store.ts", "new.ts", "gone.ts"]) });
    expect(asked.filter((a) => "together" in a)).toHaveLength(1);
  });

  it("says unknown, with the reason for all of them, when the base's files can't be read", async () => {
    const atBase = await read();
    expect(atBase.notRead).toBe("the base's files can't be read");
    expect(atBase.mark("in_graph_only", { id: "x", files: ["store.ts"], symbol: "Store.save" })).toEqual({ difference_at_base: "unknown" });
    expect(atBase.mark("relationships.in_graph_only", { source: "a", predicate: "tests", target: "b" })).toEqual({ difference_at_base: "unknown" });
  });

  it("says why when one file can't be read, and compares no other list", async () => {
    const atBase = await read(() => undefined);
    expect(atBase.mark("in_graph_only", { id: "x", files: ["store.ts"], symbol: "Store.save" })).toEqual({
      difference_at_base: "unknown",
      difference_at_base_why: "the base's file can't be read",
    });
    expect(atBase.mark("matched", { id: "x" })).toBeUndefined();
  });
});

describe("what it refuses to call absent or present", () => {
  const element = (id: string, type: string, locations: Array<[string, string?]>, attributes: Record<string, unknown> = {}) => ({
    id,
    layer: id.split(".")[0],
    type,
    name: id,
    attributes,
    sourceReference: { locations: locations.map(([file, symbol]) => ({ file, ...(symbol ? { symbol } : {}) })) },
  });
  type Element = ReturnType<typeof element>;

  const markOf = async (files: Record<string, [string | null, string]>, list: string, item: unknown, model: { base?: Element[]; now?: Element[] } = {}) => {
    const dir = await mkdtemp(join(tmpdir(), "dr-at-base-"));
    for (const [file, [, now]] of Object.entries(files)) await writeFile(join(dir, file), now);
    const atBase = await readDifferenceAtBase({
      changes: { base: "abc", changed: new Set(Object.keys(files).filter((f) => files[f][0] !== files[f][1])), deleted: new Map(), fileAtBase: (f) => files[f]?.[0] ?? null },
      codebaseRoot: dir,
      projectRoot: dir,
      elements: new Map((model.now ?? []).map((e) => [e.id, e])),
      modelAtBase: async () => ({
        elements: new Map((model.base ?? []).map((e) => [e.id, { path: e.id, layer: e.layer, type: e.type, record: { name: e.name, attributes: e.attributes, source_reference: e.sourceReference } }])),
        relationships: new Map(),
      }),
    });
    const mark = atBase.mark(list, item)?.difference_at_base;
    await rm(dir, { recursive: true, force: true });
    return mark;
  };
  const route = (method: string, path: string, file: string, symbol: string) => ({ http_method: method, http_path: path, source_file: file, source_symbol: symbol });
  const code = (file: string, symbol: string, type = "technology.systemsoftware") => ({ id: "x", type, files: [file], symbol });

  it.each<[string, [string, string], Record<string, unknown>]>([
    ["a dependency already named in a comment", ['dep = 1\n# added later\n', 'dep = 1\nadded = "1"\n'], code("Cargo.toml", "added")],
    ["a method moved into a class from another", ["class Store {}\nclass Cache {\n  save() {}\n}\n", "class Store {\n  save() {}\n}\nclass Cache {}\n"], code("s.ts", "Store.save")],
    ["a declaration written another way", ["exports.handler = () => 1;\n", "export function handler() {}\n"], code("h.ts", "handler")],
    ["a route whose method moved onto its path's line", ['@app.route("/x", methods=["GET"])\n@app.route("/x",\n    methods=["DELETE"])\n', '@app.route("/x", methods=["GET"])\n@app.route("/x", methods=["DELETE"])\n'], route("DELETE", "/x", "a.py", "d")],
    ["a new route on a handler that was there", ["function list() {}\n", "function list() {}\napp.post(USERS_PATH, list);\n"], route("POST", "/users", "r.ts", "list")],
  ])("%s is unknown", async (_what, [base, now], item) => {
    const file = (item.files as string[] | undefined)?.[0] ?? (item.source_file as string);
    expect(await markOf({ [file]: [base, now] }, "in_graph_only", item)).toBe("unknown");
  });

  it("a route whose path a changed file holds is not called present, though its own file is unchanged", async () => {
    const source = "app.get(PATHS.users, list);\n";
    const files: Record<string, [string, string]> = { "r.ts": [source, source], "paths.ts": ['export const PATHS = { users: "/users" };\n', 'export const PATHS = { users: "/people" };\n'] };
    expect(await markOf(files, "in_graph_only", route("GET", "/people", "r.ts", "list"))).toBe("unknown");
  });

  it("a test case named as a suite was is not called present", async () => {
    const base = 'describe("login", () => { it("x", () => {}); });\n';
    const marked = await markOf({ "m.test.ts": [base, `${base}it("login", () => {});\n`] }, "in_graph_only", code("m.test.ts", "login", "testing.testcasesketch"));
    expect(marked).not.toBe("present");
  });

  it("a removed route the reading can't follow is not called present", async () => {
    const op = element("api.operation.users", "operation", [["r.ts", "GET /api/users"]], { http_method: "GET", http_path: "/api/users" });
    const item = { id: op.id, type: "operation", source_file: "r.ts", source_symbol: "GET /api/users" };
    expect(await markOf({ "r.ts": ['router.get("/users", list);\n', "\n"] }, "in_model_only", item, { base: [op], now: [op] })).toBe("unknown");
  });

  it("a model change that leaves the code as it was is not called present", async () => {
    const files: Record<string, [string, string]> = { "a.ts": ['app.get("/a", h);\n', 'app.get("/a", h);\n'] };
    const at = (path: string) => element("api.operation.a", "operation", [["a.ts", "h"]], { http_method: "GET", http_path: path });
    expect(await markOf(files, "in_model_only", { id: "api.operation.a", type: "operation", source_file: "a.ts" }, { base: [at("/a")], now: [at("/typo")] })).toBe("unknown");
  });

  it("an element that gains its first location is absent: it was not compared before", async () => {
    const bare = element("data-store.collection.t", "collection", []);
    const located = element("data-store.collection.t", "collection", [["s.sql", "gone"]]);
    expect(await markOf({ "s.sql": ["\n", "\n"] }, "in_model_only", { id: bare.id, type: "data-store.collection", files: ["s.sql"] }, { base: [bare], now: [located] })).toBe("absent");
  });
});

it("a renamed file with the same text does not make what its path gives present", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dr-at-base-"));
  const text = "export function GET() {}\n";
  await writeFile(join(dir, "people.ts"), text);
  const atBase = await readDifferenceAtBase({
    changes: { base: "abc", changed: new Set(["people.ts"]), deleted: new Map([["users.ts", "people.ts"]]), fileAtBase: (f) => (f === "users.ts" ? text : null) },
    codebaseRoot: dir,
    projectRoot: dir,
    elements: new Map(),
    modelAtBase: async () => ({ elements: new Map(), relationships: new Map() }),
  });
  expect(atBase.mark("in_graph_only", { http_method: "GET", http_path: "/api/people", source_file: "people.ts", source_symbol: "GET" })?.difference_at_base).toBe("unknown");
  await rm(dir, { recursive: true, force: true });
});
