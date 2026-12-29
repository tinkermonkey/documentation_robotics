/** One codebase_extract decide call in a process of its own, over the fake Spring project: `bun extract-decide-process.ts <root> <decide item as JSON>`. */

import { collectExtraction } from "../../src/analyzers/cards/extract.js";
import type { CardGraph } from "../../src/analyzers/cards/types.js";
import { createCodebaseExtractHandler } from "../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../src/mcp/tools/codebase-shared.js";
import { CONFIG, fakeGraph, springProject } from "./fake-cbm-graph.js";

const [root, item] = process.argv.slice(2);
const graph = fakeGraph(springProject());
const analyzer = {
  name: "cbm",
  detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
  extract: async (_root: string, options: object) => collectExtraction(graph, CONFIG, "cbm", options as Parameters<typeof collectExtraction>[3]),
  withCodeGraph: async (_root: string, ask: (graph: CardGraph) => Promise<unknown>) => ask(graph),
};
const deps = { getAnalyzer: async () => analyzer, discover: async () => ({ found: [], selected: "cbm" }), isAlive: () => true } as unknown as CodebaseToolDeps;
const result = await createCodebaseExtractHandler(deps)({ rootPath: root, since: "base", confirm: true, decide: [JSON.parse(item)] } as never);
process.stdout.write((result.content[0] as { text: string }).text);
process.exit(result.isError ? 1 : 0);
