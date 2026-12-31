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
  return (await readAll(elements, now, base, links, extra)).links;
}

async function readAll(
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
    locationsOf: (id) => {
      const at = (elements[id] ?? []).map((l) => ({ file: l.split("#")[0], symbol: l.split("#")[1] }));
      return { base: at, now: at };
    },
    isElement: () => false,
    isMethod: (symbol) => Object.values(elements).some((all) => all.some((l) => l.endsWith(`#${symbol}`))),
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
    expect(found).toEqual([{ source: "caller", predicate: "depends-on", target: "callee", callAtBase: { caller: "src/run.ts#run", callee: "loadModel" } }]);
  });

  it("reads the call whichever way the link points", async () => {
    const found = await read(ELEMENTS, { "src/run.ts": AFTER, "src/model.ts": CALLEE }, { "src/run.ts": BEFORE }, [link("callee", "caller", "serves")]);
    expect(found.map((l) => [l.source, l.target, l.callAtBase.caller])).toEqual([["callee", "caller", "src/run.ts#run"]]);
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
    expect(found.map((l) => l.callAtBase)).toEqual([{ caller: "src/run.ts#run", callee: "loadModel" }]);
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
    expect(found.map((l) => l.callAtBase)).toEqual([{ caller: "tests/run.test.ts#run > loads the model", callee: "loadModel" }]);
  });

  it("reads each symbol's own code where a file holds several (#2894)", async () => {
    const elements = {
      "loads": ["tests/run.test.ts#run > loads"],
      "saves": ["tests/run.test.ts#run > saves"],
      "a-run": ["src/run.js#A.run"],
      "b-run": ["src/run.js#B.run"],
      "stored": ["src/run.js#Store.save"],
      callee: ["src/model.js#loadModel"],
    };
    const files = (first: string, second: string) => ({
      "tests/run.test.ts": `describe("run", () => {\n  it("loads", () => {\n    ${first};\n  });\n  it("saves", () => {\n    ${second};\n  });\n});\n`,
      "src/run.js": `class A { run() { ${first}; } }\nclass B { run() { ${second}; } }\nStore.prototype.save = function () { ${first}; };\nOther.prototype.save = function () { loadModel(); };\n`,
    });
    const found = await read(elements, { ...files("noop()", "loadModel()"), "src/model.js": CALLEE }, files("loadModel()", "loadModel()"), [
      ...["loads", "saves"].map((source) => link(source, "callee", "tests")),
      ...["a-run", "b-run", "stored"].map((source) => link(source, "callee")),
    ]);
    expect(found.map((l) => l.source)).toEqual(["a-run", "loads", "stored"]);
  });

  it("reads the other end's current code though no call at the base needs it: a saved run holds what was read", async () => {
    const now = { "src/run.ts": "export function run() { return 1; }\n", "src/model.ts": CALLEE };
    const asked: string[] = [];
    await read(ELEMENTS, now, { "src/run.ts": "export function run() { return 2; }\n", "src/model.ts": CALLEE }, [link("caller", "callee")], {
      fileText: (f) => (asked.push(f), now[f as keyof typeof now] ?? null),
    });
    expect(asked).toContain("src/model.ts");
  });

  it("is not listed while the other end, in a file the range left alone, calls back", async () => {
    const model = `import { run } from "./run.js";\nexport function loadModel() { return run(); }\n`;
    expect(await read(ELEMENTS, { "src/run.ts": AFTER, "src/model.ts": model }, { "src/run.ts": BEFORE, "src/model.ts": model }, [link("caller", "callee")])).toEqual([]);
  });

  it("lists a link of a language it can't parse only when the caller's file names the callee no more", async () => {
    const elements = { caller: ["app/run.py#run"], callee: ["app/model.py#load_model"] };
    const found = await read(
      elements,
      { "app/run.py": "from model import load_model\n\ndef run(\n    a,\n):\n    return load_view(a)\n", "app/model.py": "def load_model():\n    pass\n" },
      { "app/run.py": "def run(\n    a,\n):\n    return load_model(a)\n" },
      [link("caller", "callee")]
    );
    expect(found.map((l) => l.callAtBase.callee)).toEqual(["load_model"]);
  });

  const STORE = { caller: ["src/run.ts#run"], load: ["src/store.ts#Store.load"] };
  const store = "export class Store { load(id: string) { return id; } resolve(id: string) { return this.load(id); } }\n";
  const callerOf = (body: string) => `import { Store } from "./store.js";\nimport { Model } from "./model.js";\nexport async function run(manager: Store, other) {\n  ${body};\n}\n`;

  it("tells a method from another class's method of the same name by its receiver", async () => {
    for (const before of ["manager.load('a')", "const made = new Store(); made.load('a')", "Store.load('a')"]) {
      const found = await read(STORE, { "src/run.ts": callerOf("manager.resolve('a'); await Model.load('.'); new Map().load()"), "src/store.ts": store }, { "src/run.ts": callerOf(before) }, [link("caller", "load")]);
      expect(found.map((l) => [l.callAtBase.callee, l.stillUsed])).toEqual([["load", undefined]]);
    }
  });

  it("lists a link whose only remaining call is on a receiver that can't be told, and says what names it", async () => {
    const found = await read(STORE, { "src/run.ts": callerOf("other.load('a')"), "src/store.ts": store }, { "src/run.ts": callerOf("manager.load('a')") }, [link("caller", "load")]);
    expect(found[0].stillUsed).toBe("other.load at src/run.ts:4 may be Store.load: its receiver can't be told");
    // The same receiver as the base's is the same call.
    expect(await read(STORE, { "src/run.ts": callerOf("other.load('b')"), "src/store.ts": store }, { "src/run.ts": callerOf("other.load('a')") }, [link("caller", "load")])).toEqual([]);
  });

  it("follows a method of the caller's own class, called on an instance of it", async () => {
    const elements = { caller: ["src/model.ts#Model.open"], callee: ["src/deps.ts#chain"] };
    const moved = `import { chain } from "./deps.js";\nexport class Model {\n  static open() {\n    const model = new Model();\n    model.project();\n  }\n  private project() {\n    chain();\n  }\n}\n`;
    const before = `import { chain } from "./deps.js";\nexport class Model {\n  static open() {\n    chain();\n  }\n}\n`;
    expect(await read(elements, { "src/model.ts": moved, "src/deps.ts": "export function chain() {}\n" }, { "src/model.ts": before }, [link("caller", "callee")])).toEqual([]);
  });

  it("does not count a call on a receiver declared as another type, at the base or now", async () => {
    const typed = (body: string) => `import { Store } from "./store.js";\nexport async function run(manager: Store, disk: Disk) {\n  ${body};\n}\n`;
    const only = async (now: string, before: string) => (await read(STORE, { "src/run.ts": typed(now), "src/store.ts": store }, { "src/run.ts": typed(before) }, [link("caller", "load")])).map((l) => l.stillUsed);
    expect(await only("disk.load('a')", "manager.load('a'); disk.load('b')")).toEqual(["disk.load at src/run.ts:3 may be Store.load: its receiver is declared as another type"]);
    expect(await only("return 1", "disk.load('a')")).toEqual([]);
    // A type whose method of that name is an element of its own is that method, not a maybe.
    const found = await read({ ...STORE, disk: ["src/disk.ts#Disk.load"] }, { "src/run.ts": typed("disk.load('a')"), "src/store.ts": store }, { "src/run.ts": typed("manager.load('a')") }, [link("caller", "load")]);
    expect(found.map((l) => l.stillUsed)).toEqual([undefined]);
  });

  it("does not count a call made in a helper the model holds as an element, and says it may be through it", async () => {
    const files = (body: string) => `function reload() { return loadModel(); }\nexport function run() { return ${body}; }\n`;
    const found = await read(ELEMENTS, { "src/run.ts": files("reload()"), "src/model.ts": CALLEE }, { "src/run.ts": files("loadModel()") }, [link("caller", "callee")], {
      isElement: (_file, name) => name === "reload",
    });
    expect(found.map((l) => l.stillUsed)).toEqual(["reload, which run names and the model holds as an element of its own, names loadModel: the link may now be through it"]);
  });

  it("reads a moved caller at the base where it was, and now where it went", async () => {
    const found = await read(ELEMENTS, { "src/next.ts": "export function run() { return 1; }\n", "src/run.ts": "export { run } from './next.js';\n", "src/model.ts": CALLEE }, { "src/run.ts": BEFORE, "src/next.ts": null }, [link("caller", "callee")], {
      locationsOf: (id) =>
        id === "caller"
          ? { base: [{ file: "src/run.ts", symbol: "run" }], now: [{ file: "src/run.ts", symbol: "run" }, { file: "src/next.ts", symbol: "run" }] }
          : { base: [{ file: "src/model.ts", symbol: "loadModel" }], now: [{ file: "src/model.ts", symbol: "loadModel" }] },
    });
    expect(found.map((l) => l.callAtBase.caller)).toEqual(["src/run.ts#run"]);
  });

  it("reads a CommonJS export", async () => {
    const found = await read(ELEMENTS, { "src/run.ts": "exports.run = () => 1;\n", "src/model.ts": CALLEE }, { "src/run.ts": "const { loadModel } = require('./model');\nexports.run = () => loadModel();\n" }, [link("caller", "callee")]);
    expect(found.map((l) => l.callAtBase.caller)).toEqual(["src/run.ts#run"]);
  });

  it("does not list a call these languages may still make: a helper, an implicit receiver, a wrapped chain, a string", async () => {
    const elements = { caller: ["app/run.py#B.save"], callee: ["app/model.py#Store.write"] };
    const python = (body: string) => `class B:\n    def save(self, store):\n        ${body}\n\n    def helper(self, store):\n        if store:\n            return 1\n`;
    for (const now of ["return self.helper(store)\n\n    def other(self, store):\n        store.write()", "return (store\n            .write())", 'return f"saved: {store.write()}"', "return write()"]) {
      expect(await read(elements, { "app/run.py": python(now), "app/model.py": "class Store:\n    def write(self):\n        pass\n" }, { "app/run.py": python("store.write()") }, [link("caller", "callee")])).toEqual([]);
    }
    expect((await read(elements, { "app/run.py": python("return 2"), "app/model.py": "" }, { "app/run.py": python("store.write()") }, [link("caller", "callee")])).map((l) => l.callAtBase)).toEqual([{ caller: "app/run.py#B.save", callee: "write" }]);
  });

  it("does not take a line that only looks like an import for one, or a string's call for a comment", async () => {
    const elements = { caller: ["app/a_test.go#TestSave"], callee: ["app/store.go#write"] };
    const go = (line: string) => `func TestSave(t *testing.T) {\n\t${line}\n}\n`;
    expect(await read(elements, { "app/a_test.go": go("require.NoError(t, write())"), "app/store.go": "" }, { "app/a_test.go": go("write()") }, [link("caller", "callee")])).toEqual([]);
    const python = { caller: ["app/a.py#run"], callee: ["app/b.py#title"] };
    const now = 'def run():\n    return f"""\n# {title()}\n"""\n';
    expect(await read(python, { "app/a.py": now, "app/b.py": "" }, { "app/a.py": "def run():\n    return title()\n" }, [link("caller", "callee")])).toEqual([]);
  });

  it("does not take a declaration's header for a call of another symbol of the name", async () => {
    const elements = { caller: ["app/a.py#Service.save", "app/a.py#Service"], callee: ["app/b.py#Repo.save"] };
    const service = (more: string) => `class Service:\n    def save(self, x):\n        self.q.put(x)\n${more}`;
    expect(await read(elements, { "app/a.py": service(""), "app/b.py": "" }, { "app/a.py": service("\n    def other(self):\n        pass\n") }, [link("caller", "callee")])).toEqual([]);
  });

  it("takes a call after a keyword, a comma or a header without parentheses as a call", async () => {
    const lines = ["elif write():\n        pass", "with write():\n        pass", "a = (1,\n        a, write())"];
    for (const line of lines) {
      const found = await read({ caller: ["app/a.py#run"], callee: ["app/b.py#write"] }, { "app/a.py": "def run():\n    pass\n", "app/b.py": "" }, { "app/a.py": `def run():\n    ${line}\n` }, [link("caller", "callee")]);
      expect(found).toHaveLength(1);
    }
    const ruby = await read({ caller: ["app/a.rb#save"], callee: ["app/b.rb#Repo.save"] }, { "app/a.rb": "def save\nend\n", "app/b.rb": "" }, { "app/a.rb": "def save\n  repo.save(1)\nend\n" }, [link("caller", "callee")]);
    expect(ruby).toHaveLength(1);
  });

  it("does not take a constructor's declaration for a call of its class", async () => {
    const elements = { caller: ["a/Repo.java#Repo"], callee: ["m/Repo.java#Repo"] };
    const made = "class Repo {\n    int n;\n    Repo(int n) {\n        this.n = n;\n    }\n}\n";
    expect(await read(elements, { "a/Repo.java": "class Repo {\n    int n;\n}\n", "m/Repo.java": "" }, { "a/Repo.java": made }, [link("caller", "callee")])).toEqual([]);
    const nested = { caller: ["a/Outer.java#Outer"], callee: ["m/Inner.java#Inner"] };
    const outer = "class Outer {\n    static class Inner {\n        Inner() {\n        }\n    }\n}\n";
    expect(await read(nested, { "a/Outer.java": "class Outer {\n}\n", "m/Inner.java": "" }, { "a/Outer.java": outer }, [link("caller", "callee")])).toEqual([]);
    for (const keyword of ["record class", "record struct"]) {
      const cs = { caller: ["a/Repo.cs#Repo"], callee: ["m/Repo.cs#Repo"] };
      expect(await read(cs, { "a/Repo.cs": `${keyword} Repo {\n}\n`, "m/Repo.cs": "" }, { "a/Repo.cs": `${keyword} Repo {\n    Repo(int n) {\n    }\n}\n` }, [link("caller", "callee")])).toEqual([]);
    }
    const cpp = { caller: ["a/outer.hpp#Outer"], callee: ["m/inner.hpp#Inner"] };
    const exported = "class Outer {\n    class API_EXPORT Inner {\n        Inner() {\n        }\n    };\n};\n";
    expect(await read(cpp, { "a/outer.hpp": "class Outer {\n};\n", "m/inner.hpp": "" }, { "a/outer.hpp": exported }, [link("caller", "callee")])).toEqual([]);
    // An all-capitals name reads like a macro.
    const java = { caller: ["a/Outer.java#Outer"], callee: ["m/AST.java#AST"] };
    const sealed = "class Outer {\n    sealed class AST permits Leaf {\n        AST() {\n        }\n    }\n}\n";
    expect(await read(java, { "a/Outer.java": "class Outer {\n}\n", "m/AST.java": "" }, { "a/Outer.java": sealed }, [link("caller", "callee")])).toEqual([]);
    const macro = "class Outer {\n    class API_EXPORT AST final {\n        AST() {\n        }\n    };\n};\n";
    const header = { caller: ["a/outer.hpp#Outer"], callee: ["m/ast.hpp#AST"] };
    expect(await read(header, { "a/outer.hpp": "class Outer {\n};\n", "m/ast.hpp": "" }, { "a/outer.hpp": macro }, [link("caller", "callee")])).toEqual([]);
  });

  it("follows a method called on a construction of the caller's own class", async () => {
    const elements = { caller: ["src/model.ts#Model.open"], callee: ["src/deps.ts#chain"] };
    const file = (body: string) => `export class Model {\n  static open() {\n    ${body};\n  }\n  private project() {\n    chain();\n  }\n}\n`;
    expect(await read(elements, { "src/model.ts": file("new Model().project()"), "src/deps.ts": "export function chain() {}\n" }, { "src/model.ts": file("chain()") }, [link("caller", "callee")])).toEqual([]);
  });

  it("does not take the callee's own declaration for a call, nor another class's static", async () => {
    const elements = { caller: ["app/a.py#run"], callee: ["app/a.py#write"] };
    const file = (body: string) => `def run():\n    ${body}\n\ndef write():\n    pass\n`;
    expect((await read(elements, { "app/a.py": file("pass") }, { "app/a.py": file("write()") }, [link("caller", "callee")])).map((l) => l.callAtBase.callee)).toEqual(["write"]);
    const method = { caller: ["app/a.py#run"], callee: ["app/model.py#Store.write"] };
    expect(await read(method, { "app/a.py": file("pass"), "app/model.py": "" }, { "app/a.py": file("Other.write()") }, [link("caller", "callee")])).toEqual([]);
  });

  it("does not read a variable whose name starts with new as a construction", async () => {
    const run = (body: string) => `export function run(store, copy) {\n  const newStore = copy(store);\n  ${body};\n}\n`;
    const found = await read(STORE, { "src/run.ts": run("newStore.load('a')"), "src/store.ts": store }, { "src/run.ts": run("Store.load('a')") }, [link("caller", "load")]);
    expect(found.map((l) => l.stillUsed)).toEqual(["newStore.load at src/run.ts:3 may be Store.load: its receiver can't be told"]);
  });

  it("says nothing of a type, or of a name that is no declaration, as unread code", async () => {
    const elements = { shape: ["src/shape.ts#Plan"], argument: ["src/run.ts#run.plan"], callee: ["src/model.ts#loadModel"] };
    const now = { "src/shape.ts": "export interface Plan { id: string }\n", "src/run.ts": "export function run(args) { return args.plan; }\n", "src/model.ts": CALLEE };
    const before = { "src/shape.ts": "export interface Plan {}\n", "src/run.ts": "export function run() {}\n" };
    expect((await readAll(elements, now, before, [link("shape", "callee"), link("argument", "callee")])).notRead).toEqual([]);
  });

  it("reads a Go method by its receiver", async () => {
    const elements = { caller: ["app/run.go#Store.Save"], callee: ["app/model.go#write"] };
    const go = (call: string) => `func (a *Other) Save() {\n}\n\nfunc (s *Store) Save() {\n\t${call}\n}\n`;
    const found = await read(elements, { "app/run.go": go("log()"), "app/model.go": "func write() {\n}\n" }, { "app/run.go": go("write()") }, [link("caller", "callee")]);
    expect(found.map((l) => l.callAtBase.caller)).toEqual(["app/run.go#Store.Save"]);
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
