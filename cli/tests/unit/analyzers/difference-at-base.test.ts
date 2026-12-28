/** How each kind of thing a drift entry names is looked for in the base's version of its file (#2315). */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDifferenceAtBase } from "../../../src/analyzers/difference-at-base.js";

/** file → [at the base, now]. */
const FILES: Record<string, [string | null, string]> = {
  "schema.sql": ["CREATE TABLE users (id int);\n-- create table later\n", "CREATE TABLE users (id int);\nCREATE TABLE IF NOT EXISTS public.later (id int);\n"],
  "package.json": ['{"dependencies":{"kept":"1"}}', '{"dependencies":{"kept":"2","added":"1"}}'],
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
    ["a symbol of a new file", { type: "technology.systemsoftware", files: ["new.ts"], symbol: "fresh" }, "absent"],
    ["a name the reading can't find", { type: "technology.systemsoftware", files: ["store.ts"], symbol: "built-at-run-time" }, "unknown"],
  ];

  it.each(cases)("%s", async (_what, item, expected) => {
    const atBase = await read((file) => FILES[file]?.[0]);
    expect(atBase.mark("in_graph_only", { id: "x", ...item })?.difference_at_base).toBe(expected as "absent");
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
