/**
 * Unit tests for codebase_extract's triage: groups before cards, decide by rule, the project's
 * rules file, the since pile, views and lists, shared helpers, plan coverage, the batch file and
 * intent. The analyzer's graph is faked (a small TypeScript project); everything else is the real code.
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
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelShowHandler } from "../../../src/mcp/tools/model-show.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetActivateHandler, changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { codebaseExtractTool, createCodebaseExtractHandler as createRealCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { z } from "zod";
import { acceptingAgent } from "../../helpers/accept-suggestions.js";

/** The handler with an agent that accepts every suggestion: Tier 0 only suggests (#1492). Use createRealCodebaseExtractHandler for the handler as it is. */
const createCodebaseExtractHandler: typeof createRealCodebaseExtractHandler = (deps) => acceptingAgent(createRealCodebaseExtractHandler(deps));

import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CodeChangesResult } from "../../../src/analyzers/code-changes.js";
import { RULE_LABELS, compileRule, projectRulesPath } from "../../../src/analyzers/project-rules.js";
import { CARD_LABELS } from "../../../src/analyzers/cards/build.js";
import { acceptedLinks } from "../../../src/analyzers/suggestions.js";
import { CONFIG, P, fakeGraph, springProject, type FakeNode, type FakeProject } from "../../helpers/fake-cbm-graph.js";
import { itemsWithinBudget, sharedCandidateLists } from "../../../src/mcp/tools/codebase-extract.js";
import { cardsNamed } from "../../../src/mcp/tools/codebase-extract-decide.js";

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

/**
 * A small TypeScript project: two product files with exported and local functions and interfaces,
 * and a prototype folder with 30 functions that is not product code.
 */
function project(): FakeProject {
  const nodes: FakeNode[] = [
    fn("src/app/plan.ts", "buildPlan", 1),
    fn("src/app/plan.ts", "applyPlan", 10),
    local("src/app/plan.ts", "tally", 20),
    local("src/app/plan.ts", "pluralize", 30),
    iface("src/app/plan.ts", "PlanOptions", 40),
    fn("src/app/report.ts", "renderReport", 1),
    local("src/app/report.ts", "pad", 10),
    iface("src/app/report.ts", "ReportRow", 20),
  ];
  for (let i = 0; i < 30; i++) nodes.push(local(`design/proto/canvas${i % 3}.js`, `draw${i}`, 1 + i * 10));
  return { nodes, edges: [] };
}

interface Harness {
  deps: CodebaseToolDeps;
  project: FakeProject;
  changes: { value: CodeChangesResult | null };
  /** The folder the run reads test files from (JavaScript and TypeScript test cases are read from their text). */
  sourceRoot?: string;
}

function harness(p: FakeProject = project()): Harness {
  const h: Harness = { project: p, changes: { value: null }, deps: undefined as unknown as CodebaseToolDeps };
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) =>
      collectExtraction(fakeGraph(h.project), CONFIG, "cbm", { ...options, ...(h.sourceRoot ? { sourceRoot: h.sourceRoot } : {}) }),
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

async function changesetOf(id: string) {
  clearModelCache();
  const model = await Model.load(rootPath);
  return (await new StagingAreaManager(rootPath, model).load(id))!;
}

/** Add an element to the base model, so the model names a product file. */
async function addToBase(element: Record<string, unknown>): Promise<void> {
  ok(await modelAddHandler({ rootPath, ...(element as any) }));
  clearModelCache();
}

const decisionsFile = () => join(rootPath, ".dr", "analyzers", "extract", "decisions.json");

const NOT_PRODUCT = { where: { files: "design/**" }, as: "none", reason: "design prototypes are not product code" };
const EXPORTED_FUNCTIONS = { where: { files: "src/**", label: "Function", visibility: "exported" }, as: "application.applicationfunction", reason: "a module's public behaviour" };
const LOCAL_FUNCTIONS = { where: { label: "Function", visibility: "local" }, as: "none", reason: "module-private helpers are part of their module" };
const EXPORTED_TYPES = { where: { label: "Interface", visibility: "exported" }, as: "data-model.objectschema", reason: "an interface is a schema" };

describe("codebase_extract triage: groups before cards (#1154, #1177)", () => {
  it("answers a large run with groups and counts, and reads the cards by view and page", async () => {
    await addToBase({ layer: "application", type: "applicationcomponent", name: "Planner", attributes: { type: "internal" }, sourceFile: "src/app/plan.ts" });
    const handler = createCodebaseExtractHandler(harness().deps);
    const run = ok(await handler({ rootPath }));

    // 38 cards is more than a page: grouped, not listed.
    expect(run.undecided.total).toBe(38);
    expect(run.undecided.items).toBeUndefined();
    expect(run.undecided.cards).toContain("38 cards are more than a page");
    const groups = run.undecided.groups;
    expect(groups).toMatchObject({ total: 2, returned: 2, depth: 2 });
    expect(groups.items).toEqual([
      { path: "design/proto/", cards: 30, files: 3, labels: { Function: 30 }, visibility: { local: 30 }, elements: 0, noElement: true },
      { path: "src/app/", cards: 8, files: 2, labels: { Function: 6, Interface: 2 }, visibility: { exported: 5, local: 3 }, elements: 1 },
    ]);
    // Counts are over every card, not over a page of them.
    expect(groups.items.reduce((n: number, g: any) => n + g.cards, 0)).toBe(run.undecided.total);
    expect(run.undecided.byKind).toEqual([
      { label: "Function", visibility: "local", cards: 33 },
      { label: "Function", visibility: "exported", cards: 3 },
      { label: "Interface", visibility: "exported", cards: 2 },
    ]);
    expect(run.next.find((s: string) => s.includes("decide them by group first"))).toContain("noElement");

    // The cards of one group, a page at a time: the pages together are the group.
    const seen: string[] = [];
    let page = 1;
    for (;;) {
      const read = ok(await handler({ view: { files: "design/**" }, page, pageSize: 8, rootPath }));
      expect(read.undecided.total).toBe(30);
      expect(read.undecided.pages).toBe(4);
      seen.push(...read.undecided.items.map((c: any) => c.symbol));
      if (page === read.undecided.pages) {
        expect(read.next).toBeUndefined();
        break;
      }
      expect(read.next).toContain(`view: {"files":"design/**"}, page: ${page + 1}`);
      page++;
    }
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
    // A card says what a rule can go by.
    const card = ok(await handler({ view: { label: "Interface" }, rootPath })).undecided.items[0];
    expect(card).toMatchObject({ symbol: "PlanOptions", visibility: "exported", label: "Interface" });
    // view: {} is every card (detail: "full" so all 38 fit one answer; at the default 15 KB the page is cut and says so).
    expect(ok(await handler({ view: {}, pageSize: 200, detail: "full", rootPath })).undecided.items).toHaveLength(38);
  }, SLOW);

  it("pages the groups, deeper on request, with the true total on every page", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    const run = ok(await handler({ limit: 1, rootPath }));
    expect(run.undecided.groups).toMatchObject({ total: 2, returned: 1, nextOffset: 1 });
    expect(run.undecided.groups.more).toContain('list: "groups", limit: 1 and offset: 1');
    const rest = ok(await handler({ list: "groups", limit: 1, offset: 1, rootPath }));
    expect(rest).toMatchObject({ list: "groups", total: 2, returned: 1, offset: 1, cards: 38 });
    expect(rest.nextOffset).toBeUndefined();
    expect([...run.undecided.groups.items, ...rest.items].map((g: any) => g.path)).toEqual(["design/proto/", "src/app/"]);

    // A folder opened a level deeper: groups are then its files.
    const files = ok(await handler({ list: "groups", view: { files: "design/**" }, groupBy: "file", rootPath }));
    expect(files.items.map((g: any) => [g.path, g.cards])).toEqual([
      ["design/proto/canvas0.js", 10],
      ["design/proto/canvas1.js", 10],
      ["design/proto/canvas2.js", 10],
    ]);
    expect(fail(await handler({ list: "nope" as any, rootPath })).error).toBeDefined();
  }, SLOW);

  it("gives a budget whose parts sum to the symbols read, before and after rules", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    const sum = (b: any) =>
      b.recorded + b.modelled + b.outsideLayers + b.decidedByRules.notElements + b.decidedByRules.staged + b.open + (b.untouched ?? 0);
    const before = ok(await handler({ preview: true, rootPath })).budget;
    expect(before).toMatchObject({ symbols: 38, open: 38 });
    expect(sum(before)).toBe(before.symbols);
    const after = ok(await handler({ preview: true, confirm: true, decide: [NOT_PRODUCT, EXPORTED_FUNCTIONS, LOCAL_FUNCTIONS], rootPath })).budget;
    expect(after).toMatchObject({ symbols: 38, open: 2, decidedByRules: { notElements: 33, staged: 3 } });
    expect(sum(after)).toBe(after.symbols);
  }, SLOW);

  it("after a preview, every call it names for the rest works and reads the preview", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    const preview = ok(await handler({ preview: true, limit: 1, rootPath }));
    const more: string = preview.undecided.groups.more;
    expect(more).toContain('preview: true, list: "groups"');
    const rest = ok(await handler({ preview: true, list: "groups", limit: 1, offset: 1, rootPath }));
    expect(rest).toMatchObject({ preview: true, total: 2, returned: 1 });
    const cards = ok(await handler({ preview: true, view: { files: "design/**" }, pageSize: 50, rootPath }));
    expect(cards.undecided.total).toBe(30);
    // Nothing was staged or recorded by any of it.
    clearModelCache();
    expect((await new StagingAreaManager(rootPath, await Model.load(rootPath)).list()).length).toBe(0);
    expect(existsSync(decisionsFile())).toBe(false);
  }, SLOW);

  it("decides one card a preview showed, before any real run, and a real run removes the preview's store", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ preview: true, rootPath }));
    const card = ok(await handler({ preview: true, view: { label: "Interface" }, rootPath })).undecided.items.find((c: any) => c.symbol === "PlanOptions");
    const previewed = ok(await handler({ preview: true, verbose: true, confirm: true, decide: [{ card: card.cardId, as: "data-model.objectschema", reason: "options" }], rootPath }));
    expect(previewed.decide.results[0]).toMatchObject({ status: "would-apply", id: "data-model.objectschema.plan-options" });
    const store = join(rootPath, ".dr", "analyzers", "extract", "preview.json");
    expect(existsSync(store)).toBe(true);
    const run = ok(await handler({ confirm: true, decide: [{ card: card.cardId, as: "data-model.objectschema", reason: "options" }], verbose: true, rootPath }));
    expect(run.decide.results[0]).toMatchObject({ status: "applied" });
    expect(existsSync(store)).toBe(false);
  }, SLOW);

  it("reports every rule, one that decided nothing included", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    await mkdir(join(rootPath, "documentation-robotics"), { recursive: true });
    await writeFile(
      projectRulesPath(rootPath),
      "version: 1\nrules:\n  - name: no-traits\n    where: { label: Trait }\n    as: none\n    reason: none here\n",
      "utf-8"
    );
    const run = ok(await handler({ preview: true, rootPath }));
    expect(run.rules.decided.items).toEqual([expect.objectContaining({ rule: "no-traits", notElements: 0, staged: 0, sampleOf: 0 })]);
  }, SLOW);

  it("previews the groups without creating anything", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    const preview = ok(await handler({ preview: true, rootPath }));
    expect(preview.undecided).toMatchObject({ total: 38, groups: { total: 2 } });
    expect(preview.undecided.byKind[0]).toEqual({ label: "Function", visibility: "local", cards: 33 });
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "pending.json"))).toBe(false);
  }, SLOW);
});

describe("codebase_extract decide: bulk decisions by a stated rule", () => {
  it("previews each item's count and a sample, and changes nothing", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    const preview = ok(
      await handler({ preview: true, confirm: true, decide: [NOT_PRODUCT, EXPORTED_FUNCTIONS, { where: { label: "Trait" }, as: "none", reason: "none here" }], rootPath })
    );
    expect(preview.decide).toMatchObject({ total: 3, counts: { "would-apply": 2, "no-match": 1 }, attentionTotal: 1 });
    expect(preview.decide.attention).toEqual([
      expect.objectContaining({ index: 2, status: "no-match", reason: expect.stringContaining("covers no undecided card") }),
    ]);
    const all = ok(await handler({ preview: true, verbose: true, confirm: true, decide: [NOT_PRODUCT, EXPORTED_FUNCTIONS], rootPath })).decide.results;
    expect(all[0]).toMatchObject({ index: 0, status: "would-apply", as: "none", matched: 30, notElements: 30, staged: 0 });
    expect(all[0].sample).toHaveLength(5);
    expect(all[1]).toMatchObject({ index: 1, status: "would-apply", matched: 3, staged: 3, notElements: 0 });
    expect(all[1].sample.sort()).toEqual([
      "application.applicationfunction.apply-plan",
      "application.applicationfunction.build-plan",
      "application.applicationfunction.render-report",
    ]);
    // What is left once the two apply: the three local functions and the two interfaces.
    expect(preview.undecided.total).toBe(5);
    expect(preview.wouldStage.adds).toBe(3);
    // Nothing written: no rules file, no decisions, no changeset.
    expect(existsSync(projectRulesPath(rootPath))).toBe(false);
    expect(existsSync(decisionsFile())).toBe(false);
    clearModelCache();
    expect((await new StagingAreaManager(rootPath, await Model.load(rootPath)).list()).length).toBe(0);
  }, SLOW);

  it("applies items, stages by rule with the agent's origin, and keeps a rule on record for later runs", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ confirm: true, decide: [{ ...NOT_PRODUCT, keep: true }, { ...EXPORTED_FUNCTIONS, keep: true, name: "exported-functions" }, LOCAL_FUNCTIONS], detail: "full", rootPath }));

    expect(run.decide).toMatchObject({ total: 3, counts: { kept: 2, applied: 1 } });
    expect(run.decide.rulesFile).toContain("extraction-rules.yaml was changed only by this call's keep: true items");
    expect(run.staged.adds).toBe(3);
    expect(run.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["PlanOptions", "ReportRow"]);
    const staged = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add");
    expect(staged.map((c) => c.elementId).sort()).toEqual([
      "application.applicationfunction.apply-plan",
      "application.applicationfunction.build-plan",
      "application.applicationfunction.render-report",
    ]);
    // The decision is the agent's, applied by a named rule.
    expect(staged[0].origin).toEqual({ by: "agent", rule: "project:exported-functions" });
    expect((staged[0].after as any).source_reference).toEqual({ provenance: "extracted", locations: [{ file: "src/app/plan.ts", symbol: "applyPlan" }] });

    // The two kept rules are in the project's file, with the reason and where they were decided.
    const rulesText = await readFile(projectRulesPath(rootPath), "utf-8");
    expect(rulesText).toContain("name: exported-functions");
    expect(rulesText).toContain("reason: design prototypes are not product code");
    expect(rulesText).toContain(`changeset: ${run.changeset.name}`);
    expect(rulesText).not.toContain("module-private helpers");
    expect(run.next.some((s: string) => s.includes("commit that file"))).toBe(true);
    // The item not kept recorded each symbol it ruled out, as reject does; the kept ones did not.
    const decisions = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(Object.keys(decisions.notElements).sort()).toEqual(["src/app/plan.ts#pluralize", "src/app/plan.ts#tally", "src/app/report.ts#pad"]);
    expect(run.notElements.recorded).toMatchObject({ total: 3, rejected: 3, unstaged: 0 });
    expect(run.notElements.recorded.items).toBeUndefined();

    // Another checkout: no recorded decisions, only the committed rules file. New code arrives too.
    await rm(join(rootPath, ".dr", "analyzers", "extract"), { recursive: true, force: true });
    h.project.nodes.push(fn("src/app/export.ts", "exportModel", 1), local("design/proto/canvas9.js", "sketch", 1));
    const later = ok(await handler({ changeset: "later", rootPath }));
    expect(later.rules).toMatchObject({ file: "documentation-robotics/extraction-rules.yaml", inFile: 2 });
    expect(later.rules.decided.items.filter((r: any) => r.rule !== "suggestion")).toEqual([
      expect.objectContaining({ rule: "not-in-design", as: "none", notElements: 31, staged: 0, sampleOf: 31 }),
      expect.objectContaining({ rule: "exported-functions", as: "application.applicationfunction", notElements: 0, staged: 4 }),
    ]);
    expect(later.staged.adds).toBe(4);
    // Only what no rule covers is asked: the local functions (their decisions were local) and the interfaces.
    expect(later.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["PlanOptions", "ReportRow", "pad", "pluralize", "tally"]);
    // Everything a rule decided is reachable, a page at a time.
    const decided = ok(await handler({ list: "ruleDecided", rule: "not-in-design", limit: 20, rootPath }));
    expect(decided).toMatchObject({ total: 31, returned: 20, nextOffset: 20 });
    const rest = ok(await handler({ list: "ruleDecided", rule: "not-in-design", limit: 20, offset: 20, rootPath }));
    expect(new Set([...decided.items, ...rest.items].map((x: any) => x.notElement)).size).toBe(31);
    // Without rule: the refusal names the rules that decided something, with the call for one (#2460).
    const noRule = fail(await handler({ list: "ruleDecided", rootPath }));
    expect(noRule.error).toContain("needs rule");
    expect(noRule.suggestions.join(" ")).toContain('list: "ruleDecided", rule: "');
    expect(noRule.suggestions.join(" ")).toContain("not-in-design");
    // A rule that decided nothing in the run answers empty, not refused (#2460).
    const nothing = ok(await handler({ list: "ruleDecided", rule: "decided-nothing", rootPath }));
    expect(nothing).toMatchObject({ total: 0, items: [] });
    // Empty, but a misspelled rule reads the same: the answer names the rules that did decide.
    expect(nothing.ruleNote).toContain("not-in-design");
  }, SLOW);

  it("a typed rule sent in a call never stages what a none rule kept in the file excludes", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    // The design folder is decided not product code, and kept.
    ok(await handler({ confirm: true, decide: [{ ...NOT_PRODUCT, keep: true, name: "not-product" }], rootPath }));
    // A later call sends a typed rule that also matches the design folder's functions.
    const run = ok(
      await handler({
        changeset: "later",
        confirm: true, decide: [{ where: { label: "Function" }, as: "application.applicationfunction", reason: "every function", name: "all-functions" }],
        verbose: true,
        detail: "full",
        rootPath,
      })
    );
    const staged = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
    expect(staged.some((id) => id.includes("draw"))).toBe(false);
    // The 6 functions of src/ and nothing of design/.
    expect(run.decide.results[0]).toMatchObject({ status: "applied", staged: 6 });
    expect(run.rules.decided.items.find((r: any) => r.rule === "not-product")).toMatchObject({ notElements: 30 });
  }, SLOW);

  it("a decision on one card wins over every rule, and stages", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const card = ok(await handler({ view: { label: "Interface" }, rootPath })).undecided.items.find((c: any) => c.symbol === "PlanOptions");
    const run = ok(
      await handler({
        confirm: true, decide: [
          { card: card.cardId, as: "data-model.objectschema", reason: "the planner's options" },
          { where: { label: "Interface" }, as: "none", reason: "interfaces are decided one by one" },
        ],
        verbose: true,
        rootPath,
      })
    );
    expect(run.decide.results[0]).toMatchObject({ status: "applied", id: "data-model.objectschema.plan-options" });
    expect(run.decide.results[1]).toMatchObject({ status: "applied", notElements: 1 });
    const staged = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
    expect(staged).toContain("data-model.objectschema.plan-options");
  }, SLOW);

  it("a narrower none item takes the cards a typed item covers, whatever the order of the items, and the typed item says so (#1741, #2660)", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const typed = { name: "types", where: { label: "Interface" }, as: "data-model.objectschema", reason: "the planner's options" };
    const none = { name: "rows", where: { files: "src/app/report.ts", label: "Interface" }, as: "none", reason: "a view row" };
    for (const decide of [[typed, none], [none, typed]]) {
      const run = ok(await handler({ preview: true, confirm: true, decide, verbose: true, rootPath }));
      const of = (rule: string) => run.decide.results.find((r: any) => r.rule === rule);
      expect(of("types")).toMatchObject({ status: "would-apply", staged: 1 });
      expect(of("types").skipped).toEqual([expect.objectContaining({ reason: "narrower-group", count: 1, by: ["rows"], symbols: ["src/app/report.ts#ReportRow"] })]);
      expect(of("rows")).toMatchObject({ status: "would-apply", notElements: 1 });
    }
    // Two items of one call that cover the same cards and disagree decide neither.
    const same = ok(await handler({ preview: true, confirm: true, decide: [typed, { ...none, where: { label: "Interface" } }], verbose: true, rootPath }));
    for (const r of same.decide.results) expect(r).toMatchObject({ status: "no-match", skipped: [{ reason: "shared", count: 2 }] });
  }, SLOW);

  it("decides one card, and reports an item that cannot be applied without refusing the others", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ confirm: true, decide: [NOT_PRODUCT, LOCAL_FUNCTIONS, EXPORTED_FUNCTIONS], rootPath }));
    const cards = ok(await handler({ view: {}, rootPath })).undecided.items;
    const planOptions = cards.find((c: any) => c.symbol === "PlanOptions");
    const run = ok(
      await handler({
        confirm: true, decide: [
          { card: planOptions.cardId, as: "data-model.objectschema", reason: "the planner's options" },
          { card: "ReportRow", as: "none", reason: "a view row, not a concept" },
          { card: "NoSuchCard", as: "none", reason: "x" },
          { where: { label: "Interface" }, card: "ReportRow", as: "none", reason: "two things named" },
          { where: { label: "Interface" }, as: "data-model.nothing", reason: "a type the layer does not have" },
          { card: planOptions.cardId, as: "none", reason: "x", keep: true },
        ],
        rootPath,
      })
    );
    expect(run.decide.counts).toEqual({ applied: 2, "no-match": 1, invalid: 3 });
    expect(run.decide.attention.map((a: any) => [a.index, a.status])).toEqual([
      [2, "no-match"],
      [3, "invalid"],
      [4, "invalid"],
      [5, "invalid"],
    ]);
    expect(run.decide.attention[2].reason).toContain("has no type 'nothing'");
    expect(run.undecided.total).toBe(0);
    const ids = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
    expect(ids).toContain("data-model.objectschema.plan-options");
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toContain("src/app/report.ts#ReportRow");
    // decide is a run, and a list rides on it (#2564): the answer carries the list read from the run (with view it answers with the view, #1350).
    expect(ok(await handler({ confirm: true, decide: [NOT_PRODUCT], list: "groups", rootPath })).listRead).toMatchObject({ list: "groups" });
    // decide with page 2 and no view is still a read of the last run: refused.
    expect(fail(await handler({ confirm: true, decide: [NOT_PRODUCT], page: 2, rootPath })).error).toContain("decide is applied in a run");
  }, SLOW);

  it("takes reject and decide from a file, in the batch file format", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    await writeFile(
      join(rootPath, "decisions.json"),
      JSON.stringify({ reject: [{ files: "design/**", reason: "prototypes" }, { files: "nope/**", reason: "x" }], decide: [EXPORTED_TYPES] }),
      "utf-8"
    );
    const run = ok(await handler({ file: "decisions.json", confirm: true, rootPath }));
    expect(run.reject).toMatchObject({ total: 2, counts: { recorded: 1, "no-match": 1 }, attentionTotal: 1 });
    expect(run.reject.attention[0]).toMatchObject({ index: 1, status: "no-match", item: "files: nope/**" });
    expect(run.decide).toEqual({ total: 1, counts: { applied: 1 } });
    expect(run.staged.adds).toBe(2);
    expect(run.undecided.total).toBe(6);

    expect(fail(await handler({ file: "decisions.json", reject: [{ files: "design/**", reason: "x" }], rootPath })).error).toContain("either file or the inline");
    await writeFile(join(rootPath, "bad.json"), JSON.stringify({ rejects: [] }), "utf-8");
    expect(fail(await handler({ file: "bad.json", rootPath })).error).toContain("doesn't take 'rejects'");
    expect(fail(await handler({ file: "missing.json", rootPath })).error).toContain("no file at");
  }, SLOW);
});

describe("codebase_extract since: the range's pile", () => {
  function changedPlanFile(h: Harness): void {
    // The range rewrote applyPlan (lines 10-14) and added lines to PlanOptions; the rest of the file is untouched.
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", [[11, 12], [41, 41]]]]) };
  }

  it("lists the symbols the range changed, counts the ones it did not touch, and lists those on request", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", rootPath }));
    expect(run.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["PlanOptions", "applyPlan"]);
    expect(run.undecided.total).toBe(2);
    expect(run.undecided.untouched.total).toBe(3);
    expect(run.undecided.untouched.more).toContain("view: {changed: false}");
    expect(run.next.find((s: string) => s.startsWith("The cards are the symbols the range changed"))).toContain("3 more symbol(s)");
    // The cards of this run are the two the range changed: every count of the open cards says 2, and the 3 untouched symbols are counted apart, not as cards (#2160, #2226).
    expect(run.open).toMatchObject({ cards: 2, untouched: 3 });
    expect(run.cards.open).toBe(2);
    expect(run.interpret.cards).toBe(2);
    expect(run.budget.open).toBe(2);
    const s = run.interpret.suggestions;
    expect(s.elements + s.notElements + s.narrowed + s.withoutSuggestion + s.withTier1Hint).toBe(2);

    // The rest is still there, on request, and still rejectable by file.
    const rest = ok(await handler({ view: { changed: false }, rootPath }));
    expect(rest.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["buildPlan", "pluralize", "tally"]);
    expect(ok(await handler({ view: {}, rootPath })).undecided.items).toHaveLength(2);
    expect(ok(await handler({ view: {}, rootPath })).undecided.untouched.total).toBe(3);
  }, SLOW);

  it("counts the cards, not the groups they fold into, when helpers of a modelled element changed (#2160)", async () => {
    // Two local helpers of plan.ts changed, and the model holds one element sourced to that file: they fold into one group card.
    await addToBase({ layer: "application", type: "applicationcomponent", name: "Planner", attributes: { type: "internal" }, sourceFile: "src/app/plan.ts" });
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", [[21, 22], [31, 32]]]]) };
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", rootPath }));
    expect(run.undecided.helperGroups).toMatchObject({ groups: 1, cards: 2 });
    expect(run.undecided.items).toHaveLength(1);
    // Two cards are left to decide, whatever the page shows of them.
    expect(run.undecided.total).toBe(2);
    expect(run.open.cards).toBe(2);
    expect(run.budget.open).toBe(2);
    expect(run.interpret.cards).toBe(2);
    expect(run.cards.open).toBe(2);
    // The same on a read of the run's cards and in a compact answer.
    expect(ok(await handler({ view: {}, rootPath })).undecided.total).toBe(2);
    const compact = ok(await handler({ since: "main", detail: "compact", rootPath }));
    expect(compact.undecided.total).toBe(2);
    expect(compact.undecided.cards).toContain("2 card(s) are left undecided");
  }, SLOW);

  it("counts the members of a group the answer listed as shown: a where item over them needs no confirm (#2230)", async () => {
    await addToBase({ layer: "application", type: "applicationcomponent", name: "Planner", attributes: { type: "internal" }, sourceFile: "src/app/plan.ts" });
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", [[21, 22], [31, 32]]]]) };
    const handler = createRealCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", rootPath }));
    // The page lists one group card, and its two members with their own cardIds.
    expect(run.undecided.items).toHaveLength(1);
    expect(run.undecided.items[0].members.map((m: any) => m.symbol).sort()).toEqual(["pluralize", "tally"]);
    // A decide over exactly those two helpers: they were read as the group's members, so nothing is held.
    const applied = ok(await handler({ since: "main", decide: [{ where: { files: "src/app/plan.ts", visibility: "local" }, as: "none", reason: "helpers" }], verbose: true, rootPath }));
    expect(applied.held).toBeUndefined();
    expect(applied.decide.results[0]).toMatchObject({ status: "applied", notElements: 2 });
  }, SLOW);

  it("a preview of a files reject works against the cards the last preview showed, and records nothing (#2322)", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    // No real run: only a preview has shown the cards.
    ok(await handler({ since: "main", preview: true, rootPath }));
    const would = ok(await handler({ reject: [{ files: "src/app/plan.ts", reason: "not elements" }], preview: true, rootPath }));
    expect(would.reject.counts).toMatchObject({ "would-record": 1 });
    expect(existsSync(decisionsFile())).toBe(false);
  }, SLOW);

  it("a preview of a files reject with no run and no preview says what to run first (#2322)", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    const refused = fail(await handler({ reject: [{ files: "src/app/plan.ts", reason: "x" }], preview: true, rootPath }));
    expect(refused.error).toContain("to reject from");
    expect(refused.error).toContain("Run codebase_extract with since");
  }, SLOW);

  it("a preview of a reject ignores a preview of another range (#2322)", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "main", preview: true, rootPath }));
    const refused = fail(await handler({ since: "other", reject: [{ files: "src/app/plan.ts", reason: "x" }], preview: true, rootPath }));
    expect(refused.error).toContain("to reject from");
  }, SLOW);

  it("reject by files covers the cards the range changed, and the untouched symbols only with untouched: true (#1648)", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", rootPath }));
    expect(run.undecided.untouched.total).toBe(3);

    const first = ok(await handler({ reject: [{ files: "src/app/plan.ts", reason: "not elements" }], rootPath }));
    const decisions = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(Object.keys(decisions.notElements).sort()).toEqual(["src/app/plan.ts#PlanOptions", "src/app/plan.ts#applyPlan"]);
    expect(first.reject.leftOut).toContain("untouched");
    // The untouched symbols are still there to read, undecided.
    const rest = ok(await handler({ view: { changed: false }, rootPath }));
    expect(rest.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["buildPlan", "pluralize", "tally"]);

    const second = ok(await handler({ reject: [{ files: "src/app/plan.ts", untouched: true, reason: "meant" }], rootPath }));
    expect(second.reject.counts).toMatchObject({ recorded: 1 });
    const after = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(Object.keys(after.notElements).sort()).toEqual([
      "src/app/plan.ts#PlanOptions",
      "src/app/plan.ts#applyPlan",
      "src/app/plan.ts#buildPlan",
      "src/app/plan.ts#pluralize",
      "src/app/plan.ts#tally",
    ]);
  }, SLOW);

  it("typed and none items of the call cover only what the range changed; the rest is untouched, not applied (#2183, #2097)", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", confirm: true, decide: [EXPORTED_FUNCTIONS, LOCAL_FUNCTIONS], verbose: true, detail: "full", rootPath }));
    expect(run.decide.results[0]).toMatchObject({ status: "applied", staged: 1, untouched: 1, sample: ["application.applicationfunction.apply-plan"] });
    // The local functions (tally, pluralize) are in a file the range changed but were not changed by it: the broad none item records neither.
    expect(run.decide.results[1]).toMatchObject({ status: "matched-untouched", notElements: 0, matched: 0, untouched: 2 });
    expect(run.decide.results[1].reason).toContain("did not touch");
    expect(run.decide.counts).toEqual({ applied: 1, "matched-untouched": 1 });
    expect(existsSync(decisionsFile())).toBe(false);
    expect(run.staged.adds).toBe(1);
    // buildPlan was not built by the range: not staged, and not a card of this run.
    expect(run.undecided.items.map((c: any) => c.symbol)).toEqual(["PlanOptions"]);
    expect(run.undecided.untouched.total).toBe(3);
  }, SLOW);

  it("a kept broad none item is a rule in the file, which sweeps the untouched symbols in a later run (#2183, #2097)", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", confirm: true, decide: [{ ...LOCAL_FUNCTIONS, name: "local-functions", keep: true }], verbose: true, detail: "full", rootPath }));
    // Nothing the range changed matched: the rule is kept all the same, and the item says what it matched.
    expect(run.decide.results[0]).toMatchObject({ status: "matched-untouched", kept: true, saved: "rules-file", untouched: 2, notElements: 0 });
    expect(await readFile(projectRulesPath(rootPath), "utf-8")).toContain("name: local-functions");
    expect(existsSync(decisionsFile())).toBe(false);
    // The rule is the project's standing rule: it applies to every symbol, the range or not.
    const later = ok(await handler({ since: "main", changeset: "later", rootPath }));
    expect(later.rules.decided.items.find((r: any) => r.rule === "local-functions")).toMatchObject({ notElements: 2 });
  }, SLOW);

  it("a none decide item by files covers the cards the range changed, not every symbol in its files (#1930)", async () => {
    const h = harness();
    changedPlanFile(h);
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(
      await handler({ since: "main", confirm: true, decide: [{ where: { files: "src/app/plan.ts" }, as: "none", reason: "not elements" }], verbose: true, detail: "full", rootPath })
    );
    expect(run.decide.results[0]).toMatchObject({ status: "applied", notElements: 2, untouched: 3 });
    const decisions = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(Object.keys(decisions.notElements).sort()).toEqual(["src/app/plan.ts#PlanOptions", "src/app/plan.ts#applyPlan"]);
    // The symbols the range did not touch are still there to read, undecided.
    const rest = ok(await handler({ view: { changed: false }, rootPath }));
    expect(rest.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["buildPlan", "pluralize", "tally"]);
  }, SLOW);

  it("lists every card when the range's changed lines could not be read", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunksError: "git diff failed" };
    const run = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(run.undecided.total).toBe(5);
    expect(run.undecided.untouched).toBeUndefined();
    expect(run.hunksWarning).toBeDefined();
  }, SLOW);
});

describe("codebase_extract decide: the status of test-sketch cards (#2108)", () => {
  const TEST_FILE = "src/app/plan.test.ts";
  async function testProject(): Promise<Harness> {
    await mkdir(join(rootPath, "src/app"), { recursive: true });
    await writeFile(
      join(rootPath, TEST_FILE),
      ['describe("plan", () => {', '  it("builds a plan", () => {});', '  it("applies a plan", () => {});', '  it("tallies a plan", () => {});', "});", ""].join("\n"),
      "utf-8"
    );
    const h = harness();
    h.sourceRoot = rootPath;
    h.project.modules = [{ file: TEST_FILE, qualified_name: `${P}.src.app.plan.test`, is_test: true }];
    return h;
  }

  it("a bulk decide with attributes {status} sets that status on every test case (#2108)", async () => {
    const h = await testProject();
    const handler = createCodebaseExtractHandler(h.deps);
    const item = { where: { files: TEST_FILE, label: "TestCase" }, as: "testing.testcasesketch", attributes: { status: "implemented" }, reason: "tests" };
    const run = ok(await handler({ rootPath, verbose: true, confirm: true, decide: [item] }));
    expect(run.decide.results[0]).toMatchObject({ status: "applied", staged: 3 });
    const staged = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add");
    expect(staged.map((c) => (c.after as any).attributes.status)).toEqual(["implemented", "implemented", "implemented"]);
  }, SLOW);

  it("a test-sketch card shows the status accepting it would record, and nothing is staged until the agent decides (#2108)", async () => {
    const h = await testProject();
    const real = createRealCodebaseExtractHandler(h.deps);
    const first = ok(await real({ rootPath }));
    expect(first.staged.adds).toBe(0);
    const viewed = ok(await real({ rootPath, view: { label: "TestCase" } }));
    const card = viewed.undecided.items.find((c: any) => c.label === "TestCase");
    expect(card.suggestion).toMatchObject({ as: "testing.testcasesketch", attributes: { status: "automated" } });
    expect(card.reason).toContain('status: "automated"');
    expect(card.reason).toContain("decide with attributes");
  }, SLOW);

  it("says what it staged beside an element of its type once per file, not on every card (#2705)", async () => {
    const h = harness();
    const file = "src/app/plan.ts";
    await addToBase({ layer: "application", type: "applicationfunction", name: "build plan", sourceFile: file, sourceSymbol: "buildPlan", sourceProvenance: "extracted" });
    const handler = createRealCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const item = (symbol: string) => ({ card: `${file}#${symbol}`, as: "application.applicationfunction", reason: "a step" });
    const decide = [item("applyPlan"), item("tally")];
    expect(first.open.cards).toBeGreaterThan(1);
    // Each added one with its symbol: what model_update needs to make it a location of the one beside it.
    const added = [{ id: "application.applicationfunction.apply-plan", symbol: "applyPlan" }, { id: "application.applicationfunction.tally", symbol: "tally" }];
    const beside = "application.applicationfunction.build-plan";

    for (const preview of [true, undefined]) {
      const answer = ok(await handler({ rootPath, changeset: "as-built", decide, ...(preview ? { preview } : {}) }));
      expect(answer.decide.sameFile).toMatchObject({ elements: 2, total: 1, items: [{ file, beside: [beside], added }] });
      expect(answer.decide.sameFile.next).toContain("addSourceLocation");
      // Nothing about it is on the items, so they are not listed to be read.
      expect(answer.decide.results).toBeUndefined();
      expect(JSON.stringify(answer).split(beside).length - 1).toBe(1);
      // A preview with decide items is read without naming a changeset, which would preview again without them.
      const listed = ok(await handler({ rootPath, list: "sameFile", ...(preview ? { preview } : { changeset: "as-built" }) }));
      expect(listed.items).toEqual([{ file, beside: [beside], added }]);
    }
    // Doing what next says keeps the location the element had.
    ok(await modelUpdateHandler({ id: beside, addSourceLocation: { file, symbol: "applyPlan" }, rootPath }));
    const shownElement = ok(await modelShowHandler({ id: beside, detail: "full", rootPath }));
    expect(JSON.stringify(shownElement)).toContain("buildPlan");
    expect(JSON.stringify(shownElement)).toContain("applyPlan");
  }, SLOW);

  it("says no test sketch is one more location of another test's (#2774)", async () => {
    const h = await testProject();
    await addToBase({ layer: "testing", type: "testcasesketch", name: "builds a plan", attributes: { status: "implemented" }, sourceFile: TEST_FILE, sourceSymbol: "plan > builds a plan", sourceProvenance: "extracted" });
    const handler = createRealCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    // The same on the cards, before anything is decided.
    expect(JSON.stringify(first.undecided)).not.toContain("one more location");
    const item = (name: string) => ({ card: `${TEST_FILE}#plan > ${name}`, as: "testing.testcasesketch", attributes: { status: "implemented" }, reason: "a case" });
    const answer = ok(await handler({ rootPath, changeset: "as-built", decide: [item("applies a plan"), item("tallies a plan")] }));
    expect(answer.decide.counts).toEqual({ applied: 2 });
    // Each case has a sketch of its own, so there is nothing to check.
    expect(answer.decide.sameFile).toBeUndefined();
  }, SLOW);

  it("still says it of a sketch whose test is no longer in the file (#2774)", async () => {
    const h = await testProject();
    await addToBase({ layer: "testing", type: "testcasesketch", name: "drafts a plan", attributes: { status: "implemented" }, sourceFile: TEST_FILE, sourceSymbol: "plan > drafts a plan", sourceProvenance: "extracted" });
    const handler = createRealCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    const answer = ok(await handler({ rootPath, changeset: "as-built", decide: [{ card: `${TEST_FILE}#plan > applies a plan`, as: "testing.testcasesketch", attributes: { status: "implemented" }, reason: "a case" }] }));
    // It may be this case under its new title.
    expect(answer.decide.sameFile.items).toMatchObject([{ file: TEST_FILE, beside: ["testing.testcasesketch.drafts-a-plan"] }]);
  }, SLOW);

  it("a none rule counts as overridden only the cards it decides, not the symbols an element already names (#2785)", async () => {
    const h = await testProject();
    const sketch = (name: string) => ({ layer: "testing", type: "testcasesketch", name, attributes: { status: "implemented" }, sourceFile: TEST_FILE, sourceSymbol: `plan > ${name}`, sourceProvenance: "extracted" });
    await addToBase(sketch("builds a plan"));
    const handler = createRealCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    const staged = ok(await handler({ rootPath, changeset: "as-built", decide: [{ card: `${TEST_FILE}#plan > applies a plan`, as: "testing.testcasesketch", attributes: { status: "implemented" }, reason: "a case" }] }));
    expect(staged.decide.counts).toEqual({ applied: 1 });
    const none = ok(await handler({ rootPath, changeset: "as-built", confirm: true, detail: "full", decide: [{ where: { files: TEST_FILE }, as: "none", reason: "the rest are not cases" }] }));
    // One case is in the model and one is staged: the rule changes neither, so only the third case counts.
    expect(none.rules.decided.items[0].overrodeTier0.types).toEqual({ "testing.testcasesketch": 1 });
    expect(none.ruleWarnings).toEqual([expect.stringContaining("decided 1 symbol(s) are not elements that Tier 0 or the node mapping suggested as elements (testing.testcasesketch: 1)")]);
    expect(none.budget.rulesOverrodeTier0.decided).toBe(1);
  }, SLOW);
});

describe("codebase_extract shared helpers and relationship rules", () => {
  /** Seven services that each call one helper, and one that also calls a function of its own. */
  function servicesProject(): FakeProject {
    const p: FakeProject = { nodes: [], edges: [] };
    const helper = fn("src/core/result.ts", "jsonResult", 1);
    const own = fn("src/core/plan.ts", "buildPlan", 1);
    p.nodes.push(helper, own);
    for (let i = 1; i <= 7; i++) {
      const service = fn(`src/tools/tool${i}.ts`, `tool${i}Handler`, 1);
      p.nodes.push(service);
      p.edges.push({ type: "CALLS", from: service.qualified_name, to: helper.qualified_name });
      if (i === 1) p.edges.push({ type: "CALLS", from: service.qualified_name, to: own.qualified_name });
    }
    return p;
  }
  const HELPER = "application.applicationfunction.json-result";
  const SERVICES = { where: { files: "src/tools/**" }, as: "application.applicationservice", reason: "tool handlers are services" };
  const FUNCTIONS = { where: { files: "src/core/**" }, as: "application.applicationfunction", reason: "core functions" };

  it("a call that decides answers compactly (counts and what needs attention); detail: full gives the whole report (#1650)", async () => {
    const compactRun = ok(await createCodebaseExtractHandler(harness(servicesProject()).deps)({ confirm: true, decide: [SERVICES], rootPath }));
    expect(compactRun.staged.adds).toBe(7);
    expect(compactRun.decide.total).toBe(1);
    // The cards left are a count and the call that lists them, not the cards.
    expect(compactRun.undecided.items).toBeUndefined();
    expect(compactRun.undecided.total).toBeGreaterThan(0);
    expect(compactRun.undecided.cards).toContain("view: {}");
    expect(compactRun.detailNote).toContain('detail: "full"');
    // next holds the one next call and a pointer to the rest (#1671); the reading guide is not repeated.
    expect(compactRun.next.length).toBe(2);
    expect(compactRun.next[1]).toContain('detail: "full"');
    expect(compactRun.interpret.start).toBeUndefined();
    expect(compactRun.interpret.cards).toBe(compactRun.undecided.total);

    clearModelCache();
    const full = ok(await createCodebaseExtractHandler(harness(servicesProject()).deps)({ confirm: true, decide: [SERVICES], detail: "full", rootPath }));
    expect(full.undecided.items.length).toBe(compactRun.undecided.total);
    expect(full.next.length).toBeGreaterThan(2);
    expect(full.interpret.start.length).toBeGreaterThan(0);
    expect(JSON.stringify(full).length).toBeGreaterThan(JSON.stringify(compactRun).length);

    // A call with view asks for the cards, so it gets them; a plain run is the whole report too.
    clearModelCache();
    const viewed = ok(await createCodebaseExtractHandler(harness(servicesProject()).deps)({ confirm: true, decide: [SERVICES], view: {}, rootPath }));
    expect(viewed.undecided.items.length).toBe(compactRun.undecided.total);
  });

  it("reports the functions many services share, and stages their links unless a rule says not to", async () => {
    const handler = createCodebaseExtractHandler(harness(servicesProject()).deps);
    // Elements a rule decides get their relationships in the same run.
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], confirm: true, decide: [SERVICES, FUNCTIONS], detail: "full", rootPath }));
    expect(first.staged.adds).toBe(9);
    expect(first.staged.relationships).toBe(8);
    expect(first.sharedHelpers).toMatchObject({ sharedBy: 5, links: 7, staging: 7 });
    expect(first.sharedHelpers.helpers.items).toEqual([{ id: HELPER, services: 7, staging: 7 }]);
    expect(first.sharedHelpers.note).toContain("Nothing is left out because of it");
    expect(first.next.some((s: string) => s.includes("each realize more than 5 services"))).toBe(true);
    // A rerun stages nothing more, and still reports the group, over every link the code shows.
    clearModelCache();
    const run = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: first.changeset.name, rootPath }));
    expect(run.staged.relationships).toBe(0);
    expect(run.sharedHelpers).toMatchObject({ sharedBy: 5, links: 7, staging: 0 });

    // The line is a default the caller can move, and the output says where it is.
    clearModelCache();
    expect(ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: first.changeset.name, sharedBy: 7, rootPath })).sharedHelpers).toBeUndefined();
    clearModelCache();
    expect(ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: first.changeset.name, sharedBy: 1, rootPath })).sharedHelpers).toMatchObject({ sharedBy: 1, links: 7 });

    // Deciding the helper's links none, on record: the staged ones are unstaged, and later runs don't stage them.
    clearModelCache();
    const decided = ok(
      await handler({
        changeset: first.changeset.name,
        confirm: true, decide: [{ relationship: { source: HELPER, predicate: "realizes" }, as: "none", reason: "a shared helper, not any one service's behaviour", keep: true, name: "json-result-is-shared" }],
        verbose: true,
        rootPath,
      })
    );
    expect(decided.decide.results[0]).toMatchObject({ status: "kept", relationships: 7 });
    expect(decided.unstagedByRule).toMatchObject({ relationships: 7 });
    const left = (await changesetOf(first.changeset.id)).changes.filter((c) => c.type === "relationship-add").map((c) => c.elementId);
    // "tool1Handler" breaks after the digit (#1184): tool1-handler.
    expect(left).toEqual(["application.applicationfunction.build-plan::realizes::application.applicationservice.tool1-handler"]);
    clearModelCache();
    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: first.changeset.name, rootPath }));
    expect(again.staged.relationships).toBe(0);
    expect(again.rules.decided.items.filter((r: any) => r.rule !== "suggestion")).toEqual([expect.objectContaining({ rule: "json-result-is-shared", relationships: 7 })]);
    // A rule that only left links out decided something (#2821).
    expect(again.interpret.keptRules).toEqual([expect.objectContaining({ rule: "json-result-is-shared", relationships: 7 })]);
    expect(again.interpret.keptRules[0].decidedNothing).toBeUndefined();
  }, SLOW);
});

describe("codebase_extract intent and plan coverage", () => {
  it("creates the changeset with the confirmed intent, even when the run stages nothing", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    const run = ok(await handler({ changeset: "bootstrap-app", intent: "Bring the application layer in from the code.", rootPath }));
    expect(run.changeset).toMatchObject({ name: "bootstrap-app", created: true, active: true, purpose: "bootstrap" });
    const changeset = await changesetOf(run.changeset.id);
    expect(changeset.description).toBe("Bring the application layer in from the code.");
    expect(changeset.changes).toHaveLength(0);
    // Without intent a run that stages nothing creates nothing, as before.
    const other = ok(await handler({ changeset: "another", rootPath }));
    expect(other.changeset).toBeNull();
  }, SLOW);

  it("in a verify run, lists the planned elements with no as-built candidate staged, with their cards", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Add the planner.", rootPath }));
    ok(
      await modelAddHandler({
        elements: [
          { layer: "application", type: "applicationcomponent", name: "Planner", attributes: { type: "internal" }, sourceFile: "src/app/plan.ts" },
          { layer: "application", type: "applicationfunction", name: "buildPlan" },
          { layer: "application", type: "applicationfunction", name: "undoPlan" },
          { layer: "motivation", type: "goal", name: "Plans are reviewable" },
        ],
        rootPath,
      })
    );
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", changeset: "plan-the-planner-as-built", rootPath }));
    // The goal is intent, not code: it is not in the coverage.
    expect(run.planCoverage).toMatchObject({ plan: "plan-the-planner", total: 3, staged: 0, candidates: 3, none: 0 });
    const items = run.planCoverage.items.items;
    expect(items.map((i: any) => [i.planned, i.status])).toEqual([
      ["application.applicationcomponent.planner", "candidates"],
      ["application.applicationfunction.build-plan", "candidates"],
      // No code and no card of its name: the cards the range changed that may be its type (#2106).
      ["application.applicationfunction.undo-plan", "candidates"],
    ]);
    expect(items[0].candidates.map((c: any) => c.symbol).sort()).toEqual(["PlanOptions", "applyPlan", "buildPlan", "pluralize", "tally"]);
    expect(items[1].candidates.map((c: any) => c.symbol)).toEqual(["buildPlan"]);
    expect(run.next.find((s: string) => s.includes("planCoverage"))).toContain("3 are candidates and 0 have none");

    // Staging the card that is the planned function covers it.
    const card = items[1].candidates[0].cardId;
    const staged = ok(await handler({ changeset: "plan-the-planner-as-built", confirm: true, decide: [{ card, as: "application.applicationfunction", reason: "the planned function" }], rootPath }));
    expect(staged.planCoverage).toMatchObject({ total: 3, staged: 1, candidates: 2, none: 0 });
  }, SLOW);

  it("counts the plan coverage in a compact answer to a call that decides, and lists it on request (#2720)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Add the planner.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan" }, { layer: "application", type: "applicationfunction", name: "undoPlan" }], rootPath }));
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    const args = { changeset: "planner-as-built", confirm: true as const, rootPath };
    const decide = [{ card: "applyPlan", as: "application.applicationfunction", reason: "a step" }];
    const run = ok(await handler({ ...args, since: "main", decide }));
    expect(run.planCoverage).toEqual({ plan: "plan-the-planner", total: 2, staged: 0, candidates: 2, none: 0, more: expect.stringContaining('list: "planCoverage"') });
    const listed = ok(await handler({ changeset: "planner-as-built", list: "planCoverage", rootPath }));
    expect(listed.items.map((i: any) => i.planned)).toEqual(["application.applicationfunction.build-plan", "application.applicationfunction.undo-plan"]);
    const full = ok(await handler({ ...args, since: "main", decide, detail: "full" }));
    expect(full.planCoverage.items.items).toHaveLength(2);
  }, SLOW);

  it("says of a planned update whether the range changed the element's code, not that it has none (#2720)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts", "src/app/plan.test.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"], ["src/app/plan.test.ts", "all"]]) };
    const element = (name: string, sourceFile: string, sourceSymbol: string) => ({ layer: "application", type: "applicationfunction", name, attributes: {}, sourceFile, sourceSymbol, sourceProvenance: "extracted" });
    await addToBase(element("buildPlan", "src/app/plan.ts", "buildPlan"));
    await addToBase(element("loadPlan", "src/app/load.ts", "loadPlan"));
    ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Change the planner.", rootPath }));
    for (const id of ["application.applicationfunction.build-plan", "application.applicationfunction.load-plan"]) ok(await modelUpdateHandler({ id, description: "Takes options.", rootPath }));
    clearModelCache();
    const run = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", changeset: "planner-as-built", detail: "full", rootPath }));
    expect(run.planCoverage).toMatchObject({ total: 2, staged: 0, candidates: 1, none: 1 });
    const [built, loaded] = run.planCoverage.items.items;
    expect(built).toMatchObject({ planned: "application.applicationfunction.build-plan", op: "update", status: "candidates", codeChanged: true, candidates: [] });
    expect(built.reason).toContain("the range changed its code");
    expect(loaded).toMatchObject({ planned: "application.applicationfunction.load-plan", op: "update", status: "none", reason: expect.stringContaining("did not change its code") });
    // A narrower pass that reads another file leaves what the run that read them said.
    clearModelCache();
    const narrow = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", changeset: "planner-as-built", files: ["src/app/plan.test.ts"], detail: "full", rootPath }));
    expect(narrow.planCoverage.items.items).toEqual(run.planCoverage.items.items);
    // A "none" said before the range reached the file is not carried: it may not hold now.
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts", "src/app/plan.test.ts", "src/app/load.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"], ["src/app/plan.test.ts", "all"], ["src/app/load.ts", "all"]]) };
    clearModelCache();
    const later = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", changeset: "planner-as-built", files: ["src/app/plan.test.ts"], detail: "full", rootPath }));
    expect(later.planCoverage.items.items[1]).toMatchObject({ status: "none", reason: expect.stringContaining("limited to other files") });
  }, SLOW);

  it("does not say an update's code is unchanged when the range deleted its file, or the run didn't read it (#2720)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts", "src/app/load.ts"]), deleted: new Map([["src/app/old.ts", null]]), hunks: new Map([["src/app/plan.ts", "all"], ["src/app/load.ts", "all"]]) };
    const element = (name: string, sourceFile: string) => ({ layer: "application", type: "applicationfunction", name, attributes: {}, sourceFile, sourceSymbol: name, sourceProvenance: "extracted" });
    await addToBase(element("oldPlan", "src/app/old.ts"));
    await addToBase(element("loadPlan", "src/app/load.ts"));
    ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Change the planner.", rootPath }));
    for (const id of ["application.applicationfunction.old-plan", "application.applicationfunction.load-plan"]) ok(await modelUpdateHandler({ id, description: "Takes options.", rootPath }));
    clearModelCache();
    const run = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", files: ["src/app/plan.ts", "src/app/old.ts"], changeset: "planner-as-built", detail: "full", rootPath }));
    const byId = new Map<string, any>(run.planCoverage.items.items.map((i: any) => [i.planned, i]));
    expect(byId.get("application.applicationfunction.old-plan")).toMatchObject({ status: "candidates", codeChanged: true });
    expect(byId.get("application.applicationfunction.load-plan")).toMatchObject({ status: "none", reason: expect.stringContaining("limited to other files") });
  }, SLOW);

  it("lists each planned element once after a narrower run (#2720)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts", "src/app/plan.test.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"], ["src/app/plan.test.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Add the planner.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan" }, { layer: "application", type: "applicationfunction", name: "undoPlan" }, { layer: "testing", type: "testcasesketch", name: "plans", attributes: { status: "implemented" } }], rootPath }));
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    const args = { changeset: "planner-as-built", confirm: true as const, rootPath };
    const listedIds = async () => ok(await handler({ changeset: "planner-as-built", list: "planCoverage", rootPath })).items.map((i: any) => i.planned).sort();
    ok(await handler({ ...args, since: "main", decide: [{ card: "buildPlan", as: "application.applicationfunction", reason: "planned" }] }));
    const narrow = ok(await handler({ ...args, files: ["src/app/plan.test.ts"], detail: "full" }));
    expect(narrow.planCoverage).toMatchObject({ total: 3, staged: 1, candidates: 1, none: 1 });
    const listed = ok(await handler({ changeset: "planner-as-built", list: "planCoverage", rootPath }));
    expect(listed.items.map((i: any) => [i.planned, i.status])).toEqual([
      ["application.applicationfunction.undo-plan", "candidates"],
      ["testing.testcasesketch.plans", "none"],
      ["application.applicationfunction.build-plan", "staged"],
    ]);
    // A pass over fewer layers keeps the rows of the others.
    ok(await handler({ ...args, files: ["src/app/plan.test.ts"], layers: ["application"], detail: "full" }));
    expect(await listedIds()).toEqual(["application.applicationfunction.build-plan", "application.applicationfunction.undo-plan", "testing.testcasesketch.plans"]);
    // Taken out of the plan, it is out of the list too, narrower run or not.
    ok(await changesetActivateHandler({ changeset: "plan-the-planner", rootPath }));
    ok(await changesetUnstageHandler({ elementId: "application.applicationfunction.undo-plan", rootPath }));
    clearModelCache();
    ok(await handler({ ...args, files: ["src/app/plan.test.ts"], detail: "full" }));
    expect(await listedIds()).toEqual(["application.applicationfunction.build-plan", "testing.testcasesketch.plans"]);
  }, SLOW);

  it("plan coverage does not take another function of the file for a symbol still declared (#2693)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Add the planner.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan", sourceFile: "src/app/plan.ts", sourceSymbol: "buildPlan", sourceProvenance: "extracted" }], rootPath }));
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    // Only applyPlan is staged: buildPlan is still declared beside it, so applyPlan is not its build.
    await mkdir(join(rootPath, "src", "app"), { recursive: true });
    await writeFile(join(rootPath, "src", "app", "plan.ts"), "export function buildPlan() {}\nexport function applyPlan() {}\n");
    const run = ok(await handler({ since: "main", changeset: "plan-the-planner-as-built", confirm: true, decide: [{ card: "applyPlan", as: "application.applicationfunction", reason: "a step" }], rootPath }));
    expect(run.planCoverage).toMatchObject({ total: 1, staged: 0, candidates: 1 });
  }, SLOW);

  it("plan: compares with the named plan and leaves the active changeset alone (#1352)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    const plan = ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Add the planner.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan" }], rootPath }));
    const other = ok(await changesetCreateHandler({ name: "other-work", description: "Something else.", rootPath }));
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    const manager = () => new StagingAreaManager(rootPath);
    expect(await manager().getActiveId()).toBe(other.id);

    const run = ok(await handler({ detail: "full", since: "main", plan: "plan-the-planner", changeset: "planner-as-built", confirm: true, decide: [{ card: "applyPlan", as: "application.applicationfunction", reason: "a step" }], rootPath }));
    expect(run.planCoverage).toMatchObject({ plan: "plan-the-planner", total: 1 });
    // The as-built changeset is a verification record naming that plan, and it is not active.
    expect(run.changeset).toMatchObject({ name: "planner-as-built", created: true, active: false, purpose: "verification" });
    expect(await manager().getActiveId()).toBe(other.id);
    const saved = await manager().load(run.changeset.id);
    expect(saved!.verifies).toBe(plan.id);
    expect(run.next[0]).toContain("is not active");
    expect(run.stillActive).toEqual({ id: other.id, name: "other-work" });
    expect(run.next.join(" ")).toContain(`changeset: "${plan.id}" and against: {changeset: "${run.changeset.id}"}`);

    // A later run into that changeset keeps the plan and still leaves the active changeset alone.
    ok(await handler({ changeset: "planner-as-built", rootPath }));
    expect(await manager().getActiveId()).toBe(other.id);

    // A plan that is not a changeset, or is not staged, is refused; so is plan with no since.
    expect(fail(await handler({ since: "main", plan: "no-such-plan", rootPath })).error).toContain("not a changeset");
    expect(fail(await handler({ plan: "plan-the-planner", rootPath })).error).toContain("no since");
  }, SLOW);

  it("plan: says the plan itself is still active when it was (#1761)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    const plan = ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Add the planner.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan" }], rootPath }));
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    const manager = new StagingAreaManager(rootPath);
    expect(await manager.getActiveId()).toBe(plan.id);

    const run = ok(await handler({ detail: "full", since: "main", plan: "plan-the-planner", changeset: "planner-as-built", confirm: true, decide: [{ card: "applyPlan", as: "application.applicationfunction", reason: "a step" }], rootPath }));
    expect(await manager.getActiveId()).toBe(plan.id);
    expect(run.changeset).toMatchObject({ name: "planner-as-built", active: false });
    expect(run.plan).toEqual({ id: plan.id, name: "plan-the-planner" });
    expect(run.stillActive).toEqual({ id: plan.id, name: "plan-the-planner" });
    expect(run.next[0]).toContain(`'plan-the-planner' (${plan.id}) still is`);
  }, SLOW);

  it("plan coverage pairs by source file and symbol, as changeset_verify does (#1323)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-the-planner", description: "Add the planner.", rootPath }));
    // Named differently from the symbol, but carrying its source reference.
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "Assemble the plan", sourceFile: "src/app/plan.ts", sourceSymbol: "buildPlan" }], rootPath }));
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", changeset: "planner-as-built", rootPath }));
    const card = run.planCoverage.items.items[0].candidates.find((c: any) => c.symbol === "buildPlan").cardId;
    const staged = ok(await handler({ changeset: "planner-as-built", confirm: true, decide: [{ card, as: "application.applicationfunction", reason: "the planned function" }], rootPath }));
    expect(staged.planCoverage).toMatchObject({ total: 1, staged: 1, candidates: 0, none: 0 });
  }, SLOW);
});

describe("codebase_extract relationships: a file's other symbols count as its element (#1162, #1181)", () => {
  const javaQn = (file: string, ...names: string[]) => `${P}.${file.replace(/\.java$/, "").replace(/\//g, ".")}.${names.join(".")}`;
  const WS = "src/net/WebSocketClient.java";
  const ORDERS = "src/orders/Orders.java";
  const PANEL = "src/ui/Panel.java";
  const testMethod = (file: string, cls: string, name: string): FakeNode => ({
    label: "Method",
    name,
    qualified_name: javaQn(file, cls, name),
    file_path: file,
    parent_class: javaQn(file, cls),
    start_line: 10,
    end_line: 18,
    source: `@Test\nvoid ${name}() {\n}`,
    decorators: ["@Test"],
  });

  function wiredProject(): FakeProject {
    const p: FakeProject = { nodes: [], edges: [] };
    p.nodes.push(
      { label: "Class", name: "WebSocketClient", qualified_name: javaQn(WS, "WebSocketClient"), file_path: WS, start_line: 1, end_line: 80, source: "public class WebSocketClient {\n}" },
      { label: "Method", name: "connect", qualified_name: javaQn(WS, "WebSocketClient", "connect"), file_path: WS, parent_class: javaQn(WS, "WebSocketClient"), start_line: 10, end_line: 20, source: "public void connect() {\n}" },
      { label: "Class", name: "Orders", qualified_name: javaQn(ORDERS, "Orders"), file_path: ORDERS, start_line: 1, end_line: 40, source: "public class Orders {\n}" },
      { label: "Method", name: "total", qualified_name: javaQn(ORDERS, "Orders", "total"), file_path: ORDERS, parent_class: javaQn(ORDERS, "Orders"), start_line: 5, end_line: 9, source: "private int total() {\n}" },
      { label: "Class", name: "Panel", qualified_name: javaQn(PANEL, "Panel"), file_path: PANEL, start_line: 1, end_line: 40, source: "public class Panel {\n}" },
      { label: "Function", name: "tally", qualified_name: javaQn(ORDERS, "tally"), file_path: ORDERS, start_line: 50, end_line: 60, source: "static int tally() {\n}" },
      testMethod("src/test/net/WsTests.java", "WsTests", "testConnect"),
      testMethod("src/test/orders/OrdersTest.java", "OrdersTest", "testEmptyOrder"),
      testMethod("src/test/misc/MiscTests.java", "MiscTests", "testNothingInParticular")
    );
    p.edges.push(
      // The test constructs the client and calls a member of it.
      { type: "USAGE", from: javaQn("src/test/net/WsTests.java", "WsTests", "testConnect"), to: javaQn(WS, "WebSocketClient") },
      { type: "CALLS", from: javaQn("src/test/net/WsTests.java", "WsTests", "testConnect"), to: javaQn(WS, "WebSocketClient", "connect") },
      // The panel calls a helper of the orders file that has no element of its own.
      { type: "CALLS", from: javaQn(PANEL, "Panel"), to: javaQn(ORDERS, "tally") }
    );
    return p;
  }

  it("links a helper's caller to the file's element, a test to the implementing element, and a test file to the file it is named after", async () => {
    const component = (name: string, file: string, symbol: string) => ({ layer: "application", type: "applicationcomponent", name, attributes: { type: "internal" }, sourceFile: file, sourceSymbol: symbol });
    ok(
      await modelAddHandler({
        elements: [
          // The service that implements the client is named after the exported instance; a security element cites the class.
          { layer: "application", type: "applicationservice", name: "web socket client", attributes: { serviceType: "synchronous" }, sourceFile: WS, sourceSymbol: "websocketClient" },
          { layer: "security", type: "secureresource", name: "web socket channel", attributes: { resource: "websocket", type: "api" }, sourceFile: WS, sourceSymbol: "WebSocketClient" },
          component("Orders", ORDERS, "Orders"),
          component("Panel", PANEL, "Panel"),
        ],
        rootPath,
      })
    );
    clearModelCache();
    const handler = createCodebaseExtractHandler(harness(wiredProject()).deps);
    const run = ok(await handler({ acceptLinks: [{ all: true }], pageSize: 50, rootPath }));
    const rels = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "relationship-add");
    const keys = rels.map((c) => c.elementId);
    const T = "testing.testcasesketch";
    // The helper has no element: its caller uses the element that owns the helper's file.
    expect(keys).toContain("application.applicationcomponent.panel::uses::application.applicationcomponent.orders");
    // The test exercises the class a security element cites: it tests the service that implements it.
    expect(keys).toContain(`${T}.ws-tests-test-connect::tests::application.applicationservice.web-socket-client`);
    expect(keys.some((k) => k.includes("security.secureresource"))).toBe(false);
    // No call reaches an element, but the test file is named after Orders.java: inferred, and marked.
    const inferred = rels.find((c) => c.elementId === `${T}.orders-test-test-empty-order::tests::application.applicationcomponent.orders`);
    expect(inferred?.origin).toEqual({ by: "agent", suggestedBy: "edge:TEST_FILE_NAME" });
    // What is still unwired is reported by file.
    expect(run.testLinks).toMatchObject({ inferredFromFileName: 1, unwired: { cases: 1 } });
    expect(run.testLinks.unwired.files.items).toEqual([{ file: "src/test/misc/MiscTests.java", cases: 1 }]);

    // A test case someone wired by hand is left alone: no second, inferred link.
    clearModelCache();
    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: run.changeset.name, rootPath }));
    expect(again.staged.relationships).toBe(0);
  }, SLOW);
});

describe("codebase_extract lists: nothing is shortened without its total and the call for the rest", () => {
  it("pages candidate deletes past the default, and the pages together are the whole list", async () => {
    ok(
      await modelAddHandler({
        elements: Array.from({ length: 130 }, (_, i) => ({
          layer: "application",
          type: "applicationcomponent",
          name: `Removed${i}`,
          attributes: { type: "internal" },
          sourceFile: `src/removed/Removed${i}.ts`,
          sourceSymbol: `Removed${i}`,
        })),
        rootPath,
      })
    );
    clearModelCache();
    const handler = createCodebaseExtractHandler(harness({ nodes: [fn("src/app/plan.ts", "buildPlan", 1)], edges: [] }).deps);
    const run = ok(await handler({ rootPath }));
    expect(run.candidateDeletes.total).toBe(130);
    expect(run.candidateDeletes.returned).toBeLessThan(130);
    expect(run.candidateDeletes.more).toContain('list: "candidateDeletes"');
    const ids: string[] = [];
    let offset = 0;
    for (;;) {
      const read = ok(await handler({ list: "candidateDeletes", limit: 50, offset, rootPath }));
      expect(read.total).toBe(130);
      ids.push(...read.items.map((d: any) => d.id));
      if (read.nextOffset === undefined) break;
      expect(read.more).toContain(`offset: ${read.nextOffset}`);
      offset = read.nextOffset;
    }
    expect(ids).toHaveLength(130);
    expect(new Set(ids).size).toBe(130);
  }, SLOW);
});

describe("codebase_extract output and decide (CLI 0.9.0)", () => {
  const NOT_TESTS = { name: "not-tests", where: { files: "src/test/" }, as: "none", reason: "test helpers are not product code" };

  it("a none rule decides what Tier 0 only suggested, and says so at the top (#1424, #1492)", async () => {
    const handler = createCodebaseExtractHandler(harness(springProject()).deps);
    const kept = ok(await handler({ preview: true, confirm: true, decide: [NOT_TESTS], verbose: true, rootPath }));
    // Not only a nested count: the answer leads with the rule, the count and the type.
    expect(Object.keys(kept).indexOf("ruleWarnings")).toBeLessThan(Object.keys(kept).indexOf("budget"));
    expect(kept.ruleWarnings).toEqual([
      expect.stringContaining("Rule 'not-tests' decided 1 symbol(s) are not elements that Tier 0 or the node mapping suggested as elements (testing.testcasesketch: 1)"),
    ]);
    expect(kept.ruleWarnings[0]).toContain("would not be staged");
    expect(kept.decide.results[0]).toMatchObject({ status: "would-apply", notElements: 1, tier0Overridden: 1 });
    expect(kept.wouldStage.byLayer.testing).toBeUndefined();

    // overrideTier0 is read and ignored: the rule decides either way.
    const taken = ok(await handler({ preview: true, confirm: true, decide: [{ ...NOT_TESTS, overrideTier0: true }], verbose: true, rootPath }));
    expect(taken.decide.results[0]).toMatchObject({ status: "would-apply", notElements: 1, tier0Overridden: 1 });
    expect(taken.wouldStage.byLayer.testing).toBeUndefined();

    // Kept, the rule goes in the file without any key for Tier 0, and a later run applies it.
    const run = ok(await handler({ confirm: true, decide: [{ ...NOT_TESTS, keep: true }], rootPath }));
    expect(run.decide.counts).toEqual({ kept: 1 });
    expect(await readFile(projectRulesPath(rootPath), "utf-8")).not.toContain("overrideTier0");
    expect(run.ruleWarnings[0]).toContain("they are not staged");

    // A rule kept before CLI 0.10.0 with overrideTier0 still loads and behaves the same.
    await writeFile(
      projectRulesPath(rootPath),
      "version: 1\nrules:\n  - name: not-tests\n    where: { files: src/test/ }\n    as: none\n    reason: test helpers are not product code\n",
      "utf-8"
    );
    const old = ok(await handler({ changeset: "after-upgrade", rootPath }));
    expect(old.ruleWarnings).toEqual([expect.stringContaining("Rule 'not-tests' decided 1 symbol(s) are not elements")]);
    expect(old.staged.byLayer.testing).toBeUndefined();
  }, SLOW);

  it("a files reject leaves out cards an element names now and what except names, and says so (#1254)", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    // Modelled after the run, from its card: the run's cached cards still list it.
    ok(await modelAddHandler({ rootPath, layer: "application", type: "applicationfunction", name: "buildPlan", sourceFile: "src/app/plan.ts", sourceSymbol: "buildPlan", sourceProvenance: "extracted" } as any));
    clearModelCache();
    const rejected = ok(await handler({ reject: [{ files: "src/app/plan.ts", except: ["applyPlan"], reason: "the planner's helpers" }], verbose: true, rootPath }));
    expect(rejected.reject.results[0]).toMatchObject({ status: "recorded", recorded: 3, modelled: 1, excepted: 1 });
    expect(rejected.reject.leftOut).toContain("1 card(s) in the files named were left out");
    expect(rejected.reject.local).toContain("this worktree only");
    const keys = Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements).sort();
    expect(keys).toEqual(["src/app/plan.ts#PlanOptions", "src/app/plan.ts#pluralize", "src/app/plan.ts#tally"]);
    // except goes with files, and a kept files item can't carry it.
    const bad = ok(await handler({ reject: [{ card: "pad", except: ["x"], reason: "x" }, { files: "src/app/report.ts", except: ["pad"], keep: true, reason: "x" }, { card: "pad", reason: "local" }], rootPath }));
    expect(bad.reject.attention.map((a: any) => [a.index, a.status])).toEqual([[0, "malformed"], [1, "malformed"]]);
  }, SLOW);

  it("with a plan's decide in the same call, decide applies first and a files reject covers what it left; a card is decide's (#1394)", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const run = ok(
      await handler({
        confirm: true, decide: [
          { card: "src/app/plan.ts#buildPlan", as: "application.applicationfunction", reason: "the planner" },
          { card: "./src/app/plan.ts#applyPlan", as: "application.applicationfunction", reason: "applies a plan" },
        ],
        reject: [
          { files: "src/app/plan.ts", reason: "the rest of the planner is helpers" },
          { card: "src/app/plan.ts#buildPlan", reason: "a mistake" },
        ],
        verbose: true,
        rootPath,
      })
    );
    expect(run.decide.results.map((r: any) => r.status)).toEqual(["applied", "applied"]);
    expect(run.reject.results[0]).toMatchObject({ status: "recorded", recorded: 3 });
    expect(run.reject.results[1]).toMatchObject({ status: "decided" });
    const staged = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId).sort();
    expect(staged).toEqual(["application.applicationfunction.apply-plan", "application.applicationfunction.build-plan"]);
    const keys = Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements).sort();
    expect(keys).toEqual(["src/app/plan.ts#PlanOptions", "src/app/plan.ts#pluralize", "src/app/plan.ts#tally"]);
    expect(run.undecided.total).toBe(33);
    // A card item is found among this run's symbols when the last run's record doesn't list it.
    const later = ok(await handler({ changeset: "later", confirm: true, decide: [{ card: "src/app/report.ts#renderReport", as: "application.applicationfunction", reason: "the report" }], verbose: true, rootPath }));
    expect(later.decide.results[0]).toMatchObject({ status: "applied", id: "application.applicationfunction.render-report" });
  }, SLOW);

  it("a reject or clearRejected with preview records, clears and unstages nothing, and says would-record (#1322)", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    const run = ok(await handler({ confirm: true, decide: [EXPORTED_FUNCTIONS], rootPath }));
    const preview = ok(
      await handler({ preview: true, reject: [{ files: "design/**", reason: "prototypes" }, { card: "application.applicationfunction.build-plan", reason: "x" }], verbose: true, rootPath })
    );
    expect(preview.preview).toBe(true);
    expect(preview.message).toContain("Preview: nothing was recorded");
    expect(preview.reject.results.map((r: any) => r.status)).toEqual(["would-record", "would-record"]);
    expect(preview.reject.results[0].recorded).toBe(30);
    expect(preview.wouldUnstage.elements).toEqual(["application.applicationfunction.build-plan"]);
    expect(existsSync(decisionsFile())).toBe(false);
    const adds = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
    expect(adds).toContain("application.applicationfunction.build-plan");
    // With decide (a run preview), the reject items come back as would-record too, and nothing is unstaged.
    const runPreview = ok(await handler({ preview: true, confirm: true, decide: [LOCAL_FUNCTIONS], reject: [{ card: "application.applicationfunction.build-plan", reason: "x" }], verbose: true, rootPath }));
    expect(runPreview.reject.results[0].status).toBe("would-record");
    expect((await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId)).toContain("application.applicationfunction.build-plan");
    expect(existsSync(decisionsFile())).toBe(false);
  }, SLOW);

  it("keeps a reject as a rule, lists recorded decisions without a run, and a kept decide rule retires the records it covers (#1332)", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    // No run yet: the checkout's decisions are listed all the same.
    expect(ok(await handler({ list: "notElements", rootPath }))).toMatchObject({ list: "notElements", total: 0 });
    ok(await handler({ rootPath }));
    const kept = ok(await handler({ reject: [{ files: "design/**", reason: "prototypes", keep: true }, { card: "pad", reason: "a helper", keep: true }], verbose: true, rootPath }));
    expect(kept.reject.results.map((r: any) => r.status)).toEqual(["kept", "kept"]);
    const rulesText = await readFile(projectRulesPath(rootPath), "utf-8");
    expect(rulesText).toContain("files: design/**");
    expect(rulesText).toContain("symbol: ^pad$");
    expect(rulesText).not.toContain("overrideTier0");
    expect(existsSync(decisionsFile())).toBe(false);
    expect(kept.next.some((s: string) => s.includes("commit that file"))).toBe(true);

    // Recorded locally, then promoted: a kept decide rule over them retires the records.
    ok(await handler({ reject: [{ card: "tally", reason: "a helper" }, { card: "pluralize", reason: "a helper" }], rootPath }));
    expect(ok(await handler({ list: "notElements", rootPath })).total).toBe(2);
    const promoted = ok(await handler({ confirm: true, decide: [{ ...LOCAL_FUNCTIONS, name: "local-functions", keep: true }], verbose: true, rootPath }));
    expect(promoted.decide.results[0]).toMatchObject({ status: "kept", retired: 2 });
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toEqual([]);
    expect(await readFile(projectRulesPath(rootPath), "utf-8")).toContain("name: local-functions");
  }, SLOW);

  it("decide passes a type's required attributes, and says which a card lacks when it can't stage (#1380)", async () => {
    const h = harness();
    h.project.nodes.push(fn("src/ui/save.tsx", "SaveButton", 1));
    const handler = createCodebaseExtractHandler(h.deps);
    const BUTTONS = { name: "buttons", where: { name: "Button$" }, as: "ux.actioncomponent", reason: "a button" };
    const lacking = ok(await handler({ preview: true, confirm: true, decide: [BUTTONS], verbose: true, rootPath }));
    expect(lacking.decide.results[0].warnings[0]).toContain("need attributes the code can't give for ux.actioncomponent");
    expect(lacking.decide.results[0].requiredAttributes).toEqual({ "ux.actioncomponent": { type: "one of [button, link, menu, voice-command, icon-button]" } });
    const run = ok(await handler({ confirm: true, decide: [{ ...BUTTONS, attributes: { type: "button" }, keep: true }], verbose: true, rootPath }));
    expect(run.decide.results[0]).toMatchObject({ status: "kept", staged: 1 });
    const add = (await changesetOf(run.changeset.id)).changes.find((c) => c.type === "add" && c.elementId === "ux.actioncomponent.save-button");
    expect((add!.after as any).attributes).toMatchObject({ type: "button" });
    expect(await readFile(projectRulesPath(rootPath), "utf-8")).toContain("type: button");
  }, SLOW);

  it("reports every decide item that lacks attributes in the one answer (#1667)", async () => {
    const h = harness();
    h.project.nodes.push(fn("src/ui/save.tsx", "SaveButton", 1), fn("src/ui/open.tsx", "OpenLink", 1));
    const handler = createCodebaseExtractHandler(h.deps);
    const answer = ok(
      await handler({
        preview: true,
        confirm: true, decide: [
          { name: "buttons", where: { name: "Button$" }, as: "ux.actioncomponent", reason: "a button" },
          { name: "links", where: { name: "Link$" }, as: "ux.actioncomponent", reason: "a link" },
        ],
        verbose: true,
        rootPath,
      })
    );
    // Both items name what they lack in this one answer, so one resend fixes them all.
    expect(answer.decide.results.map((r: any) => r.warnings[0])).toEqual([
      expect.stringContaining("need attributes the code can't give for ux.actioncomponent"),
      expect.stringContaining("need attributes the code can't give for ux.actioncomponent"),
    ]);
    expect(answer.decide.results.every((r: any) => r.requiredAttributes["ux.actioncomponent"])).toBe(true);
  }, SLOW);

  it("names a card by file#symbol whole, a # in the symbol included", () => {
    const cards = [
      { cardId: "a", file: "src/foo.ts", symbol: "Foo.#bar", label: "Method", qualifiedName: "p.src.foo.Foo.#bar" },
      { cardId: "b", file: "src/foo.ts", symbol: "Foo.baz", label: "Method", qualifiedName: "p.src.foo.Foo.baz" },
    ];
    expect(cardsNamed(cards, "src/foo.ts#Foo.#bar").map((c) => c.cardId)).toEqual(["a"]);
    expect(cardsNamed(cards, "./src/foo.ts#Foo.#bar").map((c) => c.cardId)).toEqual(["a"]);
    expect(cardsNamed(cards, "Foo.baz").map((c) => c.cardId)).toEqual(["b"]);
  });

  it("states a candidate list cards share once, and groups a view's page by file (#1298)", async () => {
    const shared = sharedCandidateLists([
      { cardId: "a", candidates: ["data-model.objectschema", "application.dataobject"] },
      { cardId: "b", candidates: ["data-model.objectschema", "application.dataobject"] },
      { cardId: "c", candidates: ["api.operation"] },
      { cardId: "d", candidates: ["api.operation"] },
    ]);
    expect(shared.candidateLists).toEqual({ L1: ["data-model.objectschema", "application.dataobject"] });
    expect(shared.items).toEqual([
      { cardId: "a", candidateList: "L1" },
      { cardId: "b", candidateList: "L1" },
      { cardId: "c", candidates: ["api.operation"] },
      { cardId: "d", candidates: ["api.operation"] },
    ]);

    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const byFile = ok(await handler({ view: { files: "src/**" }, groupBy: "file", pageSize: 50, rootPath }));
    expect(byFile.undecided.items).toBeUndefined();
    expect(byFile.undecided.byFile.map((g: any) => [g.path, g.items.length])).toEqual([
      ["src/app/plan.ts", 5],
      ["src/app/report.ts", 3],
    ]);
    expect(byFile.undecided.byFile[0].items[0].file).toBeUndefined();
  }, SLOW);

  it("decide with view answers with that view's page of the cards left (#1350)", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const run = ok(await handler({ confirm: true, decide: [NOT_PRODUCT], view: { files: "src/**" }, pageSize: 3, rootPath }));
    expect(run.decide.counts).toEqual({ applied: 1 });
    expect(run.undecided).toMatchObject({ total: 8, page: 1, pages: 3, ofAll: 8 });
    expect(run.undecided.items).toHaveLength(3);
    expect(run.undecided.more).toContain('view: {"files":"src/**"}, page: 2');
    // The next page is a read of what the run left.
    const next = ok(await handler({ view: { files: "src/**" }, page: 2, pageSize: 3, rootPath }));
    expect(next.undecided.items).toHaveLength(3);
  }, SLOW);
});

describe("codebase_extract reject, keep and the files path (PR 1453 review)", () => {
  const ADR = { qualified_name: "proj.docs.adr.0001-use-sqlite", file_path: "docs/adr/0001-use-sqlite.md", adr_id: "ADR-1", title: "Use SQLite", status: "accepted" };

  it("records a decision record's card in the checkout when a kept reject names it, and says why (#1332)", async () => {
    const h = harness();
    h.project.adrs = [ADR];
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ rootPath }));
    expect(run.documentation?.decisionRecords?.cards ?? 0).toBeGreaterThan(0);
    const kept = ok(await handler({ reject: [{ files: "docs/**", reason: "decisions are modelled by hand", keep: true }], verbose: true, rootPath }));
    expect(kept.reject.results[0]).toMatchObject({ status: "recorded", recorded: 1, recordedLocally: 1 });
    expect(kept.reject.results[0].notKept).toContain("a decision record's card");
    // No rule that would hold nothing; the card is recorded, so the next run leaves it out.
    expect(existsSync(projectRulesPath(rootPath))).toBe(false);
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toEqual(["docs/adr/0001-use-sqlite.md#ADR-1"]);
    const again = ok(await handler({ changeset: "again", rootPath }));
    expect(again.documentation?.decisionRecords?.cards ?? 0).toBe(0);
  }, SLOW);

  it("keeps a card on a path with glob characters as a rule that names that path, and the rule holds in another checkout", async () => {
    const h = harness();
    h.project.nodes.push(fn("app/users/[id]/page.tsx", "UserPage", 1));
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    const kept = ok(await handler({ reject: [{ card: "app/users/[id]/page.tsx#UserPage", reason: "a route page, modelled as a UX view", keep: true }], verbose: true, rootPath }));
    expect(kept.reject.results[0].status).toBe("kept");
    // The file exactly, not as a glob: [id] doesn't stand for i or d.
    expect(await readFile(projectRulesPath(rootPath), "utf-8")).toContain("file: app/users/[id]/page.tsx");
    await rm(join(rootPath, ".dr", "analyzers", "extract"), { recursive: true, force: true });
    const later = ok(await handler({ changeset: "later", view: {}, confirm: true, decide: [NOT_PRODUCT], pageSize: 50, rootPath }));
    expect(later.undecided.items.map((c: any) => c.symbol)).not.toContain("UserPage");
    expect(later.rules.decided.items.find((r: any) => r.rule === kept.reject.results[0].rule)).toMatchObject({ notElements: 1 });
  }, SLOW);

  it("a kept card reject holds on the next run: what Tier 0 staged is not staged again", async () => {
    const handler = createCodebaseExtractHandler(harness(springProject()).deps);
    const first = ok(await handler({ rootPath }));
    expect(first.staged.byLayer.testing).toMatchObject({ adds: 1 });
    const kept = ok(await handler({ reject: [{ card: "OwnerTests.testShowOwner", reason: "a smoke test, not a case", keep: true }], verbose: true, rootPath }));
    expect(kept.reject.results[0].status).toBe("kept");
    expect(kept.unstaged.items).toHaveLength(1);
    const rules = await readFile(projectRulesPath(rootPath), "utf-8");
    expect(rules).not.toContain("overrideTier0");
    await rm(join(rootPath, ".dr", "analyzers", "extract"), { recursive: true, force: true });
    const later = ok(await handler({ changeset: "later", rootPath }));
    expect(later.staged.byLayer.testing).toBeUndefined();
    expect(later.ruleWarnings[0]).toContain("decided 1 symbol(s) are not elements that Tier 0 or the node mapping suggested");
  }, SLOW);

  it("refuses keep for a card with no file, and records it in the checkout with why", async () => {
    const h = harness();
    h.project.nodes.push({ label: "Route", name: "__route__GET__/api/x", qualified_name: "__route__GET__/api/x", file_path: "", method: "GET" } as FakeNode);
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    const routes = ok(await handler({ view: { kind: "unhandled-route" }, rootPath })).undecided.items;
    expect(routes).toHaveLength(1);
    const kept = ok(await handler({ reject: [{ card: routes[0].cardId, reason: "a URL tests call", keep: true }], verbose: true, rootPath }));
    expect(kept.reject.results[0]).toMatchObject({ status: "recorded", recordedLocally: 1 });
    expect(kept.reject.results[0].notKept).toContain("no file");
    expect(existsSync(projectRulesPath(rootPath))).toBe(false);
  }, SLOW);

  it("a files reject leaves out the cards this call's decide items decided but couldn't stage, and a typo in except records nothing", async () => {
    const h = harness();
    h.project.nodes.push(fn("src/ui/save.tsx", "SaveButton", 1), local("src/ui/save.tsx", "noop", 10));
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    const BUTTONS = { name: "buttons", where: { name: "Button$" }, as: "ux.actioncomponent", reason: "a button" };
    const run = ok(await handler({ confirm: true, decide: [BUTTONS], reject: [{ files: "src/ui/save.tsx", reason: "helpers" }], verbose: true, rootPath }));
    expect(run.reject.results[0]).toMatchObject({ status: "recorded", recorded: 1, decided: 1 });
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toEqual(["src/ui/save.tsx#noop"]);
    // Sent again with attributes, the card is still a card, and stages.
    const retry = ok(await handler({ confirm: true, decide: [{ ...BUTTONS, attributes: { type: "button" } }], verbose: true, rootPath }));
    expect(retry.decide.results[0]).toMatchObject({ status: "applied", staged: 1 });

    // Kept, the same files item writes no rule: a none rule on the file would beat the typed item sent again.
    const h2 = harness();
    h2.project.nodes.push(fn("src/ui/save.tsx", "SaveButton", 1), local("src/ui/save.tsx", "noop", 10));
    await rm(join(rootPath, ".dr", "analyzers", "extract"), { recursive: true, force: true });
    const handler2 = createCodebaseExtractHandler(h2.deps);
    ok(await handler2({ changeset: "keep-try", rootPath }));
    const keptRun = ok(await handler2({ changeset: "keep-try", confirm: true, decide: [BUTTONS], reject: [{ files: "src/ui/save.tsx", reason: "helpers", keep: true }], verbose: true, rootPath }));
    expect(keptRun.reject.results[0]).toMatchObject({ status: "recorded", recorded: 1, decided: 1, recordedLocally: 1 });
    expect(keptRun.reject.results[0].notKept).toContain("this call's decide items decided");
    expect(existsSync(projectRulesPath(rootPath))).toBe(false);
    const keptRetry = ok(await handler2({ changeset: "keep-try", confirm: true, decide: [{ ...BUTTONS, attributes: { type: "button" } }], verbose: true, rootPath }));
    expect(keptRetry.decide.results[0]).toMatchObject({ status: "applied", staged: 1 });

    // A typo in except: the item records nothing and says which entry named no card.
    const typo = ok(await handler({ reject: [{ files: "src/app/report.ts", except: ["renderReprot"], reason: "x" }, { card: "pad", reason: "a helper" }], verbose: true, rootPath }));
    expect(typo.reject.results[0]).toMatchObject({ status: "no-match" });
    expect(typo.reject.results[0].reason).toContain("renderReprot");
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).not.toContain("src/app/report.ts#renderReport");
  }, SLOW);

  it("an except entry naming a card this call's decide staged is satisfied, and the rest is recorded (#1692)", async () => {
    const h = harness();
    h.project.nodes.push(fn("src/ui/save.tsx", "SaveButton", 1), local("src/ui/save.tsx", "noop", 10));
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ changeset: "except-try", rootPath }));
    const cards = ok(await handler({ changeset: "except-try", view: { files: "src/ui/save.tsx" }, rootPath })).undecided.items as Array<{ cardId: string; symbol: string }>;
    const button = cards.find((c) => c.symbol === "SaveButton")!;
    const result = ok(
      await handler({
        changeset: "except-try",
        confirm: true, decide: [{ card: button.cardId, as: "ux.actioncomponent", attributes: { type: "button" }, reason: "a button" }],
        reject: [{ files: "src/ui/save.tsx", except: [button.cardId], reason: "helpers" }],
        verbose: true,
        rootPath,
      })
    );
    expect(result.reject.results[0]).toMatchObject({ status: "recorded", recorded: 1 });
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toEqual(["src/ui/save.tsx#noop"]);
  }, SLOW);

  it("acceptLinks and reject go in one run (#1641)", async () => {
    const h = harness();
    h.project.nodes.push(fn("src/ui/save.tsx", "SaveButton", 1), local("src/ui/save.tsx", "noop", 10));
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ changeset: "accept-try", rootPath }));
    const result = ok(await handler({ changeset: "accept-try", acceptLinks: [{ all: true }], reject: [{ card: "noop", reason: "a helper" }], verbose: true, rootPath }));
    expect(result.reject.results[0]).toMatchObject({ status: "recorded" });
  }, SLOW);

  it("marks the cards the plan's elements name, lists them by view, and a files reject leaves them to the plan (#1394)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-step-2", description: "Step 2.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan", sourceFile: "src/app/plan.ts", sourceSymbol: "buildPlan" }], rootPath } as any));
    clearModelCache();
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", changeset: "plan-step-2-as-built", rootPath }));
    expect(run.undecided.planned).toBe(1);
    expect(run.next.some((s: string) => s.includes("are code an element of the plan names (card.planned"))).toBe(true);
    const planned = ok(await handler({ view: { planned: true }, rootPath })).undecided.items;
    expect(planned.map((c: any) => [c.symbol, c.planned])).toEqual([["buildPlan", "application.applicationfunction.build-plan"]]);
    // Kept, the item would write a rule on the file that takes the planned card from the next run on:
    // no rule is written, the other cards are recorded here, and the item says why.
    const kept = ok(await handler({ reject: [{ files: "src/app/plan.ts", reason: "helpers", keep: true }], verbose: true, rootPath }));
    expect(kept.reject.results[0]).toMatchObject({ status: "recorded", recorded: 4, planned: 1, recordedLocally: 4 });
    expect(kept.reject.results[0].notKept).toContain("1 card(s) the plan names");
    expect(existsSync(projectRulesPath(rootPath))).toBe(false);
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toHaveLength(4);
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).not.toContain("src/app/plan.ts#buildPlan");
    ok(await handler({ clearRejected: true, rootPath }));
    const rejected = ok(await handler({ reject: [{ files: "src/app/plan.ts", reason: "helpers" }], verbose: true, rootPath }));
    expect(rejected.reject.results[0]).toMatchObject({ status: "recorded", recorded: 4, planned: 1 });
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).not.toContain("src/app/plan.ts#buildPlan");
  }, SLOW);

  it("a preview writes no rule and retires no record; clearRejected with preview says wouldClear", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    ok(await handler({ reject: [{ card: "tally", reason: "a helper" }], rootPath }));
    const preview = ok(await handler({ preview: true, confirm: true, decide: [{ ...LOCAL_FUNCTIONS, keep: true }], verbose: true, rootPath }));
    expect(preview.decide.results[0]).toMatchObject({ status: "would-apply", retired: 1 });
    const keepPreview = ok(await handler({ preview: true, reject: [{ files: "design/**", reason: "x", keep: true }], verbose: true, rootPath }));
    expect(keepPreview.reject.results[0].status).toBe("would-keep");
    expect(existsSync(projectRulesPath(rootPath))).toBe(false);
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toEqual(["src/app/plan.ts#tally"]);
    // What the preview would record is not reported as recorded.
    expect(preview.notElements.total).toBe(1);
    const clear = ok(await handler({ preview: true, clearRejected: true, rootPath }));
    expect(clear.wouldClear).toEqual({ elements: 1, relationships: 0 });
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toEqual(["src/app/plan.ts#tally"]);
  }, SLOW);

  it("groups a view page by folder, and decide with view reads page 2", async () => {
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const byFolder = ok(await handler({ view: {}, groupBy: "folder", groupDepth: 1, pageSize: 50, detail: "full", rootPath }));
    // Groups in the cards' order, each folder's cards together, the file kept on each card.
    expect(byFolder.undecided.byFolder.map((g: any) => [g.path, g.items.length])).toEqual([
      ["src/", 8],
      ["design/", 30],
    ]);
    expect(byFolder.undecided.byFolder[0].items[0].file).toBeDefined();
    const second = ok(await handler({ confirm: true, decide: [NOT_PRODUCT], view: { files: "src/**" }, page: 2, pageSize: 3, rootPath }));
    expect(second.undecided).toMatchObject({ page: 2, pages: 3 });
    expect(second.undecided.items).toHaveLength(3);
    expect(second.undecided.more).toContain("page: 3");
  }, SLOW);

  it("lists the checkout's recorded decisions after a commit, without a fresh index", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    ok(await handler({ reject: [{ card: "tally", reason: "a helper" }], rootPath }));
    h.deps.gitHead = () => "2222222222222222222222222222222222222222";
    const listed = ok(await handler({ list: "notElements", rootPath }));
    expect(listed).toMatchObject({ list: "notElements", total: 1 });
    expect(listed.items[0]).toMatchObject({ symbol: "tally" });
    expect(fail(await handler({ view: {}, rootPath })).error).toBeDefined();
  }, SLOW);
});

describe("codebase_extract list pages fit one answer (#1671)", () => {
  const heavy = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `a.b.c${i}::calls::d.e.f${i}`, sites: Array.from({ length: 3 }, () => "x".repeat(600)) }));

  it("holds as many items as stay under the budget, at most the limit, and never fewer than one", () => {
    const items = heavy(40);
    const held = itemsWithinBudget(items, 0, 40);
    expect(held).toBeGreaterThan(1);
    expect(held).toBeLessThan(40);
    expect(Buffer.byteLength(JSON.stringify(items.slice(0, held)))).toBeLessThanOrEqual(15 * 1024);
    // The limit still caps a page, and a page starts where the offset says.
    expect(itemsWithinBudget(items, 0, 3)).toBe(3);
    expect(itemsWithinBudget(items, 38, 40)).toBe(2);
    expect(itemsWithinBudget(items, 99, 40)).toBe(0);
    // One item over the budget is still a page of one, so paging never stalls.
    expect(itemsWithinBudget([{ big: "y".repeat(40_000) }, { big: "z" }], 0, 10)).toBe(1);
  });
});

describe("codebase_extract decide and reject (#1896, #1867, #1877, #1870, #1861, #1907)", () => {
  const handlerOf = (h: Harness = harness()) => createRealCodebaseExtractHandler(h.deps);

  async function keepRule(yaml: string) {
    await mkdir(join(rootPath, "documentation-robotics"), { recursive: true });
    await writeFile(projectRulesPath(rootPath), `version: 1\nrules:\n${yaml}`, "utf-8");
  }

  it("#1896: a typed item beats a none rule kept in the file that is no narrower and lists the cards; a broader one leaves them to it (#2660)", async () => {
    await keepRule("  - name: no-interfaces\n    where: { label: Interface }\n    as: none\n    reason: kept\n");
    const handler = handlerOf();
    // The same cards as the kept rule: the call's decision is the later one, and wins.
    const same = ok(await handler({ preview: true, verbose: true, confirm: true, decide: [{ where: { label: "Interface" }, as: "data-model.objectschema", reason: "x" }], rootPath }));
    expect(same.decide.results[0]).toMatchObject({ status: "would-apply", staged: 2 });
    expect(same.decide.results[0].warnings.join(" ")).toContain("no-interfaces");
    const broader = ok(await handler({ preview: true, verbose: true, confirm: true, decide: [{ where: { files: "src/app/", label: ["Interface", "Function"], visibility: "exported" }, as: "data-model.objectschema", reason: "x" }], rootPath }));
    expect(broader.decide.results[0].skipped).toContainEqual(expect.objectContaining({ reason: "narrower-group", count: 2, by: ["no-interfaces"] }));

    const run = ok(await handler({ verbose: true, confirm: true, decide: [{ where: { files: "src/app/report.ts", label: "Interface" }, as: "data-model.objectschema", reason: "the row is a concept" }], rootPath }));
    expect(run.decide.results[0]).toMatchObject({ status: "applied", staged: 1 });
    expect(run.decide.results[0].warnings.join(" ")).toContain("no-interfaces");
    expect(run.decide.results[0].warnings.join(" ")).toContain("src/app/report.ts#ReportRow");
    const staged = (await changesetOf(run.changeset.id)).changes.map((c) => c.elementId);
    expect(staged).toContain("data-model.objectschema.report-row");
    expect(staged).not.toContain("data-model.objectschema.plan-options");
  }, SLOW);

  it("#1896: a decide on one card beats a kept none rule too, and says which card", async () => {
    await keepRule("  - name: no-interfaces\n    where: { label: Interface }\n    as: none\n    reason: kept\n");
    const handler = handlerOf();
    const run = ok(await handler({ verbose: true, confirm: true, decide: [{ card: "ReportRow", as: "data-model.objectschema", reason: "concept" }], rootPath }));
    expect(run.decide.results[0]).toMatchObject({ status: "applied", staged: 1 });
    expect(run.decide.results[0].warnings.join(" ")).toContain("ReportRow");
  }, SLOW);

  it("#1867: a card item's name is the element's name, kebab-cased into the id", async () => {
    const handler = handlerOf();
    const run = ok(await handler({ verbose: true, confirm: true, decide: [{ card: "ReportRow", as: "data-model.objectschema", name: "Report Line Shape", reason: "concept" }], rootPath }));
    expect(run.decide.results[0]).toMatchObject({ status: "applied", id: "data-model.objectschema.report-line-shape" });
    const refused = ok(await handler({ preview: true, verbose: true, confirm: true, decide: [{ card: "PlanOptions", as: "none", name: "Nope", reason: "x" }], rootPath }));
    expect(refused.decide.results[0].status).toBe("invalid");
    expect(refused.decide.results[0].reason).toContain("name");
  }, SLOW);

  it("#1870: as: suggestion with attributes is taken, not refused as if it were none", async () => {
    const handler = handlerOf();
    const run = ok(
      await handler({
        verbose: true,
        confirm: true, decide: [{ where: { files: "src/app/report.ts", label: "Interface" }, as: "data-model.objectschema", reason: "x", attributes: {} }, { card: "PlanOptions", as: "suggestion", reason: "take it", attributes: { note: "x" } }],
        rootPath,
      })
    );
    expect(run.decide.results.map((r: any) => r.status)).not.toContain("invalid");
  }, SLOW);

  it("#1907: decide with no changeset stages into the active as-built changeset and says so", async () => {
    const handler = handlerOf();
    ok(await changesetCreateHandler({ name: "issue-313-as-built", intent: "As-built record of the build", rootPath }));
    clearModelCache();
    const run = ok(await handler({ verbose: true, confirm: true, decide: [{ card: "ReportRow", as: "data-model.objectschema", reason: "concept" }], rootPath }));
    expect(run.changeset.name).toBe("issue-313-as-built");
    expect(run.changesetChosen).toContain("issue-313-as-built");
    const names = (await new StagingAreaManager(rootPath, await Model.load(rootPath)).list()).map((c) => c.name);
    expect(names).toEqual(["issue-313-as-built"]);
    // A plan (not an as-built record) is not staged into: the run goes on with the as-built record of the same range (#2454).
    ok(await changesetCreateHandler({ name: "a-plan", intent: "Plan the thing", rootPath }));
    clearModelCache();
    const other = ok(await handler({ verbose: true, confirm: true, decide: [{ card: "PlanOptions", as: "data-model.objectschema", reason: "concept" }], rootPath }));
    expect(other.changeset.name).toBe("issue-313-as-built");
    expect(other.changesetChosen).toContain("went on with 'issue-313-as-built'");
    expect(other.stillActive.name).toBe("a-plan");
  }, SLOW);

  it("#1907: acceptLinks takes a string or an array", async () => {
    const handler = handlerOf();
    const first = ok(await handler({ rootPath }));
    const run = ok(await handler({ changeset: first.changeset?.name ?? `extract-${HEAD.slice(0, 7)}`, acceptLinks: "all", rootPath }));
    expect(run.isError).toBeUndefined();
    const bad = fail(await handler({ acceptLinks: "everything", rootPath }));
    expect(bad.error).toContain("acceptLinks");
  }, SLOW);

  it("#1861: a files reject leaves cards this call's earlier decide staged", async () => {
    const handler = handlerOf();
    const run = ok(await handler({ confirm: true, decide: [{ card: "ReportRow", as: "data-model.objectschema", reason: "concept" }], rootPath }));
    const rejected = ok(await handler({ changeset: run.changeset.name, reject: [{ files: "src/app/report.ts", reason: "the rest" }], verbose: true, rootPath }));
    expect(rejected.unstaged).toBeUndefined();
    expect((await changesetOf(run.changeset.id)).changes.map((c) => c.elementId)).toContain("data-model.objectschema.report-row");
  }, SLOW);
});

describe("codebase_extract decide applies only what the agent meant (#2027)", () => {
  const notElements = async (): Promise<string[]> =>
    existsSync(decisionsFile()) ? Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements) : [];

  it("holds a where item that covers cards the last answer did not list, pages the symbols, and applies it with confirm (#1941)", async () => {
    const handler = createRealCodebaseExtractHandler(harness().deps);
    const run = ok(await handler({ rootPath }));
    // 38 cards come back as groups: no card was listed.
    expect(run.undecided.items).toBeUndefined();

    const held = ok(await handler({ decide: [{ ...NOT_PRODUCT, keep: true }], limit: 10, rootPath }));
    expect(held.held.message).toContain("Nothing was applied");
    expect(held.decide.attention[0]).toMatchObject({ index: 0, status: "held", hold: "beyond-view", beyondView: 30 });
    expect(held.decide.attention[0].symbols).toHaveLength(10);
    expect(held.decide.attention[0].symbolsPage).toEqual({ total: 30, offset: 0, returned: 10 });
    expect(held.decide.attention[0].symbols[0]).toMatch(/^design\/proto\/canvas\d\.js#draw\d+$/);
    // Nothing was recorded, kept or staged.
    expect(await notElements()).toEqual([]);
    expect(existsSync(projectRulesPath(rootPath))).toBe(false);

    // limit pages the held symbols; the answer says the call that reads on, and the report keeps its own page (#2028).
    expect(held.heldSymbols).toEqual([{ index: 0, total: 30, next: expect.stringContaining("offset: 10 (limit: 10)") }]);

    const second = ok(await handler({ decide: [NOT_PRODUCT], limit: 10, offset: 25, rootPath }));
    expect(second.heldSymbols).toBeUndefined();
    expect(second.decide.attention[0].symbolsPage).toEqual({ total: 30, offset: 25, returned: 5 });

    // A preview applies nothing either and counts what is beyond the view.
    const preview = ok(await handler({ decide: [NOT_PRODUCT], preview: true, verbose: true, rootPath }));
    expect(preview.decide.results[0]).toMatchObject({ status: "would-apply", beyondView: 30 });

    const applied = ok(await handler({ decide: [NOT_PRODUCT], confirm: true, verbose: true, rootPath }));
    expect(applied.decide.results[0]).toMatchObject({ status: "applied", notElements: 30 });
    expect(await notElements()).toHaveLength(30);
  }, SLOW);

  it("applies a where item that covers only the cards the last answer listed, and a card item, as sent (#1941)", async () => {
    const handler = createRealCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    // The agent reads one file's cards: a decide covering those applies without confirm.
    const view = ok(await handler({ view: { files: "src/app/report.ts" }, rootPath }));
    expect(view.undecided.items).toHaveLength(3);
    const inView = ok(await handler({ decide: [{ where: { files: "src/app/report.ts", label: "Function" }, as: "none", reason: "helpers" }], verbose: true, rootPath }));
    expect(inView.held).toBeUndefined();
    expect(inView.decide.results[0]).toMatchObject({ status: "applied", notElements: 2 });

    // The same item over a folder reaches cards of src/app/plan.ts that were not listed: held.
    const wide = ok(await handler({ decide: [{ where: { files: "src/app/", label: "Interface" }, as: "none", reason: "types" }], rootPath }));
    // Its two interfaces: ReportRow was listed, PlanOptions was not.
    expect(wide.decide.attention[0]).toMatchObject({ status: "held", beyondView: 1, symbols: ["src/app/plan.ts#PlanOptions"] });
    expect(await notElements()).toHaveLength(2);

    // One card, named, is the agent's explicit decision.
    const cardId = view.undecided.items.find((c: any) => c.symbol === "ReportRow").cardId;
    const one = ok(await handler({ decide: [{ card: cardId, as: "none", reason: "a row" }], verbose: true, rootPath }));
    expect(one.held).toBeUndefined();
    expect(one.decide.results[0]).toMatchObject({ status: "applied" });
  }, SLOW);

  it("a narrower typed item takes its cards from a none item of the same call, with nothing held (#1977, #2660)", async () => {
    const handler = createRealCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    ok(await handler({ view: { files: "src/app/plan.ts" }, rootPath }));
    const items = [
      { where: { files: "src/app/plan.ts", label: "Function" }, as: "none", reason: "all functions" },
      { where: { files: "src/app/plan.ts", label: "Function", visibility: "exported" }, as: "application.applicationfunction", reason: "public behaviour" },
    ];
    const applied = ok(await handler({ decide: items, verbose: true, rootPath }));
    expect(applied.held).toBeUndefined();
    expect(applied.decide.results[1]).toMatchObject({ status: "applied", staged: 2 });
    expect(applied.decide.results[0].skipped).toEqual([expect.objectContaining({ reason: "narrower-group", count: 2 })]);
    expect(await notElements()).toEqual(["src/app/plan.ts#pluralize", "src/app/plan.ts#tally"]);
  }, SLOW);

  it("declares confirm in the tool's input schema, as a boolean like preview (#2230)", () => {
    const schema = z.toJSONSchema(z.object(codebaseExtractTool.inputSchema)) as { properties: Record<string, { type?: string; const?: unknown }> };
    expect(schema.properties.confirm).toMatchObject({ type: "boolean", const: true });
    expect(schema.properties.preview).toMatchObject({ type: "boolean", const: true });
  });

  it("accepts Variable and Channel as rule labels (#1977)", () => {
    for (const label of ["Variable", "Channel"]) {
      expect(() => compileRule({ name: `n-${label}`, where: { label }, as: "none", reason: "x" })).not.toThrow();
    }
    // Every label a card carries can be named by a rule.
    for (const label of CARD_LABELS) expect(RULE_LABELS).toContain(label);
  });

  it("says when acceptLinks' minConfidence matched nothing because the links have no recorded confidence (#1977)", () => {
    const link = (id: string, confidence?: number) =>
      ({ source: `a.${id}`, predicate: "tests", target: `b.${id}`, edge: "TEST_FILE_NAME", ...(confidence === undefined ? {} : { evidence: { kind: "edge:CALLS", confidence, sourceFiles: [] } }) }) as any;
    const none = acceptedLinks([{ predicate: "tests", minConfidence: 0.9 }], [link("x"), link("y")]);
    expect(none.accepted).toEqual([]);
    expect(none.unmatched).toEqual([0]);
    expect(none.noConfidence).toEqual([{ index: 0, links: 2 }]);
    // A threshold nothing meets, among links that have a confidence, is not blamed on the missing one.
    const low = acceptedLinks([{ predicate: "tests", minConfidence: 0.9 }], [link("x", 0.4)]);
    expect(low.noConfidence).toEqual([]);
    // An item that matched something says nothing.
    expect(acceptedLinks([{ minConfidence: 0.3 }], [link("x", 0.4), link("y")]).noConfidence).toEqual([]);
  });

  it("an except entry naming an element staged on the active plan protects its code from a files reject (#1994)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-step", description: "A step.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan", sourceFile: "src/app/plan.ts", sourceSymbol: "buildPlan" }], rootPath } as any));
    clearModelCache();
    const handler = createRealCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "main", changeset: "plan-step-as-built", rootPath }));
    const rejected = ok(
      await handler({ reject: [{ files: "src/app/plan.ts", except: ["application.applicationfunction.build-plan"], reason: "helpers" }], verbose: true, rootPath })
    );
    expect(rejected.reject.results[0]).toMatchObject({ status: "recorded" });
    const recorded = await notElements();
    expect(recorded).not.toContain("src/app/plan.ts#buildPlan");
    expect(recorded.length).toBeGreaterThan(0);
  }, SLOW);

  it("says so when an item with only minConfidence matched nothing for lack of recorded confidence (#1977)", () => {
    const link = (id: string) => ({ source: `a.${id}`, predicate: "tests", target: `b.${id}`, edge: "TEST_FILE_NAME" }) as any;
    expect(acceptedLinks([{ minConfidence: 0.5 }], [link("x"), link("y")]).noConfidence).toEqual([{ index: 0, links: 2 }]);
  });

  it("an except entry naming a staged element protects its code from a files reject sent with decide items too (#1994)", async () => {
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(["src/app/plan.ts"]), deleted: new Map(), hunks: new Map([["src/app/plan.ts", "all"]]) };
    ok(await changesetCreateHandler({ name: "plan-step", description: "A step.", rootPath }));
    ok(await modelAddHandler({ elements: [{ layer: "application", type: "applicationfunction", name: "buildPlan", sourceFile: "src/app/plan.ts", sourceSymbol: "buildPlan" }], rootPath } as any));
    clearModelCache();
    const handler = createRealCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "main", changeset: "plan-step-as-built", rootPath }));
    const rejected = ok(
      await handler({
        decide: [{ where: { files: "src/app/report.ts", label: "Function" }, as: "none", reason: "helpers" }],
        reject: [{ files: "src/app/plan.ts", except: ["application.applicationfunction.build-plan"], reason: "helpers" }],
        since: "main",
        changeset: "plan-step-as-built",
        confirm: true,
        verbose: true,
        rootPath,
      })
    );
    expect(rejected.reject.results[0]).toMatchObject({ status: "recorded" });
    expect(await notElements()).not.toContain("src/app/plan.ts#buildPlan");
  }, SLOW);

  it("does not hold an item for symbols that are no longer cards, a recorded non-element among them (#2027 review)", async () => {
    const handler = createRealCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    // report.ts is recorded as not elements, unseen; the agent then reads plan.ts's cards only.
    ok(await handler({ reject: [{ files: "src/app/report.ts", reason: "not product" }], rootPath }));
    ok(await handler({ view: { files: "src/app/plan.ts" }, rootPath }));
    const run = ok(await handler({ decide: [{ where: { files: "src/app/", label: "Function" }, as: "none", reason: "helpers" }], verbose: true, rootPath }));
    expect(run.held).toBeUndefined();
    expect(run.decide.results[0]).toMatchObject({ status: "applied" });
  }, SLOW);

  it("applies the rest of a call whose decide item is held, and says to leave it out of the re-send (#2027 review, #2660)", async () => {
    const handler = createRealCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const view = ok(await handler({ view: { files: "src/app/report.ts" }, rootPath }));
    const rowCard = view.undecided.items.find((c: any) => c.symbol === "ReportRow").cardId;
    const held = ok(await handler({ decide: [NOT_PRODUCT], reject: [{ card: rowCard, reason: "a row" }], rootPath }));
    expect(held.held.items).toBe(1);
    expect(held.held.message).toContain("Leave out the items that applied");
    expect(held.reject.counts).toMatchObject({ recorded: 1 });
    expect(await notElements()).toContain("src/app/report.ts#ReportRow");
    // The same decide with confirm: true, without the reject item, applies.
    const applied = ok(await handler({ decide: [NOT_PRODUCT], confirm: true, verbose: true, rootPath }));
    expect(applied.decide.results[0]).toMatchObject({ status: "applied" });
  }, SLOW);

  it("says a where item's name is its rule's, not the element's, and uses the name a card item gives (#1995)", async () => {
    const handler = createRealCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    ok(await handler({ view: { files: "src/app/report.ts" }, rootPath }));
    const cards = ok(await handler({ view: { files: "src/app/report.ts" }, rootPath })).undecided.items as Array<{ cardId: string; symbol: string }>;
    const render = cards.find((c) => c.symbol === "renderReport")!;
    const run = ok(
      await handler({
        decide: [
          { card: render.cardId, name: "Report Renderer", as: "application.applicationfunction", reason: "renders" },
          { where: { name: "^ReportRow$" }, name: "Row Schema", as: "data-model.objectschema", reason: "a row" },
        ],
        confirm: true,
        verbose: true,
        rootPath,
      })
    );
    // The card item's name names the element.
    expect(run.decide.results[0]).toMatchObject({ status: "applied", id: "application.applicationfunction.report-renderer" });
    // The where item's name is its rule's: it says so, and what the element was named instead.
    expect(run.decide.results[1]).toMatchObject({ status: "applied", rule: "Row Schema", staged: 1 });
    expect(run.decide.results[1].warnings[0]).toContain("is the name of this rule, not of the element it staged");
    expect(run.decide.results[1].warnings[0]).toContain("data-model.objectschema.report-row");
    // A kebab-case rule name on an item that staged several elements is only a rule name.
    const quiet = ok(await handler({ decide: [{ where: { label: "Function", visibility: "exported" }, name: "exported-functions", as: "application.applicationfunction", reason: "x" }], confirm: true, verbose: true, rootPath }));
    expect(quiet.decide.results[0].warnings).toBeUndefined();
  }, SLOW);
});

describe("codebase_extract since: a decide that accepts a none suggestion covers the cards in view (#2502)", () => {
  const TEST_SUGGESTION = { where: { suggestedBy: "^tier0_test_file$" }, as: "suggestion", reason: "read the test code: these are not elements" };

  /** Three test functions, the range changed the first: the other two are untouched symbols outside the view. */
  function testRange(): Harness {
    const proj = project();
    proj.nodes.push(fn("tests/app/plan.test.ts", "checkOne", 1), fn("tests/app/plan.test.ts", "checkTwo", 10), fn("tests/app/plan.test.ts", "checkThree", 20));
    const h = harness(proj);
    h.changes.value = {
      base: "abc123",
      changed: new Set(["src/app/plan.ts", "tests/app/plan.test.ts"]),
      deleted: new Map(),
      hunks: new Map([["src/app/plan.ts", [[11, 12]]], ["tests/app/plan.test.ts", [[1, 3]]]]),
    };
    return h;
  }

  it("takes the changed test card, counts the untouched ones apart, and is not held as beyond the view", async () => {
    const handler = createRealCodebaseExtractHandler(testRange().deps);
    const first = ok(await handler({ since: "main", rootPath }));
    expect(first.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["applyPlan", "checkOne"]);
    const run = ok(await handler({ since: "main", decide: [TEST_SUGGESTION], preview: true, verbose: true, rootPath }));
    // One card in view; the two the range did not touch are counted, never swept into the decision.
    expect(run.decide.results[0]).toMatchObject({ status: "would-apply", matched: 1, notElements: 1, untouched: 2, sample: ["tests/app/plan.test.ts#checkOne"] });
    expect(run.decide.results[0].beyondView).toBeUndefined();
    const applied = ok(await handler({ since: "main", decide: [TEST_SUGGESTION], rootPath }));
    expect(applied.held).toBeUndefined();
    expect(Object.keys(JSON.parse(await readFile(decisionsFile(), "utf-8")).notElements)).toEqual(["tests/app/plan.test.ts#checkOne"]);
  }, SLOW);
});
