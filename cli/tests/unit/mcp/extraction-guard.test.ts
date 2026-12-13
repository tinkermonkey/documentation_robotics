/**
 * The guard on the founding rule (#1492): an extraction with no agent decision stages, rejects and
 * hides nothing, whatever shape the run takes, and the staging write refuses an origin that is not
 * the agent's. Where the rule and the code disagree, a test here fails.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { assertAgentDecided, type ChangeOrigin } from "../../../src/core/changeset.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";

import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CodeChangesResult } from "../../../src/analyzers/code-changes.js";
import { CONFIG, fakeGraph, springProject, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-11-20T12:00:00.000Z", node_count: 120, edge_count: 340 };
const SLOW = 120_000;

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}
function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}
function fail(result: any): any {
  expect(result.isError).toBe(true);
  return parse(result);
}

const qn = (file: string, ...names: string[]) => `${P}.${file.replace(/\.\w+$/, "").replace(/\//g, ".")}.${names.join(".")}`;

function fn(file: string, name: string, line: number, source?: string): FakeNode {
  return { label: "Function", name, qualified_name: qn(file, name), file_path: file, start_line: line, end_line: line + 4, source: source ?? `export function ${name}() {}` };
}
function local(file: string, name: string, line: number): FakeNode {
  return fn(file, name, line, `function ${name}() {}`);
}
function iface(file: string, name: string, line: number): FakeNode {
  return { label: "Interface", name, qualified_name: qn(file, name), file_path: file, start_line: line, end_line: line + 3, source: `export interface ${name} {\n  id: string;\n}` };
}


interface Harness {
  deps: CodebaseToolDeps;
  project: FakeProject;
  changes: { value: CodeChangesResult | null };
}

function harness(p: FakeProject = project()): Harness {
  const h: Harness = { project: p, changes: { value: null }, deps: undefined as unknown as CodebaseToolDeps };
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) => collectExtraction(fakeGraph(h.project), CONFIG, "cbm", options),
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  h.deps = {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => HEAD,
    codeChanges: async () => {
      if (!h.changes.value) throw new Error("no changes configured");
      return h.changes.value;
    },
  };
  return h;
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-mcp-triage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Triage Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function freshRoot(): Promise<string> {
  const dir = join(tmpdir(), `dr-mcp-suggest-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  const root = await realpath(dir);
  await Model.init(root, { name: "Fresh", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  await writeIndexMeta(META, root, "cbm");
  return root;
}

async function stagedChangesets(): Promise<number> {
  clearModelCache();
  return (await new StagingAreaManager(rootPath, await Model.load(rootPath)).list()).length;
}


async function recordedNothing(root: string): Promise<void> {
  // No decision recorded: not an element, not a relationship, no rule kept.
  expect(existsSync(join(root, ".dr", "analyzers", "extract", "decisions.json"))).toBe(false);
  expect(existsSync(join(root, "documentation-robotics", "extraction-rules.yaml"))).toBe(false);
}

describe("extraction guard: no agent decision, nothing staged, rejected or hidden", () => {
  it("every shape of run with no decision stages and records nothing, and counts every card as undecided", async () => {
    const h = harness(springProject());
    const handler = createCodebaseExtractHandler(h.deps);
    const files = [...new Set(h.project.nodes.map((n) => n.file_path).filter((f): f is string => !!f))];
    h.changes.value = { base: "abc123", changed: new Set(files), deleted: new Map() };
    const runs: Array<Record<string, unknown>> = [{}, { verbose: true }, { preview: true }, { since: "main" }, { layers: ["api"] }, { pageSize: 200 }, { acceptLinks: [], acceptDeletes: [] }];
    for (const args of runs) {
      clearModelCache();
      const r = ok(await handler({ rootPath, ...args }));
      expect(r.staged?.adds ?? 0).toBe(0);
      expect(r.staged?.relationships ?? 0).toBe(0);
      expect(await stagedChangesets()).toBe(0);
      await recordedNothing(rootPath);
      // Every card is the agent's to decide: none is hidden by a rule or a model.
      const total = r.interpret?.cards;
      if (total !== undefined && !args.layers) expect(r.undecided.total).toBe(total);
    }
  }, SLOW);

  it("no card is hidden: a card a rule suggested is not an element still comes back to be decided", async () => {
    const h = harness(springProject());
    const r = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, pageSize: 500 }));
    const rejected = (r.undecided.items as any[]).filter((c) => c.suggestion?.as === "none");
    for (const c of rejected) expect(c.reason).toContain("A suggestion, not a decision");
    expect(r.interpret.suggestions.notElements).toBe(rejected.length);
  }, SLOW);

  it("nothing is staged through a tier1 hint, a suggested link or a candidate delete without accept*", async () => {
    const h = harness(springProject());
    const r = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, verbose: true }));
    expect(r.staged.relationships).toBe(0);
    expect(r.staged.deletes ?? 0).toBe(0);
    expect(await stagedChangesets()).toBe(0);
  }, SLOW);

  it("every project rule is listed on every run, one that decided nothing too, for the agent to re-check", async () => {
    const h = harness(springProject());
    const handler = createCodebaseExtractHandler(h.deps);
    const kept = ok(await handler({ rootPath, confirm: true, decide: [{ name: "stale", where: { files: "src/test/" }, as: "none", reason: "test helpers", keep: true }] }));
    expect(kept.decide.counts).toEqual({ kept: 1 });
    // The code moves on: the folder the rule decided is gone from the index.
    h.project.nodes = h.project.nodes.filter((n) => !n.file_path?.startsWith("src/test/"));
    for (const args of [{}, { preview: true }, { layers: ["api"] }]) {
      clearModelCache();
      const later = ok(await handler({ rootPath, ...args }));
      // A preview carries the rules block instead of interpret: it lists every rule in the file too.
      if (args.preview) {
        expect(later.rules.inFile).toBe(1);
        expect((later.rules.decided.items ?? later.rules.decided).map((r: any) => r.rule)).toEqual(["stale"]);
        continue;
      }
      expect(later.interpret.keptRules).toEqual([expect.objectContaining({ rule: "stale", decidedNothing: true })]);
      expect(later.interpret.keptRulesNote).toContain("no longer match");
    }
  }, SLOW);
});

describe("extraction guard: the staging write", () => {
  const change = (origin: ChangeOrigin | undefined, type = "add") => ({ type, elementId: "api.operation.x", origin });

  it("accepts the agent's decision, and a Tier-1 answer the agent confirmed", () => {
    expect(() => assertAgentDecided([change({ by: "agent" }), change({ by: "agent", suggestedBy: "edge:CALLS" }, "relationship-add"), change({ by: "tier1", rule: "tier1:dr-qset-2", confirmed: "agent" })])).not.toThrow();
  });

  it("refuses a rule, a mapping, an unconfirmed Tier-1 answer or no origin, naming the change", () => {
    for (const origin of [{ by: "tier0" as const, rule: "node-mapping:Route" }, { by: "tier1" as const }, { by: "tier1" as const, confirmed: "auto" as const }, { by: "upgrade" as const }, undefined]) {
      expect(() => assertAgentDecided([change(origin)])).toThrow(/Refusing to stage add api\.operation\.x/);
    }
    expect(() => assertAgentDecided([change(undefined, "delete")])).toThrow(/no origin/);
  });

  it("leaves updates alone: they edit an element and carry no origin", () => {
    expect(() => assertAgentDecided([change(undefined, "update")])).not.toThrow();
  });

  it("no source code builds a tier0 origin", async () => {
    const { readdir } = await import("node:fs/promises");
    const found: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== "bundled") await walk(p);
        } else if (e.name.endsWith(".ts") && /by:\s*["']tier0["']\s*[,}]/.test(await readFile(p, "utf8"))) found.push(p);
      }
    };
    await walk(join(import.meta.dir, "..", "..", "..", "src"));
    expect(found).toEqual([]);
  });
});
