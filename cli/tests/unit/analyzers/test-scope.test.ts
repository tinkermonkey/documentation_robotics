/**
 * What a test case's call names mean in the case's own scope (src/analyzers/cards/test-scope.ts), and what
 * that changes in the `tests` evidence (cards/test-cases.ts): same-named helpers (#2755), factories (#2729),
 * and a test file the code graph holds no node for (#2137).
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadTypeScript } from "@/analyzers/cards/js-tests";
import { collectJsTestCases } from "@/analyzers/cards/test-cases";
import { readTestScopes } from "@/analyzers/cards/test-scope";
import type { CardGraph } from "@/analyzers/cards/types";

const P = "proj";
const FILE = "src/thing.test.ts";
const MODULE = `${P}.src.thing.test`;
const LIB = `${P}.src.thing`;

const TEXT = `
import { describe, it, beforeEach } from "bun:test";
import { apply, verify, createHandler, createMissing, save } from "./thing";
import { createHandler as realCreate } from "./thing";
import { wrap } from "../tests/helpers/wrap";

describe("first", () => {
  const check = async () => verify();
  it("uses the first check", async () => { await check(); });
});

describe("second", () => {
  const check = async () => apply();
  it("uses the second check", async () => { await check(); });
});

describe("third", () => {
  it("calls the imported verify", async () => { await verify(); });
});

describe("shadowing", () => {
  const save = () => {};
  it("calls its own save", () => { save(); });
});

describe("factory", () => {
  let handle: (x: number) => void;
  beforeEach(() => { handle = createHandler(); });
  const build = () => createHandler();
  it("calls what a hook made", () => { handle(1); });
  it("calls what a helper returned", async () => { const made = build(); await made(2); });
  it("only calls a method of it", () => { handle.name(); });
  it("calls what an unresolved factory made", () => { const lost = createMissing(); lost(); });
});

describe("through a helper", () => {
  const inner = () => apply();
  const outer = () => inner();
  it("follows the chain", () => { outer(); });
});

describe("a helper as a parameter", () => {
  const run = (check: () => void) => check();
  it("runs one passed in", () => { run(() => {}); });
});

describe("a fixture's members", () => {
  const fixture = async () => {
    const running = () => apply();
    const deps = () => ({ ensure: createHandler() });
    const f = { running, deps };
    return f;
  };
  it("follows a helper taken from it", async () => { const { running } = await fixture(); running(); });
  it("reads what a member's helper made", async () => { const f = await fixture(); const { ensure } = f.deps(); ensure(1); });
});

describe("a wrapped factory", () => {
  it("runs what a wrapper returned", () => { const h = wrap(realCreate()); h(1); });
});
`;

type Row = Array<string | number | null>;
interface FakeCall {
  from?: string;
  to: string;
  toName: string;
  toFile?: string;
  callee: string;
  line?: number;
}

/** CBM's shape: one node per name for the file's helpers, with every same-named helper's calls. */
const CALLS: FakeCall[] = [
  { to: `${MODULE}.check`, toName: "check", toFile: FILE, callee: "check", line: 7 },
  { from: `${MODULE}.check`, to: `${LIB}.verify`, toName: "verify", callee: "verify", line: 6 },
  { from: `${MODULE}.check`, to: `${LIB}.apply`, toName: "apply", callee: "apply", line: 11 },
  { to: `${LIB}.verify`, toName: "verify", callee: "verify", line: 16 },
  { to: `${LIB}.save`, toName: "save", callee: "save", line: 21 },
  { to: `${LIB}.createHandler`, toName: "createHandler", callee: "createHandler", line: 26 },
  { from: `${MODULE}.build`, to: `${LIB}.createHandler`, toName: "createHandler", callee: "createHandler", line: 27 },
  { to: `${MODULE}.build`, toName: "build", toFile: FILE, callee: "build", line: 29 },
  { to: `${MODULE}.outer`, toName: "outer", toFile: FILE, callee: "outer", line: 38 },
  { from: `${MODULE}.outer`, to: `${MODULE}.inner`, toName: "inner", toFile: FILE, callee: "inner", line: 37 },
  { from: `${MODULE}.inner`, to: `${LIB}.apply`, toName: "apply", callee: "apply", line: 36 },
  // `run` calls its parameter `check`, which the graph binds to the one node of that name.
  { to: `${MODULE}.run`, toName: "run", toFile: FILE, callee: "run", line: 43 },
  { from: `${MODULE}.run`, to: `${MODULE}.check`, toName: "check", toFile: FILE, callee: "check", line: 42 },
  { to: `${MODULE}.fixture`, toName: "fixture", toFile: FILE, callee: "fixture", line: 1 },
  { to: `${MODULE}.running`, toName: "running", toFile: FILE, callee: "running", line: 1 },
  { from: `${MODULE}.running`, to: `${LIB}.apply`, toName: "apply", callee: "apply", line: 1 },
  // The graph's row for the aliased import: the call reads `realCreate`, its target is `createHandler`.
  { to: `${LIB}.createHandler`, toName: "createHandler", callee: "realCreate", line: 1 },
];

function graph(modules: Row[] = [[FILE, MODULE, "true"]]): CardGraph {
  return {
    project: P,
    async search() {
      return [];
    },
    async rows(cypher): Promise<Row[]> {
      if (cypher.startsWith("MATCH (m:Module)")) return modules;
      if (cypher.startsWith("MATCH (a)-[r:CALLS]->(b)")) {
        return CALLS.map((c) => {
          const from = c.from ?? MODULE;
          return [from, from === MODULE ? "Module" : "Function", FILE, c.to, "Function", c.toName, c.toFile ?? "src/thing.ts", c.callee, c.line ?? null, "import_map"];
        });
      }
      if (cypher.startsWith("MATCH (a)-[r:IMPORTS]->(b)")) return [[FILE, "src/thing.ts"]];
      return [];
    },
    async snippet() {
      return null;
    },
  };
}

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "dr-test-scope-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, FILE), TEXT);
  return dir;
}

async function extract(modules?: Row[], files?: string[]) {
  const tc = await collectJsTestCases(graph(modules), (qn) => qn, { sourceRoot: root(), edgeTypes: new Set(["CALLS"]), ...(files ? { files: new Set(files) } : {}) });
  const of = (title: string) => tc.calls.filter((c) => c.title === title).map((c) => c.callee).sort();
  const card = (title: string) => tc.symbols.find((s) => s.card.name === title)!.card;
  return { tc, of, card };
}

describe("readTestScopes", () => {
  it("resolves a name to the helper visible where the case calls it", async () => {
    const scopes = readTestScopes(await loadTypeScript(), FILE, TEXT);
    const meaning = (title: string, name: string) => scopes.bodyOf(scopes.calls.find((c) => c.title === title)!)!.means(name);
    const first = meaning("uses the first check", "check");
    const second = meaning("uses the second check", "check");
    expect(first?.kind === "helper" && first.bodies.map((b) => b.calls)).toEqual([["verify"]]);
    expect(second?.kind === "helper" && second.bodies.map((b) => b.calls)).toEqual([["apply"]]);
    expect(meaning("calls the imported verify", "verify")).toEqual({ kind: "imported" });
    expect(meaning("calls what a hook made", "handle")).toEqual({ kind: "made" });
    expect(meaning("follows the chain", "check")).toBeUndefined();
    expect(scopes.definitions("check")).toBe(2);
  });

  it("reads what made a value a case calls, through a helper's return", async () => {
    const scopes = readTestScopes(await loadTypeScript(), FILE, TEXT);
    const made = (title: string) => scopes.bodyOf(scopes.calls.find((c) => c.title === title)!)!.made();
    expect(made("calls what a hook made")).toEqual([{ name: "handle", by: [{ callee: "createHandler", ofProject: true, given: [] }] }]);
    expect(made("calls what a helper returned")).toEqual([{ name: "made", by: [{ callee: "createHandler", ofProject: true, given: [] }] }]);
    expect(made("only calls a method of it")).toEqual([]);
  });
});

describe("collectJsTestCases with same-named helpers (#2755)", () => {
  it("gives each case only the calls of the helper in its own describe", async () => {
    const { of } = await extract();
    expect(of("first > uses the first check")).toEqual(["verify"]);
    expect(of("second > uses the second check")).toEqual(["apply"]);
    expect(of("third > calls the imported verify")).toEqual(["verify"]);
  });

  it("does not link a case's own function to the production function of its name", async () => {
    const { of } = await extract();
    expect(of("shadowing > calls its own save")).toEqual([]);
  });

  it("follows a chain of helpers", async () => {
    const { of } = await extract();
    expect(of("through a helper > follows the chain")).toEqual(["apply"]);
  });

  it("follows none of several when the text doesn't say which, and says so on the card", async () => {
    const { of, card } = await extract();
    expect(of("a helper as a parameter > runs one passed in")).toEqual([]);
    expect(card("a helper as a parameter > runs one passed in").notFollowed?.[0]).toEqual({ call: "check", reason: expect.stringContaining("it is a parameter here") });
  });
});

describe("collectJsTestCases with a factory (#2729)", () => {
  it("links a case that calls what the factory returned", async () => {
    const { of, card } = await extract();
    expect(of("factory > calls what a hook made")).toEqual(["createHandler"]);
    expect(of("factory > calls what a helper returned")).toEqual(["createHandler"]);
    expect(of("factory > only calls a method of it")).toEqual([]);
    expect(card("factory > calls what a hook made").notFollowed).toBeUndefined();
  });

  it("says on the card why a factory's value could not be followed", async () => {
    const { of, card } = await extract();
    expect(of("factory > calls what an unresolved factory made")).toEqual([]);
    expect(card("factory > calls what an unresolved factory made").notFollowed).toEqual([
      { call: "lost", reason: "made by `createMissing`: the code graph records no production call to it in this file, so no link is suggested for it" },
    ]);
  });
});

describe("collectJsTestCases with what a fixture or a wrapper holds (#2729, #2755)", () => {
  it("follows a helper taken from an object a helper returned", async () => {
    const { of } = await extract();
    expect(of("a fixture's members > follows a helper taken from it")).toEqual(["apply"]);
  });

  it("reads what made a value taken from a member's helper", async () => {
    const { of, card } = await extract();
    expect(of("a fixture's members > reads what a member's helper made")).toEqual(["createHandler"]);
    expect(card("a fixture's members > reads what a member's helper made").notFollowed).toBeUndefined();
  });

  it("looks past a test helper that wraps what an aliased factory made", async () => {
    const { of } = await extract();
    expect(of("a wrapped factory > runs what a wrapper returned")).toEqual(["createHandler"]);
  });
});

describe("collectJsTestCases with a test file the graph holds no node for (#2137)", () => {
  it("still gives its cases, and says their calls are not read", async () => {
    const { tc, card } = await extract([], [FILE, "src/thing.ts", "src/gone.test.ts"]);
    expect(tc.filesRead).toEqual([FILE]);
    expect(tc.fileCases[FILE]).toContain("first > uses the first check");
    expect(card("first > uses the first check").notFollowed?.[0]?.reason).toContain("no node for this file");
  });

  it("reads no file outside the scope", async () => {
    const { tc } = await extract([], ["src/thing.ts"]);
    expect(tc.symbols).toEqual([]);
  });
});

/** The collector over one small file and the rows given, for a shape on its own. */
async function collect(text: string, calls: FakeCall[], options: { files?: string[]; modules?: Row[]; root?: string } = {}) {
  const dir = options.root ?? mkdtempSync(join(tmpdir(), "dr-test-shape-"));
  if (!options.root) {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, FILE), text);
  }
  const own: CardGraph = {
    ...graph(options.modules),
    async rows(cypher): Promise<Row[]> {
      if (!cypher.startsWith("MATCH (a)-[r:CALLS]->(b)")) return graph(options.modules).rows(cypher);
      return calls.map((c) => {
        const from = c.from ?? MODULE;
        return [from, from === MODULE ? "Module" : "Function", FILE, c.to, "Function", c.toName, c.toFile ?? "src/thing.ts", c.callee, c.line ?? null, "import_map"];
      });
    },
  };
  const tc = await collectJsTestCases(own, (qn) => qn, { sourceRoot: dir, edgeTypes: new Set(["CALLS"]), ...(options.files ? { files: new Set(options.files) } : {}) });
  const of = (title: string) => tc.calls.filter((c) => c.title === title).map((c) => c.callee).sort();
  return { tc, of };
}

/** A production call the module makes, by name. */
const call = (name: string, line: number, file = `src/${name}.ts`): FakeCall => ({ to: `${P}.src.${name}`, toName: name, toFile: file, callee: name, line });

describe("collectJsTestCases with shapes a reader could get wrong", () => {
  it("ends on a fixture that returns its own calls in many branches", async () => {
    const branches = [1, 2, 3, 4, 5, 6, 7].map((i) => `case ${i}: return fixture(${i - 1});`).join(" ");
    const { of } = await collect(
      `import { apply } from "./thing";\nfunction fixture(k: number): any { switch (k) { ${branches} default: return { run: () => apply() }; } }\nit("c", () => { const { run } = fixture(7); run(); });\n`,
      [{ to: `${MODULE}.fixture`, toName: "fixture", toFile: FILE, callee: "fixture", line: 3 }]
    );
    expect(of("c")).toEqual([]);
  }, 5000);

  it("gives a let only what the suites around the case assign to it", async () => {
    const { of } = await collect(
      [
        `import { createA, createB } from "./thing";`,
        `let go: () => void;`,
        `describe("A", () => { beforeEach(() => { go = createA(); }); it("uses A", () => { go(); }); });`,
        `describe("B", () => { beforeEach(() => { go = createB(); }); it("uses B", () => { go(); }); });`,
        `it("makes its own", () => { go = createA(); go(); });`,
      ].join("\n"),
      [call("createA", 3), call("createB", 4)]
    );
    expect(of("A > uses A")).toEqual(["createA"]);
    expect(of("B > uses B")).toEqual(["createB"]);
    expect(of("makes its own")).toEqual(["createA"]);
  });

  it("does not link a mock, a parameter or a factory's value to the function of its name", async () => {
    const { of } = await collect(
      [
        `import { createA } from "./thing";`,
        `import { save, load, handle } from "./other";`,
        `it("saves for real", () => { save(); load(); handle(); });`,
        `it("saves a mock", () => { const save = vi.fn(); save(); });`,
        `it.each([1])("is given one", (load) => { load(); });`,
        `it("makes one", () => { const handle = createA(); handle(); });`,
      ].join("\n"),
      [call("save", 3), call("load", 3), call("handle", 3), call("createA", 6)]
    );
    expect(of("saves a mock")).toEqual([]);
    expect(of("is given one")).toEqual([]);
    expect(of("makes one")).toEqual(["createA"]);
    expect(of("saves for real")).toEqual(["handle", "load", "save"]);
  });

  it("follows a helper a fixture hands to the case's callback", async () => {
    const { of } = await collect(
      [
        `import { apply } from "./thing";`,
        `async function withFixture(body: any) { const put = () => apply(); await body({ put }); }`,
        `it("c", () => withFixture(async ({ put }: any) => { put(); }));`,
        `const each = (probe: () => void) => probe();`,
        `it("d", () => { each(() => {}); });`,
      ].join("\n"),
      [
        { to: `${MODULE}.put`, toName: "put", toFile: FILE, callee: "put", line: 3 },
        { from: `${MODULE}.put`, to: `${LIB}.apply`, toName: "apply", callee: "apply", line: 2 },
        { to: `${MODULE}.each`, toName: "each", toFile: FILE, callee: "each", line: 5 },
        { from: `${MODULE}.each`, to: `${MODULE}.probe`, toName: "probe", toFile: FILE, callee: "probe", line: 4 },
        { from: `${MODULE}.probe`, to: `${LIB}.apply`, toName: "apply", callee: "apply", line: 4 },
      ]
    );
    expect(of("c")).toEqual(["apply"]);
    expect(of("d")).toEqual([]);
  });

  it("links a factory's value to a function of the factory's module only when the file doesn't import the name", async () => {
    const calls = (name: string, line: number) => call(name, line, "src/thing.ts");
    const rows = [calls("createA", 2), calls("handle", 2)];
    const body = `it("c", () => { const handle = createA(); handle(); });`;
    const imported = await collect(`import { createA, handle } from "./thing";\n${body}\n`, rows);
    expect(imported.of("c")).toEqual(["createA"]);
    const returned = await collect(`import { createA } from "./thing";\n${body}\n`, rows);
    expect(returned.of("c")).toEqual(["createA", "handle"]);
  });

  it("keeps an import's call when a function of the same name is called further in", async () => {
    const { of } = await collect(
      `import { load } from "./load";\nit("c", () => { load(); const inner = () => { const load = () => 1; load(); }; inner(); });\n`,
      [call("load", 2)]
    );
    expect(of("c")).toEqual(["load"]);
  });

  it("matches the graph's spelling of an optional call in a merged helper", async () => {
    const helper = (client: string) => `const check = () => ${client}?.fetchAll();`;
    const { of } = await collect(
      [
        `import { client, other } from "./thing";`,
        `describe("a", () => { ${helper("client")} it("c", () => { check(); }); });`,
        `describe("b", () => { const check = () => other(); it("d", () => { check(); }); });`,
      ].join("\n"),
      [
        { to: `${MODULE}.check`, toName: "check", toFile: FILE, callee: "check", line: 2 },
        { from: `${MODULE}.check`, to: `${LIB}.client.fetchAll`, toName: "fetchAll", callee: "client?.fetchAll", line: 2 },
        { from: `${MODULE}.check`, to: `${LIB}.other`, toName: "other", callee: "other", line: 3 },
      ]
    );
    expect(of("a > c")).toEqual(["fetchAll"]);
    expect(of("b > d")).toEqual(["other"]);
  });

  it("follows a member of the object in the case's own describe", async () => {
    const block = (name: string, target: string) =>
      `describe("${name}", () => { const f = { run: () => ${target}() }; it("c", () => { f.run(); }); });`;
    const { of } = await collect(
      [`import { apply, verify } from "./thing";`, block("a", "apply"), block("b", "verify")].join("\n"),
      [
        { to: `${MODULE}.run`, toName: "run", toFile: FILE, callee: "f.run", line: 2 },
        { from: `${MODULE}.run`, to: `${LIB}.apply`, toName: "apply", callee: "apply", line: 2 },
        { from: `${MODULE}.run`, to: `${LIB}.verify`, toName: "verify", callee: "verify", line: 3 },
      ]
    );
    expect(of("a > c")).toEqual(["apply"]);
    expect(of("b > c")).toEqual(["verify"]);
  });

  it("takes no default from an object a later spread can override", async () => {
    const { of } = await collect(
      [
        `import { apply, verify } from "./thing";`,
        `const fixture = (over: object) => ({ step: () => apply(), ...over });`,
        `it("c", () => { fixture({ step: () => verify() }).step(); });`,
      ].join("\n"),
      [
        { to: `${MODULE}.fixture`, toName: "fixture", toFile: FILE, callee: "fixture", line: 3 },
        { to: `${MODULE}.step`, toName: "step", toFile: FILE, callee: "step", line: 3 },
        { from: `${MODULE}.step`, to: `${LIB}.apply`, toName: "apply", callee: "apply", line: 2 },
      ]
    );
    expect(of("c")).not.toContain("apply");
  });

  it("gives each name of a destructured callback parameter its own value", async () => {
    const { of } = await collect(
      [
        `import { createA, createB } from "./thing";`,
        `const withBoth = (body: any) => body({ a: createA(), b: createB() });`,
        `withBoth(({ a, b }: any) => { it("uses a", () => { a(); }); it("uses b", () => { b(); }); });`,
      ].join("\n"),
      ["createA", "createB"].map((name) => ({ ...call(name, 2), from: `${MODULE}.withBoth` }))
    );
    expect(of("uses a")).toEqual(["createA"]);
    expect(of("uses b")).toEqual(["createB"]);
  });

  it("keeps the link to a function of a module the test loads late", async () => {
    const { of } = await collect(
      [
        `const fresh = async () => { vi.resetModules(); return import("./save"); };`,
        `const kept = async () => { const mod = await import("./save"); return mod; };`,
        `it("loads", async () => { const { save } = await fresh(); save(); });`,
        `it("holds", async () => { const { save } = await kept(); save(); });`,
        `it("requires", () => { const { save } = jest.requireActual("./save"); save(); });`,
        `it("imports", async () => { const { save } = await vi.importActual<any>("./save"); save(); });`,
      ].join("\n"),
      [call("save", 3)]
    );
    for (const name of ["loads", "holds", "requires", "imports"]) expect(of(name)).toEqual(["save"]);
  });

  it("takes what a hook assigns over the value the let started with", async () => {
    const { of } = await collect(
      [
        `import { createA, createB } from "./thing";`,
        `let go = createA();`,
        `describe("set", () => { beforeEach(() => { go = createB(); }); it("c", () => { go(); }); });`,
        `describe("kept", () => { it("d", () => { go(); }); });`,
      ].join("\n"),
      [call("createA", 2), call("createB", 3)]
    );
    expect(of("set > c")).toEqual(["createB"]);
    expect(of("kept > d")).toEqual(["createA"]);
  });

  it("follows a helper above the suites into the let one suite sets, and into none of several", async () => {
    const rows = [
      { to: `${MODULE}.run`, toName: "run", toFile: FILE, callee: "run", line: 4 },
      { from: `${MODULE}.run`, to: `${LIB}.go`, toName: "go", callee: "go", line: 3 },
      call("createA", 4),
      call("createB", 5),
    ];
    const head = [`import { createA, createB } from "./thing";`, `let go: any;`, `const run = () => go();`];
    const suite = (name: string, factory: string) =>
      `describe("${name}", () => { beforeEach(() => { go = ${factory}(); }); it("c", () => { run(); }); });`;
    const one = await collect([...head, suite("a", "createA")].join("\n"), rows);
    expect(one.of("a > c")).toContain("createA");
    const two = await collect([...head, suite("a", "createA"), suite("b", "createB")].join("\n"), rows);
    expect(two.of("a > c")).not.toContain("go");
    expect(two.tc.symbols.find((s) => s.card.name === "a > c")!.card.notFollowed?.map((n) => n.call)).toEqual(["go"]);
  });

  it("keeps the value a let started with unless a setup hook always replaces it", async () => {
    const rows = [call("createA", 2), call("createB", 3)];
    const file = (assignment: string) =>
      [`import { createA, createB } from "./thing";`, `let go = createA();`, assignment, `describe("s", () => { it("c", () => { go(); }); });`].join("\n");
    for (const kept of [
      `function freeze() { go = createB(); }`,
      `afterEach(() => { go = createB(); });`,
      `beforeEach(() => { if (process.env.CI) go = createB(); });`,
    ]) {
      expect((await collect(file(kept), rows)).of("s > c")).toContain("createA");
    }
    expect((await collect(file(`beforeEach(() => { go = createB(); });`), rows)).of("s > c")).toEqual(["createB"]);
  });

  it("takes what a call on a loaded module gave for a made value, not for the module", async () => {
    const calls = [{ ...call("createHandler", 2), from: `${MODULE}.load` }, call("handle", 3)];
    const { of } = await collect(
      [
        `const load = async () => (await import("./thing")).createHandler({});`,
        `it("c", async () => { const handle = await load(); handle(1); });`,
      ].join("\n"),
      [{ to: `${MODULE}.load`, toName: "load", toFile: FILE, callee: "load", line: 2 }, ...calls]
    );
    expect(of("c")).toContain("createHandler");
  });

  it("gives a helper above the suites no other suite's value", async () => {
    const { of } = await collect(
      [
        `import { createA } from "./thing";`,
        `let go: any;`,
        `const run = () => go?.();`,
        `describe("a", () => { beforeEach(() => { go = createA(); }); it("c", () => { run(); }); });`,
        `describe("b", () => { it("without", () => { run(); }); });`,
      ].join("\n"),
      [
        { to: `${MODULE}.run`, toName: "run", toFile: FILE, callee: "run", line: 4 },
        { to: `${MODULE}.run`, toName: "run", toFile: FILE, callee: "run", line: 5 },
        { from: `${MODULE}.run`, to: `${LIB}.go`, toName: "go", callee: "go?.", line: 3 },
      ]
    );
    expect(of("b > without")).not.toContain("createA");
  });

  it("links both cases that make the same optional call", async () => {
    const { of } = await collect(
      [`import { client } from "./thing";`, `it("one", () => { client?.fetchAll(); });`, `it("two", () => { client!.fetchAll(); });`].join("\n"),
      [{ to: `${LIB}.client.fetchAll`, toName: "fetchAll", callee: "client?.fetchAll", line: 2 }]
    );
    expect(of("one")).toEqual(["fetchAll"]);
    expect(of("two")).toEqual(["fetchAll"]);
  });

  it("does not take a constructed object's method for another object's of the same name", async () => {
    const block = (name: string, body: string) => `describe("${name}", () => { const check = () => ${body}; it("c", () => { check(); }); });`;
    const { tc } = await collect(
      [`import { git, Mgr } from "./thing";`, block("a", "git.commit()"), block("b", "new Mgr(1).commit()")].join("\n"),
      [
        { to: `${MODULE}.check`, toName: "check", toFile: FILE, callee: "check", line: 2 },
        { from: `${MODULE}.check`, to: `${LIB}.git.commit`, toName: "commit", callee: "git.commit", line: 2 },
        { from: `${MODULE}.check`, to: `${LIB}.Mgr.commit`, toName: "commit", callee: "new Mgr(1).commit", line: 3 },
      ]
    );
    const targets = (title: string) => tc.calls.filter((c) => c.title === title).map((c) => c.calleeQn);
    expect(targets("a > c")).toEqual([`${LIB}.git.commit`]);
    expect(targets("b > c")).toEqual([`${LIB}.Mgr.commit`]);
  });

  it("reads no file through a link that leads out of the project", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dr-test-link-"));
    const outside = join(mkdtempSync(join(tmpdir(), "dr-test-outside-")), "x.test.ts");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(outside, `it("c", () => {});\n`);
    symlinkSync(outside, join(dir, FILE));
    const { tc } = await collect("", [], { root: dir, modules: [], files: [FILE] });
    expect(tc.filesRead).toEqual([]);
  });

  it("keeps two unindexed files apart that differ only by extension", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dr-test-ext-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    for (const ext of ["ts", "tsx"]) writeFileSync(join(dir, `src/a.test.${ext}`), `it("c", () => {});\n`);
    const { tc } = await collect("", [], { root: dir, modules: [], files: ["src/a.test.ts", "src/a.test.tsx"] });
    expect(new Set(tc.symbols.map((s) => s.qualifiedName)).size).toBe(2);
  });
});

describe("ScopedBody.instances (#2774)", () => {
  const IMPORTS = 'import { Storage, openStorage } from "../src/storage.js";\nimport { FakeStorage } from "./fakes.js";\n';
  const read = async (text: string) => {
    const scopes = readTestScopes(await loadTypeScript(), "t.test.ts", IMPORTS + text);
    return scopes.calls.filter((c) => c.kind === "case").flatMap((c) => scopes.bodyOf(c)!.instances().map((i) => `${i.callee} of ${Object.values(i.of).join(" from ")}`));
  };

  it("says what a value was constructed from or returned by, and the module that name comes from", async () => {
    expect(await read('it("a", async () => { const s = new Storage(); s.load(); (await openStorage()).save(); });')).toEqual(["s.load of Storage from ../src/storage.js", "save of openStorage from ../src/storage.js"]);
    expect(await read('describe("a", () => { let s; beforeEach(() => { s = new Storage(); }); it("x", () => { s.load(); }); });\ndescribe("b", () => { let s; beforeEach(() => { s = new FakeStorage(); }); it("y", () => { s.load(); }); });')).toEqual([
      "s.load of Storage from ../src/storage.js",
      "s.load of FakeStorage from ./fakes.js",
    ]);
  });

  const some: Record<string, [string, string[]]> = {
    "another case stubs the method": ['it("x", () => { const s = new Storage(); s.load(); });\nit("y", () => { const s = new Storage(); vi.spyOn(s, "load").mockReturnValue(1); s.load(); });', ["s.load"]],
    "the method is only spied on": ['it("x", () => { const s = new Storage(); vi.spyOn(s, "load"); s.load(); });', ["s.load"]],
    "another object or a global gets a property of the name": ['const fake = { load: 1 };\nit("x", () => { fake.load = 2; globalThis.load = 3; new Storage().load(); });', ["load"]],
    "Jasmine's spy calls through": ['it("x", () => { const s = new Storage(); spyOn(s, "load").and.callThrough(); s.load(); });', ["s.load"]],
    "an option has the method's name": ['it("x", () => { const s = new Storage(Object.assign({}, { load: true })); s.load(); });', ["s.load"]],
    "two functions each declare a var of the name": ['it("x", function () { var s = new Storage(); s.load(); });\nit("y", function () { var s = new Storage(); s.load(); });', ["s.load", "s.load"]],
    "a case makes the shared one again": ['let s;\nbeforeEach(() => { s = new Storage(); });\nafterEach(() => { s = undefined; });\nconst use = () => s.load();\nit("x", () => { use(); });\nit("reopens", () => { s = new Storage(); use(); });', ["s.load", "s.load"]],
  };
  for (const [when, [text, calls]] of Object.entries(some)) it(`still says it when ${when}`, async () => expect((await read(text)).map((c) => c.split(" of ")[0])).toEqual(calls));

  const none: Record<string, string> = {
    "a suite's hook replaces what a helper above the suites uses": 'let s = new Storage();\nfunction use() { s.load(); }\ndescribe("fake", () => { beforeEach(() => { s = new FakeStorage(); }); it("x", () => { use(); }); });',
    "a property is assigned another": 'const ctx = { s: new Storage() };\nbeforeEach(() => { ctx.s = new FakeStorage(); });\nit("x", () => { ctx.s.load(); });',
    "the method is replaced": 'it("x", () => { const s = new Storage(); s.load = () => 1; s.load(); });',
    "the method is mocked": 'it("x", () => { const s = new Storage(); vi.spyOn(s, "load").mockReturnValue(1); s.load(); });',
    "a spy held in a variable is given a value": 'it("x", () => { const s = new Storage(); const spy = vi.spyOn(s, "load"); spy.mockReturnValue(1); s.load(); });',
    "Jasmine's spy returns a value": 'it("x", () => { const s = new Storage(); spyOn(s, "load").and.returnValue(1); s.load(); });',
    "a name holds a property that is replaced": 'const ctx = { s: new Storage() };\nbeforeEach(() => { ctx.s = new FakeStorage(); });\nit("x", () => { const { s } = ctx; s.load(); });\nit("y", () => { const s = ctx.s; s.load(); });',
    "sinon stubs the method": 'it("x", () => { const s = new Storage(); sinon.stub(s, "load").returns(1); s.load(); });',
    "Object.assign replaces the method": 'it("x", () => { const s = new Storage(); Object.assign(s, { load: () => 1 }); s.load(); });',
    "a case stubs it before a helper calls it": 'const s = new Storage();\nfunction use() { s.load(); }\nit("x", () => { s.load = () => 1; use(); });',
    "a pattern assigns it": 'let s = new Storage();\nit("x", () => { ({ s } = fakes()); s.load(); });',
    "&&= assigns it": 'let s = new Storage();\nit("x", () => { s &&= new FakeStorage(); s.load(); });',
    "a second var gives it a value": 'it("x", () => { var s = new Storage(); if (1) { var s = new FakeStorage(); } s.load(); });',
    "the function that makes it is replaced": 'let make = () => new Storage();\nmake = flag ? a : b;\nit("x", () => { make().load(); });',
    "a wrapper also passes what the text doesn't show": 'function withS(body) { body({ s: openStorage() }); body(fakes()); }\nit("x", () => { withS(({ s }) => { s.load(); }); });',
  };
  for (const [when, text] of Object.entries(none)) it(`says nothing when ${when}`, async () => expect(await read(text)).toEqual([]));
});
