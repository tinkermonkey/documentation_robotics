/**
 * The founding rule on elements (#1492): Tier 0, the node mapping and route recognition suggest, and
 * nothing is staged, rejected or hidden until the agent decides. A bootstrap and a `since` run stage
 * nothing the agent did not decide; every card carries its suggestion with the rule and confidence;
 * `decide` with `as: "suggestion"` accepts suggestions in bulk, as the agent's own decision.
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

describe("codebase_extract: Tier 0 suggests, the agent decides (#1492)", () => {
  it("a bootstrap stages nothing the agent did not decide: every symbol is a card with its suggestion", async () => {
    const h = harness(springProject());
    const r = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, verbose: true, detail: "full" }));
    expect(r.staged.adds).toBe(0);
    expect(r.staged.relationships).toBe(0);
    expect(await stagedChangesets()).toBe(0);
    // Cards, with the suggestions Tier 0 and the node mapping made, and where each came from.
    const cards = r.undecided.items as any[];
    const suggested = cards.filter((c) => c.kind === "suggested");
    expect(suggested.length).toBeGreaterThan(0);
    for (const c of suggested) {
      expect(c.suggestion).toMatchObject({ rule: expect.any(String), confidence: expect.stringMatching(/^(high|medium|low)$/), source: expect.stringMatching(/^(tier0|node-mapping)$/) });
      expect(c.reason).toContain("A suggestion, not a decision");
      if (c.suggestion.as !== "none") expect(c.candidates).toEqual([c.suggestion.as]);
    }
    // A served route is suggested as an api.operation by the node mapping, with that rule's name and source.
    expect(r.interpret.suggestions.byRule["node-mapping:Route"]).toBe(1);
    expect(r.interpret.suggestions.bySource).toMatchObject({ "node-mapping": 1 });
    // The run says plainly what the agent has to do, with true totals.
    expect(r.interpret.rule).toContain("You interpret the code");
    expect(r.interpret.cards).toBe(cards.length);
    expect(r.interpret.suggestions.elements + r.interpret.suggestions.notElements + r.interpret.suggestions.narrowed + r.interpret.suggestions.withoutSuggestion).toBe(cards.length);
    expect(r.interpret.start.join(" ")).toContain('as: \"suggestion\"');
    // Nothing was recorded as not an element either.
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"))).toBe(false);
  }, SLOW);

  it("a card's label default is a low-confidence suggestion with its source, counted with the suggestions (#1581)", async () => {
    const h = harness(springProject());
    const r = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, verbose: true, detail: "full" }));
    const cards = r.undecided.items as any[];
    const defaulted = cards.filter((c) => c.suggestion?.source === "label-default");
    expect(defaulted.length).toBeGreaterThan(0);
    for (const c of defaulted) {
      expect(c.kind).toBe("no-rule");
      expect(c.suggestion).toMatchObject({ rule: `label-default:${c.label}`, confidence: "low", source: "label-default" });
      expect(c.reason).toContain("A suggestion, not a decision");
      expect(c.hint).toBeUndefined();
    }
    // Counted as suggestions: only a card with no suggestion at all is withoutSuggestion.
    const sg = r.interpret.suggestions;
    expect(sg.bySource["label-default"]).toBe(defaulted.length);
    expect(sg.byRule["label-default:Class"]).toBeGreaterThan(0);
    expect(sg.withoutSuggestion).toBe(cards.filter((c) => !c.suggestion && !c.tier1).length);
    expect(sg.elements + sg.notElements + sg.narrowed + sg.withoutSuggestion).toBe(cards.length);
    // Nothing is staged for it.
    expect(r.staged.adds).toBe(0);
    expect(await stagedChangesets()).toBe(0);
  }, SLOW);

  it("a sweep never takes a label default; a card, suggestedBy naming it or confidence low does, as the agent's decision (#1581)", async () => {
    const h = harness(springProject());
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath, pageSize: 200 }));
    const defaulted = (first.undecided.items as any[]).filter((c) => c.suggestion?.source === "label-default");
    expect(defaulted.length).toBeGreaterThan(0);
    const wouldStage = async (where: Record<string, unknown>) => {
      const r = ok(await handler({ rootPath, preview: true, confirm: true, decide: [{ where, as: "suggestion", reason: "read the code" }] }));
      return Object.values(r.wouldStage?.byLayer ?? {}).reduce((n: number, l: any) => n + l.adds, 0);
    };
    // Sweeps (by file, every suggestion, a type, other bands) stage no label default: the same as accepting nothing here.
    const sweptBy = await wouldStage({ files: "src/" });
    expect(await wouldStage({ suggestedBy: "." })).toBe(sweptBy);
    expect(await wouldStage({ confidence: ["high", "medium"] })).toBe(await wouldStage({ confidence: ["high", "medium"], files: "src/" }));
    // Asked for by name it takes them all.
    expect(await wouldStage({ suggestedBy: "^label-default:" })).toBe(defaulted.length);
    expect(await wouldStage({ confidence: "low" })).toBe(defaulted.length);
    // Taken: staged as the agent's decision, its origin says which suggestion it took.
    const taken = ok(await handler({ rootPath, confirm: true, decide: [{ where: { suggestedBy: "^label-default:" }, as: "suggestion", reason: "read the code: these are components" }] }));
    expect(taken.staged.adds).toBe(defaulted.length);
    const staged = await new StagingAreaManager(rootPath, await Model.load(rootPath)).load(taken.changeset.id);
    const adds = staged!.changes.filter((c) => c.type === "add" && !c.elementId.includes("::"));
    for (const a of adds) expect(a.origin).toMatchObject({ by: "agent", suggestedBy: expect.stringMatching(/^label-default:/) });
    // One card, by its id, is the agent's decision too.
    const h2 = harness(springProject());
    const one = ok(await createCodebaseExtractHandler(h2.deps)({ rootPath, changeset: "one", confirm: true, decide: [{ card: defaulted[0].cardId, as: "suggestion", reason: "read the code: it is" }] }));
    expect(one.staged.adds).toBe(1);
  }, SLOW);

  it("a layer-scoped run lists what the layers left out and why, instead of deciding keep or drop (#1581)", async () => {
    const h = harness(springProject());
    const handler = createCodebaseExtractHandler(h.deps);
    // A layer none of the defaults is in leaves their cards out, listed with why.
    const scoped = ok(await handler({ rootPath, layers: ["motivation"], pageSize: 200 }));
    expect(scoped.undecided.total).toBe(0);
    const left = scoped.outsideLayers;
    expect(left.total).toBe(scoped.unchanged.outsideLayers);
    expect(left.items.length).toBe(left.total);
    const classCard = left.items.find((i: any) => i.symbol === "Helpers");
    expect(classCard).toMatchObject({ label: "Class", layers: ["application"] });
    expect(classCard.why).toContain("label-default:Class");
    expect(classCard.why).toContain("neither kept nor dropped");
    // Every other card the layers left out is listed the same way, with the rule that put it in another layer.
    const owner = left.items.find((i: any) => i.symbol === "Owner");
    expect(owner).toMatchObject({ layers: ["data-model"] });
    expect(owner.why).toContain("tier0_persistent_entity");
    for (const i of left.items) expect(i.why.length).toBeGreaterThan(20);
    expect(left.note).toContain("None was decided");
    expect(scoped.message).toContain("unchanged.outsideLayers");
    // detail: "compact" shows its total only, as it does for suggested.links (#1779).
    const compact = ok(await handler({ rootPath, layers: ["motivation"], detail: "compact" }));
    expect(compact.outsideLayers.total).toBe(left.total);
    expect(compact.outsideLayers.items).toEqual([]);
    // The layer a default is in shows its card, with the suggestion, and does not list it as left out.
    const app = ok(await handler({ rootPath, layers: ["application"], pageSize: 200 }));
    expect((app.undecided.items as any[]).some((c) => c.symbol === "Helpers" && c.suggestion?.source === "label-default")).toBe(true);
    expect(app.outsideLayers.items.some((i: any) => i.symbol === "Helpers")).toBe(false);
    // The list is reachable whole from the run's record.
    const listed = ok(await handler({ rootPath, list: "outsideLayers" }));
    expect(JSON.stringify(listed)).toContain("Owner");
  }, SLOW);

  it("a since run stages nothing the agent did not decide either", async () => {
    const h = harness(springProject());
    const files = [...new Set(h.project.nodes.map((n) => n.file_path).filter((f): f is string => !!f))];
    h.changes.value = { base: "abc123", changed: new Set(files), deleted: new Map() };
    const r = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(r.staged.adds).toBe(0);
    expect(r.staged.relationships).toBe(0);
    expect(await stagedChangesets()).toBe(0);
    expect(r.interpret.suggestions.elements).toBeGreaterThan(0);
  }, SLOW);

  it("decide with as: suggestion accepts suggestions in bulk, by suggesting rule, and stages only those", async () => {
    const h = harness(springProject());
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const byRule: Record<string, number> = first.interpret.suggestions.byRule;
    const routes = byRule["node-mapping:Route"];
    expect(routes).toBeGreaterThan(0);
    // A preview counts what would be staged; nothing is.
    const decide = [{ where: { suggestedBy: "^node-mapping:Route$" }, as: "suggestion", reason: "the routes this code serves are its operations" }];
    const previewed = ok(await handler({ rootPath, preview: true, decide }));
    expect(previewed.wouldStage.byLayer.api).toMatchObject({ adds: routes });
    expect(await stagedChangesets()).toBe(0);
    // Applied: the agent's decision, staged with its origin, and the rest are still cards.
    const run = ok(await handler({ rootPath, decide }));
    expect(run.staged.byLayer.api).toMatchObject({ adds: routes });
    expect(Object.keys(run.staged.byLayer)).toEqual(["api"]);
    const staged = await new StagingAreaManager(rootPath, await Model.load(rootPath)).load(run.changeset.id);
    const adds = staged!.changes.filter((c) => c.type === "add" && !c.elementId.includes("::"));
    expect(adds.length).toBe(routes);
    for (const a of adds) expect(a.origin).toMatchObject({ by: "agent", rule: expect.stringMatching(/^project:/) });
    expect(run.undecided.total).toBeGreaterThan(0);
  }, SLOW);

  it("decide with a card and as: suggestion takes that card's own suggestion; a card with none leaves it a card", async () => {
    const h = harness(springProject());
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath, pageSize: 200 }));
    const none = (first.undecided.items as any[]).find((c) => c.kind === "narrowed")!;
    const withSuggestion = (first.undecided.items as any[]).find((c) => c.kind === "suggested" && c.suggestion.as !== "none")!;
    const r = ok(
      await handler({ rootPath, pageSize: 200, detail: "full", confirm: true, decide: [{ card: withSuggestion.cardId, as: "suggestion", reason: "read the code: it is" }, { card: none.cardId, as: "suggestion", reason: "nothing to take" }], verbose: true })
    );
    expect(r.staged.adds).toBe(1);
    expect(r.decide.results.find((x: any) => x.index === 1).status).toBe("no-match");
    expect((r.undecided.items as any[]).some((c) => c.cardId === none.cardId)).toBe(true);
  }, SLOW);

  it("a suggestion is never kept as a rule: keep with as: suggestion is refused", async () => {
    const h = harness(springProject());
    const r = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, confirm: true, decide: [{ where: { suggestedBy: "." }, as: "suggestion", reason: "all", keep: true }], verbose: true }));
    expect(r.staged.adds).toBe(0);
    expect(r.decide.results[0]).toMatchObject({ status: "invalid" });
    expect(existsSync(join(rootPath, "documentation-robotics", "extraction-rules.yaml"))).toBe(false);
  }, SLOW);

  it("an agent's none rule decides over a suggestion and says how many suggested elements it overrode", async () => {
    const h = harness(springProject());
    const r = ok(
      await createCodebaseExtractHandler(h.deps)({ rootPath, preview: true, confirm: true, decide: [{ name: "not-tests", where: { files: "src/test/" }, as: "none", reason: "test helpers" }] })
    );
    expect(r.ruleWarnings[0]).toContain("suggested as elements");
  }, SLOW);

  it("the agent's own kept rules stay, and every run lists what they decided so the agent re-checks them", async () => {
    const h = harness(springProject());
    const handler = createCodebaseExtractHandler(h.deps);
    const kept = ok(await handler({ rootPath, confirm: true, decide: [{ name: "not-tests", where: { files: "src/test/" }, as: "none", reason: "test helpers", keep: true }] }));
    expect(kept.decide.counts).toEqual({ kept: 1 });
    clearModelCache();
    const later = ok(await handler({ rootPath }));
    expect(later.interpret.keptRules).toEqual([expect.objectContaining({ rule: "not-tests", as: "none", notElements: 1 })]);
    expect(later.interpret.keptRulesNote).toContain("Re-check");
    // Without a kept rule, none is listed.
    const fresh = ok(await createCodebaseExtractHandler(harness(springProject()).deps)({ rootPath: await freshRoot() }));
    expect(fresh.interpret.keptRules).toBeUndefined();
  }, SLOW);

  it("a layers-scoped run lists only the cards whose suggestion or default type is in those layers", async () => {
    const h = harness(springProject());
    const all = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, pageSize: 200 }));
    const scoped = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, layers: ["api"], pageSize: 200 }));
    const suggestedLayers = (c: any) => (c.suggestion?.candidates ?? (c.suggestion ? [c.suggestion.as] : [])).map((t: string) => t.split(".")[0]);
    for (const c of scoped.undecided.items as any[]) expect(suggestedLayers(c).includes("api") || (c.hint ?? "").startsWith("api.")).toBe(true);
    expect(scoped.undecided.items.length).toBeLessThan(all.undecided.items.length);
  }, SLOW);
});
