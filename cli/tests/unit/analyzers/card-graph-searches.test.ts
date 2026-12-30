/**
 * The card graph asks the analyzer nothing it has already answered (#2893): a search of one file is served from the
 * whole-label search made before it, matching the file as search_graph's `file_pattern` does, and CALLS is read once
 * with every column a reader takes.
 */

import { describe, expect, it } from "bun:test";
import { cbmCardGraph, filePatternMatcher, sharedEdgeRead } from "../../../src/analyzers/cards/graph.js";

describe("filePatternMatcher", () => {
  // Each pair was checked against codebase-memory 0.13.0's own answer for a file_pattern.
  it.each([
    ["cli/src/core/model.ts", "cli/src/core/model.ts", true],
    ["core/model", "cli/src/core/model.ts", true],
    ["CLI/SRC/core/Model.ts", "cli/src/core/model.ts", true],
    ["route_handlers", "My_App/Route_Handlers.py", true],
    ["route_handlers", "My_App/route-handlers.go", true],
    ["route_handlers", "My_App/routeXhandlers.py", true],
    ["route_handlers", "My_App/route😀handlers.py", true],
    ["route_handlers", "My_App/routehandlers.py", false],
    ["x.y", "a/xzy.py", false],
    ["e_x", "données/é_x.py", false],
    ["_x.py", "données/é_x.py", true],
  ])("%s takes %s: %s", (pattern, file, taken) => {
    expect(filePatternMatcher(pattern)!(file)).toBe(taken);
  });

  it("leaves every other pattern to the analyzer", () => {
    for (const pattern of ["", "src/*.ts", "a%b", "a b/c.py", "données/é.py", "src/[id].ts", "a?b", "a{b,c}", "a\\b"]) {
      expect(filePatternMatcher(pattern)).toBeNull();
    }
  });
});

describe("cbmCardGraph's searches of a label already read whole", () => {
  const node = (file: string, name: string, properties: Record<string, unknown>) => ({
    name,
    qualified_name: `p.${name}`,
    label: "Function",
    file_path: file,
    properties: { name, ...properties },
  });

  function recording() {
    const asked: Array<Record<string, unknown>> = [];
    const all = [
      node("src/a_b.ts", "one", { signature: "()", start_line: 1, end_line: 2, fan_in: 3 }),
      node("src/c.ts", "two", { signature: "()", start_line: 4, end_line: 5, fan_in: 0 }),
      node("src/aXb.ts", "three", { start_line: 6, end_line: 7, fan_in: 1 }),
    ];
    const tools = {
      searchGraph: async (args: Record<string, unknown>) => {
        asked.push(args);
        return structuredClone(all);
      },
    } as any;
    return { graph: cbmCardGraph(tools, "p"), asked };
  }

  it("answers one file's search from it, in its order and without the columns not asked for", async () => {
    const { graph, asked } = recording();
    const whole = await graph.search("Function", undefined, ["signature", "start_line"]);
    // What a reader does to its nodes never reaches a later answer.
    whole[0].name = "changed";
    const found = await graph.search("Function", "src/a_b.ts", ["start_line"]);
    expect(asked).toHaveLength(1);
    expect(found.map((n) => n.name)).toEqual(["one", "three"]);
    expect(found[0]).toEqual({ label: "Function", name: "one", qualified_name: "p.one", file_path: "src/a_b.ts", start_line: 1, end_line: 2, fan_in: 3 });
  });

  it("asks the analyzer for a column the whole read did not have, another label, or a pattern it can't match", async () => {
    const { graph, asked } = recording();
    await graph.search("Function", undefined, ["start_line"]);
    await graph.search("Function", "src/c.ts", ["docstring"]);
    await graph.search("Method", "src/c.ts", ["start_line"]);
    await graph.search("Function", "src/*.ts", ["start_line"]);
    expect(asked).toHaveLength(4);
  });

  it("does not take a whole read that was cut short as the label", async () => {
    let asked = 0;
    const tools = {
      searchGraph: async (_args: Record<string, unknown>, onCut: () => void) => {
        if (++asked === 1) onCut();
        return [node("src/c.ts", "two", {})];
      },
    } as any;
    const graph = cbmCardGraph(tools, "p");
    await graph.search("Function", undefined, []);
    await graph.search("Function", "src/b.ts", []);
    expect(asked).toBe(2);
  });

  it("asks per file until the label has been read whole", async () => {
    const { graph, asked } = recording();
    await graph.search("Function", "src/c.ts", ["start_line"]);
    await graph.search("Function", "src/c.ts", ["start_line"]);
    expect(asked).toHaveLength(2);
  });
});

describe("the CALLS read", () => {
  it("answers the gated call reader too, so CALLS is read once", () => {
    const gated = sharedEdgeRead(
      "MATCH (a)-[r:CALLS]->(b) RETURN a.qualified_name, a.file_path, a.name, b.qualified_name, b.file_path, b.name, r.strategy, r.confidence, r.candidates, r.callee, b.importance, r.line"
    );
    expect(gated?.picks).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});
