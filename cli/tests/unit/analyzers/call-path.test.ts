import { describe, expect, it } from "bun:test";
import { findCallPath, findSymbol, symbolLinesIn } from "../../../src/analyzers/call-path.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";

interface N {
  qn: string;
  file: string;
  name: string;
  start?: number;
  end?: number;
}

/** A graph of nodes and CALLS edges that answers the queries call-path.ts asks. */
function graph(nodes: N[], calls: Array<[string, string]>): CardGraph {
  const row = (n: N) => [n.qn, n.file, n.name, n.start ?? null, n.end ?? null];
  const byQn = new Map(nodes.map((n) => [n.qn, n]));
  return {
    project: "p",
    async search() {
      return [];
    },
    async snippet() {
      return null;
    },
    async rows(cypher) {
      const q = (re: RegExp) => re.exec(cypher)?.slice(1);
      const named = q(/WHERE n\.file_path = '([^']*)' AND n\.name = '([^']*)'/);
      if (named) return nodes.filter((n) => n.file === named[0] && n.name === named[1]).map(row);
      const byName = q(/WHERE n\.name = '([^']*)' RETURN/);
      if (byName) return nodes.filter((n) => n.name === byName[0]).map(row);
      const calls_ = q(/\(a\)-\[:CALLS\]->\(n\) WHERE a\.qualified_name = '([^']*)'/);
      if (calls_) return calls.filter(([from]) => from === calls_[0]).map(([, to]) => row(byQn.get(to)!));
      const inFile = q(/WHERE n\.file_path = '([^']*)' RETURN/);
      if (inFile) return nodes.filter((n) => n.file === inFile[0]).map(row);
      const inFiles = q(/WHERE n\.file_path IN \[(.*)\] RETURN/);
      if (inFiles) return nodes.filter((n) => inFiles[0].includes(`'${n.file}'`)).map(row);
      return [];
    },
  };
}

describe("findSymbol line (#2138)", () => {
  it("reads a line the graph returns as a numeric string", async () => {
    // CBM returns n.start_line as "458", not 458.
    const g = graph([{ qn: "p.f", file: "src/a.ts", name: "f", start: "458" as unknown as number, end: "470" as unknown as number }], []);
    const hit = await findSymbol(g, { file: "src/a.ts", symbol: "f" });
    expect(hit.exact).toEqual({ file: "src/a.ts", symbol: "f", line: 458 });
  });
});

describe("findCallPath (#1464)", () => {
  const nodes: N[] = [
    { qn: "p.h", file: "src/handler.ts", name: "handler", start: 1, end: 20 },
    { qn: "p.h.run", file: "src/handler.ts", name: "runTool", start: 5, end: 15 },
    { qn: "p.helper", file: "src/helper.ts", name: "helper", start: 1, end: 9 },
    { qn: "p.leaf", file: "src/leaf.ts", name: "leaf", start: 1, end: 3 },
    { qn: "p.other", file: "src/other.ts", name: "other", start: 1, end: 3 },
  ];

  it("reads what a symbol calls once per graph, however many searches start there (#2446)", async () => {
    const g = graph(nodes, [["p.h", "p.helper"], ["p.helper", "p.leaf"]]);
    const asked: string[] = [];
    const counted: CardGraph = { ...g, rows: (cypher) => (asked.push(cypher), g.rows(cypher)) };
    const from = { file: "src/handler.ts", symbol: "handler" };
    expect(await findCallPath(counted, from, { file: "src/leaf.ts", symbol: "leaf" })).not.toBeNull();
    expect(await findCallPath(counted, from, { file: "src/other.ts", symbol: "other" })).toBeNull();
    expect(asked.length).toBe(new Set(asked).size);
  });

  it("finds a path through a private helper no element names", async () => {
    const g = graph(nodes, [["p.h", "p.helper"], ["p.helper", "p.leaf"]]);
    expect(await findCallPath(g, { file: "src/handler.ts", symbol: "handler" }, { file: "src/leaf.ts", symbol: "leaf" })).toEqual([
      "src/handler.ts#handler",
      "src/helper.ts#helper",
      "src/leaf.ts#leaf",
    ]);
  });

  it("follows what is declared inside a symbol (a closure whose calls the graph gives to the inner function)", async () => {
    const g = graph(nodes, [["p.h.run", "p.leaf"]]);
    expect(await findCallPath(g, { file: "src/handler.ts", symbol: "handler" }, { file: "src/leaf.ts", symbol: "leaf" })).toEqual([
      "src/handler.ts#handler",
      "src/handler.ts#runTool",
      "src/leaf.ts#leaf",
    ]);
  });

  it("returns null with no path, an unknown symbol, or a path past the hop limit", async () => {
    const g = graph(nodes, [["p.h", "p.helper"], ["p.helper", "p.leaf"]]);
    expect(await findCallPath(g, { file: "src/handler.ts", symbol: "handler" }, { file: "src/other.ts", symbol: "other" })).toBeNull();
    expect(await findCallPath(g, { file: "src/nope.ts", symbol: "x" }, { file: "src/leaf.ts", symbol: "leaf" })).toBeNull();
    expect(await findCallPath(g, { file: "src/handler.ts", symbol: "handler" }, { file: "src/leaf.ts", symbol: "leaf" }, { maxHops: 1 })).toBeNull();
  });

  it("says it gave up, when asked, where the node limit stopped the search (#2803)", async () => {
    const g = graph(nodes, [["p.h", "p.helper"], ["p.helper", "p.leaf"]]);
    const [from, to] = [{ file: "src/handler.ts", symbol: "handler" }, { file: "src/leaf.ts", symbol: "leaf" }];
    expect(await findCallPath(g, from, to, { maxNodes: 1, sayGaveUp: true })).toEqual([]);
    expect(await findCallPath(g, from, to, { maxNodes: 1 })).toBeNull();
    expect(await findCallPath(g, from, { file: "src/other.ts", symbol: "other" }, { sayGaveUp: true })).toBeNull();
  });

  it("names a method by its last part", async () => {
    const g = graph([{ qn: "p.m", file: "src/a.ts", name: "plan" }, { qn: "p.t", file: "src/b.ts", name: "t" }], [["p.m", "p.t"]]);
    expect(await findCallPath(g, { file: "src/a.ts", symbol: "Manager.plan" }, { file: "src/b.ts", symbol: "t" })).toEqual(["src/a.ts#plan", "src/b.ts#t"]);
  });
});

describe("findSymbol (#1465)", () => {
  const g = graph(
    [
      { qn: "p.a", file: "src/a.ts", name: "readInstalledCli", start: 12, end: 30 },
      { qn: "p.m", file: "src/utils/running-code.ts", name: "moved", start: 3, end: 9 },
    ],
    []
  );

  it("finds a symbol in its own file, with its line", async () => {
    expect(await findSymbol(g, { file: "src/a.ts", symbol: "readInstalledCli" })).toEqual({
      exact: { file: "src/a.ts", symbol: "readInstalledCli", line: 12 },
      elsewhere: [],
    });
  });

  it("lists the same name in other files when it is not in its own (it may have moved)", async () => {
    expect(await findSymbol(g, { file: "src/old.ts", symbol: "moved" })).toEqual({ exact: null, elsewhere: ["src/utils/running-code.ts#moved"] });
  });

  it("has nothing for a symbol that is nowhere", async () => {
    expect(await findSymbol(g, { file: "src/old.ts", symbol: "gone" })).toEqual({ exact: null, elsewhere: [] });
  });
});

describe("findSymbol in a file the graph holds no code for (#1965)", () => {
  const configGraph = (labels: string[][]): CardGraph => ({
    project: "p",
    async search() {
      return [];
    },
    async snippet() {
      return null;
    },
    async rows(cypher) {
      return cypher.includes("RETURN labels(n)") ? labels.map((l) => [JSON.stringify(l)]) : [];
    },
  });

  it("says so when the file holds only the file, its module and top-level keys", async () => {
    const g = configGraph([["File"], ["Module"], ["Variable"], ["Variable"]]);
    expect(await findSymbol(g, { file: ".github/workflows/x.yml", symbol: "deploy" })).toEqual({ exact: null, elsewhere: [], fileHoldsNoCode: true });
  });

  it("does not say it when the file holds a function or class", async () => {
    const g = configGraph([["File"], ["Module"], ["Function"]]);
    expect(await findSymbol(g, { file: "src/a.ts", symbol: "gone" })).toEqual({ exact: null, elsewhere: [] });
  });
});

describe("a symbol with a quote in its name (#1597)", () => {
  it("escapes the quote with a backslash, the only form CBM's Cypher parser takes", async () => {
    const seen: string[] = [];
    const g: CardGraph = {
      project: "p",
      async search() {
        return [];
      },
      async snippet() {
        return null;
      },
      async rows(cypher) {
        seen.push(cypher);
        return [];
      },
    };
    await findSymbol(g, { file: "tests/a.test.ts", symbol: "reports what the model's two newest snapshots say" });
    expect(seen[0]).toContain("n.name = 'reports what the model\\'s two newest snapshots say'");
    expect(seen[0]).not.toContain("''");
  });
});

describe("a test title as a symbol (#1684)", () => {
  it("is not split on a dot into a name", async () => {
    const seen: string[] = [];
    const g: CardGraph = {
      project: "p",
      async search() {
        return [];
      },
      async snippet() {
        return null;
      },
      async rows(cypher) {
        seen.push(cypher);
        return [];
      },
    };
    await findSymbol(g, { file: "tests/a.test.ts", symbol: "plugin > ships hooks.json" });
    expect(seen[0]).toContain("n.name = 'plugin > ships hooks.json'");
    expect(seen.join("\n")).not.toContain("n.name = 'json'");
  });
});

describe("findCallPath to any symbol of a file (#2479)", () => {
  const nodes: N[] = [
    { qn: "p.norm", file: "src/strict-schema.ts", name: "normalizeToolArguments", start: 1, end: 20 },
    { qn: "p.shared", file: "src/argument-vocabulary.ts", name: "sharedArgument", start: 1, end: 5 },
    { qn: "p.concept", file: "src/argument-vocabulary.ts", name: "conceptTarget", start: 7, end: 12 },
  ];
  const from = { file: "src/strict-schema.ts", symbol: "normalizeToolArguments" };
  const to = { file: "src/argument-vocabulary.ts", symbol: "sharedArgument" };

  it("reaches the file through another of its symbols, which the symbol-only search can't", async () => {
    const g = graph(nodes, [["p.norm", "p.concept"]]);
    expect(await findCallPath(g, from, to)).toBeNull();
    expect(await findCallPath(g, from, to, { toAnyInFile: true })).toEqual(["src/strict-schema.ts#normalizeToolArguments", "src/argument-vocabulary.ts#conceptTarget"]);
  });

  it("finds nothing when no call reaches the file, and nothing from the file's own symbols", async () => {
    const g = graph(nodes, [["p.shared", "p.concept"]]);
    expect(await findCallPath(g, from, to, { toAnyInFile: true })).toBeNull();
    expect(await findCallPath(g, { file: to.file, symbol: "sharedArgument" }, to, { toAnyInFile: true })).toBeNull();
  });
});

describe("symbolLinesIn (#2605)", () => {
  it("reads each file's symbols with their lines once, numeric strings included, and maps a file the graph lacks to an empty list", async () => {
    const g = graph(
      [
        { qn: "p.a.f", file: "src/a.ts", name: "f", start: "3" as unknown as number, end: "9" as unknown as number },
        { qn: "p.a.g", file: "src/a.ts", name: "g" },
      ],
      []
    );
    let queries = 0;
    const rows = g.rows.bind(g);
    g.rows = (cypher: string) => (queries++, rows(cypher));
    const lines = await symbolLinesIn(g, ["src/a.ts", "src/b.ts", "src/a.ts"]);
    // Every file in one read, and none again.
    await symbolLinesIn(g, ["src/b.ts", "src/a.ts"]);
    expect(queries).toBe(1);
    expect([...lines.keys()]).toEqual(["src/a.ts", "src/b.ts"]);
    expect(lines.get("src/a.ts")).toEqual([
      { qualifiedName: "p.a.f", name: "f", start: 3, end: 9 },
      { qualifiedName: "p.a.g", name: "g", start: null, end: null },
    ]);
    expect(lines.get("src/b.ts")).toEqual([]);
  });
});
