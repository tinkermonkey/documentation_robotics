/** The parts of carrying decisions that need no repository (#2454): what counts as the same code, as gone and as renamed. */

import { describe, expect, it } from "bun:test";
import { codeHashes } from "../../../src/analyzers/cards/code-hash.js";
import { carriedLinks, carryDecisions, goneStagedItems, renamedStagedItems } from "../../../src/mcp/tools/codebase-extract-carry.js";

const st = (symbol: string, source: string, extra: Record<string, unknown> = {}) => ({ id: `t.${symbol}`, file: "a.ts", symbol, label: "Function", code: codeHashes(source, symbol), ...extra }) as any;
const now = (name: string, source: string, file = "a.ts", label = "Function") => ({ card: { file_path: file, label, name, qualified_name: `p.${name}` }, code: codeHashes(source, name) }) as any;
const read = () => "read" as const;

describe("codeHashes", () => {
  it("is the same for moved and re-indented code, and differs for an edit", () => {
    const a = codeHashes("function f() {\n  return 1;\n}", "f")!;
    expect(codeHashes("  function f() {\n\n      return 1;\n  }\n", "f")).toEqual(a);
    expect(codeHashes("function f() {\n  return 2;\n}", "f")!.codeHash).not.toBe(a.codeHash);
    expect(codeHashes("", "f")).toBeUndefined();
  });

  it("leaves out the symbol's own name as a whole word only", () => {
    const body = (n: string) => codeHashes(`function ${n}() { return reload(); }`, n)!.bodyHash;
    expect(body("load")).toBe(body("fetch"));
    expect(codeHashes("load(); reload();", "load")!.bodyHash).not.toBe(codeHashes("load(); refetch();", "load")!.bodyHash);
  });
});

describe("goneStagedItems", () => {
  const judge = (state: string, inGraph = false, inText = false) => {
    const { gone, toCheck } = goneStagedItems([st("f", "f()")], { fileState: () => state as any, inGraph: () => inGraph, inText: () => inText, isRecord: () => false });
    return gone.length ? "gone" : toCheck.length ? "check" : "kept";
  };
  it("says gone only for a missing file, or a file read that has the symbol nowhere", () => {
    expect(judge("missing")).toBe("gone");
    expect(judge("read")).toBe("gone");
    expect(judge("read", false, true)).toBe("check");
    expect(judge("read", true)).toBe("kept");
    expect(judge("unread")).toBe("kept");
    expect(judge("outside")).toBe("check");
    expect(judge("outside", false, true)).toBe("kept");
    expect(judge("empty")).toBe("gone");
    expect(judge("empty", false, true)).toBe("check");
  });

  it("never says a route or a variable is gone while its file is there", () => {
    for (const label of ["Route", "EnvVar"]) {
      for (const [state, expected] of [["empty", [0, 1]], ["read", [0, 1]], ["missing", [1, 0]]] as const) {
        const found = goneStagedItems([st("GET /owners/{id}", "x", { label })], { fileState: () => state, inGraph: () => false, inText: () => false, isRecord: () => false });
        expect([found.gone.length, found.toCheck.length]).toEqual([...expected]);
      }
    }
  });
});

describe("renamedStagedItems", () => {
  const src = (n: string) => `function ${n}() { return 1; }`;
  it("follows one new symbol of the same kind and body in the same file", () => {
    expect(renamedStagedItems([st("f", src("f"))], [now("g", src("g"))], read)).toHaveLength(1);
    expect(renamedStagedItems([st("f", src("f"))], [now("g", src("g"), "a.ts", "Method")], read)).toHaveLength(0);
    expect(renamedStagedItems([st("f", src("f"))], [now("g", src("g"), "b.ts")], read)).toHaveLength(0);
  });
  it("follows into another file only under the same name, once the old file has lost it", () => {
    expect(renamedStagedItems([st("f", src("f"))], [now("f", src("f"), "b.ts")], read)).toHaveLength(0);
    expect(renamedStagedItems([st("f", src("f"))], [now("f", src("f"), "b.ts")], () => "missing")).toHaveLength(1);
    expect(renamedStagedItems([st("f", src("f"))], [now("f", src("f"), "b.ts")], read, () => false)).toHaveLength(1);
    expect(renamedStagedItems([st("f", src("f"))], [now("f", src("f"), "b.ts")], read, () => true)).toHaveLength(0);
    expect(renamedStagedItems([st("f", src("f"))], [now("g", src("g"), "b.ts")], read, () => false)).toHaveLength(0);
  });
  it("follows nothing when two could be it, when two claim it, or with no hash", () => {
    expect(renamedStagedItems([st("f", src("f"))], [now("g", src("g")), now("h", src("h"))], read)).toHaveLength(0);
    expect(renamedStagedItems([st("f", src("f")), st("e", src("e"))], [now("g", src("g"))], read)).toHaveLength(0);
    expect(renamedStagedItems([st("f", src("f"), { code: undefined })], [now("g", src("g"))], read)).toHaveLength(0);
  });
});

describe("carryDecisions", () => {
  it("names a copy as a look-alike while the original's name is still in the file, and follows nothing", () => {
    const src = (n: string) => `function ${n}() { return 1; }`;
    const f = st("f", src("f"));
    const element = { id: "t.f", status: "added", sourceReference: { locations: [{ file: "a.ts", symbol: "f" }] } };
    const carried = carryDecisions({
      staged: [f],
      notElements: {},
      notElementKeys: new Set(),
      graph: { getElement: () => element } as any,
      liveKeys: new Set(),
      symbols: [now("g", src("g"))],
      cardsBefore: [],
      fileState: read,
      inGraph: () => false,
      inText: () => true,
      isRecord: () => false,
      looksForGone: true,
      changedSince: () => false,
    });
    expect(carried.renamed).toEqual([]);
    expect(carried.toCheck).toMatchObject([{ id: "t.f", why: expect.stringContaining("a.ts#g is new and has the same body") }]);
  });
});

describe("carriedLinks", () => {
  it("keeps the links of an element that only lost a location", () => {
    const at = (id: string, kept?: true) => ({ id, file: "a.ts", symbol: id, by: "none", links: [], ...(kept ? { kept } : {}) });
    const done = { dropped: [], renamed: [], confirmed: [], replaced: [at("x.kept", true), at("x.gone")] };
    expect(carriedLinks(["x.kept::uses::y", "x.gone::uses::y"], done)).toEqual(["x.kept::uses::y"]);
  });
});
