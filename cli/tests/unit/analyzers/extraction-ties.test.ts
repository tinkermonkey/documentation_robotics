/**
 * What an extraction ties by name, read from a graph and its source (#2714, #2823): the edges as codebase-memory-mcp 0.13.0 gives
 * them for these files.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { callEdgeVerdict } from "../../../src/analyzers/call-evidence.js";
import { collectExtraction, type ExtractedEdge } from "../../../src/analyzers/cards/extract.js";
import { CONFIG, P, fakeGraph, type FakeNode, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const FILES: Record<string, string> = {
  "src/impl.ts": "export class Store { runs = 0; put(x: number) { this.runs = x; } }\nexport function load(x: number) { return x; }\nexport function save(x: number) { return x; }\n",
  "src/store.ts": 'export { load } from "./impl.js";\n',
  "src/user.ts": 'import { load } from "./store.js";\nexport function use(save: (x: number) => number) { return save(load(1)); }\n',
  "src/other.ts": "export function save(x: number) { return x; }\n",
  "src/both.ts": 'import { save } from "./other.js";\nimport * as impl from "./impl.js";\nexport function mixed() { return save(impl.load(1)); }\n',
  "src/writes.ts": 'import { Store } from "./impl.js";\nexport function slowed(s: Store) { let put = 1; put = 2; return s; }\nexport function patch(s: Store) { s.put = () => {}; }\n',
  "py/config.py": "limit = 3\n",
  "py/ranking.py": "from config import other\n\ndef over():\n    limit = 9\n    return limit\n",
};
const qn = (file: string, name: string) => `${P}.${file.replace(/\.\w+$/, "").replace(/\//g, ".")}.${name}`;
const node = (file: string, name: string, line: number, end = line, label = "Function"): FakeNode => ({
  label, name: name.split(".").pop()!, qualified_name: qn(file, name), file_path: file, start_line: line, end_line: end, source: FILES[file].split("\n").slice(line - 1, end).join("\n"),
});
const byName = (callee: string) => ({ strategy: "suffix_match", confidence: 0.3, candidates: 2, callee, importance: 2 });
const project: FakeProject = {
  nodes: [
    node("src/impl.ts", "Store", 1, 1, "Class"), node("src/impl.ts", "Store.put", 1, 1, "Method"), node("src/impl.ts", "load", 2), node("src/impl.ts", "save", 3),
    node("src/user.ts", "use", 2), node("src/other.ts", "save", 1), node("src/both.ts", "mixed", 3), node("src/writes.ts", "slowed", 2), node("src/writes.ts", "patch", 3),
    node("py/config.py", "limit", 1, 1, "Variable"), node("py/ranking.py", "over", 3, 5),
  ],
  edges: [
    { type: "CALLS", from: qn("src/user.ts", "use"), to: qn("src/impl.ts", "load"), evidence: byName("load") },
    { type: "CALLS", from: qn("src/user.ts", "use"), to: qn("src/impl.ts", "save"), evidence: byName("save") },
    { type: "CALLS", from: qn("src/both.ts", "mixed"), to: qn("src/impl.ts", "save"), evidence: byName("save") },
    { type: "WRITES", from: qn("src/writes.ts", "slowed"), to: qn("src/impl.ts", "Store.put") },
    { type: "WRITES", from: qn("src/writes.ts", "patch"), to: qn("src/impl.ts", "Store.put") },
    { type: "WRITES", from: qn("py/ranking.py", "over"), to: qn("py/config.py", "limit") },
  ],
  imports: [
    { file: "src/store.ts", name: "js", to: "src/impl.ts" },
    { file: "src/user.ts", name: "load", to: "src/store.ts" },
    { file: "src/both.ts", name: "save", to: "src/other.ts" },
    { file: "src/both.ts", name: "impl", to: "src/impl.ts" },
    { file: "src/writes.ts", name: "Store", to: "src/impl.ts" },
    { file: "py/ranking.py", name: "other", to: "py/config.py" },
  ],
};

let root: string;
let edges: ExtractedEdge[];
const read = async (sourceRoot?: string) => (await collectExtraction(fakeGraph(project), CONFIG, "cbm", { ...(sourceRoot ? { sourceRoot } : {}) })).edges;
const edge = (list: ExtractedEdge[], from: string, to: string) => list.find((e) => e.from.name === from && e.to.name === to)!;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dr-ties-"));
  for (const [file, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
  edges = await read(root);
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe("the ties of an extraction's edges", () => {
  it("#2714: a call is tied to a function its file imports through a re-export, and not to another one of that file", () => {
    const load = edge(edges, "use", "load");
    expect(load.imported).toBe(true);
    // The name comes from the callee's file, so the call gate keeps a call the index matched by name.
    expect(callEdgeVerdict(load.evidence!)).toEqual({ keep: true, reason: "imported" });
    const save = edge(edges, "use", "save");
    expect(save.imported).toBeUndefined();
    expect(callEdgeVerdict(save.evidence!).keep).toBe(false);
  });

  it("#2714: a name imported from one file is no evidence for a call matched to another file the caller imports whole", () => {
    const save = edge(edges, "mixed", "save");
    expect(save.evidence!.importedFrom).toEqual(["src/other.ts"]);
    expect(callEdgeVerdict(save.evidence!).keep).toBe(false);
  });

  it("#2823: an assignment to a local variable is marked, and one to the member itself is not", () => {
    expect(edge(edges, "slowed", "put").bareName).toBe(true);
    expect(edge(edges, "patch", "put").bareName).toBeUndefined();
    expect(edge(edges, "over", "limit").bareName).toBe(true);
  });

  it("#2823: marks nothing when the source can't be read", async () => {
    expect(edge(await read(), "slowed", "put").bareName).toBeUndefined();
  });
});
