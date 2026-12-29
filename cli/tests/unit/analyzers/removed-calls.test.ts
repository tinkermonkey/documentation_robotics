/**
 * A link whose call a range removed is listed to check (#2712): a call supported it at the base and
 * none does now. Read from the text of both; nothing is staged.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { linksWithoutCalls, type LinksWithoutCallsInput } from "../../../src/analyzers/removed-calls.js";

const link = (source: string, target: string, predicate = "depends-on") => ({ source, predicate, target });

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "removed-calls-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Elements by id as their `file#symbol`s, the files' text now (written to disk) and at the base (null: not there). */
async function read(
  elements: Record<string, string[]>,
  now: Record<string, string>,
  base: Record<string, string | null>,
  links: LinksWithoutCallsInput["links"],
  extra: Partial<LinksWithoutCallsInput> = {}
) {
  for (const [file, text] of Object.entries(now)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return linksWithoutCalls({
    links,
    locationsOf: (id) => (elements[id] ?? []).map((l) => ({ file: l.split("#")[0], symbol: l.split("#")[1] })),
    changes: { changed: new Set(Object.keys(now).filter((f) => base[f] !== now[f])), deleted: new Map(), fileAtBase: (f) => (f in base ? base[f] : (now[f] ?? null)) },
    fileText: (f) => now[f] ?? null,
    skip: new Set(),
    root,
    ...extra,
  });
}

const ELEMENTS = { caller: ["src/run.ts#run"], "also-caller": ["src/run.ts#other"], callee: ["src/model.ts#loadModel"] };
const CALLEE = "export function loadModel() {}\n";
const BEFORE = `import { loadModel } from "./model.js";\nexport function run() { return loadModel(); }\nexport function other() { return loadModel(); }\n`;
const AFTER = `import { loadModel } from "./model.js";\nimport { loadView } from "./view.js";\nexport function run() { return loadView(); }\nexport function other() { return loadModel(); }\n`;

describe("a link whose call the range removed (#2712)", () => {
  it("is listed with the call the base had, and a link still supported is not", async () => {
    const found = await read(ELEMENTS, { "src/run.ts": AFTER, "src/model.ts": CALLEE }, { "src/run.ts": BEFORE }, [
      link("caller", "callee"),
      link("also-caller", "callee"),
    ]);
    expect(found).toEqual([{ source: "caller", predicate: "depends-on", target: "callee", had: { caller: "src/run.ts#run", callee: "loadModel" } }]);
  });

  it("reads the call whichever way the link points", async () => {
    const found = await read(ELEMENTS, { "src/run.ts": AFTER, "src/model.ts": CALLEE }, { "src/run.ts": BEFORE }, [link("callee", "caller", "serves")]);
    expect(found.map((l) => [l.source, l.target, l.had.caller])).toEqual([["callee", "caller", "src/run.ts#run"]]);
  });

  it("is not listed when no call supported it at the base", async () => {
    const before = BEFORE.replace("return loadModel(); }\nexport function other", "return 1; }\nexport function other");
    expect(await read(ELEMENTS, { "src/run.ts": AFTER, "src/model.ts": CALLEE }, { "src/run.ts": before }, [link("caller", "callee")])).toEqual([]);
  });

  it("is not listed while the code still names the callee: passed on, or called under another name", async () => {
    for (const body of ["export function run(xs) { return xs.map(loadModel); }", "export function run() { return load(); }"]) {
      const after = `import { loadModel, loadModel as load } from "./model.js";\n${body}\n`;
      expect(await read(ELEMENTS, { "src/run.ts": after, "src/model.ts": CALLEE }, { "src/run.ts": BEFORE }, [link("caller", "callee")])).toEqual([]);
    }
  });

  it("is not listed when the call moved into the file's own helper, or a test's hook", async () => {
    const after = `import { loadModel } from "./model.js";\nfunction prepare() { return inner(); }\nconst inner = () => loadModel();\nexport function run() { return prepare(); }\n`;
    expect(await read(ELEMENTS, { "src/run.ts": after, "src/model.ts": CALLEE }, { "src/run.ts": BEFORE }, [link("caller", "callee")])).toEqual([]);
    const elements = { sketch: ["tests/run.test.ts#loads the model"], callee: ["src/model.ts#loadModel"] };
    const now = `beforeEach(() => loadModel());\nit("loads the model", () => {});\n`;
    const before = `it("loads the model", () => {\n  loadModel();\n});\n`;
    expect(await read(elements, { "tests/run.test.ts": now, "src/model.ts": CALLEE }, { "tests/run.test.ts": before }, [link("sketch", "callee", "tests")])).toEqual([]);
  });

  it("is listed when the call the base made was in the file's own helper", async () => {
    const before = `import { loadModel } from "./model.js";\nfunction prepare() { return loadModel(); }\nexport function run() { return prepare(); }\n`;
    const after = `function prepare() { return 1; }\nexport function run() { return prepare(); }\n`;
    const found = await read(ELEMENTS, { "src/run.ts": after, "src/model.ts": CALLEE }, { "src/run.ts": before }, [link("caller", "callee")]);
    expect(found.map((l) => l.had)).toEqual([{ caller: "src/run.ts#run", callee: "loadModel" }]);
  });

  it("is not listed for an element the run lists as gone, nor for a caller it can't find now", async () => {
    const files = { "src/run.ts": AFTER, "src/model.ts": CALLEE };
    expect(await read(ELEMENTS, files, { "src/run.ts": BEFORE }, [link("caller", "callee")], { skip: new Set(["caller"]) })).toEqual([]);
    expect(await read(ELEMENTS, { ...files, "src/run.ts": "export function renamed() {}\n" }, { "src/run.ts": BEFORE }, [link("caller", "callee")])).toEqual([]);
  });

  it("reads a test case by its title", async () => {
    const elements = { sketch: ["tests/run.test.ts#run > loads the model"], callee: ["src/model.ts#loadModel"] };
    const test = (call: string) => `import { loadModel } from "../src/model.js";\ndescribe("run", () => {\n  it("loads the model", () => {\n    ${call};\n  });\n});\n`;
    const found = await read(elements, { "tests/run.test.ts": test("expect(1).toBe(1)"), "src/model.ts": CALLEE }, { "tests/run.test.ts": test("loadModel()") }, [
      link("sketch", "callee", "tests"),
    ]);
    expect(found.map((l) => l.had)).toEqual([{ caller: "tests/run.test.ts#run > loads the model", callee: "loadModel" }]);
  });

  it("reads a language it can't parse by the declaration's indented lines", async () => {
    const elements = { caller: ["app/run.py#run"], callee: ["app/model.py#load_model"] };
    const found = await read(
      elements,
      { "app/run.py": "def run(\n    a,\n):\n    return load_view(a)\n\ndef other():\n    return load_model()\n", "app/model.py": "def load_model():\n    pass\n" },
      { "app/run.py": "def run(\n    a,\n):\n    return load_model(a)\n" },
      [link("caller", "callee")]
    );
    expect(found.map((l) => l.had.callee)).toEqual(["load_model"]);
  });

  it("says what still holds the two together that the code graph can't show", async () => {
    const elements = { builder: ["src/build.ts#build"], shape: ["src/shape.ts#Plan"] };
    const shape = "export class Plan { constructor(public id = '') {} }\n";
    const found = await read(
      elements,
      { "src/build.ts": `import { make } from "./shape.js";\nexport function build() { const p = make(); return p; }\n`, "src/shape.ts": `${shape}export const make = () => new Plan();\n` },
      { "src/build.ts": `import { Plan } from "./shape.js";\nexport function build() { return new Plan(); }\n` },
      [link("builder", "shape", "accesses")]
    );
    expect(found[0].stillUsed).toContain("build still uses Plan without naming it, at src/build.ts:2");
  });
});
