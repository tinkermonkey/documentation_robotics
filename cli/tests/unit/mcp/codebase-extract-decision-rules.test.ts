/**
 * codebase_extract's decisions follow one set of rules (#2660): which of several wins a card, what the answer says of each, what is held,
 * the element a card item names, rejecting code no run showed, and staying in the run's range. The analyzer's graph is faked; the rest is real.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { notElementRules } from "../../../src/core/drift-rule.js";
import { readExtractionSummary } from "../../../src/core/extraction-summary.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetActivateHandler, changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { codebaseExtractTool, createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { loadProjectRules } from "../../../src/analyzers/project-rules.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CodeChangesResult } from "../../../src/analyzers/code-changes.js";
import { CONFIG, P, fakeGraph, type FakeNode, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const HEAD = "1111111111111111111111111111111111111111";
/** A later commit: `headNow` is what the harness's git says HEAD is. */
const LATER = "2222222222222222222222222222222222222222";
let headNow = HEAD;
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
    gitHead: () => headNow,
    codeChanges: async () => {
      if (!h.changes.value) throw new Error("no changes configured");
      return h.changes.value;
    },
  };
  return h;
}

let rootPath: string;

beforeEach(async () => {
  headNow = HEAD;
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


const FUNCTION = "application.applicationfunction";
const SCHEMA = "data-model.objectschema";
const PLAN = "src/app/plan.ts";
const REPORT = "src/app/report.ts";

const handlerOf = (h = harness()) => createCodebaseExtractHandler(h.deps);
const inRange = (...files: string[]): CodeChangesResult =>
  ({ base: "abc1230000000000000000000000000000000000", changed: new Set(files), deleted: new Map(), hunks: new Map(files.map((f) => [f, "all"])) }) as unknown as CodeChangesResult;
const notElements = async (): Promise<string[]> => {
  const text = await readFile(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"), "utf-8").catch(() => "{}");
  return Object.keys(JSON.parse(text).notElements ?? {}).sort();
};
const adds = async (id: string) => (await changesetOf(id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
const write = async (file: string, text: string) => {
  await mkdir(join(rootPath, file, ".."), { recursive: true });
  await writeFile(join(rootPath, file), text);
};
/** The since run's own changeset. */
async function asBuilt() {
  clearModelCache();
  return (await new StagingAreaManager(rootPath, await Model.load(rootPath)).list()).find((c) => c.name === "as-built")!;
}
/** A staged plan with one element, left active. */
async function planWith(element: Record<string, unknown>): Promise<void> {
  ok(await changesetCreateHandler({ name: "the-plan", description: "A change.", rootPath }));
  ok(await modelAddHandler({ elements: [element], rootPath } as any));
  clearModelCache();
}

describe("codebase_extract: one set of rules for every decision (#2660)", () => {
  it("lets a card beat a group and the narrower group win, and says what each item matched, decided and skipped (#2305, #2560, #2629)", async () => {
    const run = ok(
      await handlerOf()({
        confirm: true,
        verbose: true,
        rootPath,
        decide: [
          { where: { files: PLAN, label: "Function" }, as: "none", reason: "all functions", name: "all" },
          { where: { files: PLAN, label: "Function", visibility: "exported" }, as: FUNCTION, reason: "public behaviour", name: "public" },
          { card: `${PLAN}#tally`, as: FUNCTION, reason: "it counts what the plan reports" },
        ],
      } as any)
    );
    expect((await adds(run.changeset.id)).sort()).toEqual([`${FUNCTION}.apply-plan`, `${FUNCTION}.build-plan`, `${FUNCTION}.tally`]);
    expect(await notElements()).toEqual([`${PLAN}#pluralize`]);
    const [all, exported, tally] = run.decide.results;
    expect(all).toMatchObject({ status: "applied", matched: 1, notElements: 1 });
    expect(all.skipped).toEqual([
      expect.objectContaining({ reason: "narrower-group", count: 2, by: ["public"], symbols: [`${PLAN}#buildPlan`, `${PLAN}#applyPlan`], next: expect.any(String) }),
      expect.objectContaining({ reason: "decided-by-name", count: 1, symbols: [`${PLAN}#tally`] }),
    ]);
    expect(exported).toMatchObject({ status: "applied", staged: 2 });
    expect(tally).toMatchObject({ status: "applied", id: `${FUNCTION}.tally` });
  }, SLOW);

  it("leaves the cards two items share in part open, listed on both", async () => {
    const run = ok(
      await handlerOf()({
        confirm: true,
        verbose: true,
        rootPath,
        decide: [
          { where: { files: PLAN }, as: "none", reason: "internal", name: "plan-file" },
          { where: { label: "Interface" }, as: SCHEMA, reason: "a schema", name: "types" },
        ],
      } as any)
    );
    expect(await adds(run.changeset.id)).toEqual([`${SCHEMA}.report-row`]);
    expect(await notElements()).not.toContain(`${PLAN}#PlanOptions`);
    for (const [i, other] of [[0, "types"], [1, "plan-file"]] as const) {
      expect(run.decide.results[i].skipped).toEqual([expect.objectContaining({ reason: "shared", count: 1, by: [other], symbols: [`${PLAN}#PlanOptions`] })]);
    }
  }, SLOW);

  it("holds only the item that reaches past the view, and applies the rest (#2552)", async () => {
    const handler = handlerOf();
    ok(await handler({ rootPath } as any));
    ok(await handler({ view: { files: PLAN }, rootPath } as any));
    const run = ok(
      await handler({
        rootPath,
        decide: [
          { where: { files: PLAN, visibility: "local" }, as: "none", reason: "helpers", name: "helpers" },
          { where: { files: "design/**" }, as: "none", reason: "a prototype", name: "prototype" },
        ],
      } as any)
    );
    expect(await notElements()).toEqual([`${PLAN}#pluralize`, `${PLAN}#tally`]);
    expect(run.held.items).toBe(1);
    expect(run.held.message).toContain("item(s) 1");
    const held = run.decide.attention.find((a: any) => a.index === 1);
    expect(held).toMatchObject({ status: "held", hold: "beyond-view", beyondView: 30, notElements: 0 });
    expect(held.symbols.length).toBeGreaterThan(0);
    // Sent again alone, with confirm, it applies.
    ok(await handler({ rootPath, confirm: true, decide: [{ where: { files: "design/**" }, as: "none", reason: "a prototype" }] } as any));
    expect(await notElements()).toHaveLength(32);
  }, SLOW);

  it("refuses an item that lacks a required attribute in the call as in its preview, and applies the others (#2560)", async () => {
    const h = harness();
    h.project.nodes.push(fn("src/ui/save.tsx", "SaveButton", 1));
    const call = {
      confirm: true,
      verbose: true,
      rootPath,
      decide: [
        { where: { name: "Button$" }, as: "ux.actioncomponent", reason: "a button", keep: true, name: "buttons" },
        { where: { files: REPORT, visibility: "local" }, as: "none", reason: "a helper" },
      ],
    };
    for (const preview of [true, false]) {
      const answer = ok(await handlerOf(h)({ ...call, ...(preview ? { preview } : {}) } as any));
      expect(answer.decide.results[0]).toMatchObject({ status: "needs-attributes", kept: false });
      expect(answer.decide.results[0].requiredAttributes["ux.actioncomponent"]).toBeDefined();
      expect(answer.decide.results[1].status).toBe(preview ? "would-apply" : "applied");
    }
    // A rule that could stage nothing is not kept.
    await expect(readFile(join(rootPath, "documentation-robotics", "extraction-rules.yaml"), "utf-8")).rejects.toThrow();
  }, SLOW);

  it("says a recorded decision is recorded, what it covers and how to undo it (#2305)", async () => {
    const run = ok(await handlerOf()({ confirm: true, rootPath, decide: [{ where: { files: "design/**" }, as: "none", reason: "a prototype", name: "prototype" }, { where: { label: "Interface" }, as: "none", reason: "plain types", keep: true, name: "types" }] } as any));
    expect(run.decide.recorded.items).toEqual([{ index: 0, rule: "prototype", covers: { files: "design/**" }, symbols: 30 }]);
    expect(run.decide.recorded.undo).toContain("clearRejected");
    expect(run.decide.keptRules.items).toEqual([expect.objectContaining({ index: 1, rule: "types", covers: { label: "Interface" } })]);
    expect(run.decide.keptRules.lasts).toContain("extraction-rules.yaml");
    expect(run.decide.keptRules.undo).toBeDefined();
  }, SLOW);

  it("leaves what an earlier call staged alone when a later files item says none (#2534)", async () => {
    const handler = handlerOf();
    ok(await handler({ confirm: true, rootPath, changeset: "whole", intent: "x", decide: [{ card: `${PLAN}#buildPlan`, as: FUNCTION, reason: "it plans" }] } as any));
    const later = ok(await handler({ confirm: true, verbose: true, rootPath, changeset: "whole", decide: [{ where: { files: PLAN }, as: "none", reason: "helpers" }] } as any));
    expect(later.decide.results[0].skipped).toEqual([expect.objectContaining({ reason: "modelled", count: 1, symbols: [`${PLAN}#buildPlan`] })]);
    expect(await notElements()).not.toContain(`${PLAN}#buildPlan`);
    expect(await adds(later.changeset.id)).toEqual([`${FUNCTION}.build-plan`]);
  }, SLOW);

  it("applies the call's rejects while one decide item is held (#2552)", async () => {
    const handler = handlerOf();
    ok(await handler({ rootPath } as any));
    const run = ok(await handler({ rootPath, decide: [{ where: { files: "design/**" }, as: "none", reason: "a prototype" }], reject: [{ card: `${REPORT}#pad`, reason: "a helper" }] } as any));
    expect(run.held.items).toBe(1);
    expect(await notElements()).toEqual([`${REPORT}#pad`]);
  }, SLOW);

  it("says a call argument sent inside an item belongs beside the list (#2552)", () => {
    const parsed = codebaseExtractTool.inputSchema.decide.safeParse([{ card: "x", as: "none", reason: "y", preview: true }]);
    expect(parsed.success).toBe(false);
    const message = JSON.stringify(parsed.error!.issues);
    expect(message).toContain("'preview' is an argument of the call itself");
    expect(message).toContain("beside the list");
  });
});

describe("codebase_extract: a card item names its element (#2534, #2628, #2417)", () => {
  it("stages the plan's element, under its id, with the description given", async () => {
    await planWith({ layer: "application", type: "applicationfunction", name: "Plan Builder", description: "Planned." });
    const h = harness();
    h.changes.value = inRange(PLAN);
    const run = ok(
      await handlerOf(h)({
        since: "main",
        changeset: "as-built",
        intent: "as built",
        verbose: true,
        rootPath,
        decide: [
          { card: `${PLAN}#buildPlan`, element: `${FUNCTION}.plan-builder`, description: "Builds a plan from its options.", reason: "the planned builder" },
          { card: `${PLAN}#applyPlan`, element: `${FUNCTION}.plan-builder`, reason: "its other half" },
        ],
      } as any)
    );
    expect(run.decide.results.map((r: any) => [r.status, r.id])).toEqual([["applied", `${FUNCTION}.plan-builder`], ["applied", `${FUNCTION}.plan-builder`]]);
    const staged = (await changesetOf(run.changeset.id)).changes.filter((c) => c.type === "add");
    expect(staged.map((c) => c.elementId)).toEqual([`${FUNCTION}.plan-builder`]);
    const after = staged[0].after as any;
    expect(after.name).toBe("Plan Builder");
    expect(after.description).toBe("Builds a plan from its options.");
    expect((after.source_reference ?? after.sourceReference).locations.map((l: any) => l.symbol).sort()).toEqual(["applyPlan", "buildPlan"]);
  }, SLOW);

  it("adds the card's code to an element the model has, and changes nothing else of it", async () => {
    ok(await modelAddHandler({ rootPath, layer: "application", type: "applicationfunction", name: "Reporting", description: "Reports.", sourceFile: REPORT, sourceSymbol: "renderReport", sourceProvenance: "extracted" } as any));
    clearModelCache();
    const run = ok(await handlerOf()({ confirm: true, verbose: true, rootPath, intent: "x", decide: [{ card: `${REPORT}#pad`, element: `${FUNCTION}.reporting`, reason: "part of it" }] } as any));
    expect(run.decide.results[0]).toMatchObject({ status: "applied", updated: 1, id: `${FUNCTION}.reporting` });
    const changes = (await changesetOf(run.changeset.id)).changes.filter((c) => c.elementId === `${FUNCTION}.reporting`);
    expect(changes.map((c) => c.type)).toEqual(["update"]);
    const after = changes[0].after as any;
    expect((after.source_reference ?? after.sourceReference).locations.map((l: any) => l.symbol)).toEqual(["renderReport", "pad"]);
    expect(after.description ?? "Reports.").toBe("Reports.");
  }, SLOW);

  it("refuses what an item can't say of its element, each with why", async () => {
    const decide = [
      { card: "buildPlan", element: `${FUNCTION}.nowhere`, reason: "x" },
      { where: { files: PLAN }, as: "none", description: "no", reason: "x" },
      { card: "applyPlan", as: "none", description: "no", reason: "x" },
      { card: "tally", reason: "x" },
    ];
    const results = ok(await handlerOf()({ preview: true, confirm: true, verbose: true, rootPath, decide } as any)).decide.results;
    expect(results.map((r: any) => r.status)).toEqual(["invalid", "invalid", "invalid", "invalid"]);
    expect(results[0].reason).toContain("not an element of the model or the plan");
    expect(results[1].reason).toContain("about one element");
    expect(results[2].reason).toContain("stages no element");
    expect(results[3].reason).toContain("neither as");
  }, SLOW);

  it("says when a card the plan names is staged as another element (#2534)", async () => {
    await planWith({ layer: "application", type: "applicationfunction", name: "Plan Builder", sourceFile: PLAN, sourceSymbol: "buildPlan" });
    const h = harness();
    h.changes.value = inRange(PLAN);
    const run = ok(await handlerOf(h)({ since: "main", changeset: "as-built", intent: "as built", verbose: true, rootPath, decide: [{ card: `${PLAN}#buildPlan`, name: "Other Name", as: FUNCTION, reason: "x" }] } as any));
    const result = run.decide.results[0];
    expect(result.id).toBe(`${FUNCTION}.other-name`);
    expect(result.warnings.join(" ")).toContain(`${FUNCTION}.plan-builder`);
  }, SLOW);

  it("puts a second test on a sketch only when it is the same parameterized test (#2417)", async () => {
    const file = "tests/plan.test.ts";
    await write(file, 'import { it, describe } from "bun:test";\ndescribe("plan", () => {\n  it.each([1, 2])("adds %s", () => {});\n  it("removes one", () => {});\n  it("keeps one", () => {});\n});\n');
    ok(await modelAddHandler({ rootPath, layer: "testing", type: "testcasesketch", name: "Removes One", attributes: { status: "automated" }, sourceFile: file, sourceSymbol: "plan > removes one", sourceProvenance: "extracted" } as any));
    ok(await modelAddHandler({ rootPath, layer: "testing", type: "testcasesketch", name: "Adds", attributes: { status: "automated" }, sourceFile: file, sourceSymbol: "plan > adds 1 and 2 (gone)", sourceProvenance: "extracted" } as any));
    clearModelCache();
    const h = harness();
    h.sourceRoot = rootPath;
    h.project.modules = [{ file, qualified_name: `${P}.tests.plan.test`, is_test: true }];
    const run = ok(
      await handlerOf(h)({
        preview: true,
        confirm: true,
        verbose: true,
        rootPath,
        decide: [
          { card: `${file}#plan > keeps one`, element: "testing.testcasesketch.removes-one", reason: "the same behaviour" },
          { card: `${file}#plan > adds %s`, element: "testing.testcasesketch.adds", reason: "one test, run over rows" },
        ],
      } as any)
    );
    expect(run.decide.results[0]).toMatchObject({ status: "separate-test" });
    expect(run.decide.results[0].reason).toContain(`${file}#plan > removes one`);
    // The sketch's own location is of a test that is gone, so the parameterized test takes its place.
    expect(run.decide.results[1]).toMatchObject({ status: "would-apply", id: "testing.testcasesketch.adds" });
  }, SLOW);
});

describe("codebase_extract: rejecting code no run showed (#2378)", () => {
  /** A since run over plan.ts; report.ts is outside it. */
  async function since(h = harness()) {
    h.changes.value = inRange(PLAN);
    const handler = handlerOf(h);
    ok(await handler({ since: "main", changeset: "as-built", intent: "as built", rootPath } as any));
    return handler;
  }

  it("records a file#symbol outside the range when its file is there, and undoes it", async () => {
    await write("src/lib/date.ts", "export function formatDate() {}\n");
    const handler = await since();
    const preview = ok(await handler({ preview: true, verbose: true, reject: [{ card: "src/lib/date.ts#formatDate", reason: "a utility" }], rootPath } as any));
    expect(preview.reject.results[0]).toMatchObject({ status: "would-record" });
    expect(await notElements()).toEqual([]);
    const run = ok(await handler({ verbose: true, reject: [{ card: "src/lib/date.ts#formatDate", reason: "a utility" }], rootPath } as any));
    expect(run.reject.results[0]).toMatchObject({ status: "recorded" });
    expect(run.reject.results[0].notes[0]).toContain("No run showed");
    expect(run.reject.local).toContain("this worktree only");
    expect(await notElements()).toEqual(["src/lib/date.ts#formatDate"]);
    ok(await handler({ clearRejected: ["src/lib/date.ts#formatDate"], rootPath } as any));
    expect(await notElements()).toEqual([]);
  }, SLOW);

  it("warns when the file does not have the symbol, keeps no rule for it, and refuses a file that is not there", async () => {
    await write("src/lib/date.ts", "export class Dates { format() {} }\n");
    const handler = await since();
    const run = ok(
      await handler({
        verbose: true,
        reject: [
          { card: "src/lib/date.ts#formatDate", reason: "a utility", keep: true },
          { card: "src/lib/gone.ts#formatDate", reason: "a utility" },
          { card: "../outside.ts#x", reason: "a utility" },
        ],
        rootPath,
      } as any)
    );
    expect(run.reject.results.map((r: any) => r.status)).toEqual(["recorded", "unknown", "unknown"]);
    expect(run.reject.results[0].warnings[0]).toContain('clearRejected: ["src/lib/date.ts#formatDate"]');
    expect(run.reject.results[0].notKept).toContain("does not have the symbol");
    expect(run.reject.results[1].reason).toContain("no file src/lib/gone.ts");
    expect(await notElements()).toEqual(["src/lib/date.ts#formatDate"]);
  }, SLOW);

  it("keeps the rule for a symbol a landed record names, though its code or its file is gone (#2695)", async () => {
    await write("src/lib/date.ts", "export class Dates { format() {} }\n");
    const handler = await since();
    ok(await handler({ since: "main", changeset: "as-built", decide: [{ card: `${PLAN}#buildPlan`, as: FUNCTION, reason: "it plans" }], rootPath } as any));
    const id = (await asBuilt()).id!;
    const dir = join(rootPath, "documentation-robotics", "changesets", id);
    const reject = ["src/lib/date.ts#formatDate", "src/lib/gone.ts#parseDate", "src/lib/gone.ts#other"].map((card) => ({ card, reason: "a helper", keep: true }));
    const judge = async () => ok(await handler({ verbose: true, reject, rootPath } as any)).reject.results.map((r: any) => [r.status, r.notKept !== undefined]);
    const summary = JSON.parse(await readFile(join(dir, "extraction.json"), "utf-8"));
    summary.files.undecided = [{ file: "src/lib/date.ts", symbols: ["formatDate"] }, { file: "src/lib/gone.ts", symbols: ["parseDate"] }];
    const leave = () => writeFile(join(dir, "extraction.json"), JSON.stringify(summary));
    await leave();
    // Not landed: only this run knows of them.
    expect(await judge()).toEqual([["recorded", true], ["unknown", false], ["unknown", false]]);
    await leave();
    const metadata = join(dir, "metadata.yaml");
    await writeFile(metadata, (await readFile(metadata, "utf-8")).replace(/^status: .*$/m, "status: recorded"));
    clearModelCache();
    ok(await handler({ clearRejected: ["src/lib/date.ts#formatDate"], rootPath } as any));
    expect(await judge()).toEqual([["kept", false], ["kept", false], ["unknown", false]]);
    expect(notElementRules(await readFile(join(rootPath, "documentation-robotics", "extraction-rules.yaml"), "utf-8")).map((r) => `${r.file}#${r.symbol}`)).toEqual([
      "src/lib/date.ts#formatDate",
      "src/lib/gone.ts#parseDate",
    ]);
  }, SLOW);

  it("records nothing for code an element of the model or of the plan names", async () => {
    ok(await modelAddHandler({ rootPath, layer: "application", type: "applicationfunction", name: "Format Date", sourceFile: "src/lib/date.ts", sourceSymbol: "formatDate", sourceProvenance: "extracted" } as any));
    clearModelCache();
    await planWith({ layer: "application", type: "applicationfunction", name: "Parse Date", sourceFile: "src/lib/date.ts", sourceSymbol: "parseDate" });
    await write("src/lib/date.ts", "export function formatDate() {}\nexport function parseDate() {}\n");
    const handler = await since();
    const run = ok(await handler({ verbose: true, reject: [{ card: `${PLAN}#tally`, reason: "a helper" }, { card: "src/lib/date.ts#formatDate", reason: "x" }, { card: "src/lib/date.ts#parseDate", reason: "x" }], rootPath } as any));
    expect(run.reject.results.map((r: any) => r.status)).toEqual(["recorded", "modelled", "modelled"]);
    expect(run.reject.results[1].reason).toContain(`${FUNCTION}.format-date`);
    expect(run.reject.results[2].reason).toContain(`${FUNCTION}.parse-date`);
  }, SLOW);

  it("says how many symbols of the range earlier decisions left out when no card is left", async () => {
    const handler = await since();
    ok(await handler({ changeset: "as-built", reject: [{ files: PLAN, reason: "not product" }], rootPath } as any));
    const again = ok(await handler({ since: "main", changeset: "as-built", preview: true, detail: "full", rootPath } as any));
    expect(again.undecided.total).toBe(0);
    expect(again.notElements.inRange).toEqual({ total: 5, rejected: 5, unstaged: 0, more: expect.stringContaining('list: "notElementsInRange"') });
    expect(again.message).toContain("5 symbol(s) the range changed are left out");
    expect(again.message).toContain("clearRejected");
  }, SLOW);
});

describe("codebase_extract: what the committed record says became of the range's files (#2695)", () => {
  const filesOf = async () => {
    const id = (await asBuilt()).id!;
    return (await readExtractionSummary(rootPath, id))?.files;
  };
  const OPEN = [{ file: PLAN, symbols: ["PlanOptions", "applyPlan", "pluralize", "tally"] }];
  const range = (h = harness()) => {
    h.changes.value = inRange(PLAN, "src/app/empty.ts");
    return handlerOf(h);
  };
  // A run that stages nothing makes no changeset, so nothing is committed for it.
  const RUN = { since: "main", changeset: "as-built", intent: "as built", decide: [{ card: `${PLAN}#buildPlan`, as: FUNCTION, reason: "it plans" }] };

  it("names the symbols left open and the files not read, and follows a decision made without a run", async () => {
    const handler = range();
    ok(await handler({ ...RUN, rootPath } as any));
    expect(await filesOf()).toEqual({ undecided: OPEN, notRead: ["src/app/empty.ts"] });
    const reject = [{ card: `${PLAN}#tally`, reason: "a helper" }, { card: `${PLAN}#pluralize`, reason: "a helper", keep: true }];
    ok(await handler({ preview: true, reject, rootPath } as any));
    expect((await filesOf())?.undecided).toEqual(OPEN);
    ok(await handler({ reject, rootPath } as any));
    expect((await filesOf())?.undecided).toEqual([{ file: PLAN, symbols: ["PlanOptions", "applyPlan"] }]);
    ok(await handler({ ...RUN, confirm: true, decide: [{ where: { files: PLAN }, as: "none", reason: "helpers" }], rootPath } as any));
    // Both lists are there when nothing is left: decided is not the same as unknown.
    expect(await filesOf()).toEqual({ undecided: [], notRead: ["src/app/empty.ts"] });
  }, SLOW);

  it("says nothing once a decision is cleared, until the next run", async () => {
    const handler = range();
    ok(await handler({ ...RUN, rootPath } as any));
    ok(await handler({ reject: [{ card: `${PLAN}#tally`, reason: "a helper" }], rootPath } as any));
    ok(await handler({ clearRejected: [`${PLAN}#tally`], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
    ok(await handler({ ...RUN, rootPath } as any));
    expect((await filesOf())?.undecided).toEqual(OPEN);
  }, SLOW);

  /** The branch gets another commit, indexed. */
  const move = async (h: ReturnType<typeof harness>) => {
    headNow = LATER;
    await writeIndexMeta({ ...META, git_head: LATER }, rootPath, "cbm");
    h.changes.value = { ...(h.changes.value as any), head: LATER };
  };

  it("forgets it too when the cleared decision is not this call's changeset's", async () => {
    const all = ["tally", "pluralize", "PlanOptions", "applyPlan"].map((s) => ({ card: `${PLAN}#${s}`, reason: "a helper" }));
    const h = harness();
    const handler = range(h);
    ok(await handler({ ...RUN, rootPath } as any));
    ok(await handler({ reject: all, rootPath } as any));
    expect((await filesOf())?.undecided).toEqual([]);
    await move(h);
    ok(await handler({ clearRejected: [`${PLAN}#tally`], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
  }, SLOW);

  it("stays unknown after a clear until a run reads the whole range again", async () => {
    const h = harness();
    h.changes.value = inRange(PLAN, REPORT);
    const handler = handlerOf(h);
    // Decided in the run, so the record holds no card for it that a narrower run could carry.
    ok(await handler({ ...RUN, decide: [...RUN.decide, { card: `${PLAN}#tally`, as: "none", reason: "a helper" }], rootPath } as any));
    ok(await handler({ clearRejected: [`${PLAN}#tally`], rootPath } as any));
    ok(await handler({ since: "main", changeset: "as-built", files: [REPORT], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
    ok(await handler({ since: "main", changeset: "as-built", rootPath } as any));
    expect((await filesOf())?.undecided.find((e) => e.file === PLAN)?.symbols).toContain("tally");
  }, SLOW);

  it("is unknown after a pass over fewer layers, and after a kept rule is replaced", async () => {
    const h = harness();
    h.changes.value = inRange(PLAN, REPORT);
    const handler = handlerOf(h);
    const keep = (file: string) => ({ where: { files: file, visibility: "local" }, as: "none", reason: "helpers", keep: true, name: "helpers" });
    ok(await handler({ ...RUN, confirm: true, decide: [...RUN.decide, keep(PLAN)], rootPath } as any));
    expect((await filesOf())?.undecided[0].symbols).toEqual(["PlanOptions", "applyPlan"]);
    // The rule now decides the other file, so nothing decides this one's helpers.
    ok(await handler({ since: "main", changeset: "as-built", files: [REPORT], confirm: true, decide: [keep(REPORT)], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
    ok(await handler({ since: "main", changeset: "as-built", rootPath } as any));
    expect((await filesOf())?.undecided[0].symbols).toEqual(OPEN[0].symbols);
    await move(h);
    h.project.nodes.push(fn(PLAN, "brandNew", 50));
    ok(await handler({ since: "main", changeset: "as-built", files: [REPORT], rootPath } as any));
    expect((await filesOf())?.notRead).toEqual([PLAN]);
    // It reads every file, and makes no card for the new function.
    ok(await handler({ since: "main", changeset: "as-built", layers: ["api"], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
  }, SLOW);

  it("names a file of a limited record that a later, narrower run did not read", async () => {
    const h = harness();
    h.changes.value = inRange(PLAN, REPORT);
    const handler = handlerOf(h);
    ok(await handler({ ...RUN, files: [PLAN, REPORT], rootPath } as any));
    ok(await handler({ changeset: "as-built", reject: ["renderReport", "pad", "ReportRow"].map((s) => ({ card: `${REPORT}#${s}`, reason: "x" })), rootPath } as any));
    expect(await filesOf()).toEqual({ undecided: OPEN, notRead: [] });
    await move(h);
    h.project.nodes.push(fn(REPORT, "brandNew", 50));
    ok(await handler({ since: "main", changeset: "as-built", files: [PLAN], rootPath } as any));
    expect(await filesOf()).toEqual({ undecided: OPEN, notRead: [REPORT] });
  }, SLOW);

  it("keeps a symbol undecided when its decided type is one the model's spec version lacks", async () => {
    const manifest = join(rootPath, "documentation-robotics/model/manifest.yaml");
    await writeFile(manifest, (await readFile(manifest, "utf-8")).replace(/^spec_version:.*$/m, "spec_version: 0.9.0"));
    clearModelCache();
    const h = harness();
    h.changes.value = inRange(PLAN, REPORT);
    const handler = handlerOf(h);
    const card = `${PLAN}#applyPlan`;
    const run = ok(await handler({ ...RUN, decide: [...RUN.decide, { card, as: "business.businesscapability", reason: "a try" }], rootPath } as any));
    expect(run.declaredSpec.notStaged.items[0]).toMatchObject({ file: PLAN, symbol: "applyPlan" });
    expect((await filesOf())?.undecided[0]).toEqual(OPEN[0]);
    // A pass over another file carries it.
    ok(await handler({ since: "main", changeset: "as-built", files: [REPORT], rootPath } as any));
    expect((await filesOf())?.undecided[0]).toEqual(OPEN[0]);
    ok(await handler({ since: "main", changeset: "as-built", decide: [{ card, as: FUNCTION, reason: "it applies" }], rootPath } as any));
    expect((await filesOf())?.undecided[0].symbols).toEqual(["PlanOptions", "pluralize", "tally"]);
  }, SLOW);

  it("is unknown after a pass over some files once the range starts elsewhere", async () => {
    const h = harness();
    h.changes.value = inRange(PLAN, REPORT);
    const handler = handlerOf(h);
    ok(await handler({ ...RUN, rootPath } as any));
    h.changes.value = { ...h.changes.value!, base: "def4560000000000000000000000000000000000" };
    ok(await handler({ since: "main", changeset: "as-built", files: [REPORT], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
    ok(await handler({ since: "main", changeset: "as-built", rootPath } as any));
    expect((await filesOf())?.undecided[0]).toEqual(OPEN[0]);
  }, SLOW);

  it("is unknown once an element is unstaged, until the next run", async () => {
    const h = harness();
    const handler = range(h);
    const names = ["brandNew", "newest"];
    const id = (name: string) => `application.applicationfunction.${name === "brandNew" ? "brand-new" : name}`;
    const again = () => handler({ since: "main", changeset: "as-built", rootPath } as any);
    // Elements made by hand for symbols no run has shown: the runs make no card for them.
    const byHand = async () => {
      for (const name of names)
        ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, sourceFile: PLAN, sourceSymbol: name, sourceProvenance: "extracted", changeset: "as-built", rootPath } as any));
    };
    ok(await handler({ ...RUN, rootPath } as any));
    await move(h);
    for (const [i, name] of names.entries()) h.project.nodes.push(fn(PLAN, name, 50 + 10 * i));
    await byHand();
    ok(await again());
    expect((await filesOf())?.undecided).toEqual(OPEN);
    ok(await changesetUnstageHandler({ changeset: "as-built", elementId: id("brandNew"), rootPath } as any));
    expect(await filesOf()).toBeUndefined();
    ok(await again());
    expect((await filesOf())?.undecided[0].symbols).toContain("brandNew");
    // The list form removes them in one write.
    ok(await changesetUnstageHandler({ changeset: "as-built", changes: [{ elementId: id("newest") }, { elementId: "application.applicationfunction.build-plan" }], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
  }, SLOW);

  it("unstages all the same when the record can't be updated", async () => {
    ok(await range()({ ...RUN, rootPath } as any));
    const { id, changes } = await asBuilt();
    clearModelCache();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    await manager.load(id!);
    // No root to find the record under: the update fails after the unstage was written.
    (manager as any).rootPath = undefined;
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await manager.unstage(id!, changes[0].elementId);
      expect(String(warned.mock.calls[0])).toContain("could not update the extraction record");
    } finally {
      warned.mockRestore();
    }
    expect((await changesetOf(id!)).changes).toEqual([]);
    expect(await filesOf()).toBeDefined();
  }, SLOW);

  it("says nothing for a run of some layers, or without since", async () => {
    ok(await range()({ ...RUN, layers: ["application"], rootPath } as any));
    expect(await filesOf()).toBeUndefined();
    ok(await handlerOf()({ changeset: "whole", intent: "all", decide: [{ card: `${REPORT}#renderReport`, as: FUNCTION, reason: "it renders" }], rootPath } as any));
    clearModelCache();
    const whole = (await new StagingAreaManager(rootPath, await Model.load(rootPath)).list()).find((c) => c.name === "whole");
    expect(whole).toBeDefined();
    expect((await readExtractionSummary(rootPath, whole!.id!))?.files).toBeUndefined();
  }, SLOW);
});

describe("codebase_extract: a decision stays in the range of its as-built record (#2675)", () => {
  const SWEEP = [{ where: { label: "Function" }, as: "none", reason: "helpers" }];

  it("refuses a decision without since when the last run read a range and its changeset is not active", async () => {
    await planWith({ layer: "application", type: "applicationfunction", name: "Plan Builder" });
    const h = harness();
    h.changes.value = inRange(PLAN);
    const handler = handlerOf(h);
    ok(await handler({ since: "main", changeset: "as-built", intent: "as built", plan: "the-plan", rootPath, decide: [{ card: `${PLAN}#buildPlan`, as: FUNCTION, reason: "x" }] } as any));
    const refused = fail(await handler({ confirm: true, decide: SWEEP, rootPath } as any));
    expect(refused.error).toContain("would cover the whole repository");
    expect(refused.suggestions[0]).toContain('changeset: "as-built"');
    expect(await notElements()).toEqual([]);
    // The call it names decides in the range alone.
    ok(await handler({ confirm: true, changeset: "as-built", decide: SWEEP, rootPath } as any));
    expect((await notElements()).every((k) => k.startsWith(PLAN))).toBe(true);
  }, SLOW);

  it("refuses it when the run's cards wait for a changeset, and when this worktree has no record of the run", async () => {
    const h = harness();
    h.changes.value = inRange(PLAN);
    const handler = handlerOf(h);
    ok(await handler({ since: "main", rootPath } as any));
    expect(fail(await handler({ confirm: true, decide: SWEEP, rootPath } as any)).error).toContain("would cover the whole repository");

    const made = ok(await handler({ since: "main", changeset: "as-built", purpose: "reconcile", intent: "x", rootPath } as any));
    await rm(join(rootPath, ".dr", "analyzers", "extract", `${made.changeset.id}.json`), { force: true });
    await rm(join(rootPath, ".dr", "analyzers", "extract", "pending.json"), { force: true });
    expect(fail(await handler({ confirm: true, changeset: "as-built", decide: SWEEP, rootPath } as any)).error).toContain("no record of its run");
    expect(await notElements()).toEqual([]);
  }, SLOW);
});

describe("codebase_extract: the rules hold at the edges (#2660)", () => {
  const RULES = () => join(rootPath, "documentation-robotics", "extraction-rules.yaml");
  const decideAll = (decide: unknown[], more: Record<string, unknown> = {}, h = harness()) => handlerOf(h)({ confirm: true, verbose: true, rootPath, decide, ...more } as any).then(ok);

  it("refuses a second item with a name the call used, and a kept rule's name without keep", async () => {
    await writeFile(RULES(), `version: 1\nrules:\n  - {name: types, where: {files: ${PLAN}, label: Interface}, as: none, reason: x}\n`);
    const run = await decideAll([
      { where: { files: PLAN, visibility: "local" }, as: FUNCTION, reason: "x", name: "mine" },
      { where: { files: REPORT }, as: "none", reason: "x", name: "mine" },
      { where: { files: REPORT }, as: "none", reason: "x", name: "types" },
    ]);
    expect(run.decide.results.map((r: any) => r.status)).toEqual(["applied", "invalid", "invalid"]);
    expect(run.decide.results[2].reason).toContain("rules file");
    expect(await adds(run.changeset.id)).toHaveLength(2);
    expect(await notElements()).toEqual([]);
  }, SLOW);

  it("lets a kept item replace the kept rule of its name in the same run", async () => {
    await writeFile(RULES(), `version: 1\nrules:\n  - {name: types, where: {files: ${PLAN}, label: Interface}, as: none, reason: x}\n`);
    const run = await decideAll([{ where: { files: PLAN, label: "Interface" }, as: SCHEMA, reason: "a schema", keep: true, name: "types" }]);
    expect(run.decide.results[0]).toMatchObject({ status: "kept", staged: 1 });
    expect(await adds(run.changeset.id)).toEqual([`${SCHEMA}.plan-options`]);
    expect(await readFile(RULES(), "utf-8")).not.toContain("as: none");
  }, SLOW);

  it("stages no update for a held item", async () => {
    const file = "tests/plan.test.ts";
    await write(file, 'import { it } from "bun:test";\nit("adds one", () => {});\nit("removes one", () => {});\n');
    ok(await modelAddHandler({ rootPath, layer: "data-model", type: "objectschema", name: "Report Row", attributes: { type: "object" }, sourceFile: "src/app/old.ts", sourceSymbol: "ReportRow", sourceProvenance: "extracted" } as any));
    clearModelCache();
    const h = harness();
    h.sourceRoot = rootPath;
    h.project.modules = [{ file, qualified_name: `${P}.tests.plan.test`, is_test: true }] as any;
    h.changes.value = { ...inRange(REPORT, PLAN, file), deleted: new Map([["src/app/old.ts", REPORT]]) } as any;
    const decide = [
      { card: `${PLAN}#tally`, as: FUNCTION, reason: "x" },
      { where: { files: ["tests/**", REPORT] }, as: "suggestion", reason: "x", name: "sweep" },
    ];
    const run = ok(await handlerOf(h)({ since: "main", changeset: "as-built", intent: "x", rootPath, decide } as any));
    expect(run.held.items).toBe(1);
    expect((await changesetOf(run.changeset.id)).changes.map((c) => c.elementId)).toEqual([`${FUNCTION}.tally`]);
  }, SLOW);

  it("refuses an element for a card another element names, and names that one", async () => {
    for (const [name, symbol] of [["Reporting", "renderReport"], ["Padding", "pad"]]) {
      ok(await modelAddHandler({ rootPath, layer: "application", type: "applicationfunction", name, sourceFile: REPORT, sourceSymbol: symbol, sourceProvenance: "extracted" } as any));
    }
    clearModelCache();
    const run = await decideAll([{ card: `${REPORT}#pad`, element: `${FUNCTION}.reporting`, description: "Reporting text.", reason: "x" }], { intent: "x" });
    expect(run.decide.results[0]).toMatchObject({ status: "invalid" });
    expect(run.decide.results[0].reason).toContain(`${FUNCTION}.padding already names pad`);
  }, SLOW);

  it("compares groups on the cards as read, whatever a card item decides", async () => {
    const groups = [
      { where: { files: PLAN, suggestedBy: "." }, as: SCHEMA, reason: "wide", name: "wide" },
      { where: { files: PLAN, label: "Function", visibility: "exported" }, as: "none", reason: "narrow", name: "narrow" },
    ];
    const run = await decideAll([...groups, { card: `${PLAN}#buildPlan`, as: FUNCTION, reason: "x" }], { preview: true });
    expect(run.decide.results[1]).toMatchObject({ status: "would-apply", notElements: 1 });
  }, SLOW);

  it("leaves a card open when the item that names it is refused, whatever a group says", async () => {
    await decideAll([
      { card: `${PLAN}#buildPlan`, element: `${FUNCTION}.nowhere`, reason: "x" },
      { card: `${PLAN}#applyPlan`, as: "application.nothing", reason: "x" },
      { where: { files: PLAN }, as: "none", reason: "x" },
    ]);
    expect(await notElements()).toEqual([`${PLAN}#PlanOptions`, `${PLAN}#pluralize`, `${PLAN}#tally`]);
  }, SLOW);

  it("keeps no rule that lacks an attribute when it also matches code outside the range", async () => {
    for (const preview of [true, false]) {
      const h = harness();
      h.changes.value = { ...inRange(PLAN), hunks: new Map([[PLAN, [[1, 3]]]]) } as any;
      const run = await decideAll([{ where: { label: "Function", visibility: "exported" }, as: "ux.actioncomponent", reason: "x", keep: true, name: "buttons" }], { since: "main", changeset: "as-built", intent: "x", ...(preview ? { preview } : {}) }, h);
      expect(run.decide.results[0]).toMatchObject({ status: "needs-attributes", kept: false, untouched: expect.any(Number) });
      expect(run.decide.results[0].saved).toBeUndefined();
      expect(run.rules?.savedByThisCall).toBeUndefined();
    }
    await expect(readFile(RULES(), "utf-8")).rejects.toThrow();
  }, SLOW);

  it("says which kept rules leave a card open", async () => {
    await writeFile(RULES(), `version: 1\nrules:\n  - {name: file, where: {files: ${PLAN}}, as: none, reason: x}\n  - {name: types, where: {label: Interface}, as: ${SCHEMA}, reason: x}\n`);
    const run = ok(await handlerOf()({ rootPath } as any));
    const warning = run.ruleWarnings.find((w: string) => w.includes("disagree"));
    expect(warning).toContain("'file', 'types'");
    expect(warning).toContain(`${PLAN}#PlanOptions`);
  }, SLOW);

  it("lists a card decided as none in what was recorded", async () => {
    const run = await decideAll([{ card: `${PLAN}#tally`, as: "none", reason: "a helper" }]);
    expect(run.decide.recorded.items).toEqual([{ index: 0, covers: { card: `${PLAN}#tally` }, symbols: 1 }]);
  }, SLOW);

  it("says a cleared rejection was applied when every decide item is held", async () => {
    const handler = handlerOf();
    ok(await handler({ rootPath } as any));
    ok(await handler({ rootPath, reject: [{ card: `${REPORT}#pad`, reason: "x" }] } as any));
    const run = ok(await handler({ rootPath, clearRejected: [`${REPORT}#pad`], decide: [{ where: { files: "design/**" }, as: "none", reason: "x" }] } as any));
    expect(run.held.message).not.toContain("Nothing was applied");
    expect(await notElements()).toEqual([]);
  }, SLOW);

  it("leaves every card a refused item names open, whatever refused it, a files reject included", async () => {
    const refused = [
      { card: `${PLAN}#tally`, as: FUNCTION, keep: true, reason: "x" },
      { card: `${PLAN}#pluralize`, reason: "x" },
      { card: `${PLAN}#buildPlan`, where: { files: PLAN }, as: "none", reason: "x" },
    ];
    const run = await decideAll([...refused, { where: { files: PLAN, label: "Function" }, as: "none", reason: "x" }], { reject: [{ files: PLAN, reason: "x" }] });
    expect(run.decide.results.slice(0, 3).map((r: any) => r.status)).toEqual(["invalid", "invalid", "invalid"]);
    expect(await notElements()).toEqual([`${PLAN}#PlanOptions`, `${PLAN}#applyPlan`]);
  }, SLOW);

  it("refuses a second item for a card, a card item's own rule name, and lets a sent name go before a derived one", async () => {
    const run = await decideAll([
      { card: `${PLAN}#tally`, as: FUNCTION, reason: "x" },
      { card: `${PLAN}#tally`, as: "none", reason: "x" },
      { where: { files: REPORT }, as: "none", reason: "x", name: "decide-card-0" },
      { where: { files: "design/**" }, as: "none", reason: "x" },
      { where: { files: REPORT }, as: "none", reason: "x", name: "not-in-design" },
    ]);
    expect(run.decide.results.map((r: any) => r.status)).toEqual(["applied", "invalid", "invalid", "applied", "applied"]);
    expect(run.decide.results[1].reason).toContain("item 0 of this call names tally too");
  }, SLOW);

  it("says a kept rule stood aside when the item that would replace it is held or refused", async () => {
    const file = `version: 1\nrules:\n  - {name: proto, where: {files: "design/**"}, as: none, reason: x}\n`;
    await writeFile(RULES(), file);
    const refused = await decideAll([{ where: { files: PLAN, label: "Function" }, as: "ux.actioncomponent", reason: "x", keep: true, name: "proto" }]);
    expect(refused.decide.results[0].status).toBe("needs-attributes");
    expect(refused.decide.results[0].warnings.join()).toContain("The kept rule 'proto' it would replace is unchanged");
    expect(refused.rules.decided.items?.find((r: any) => r.rule === "proto")?.saved).toBeUndefined();
    const handler = handlerOf();
    const held = ok(await handler({ rootPath, decide: [{ where: { files: "src/**" }, as: "none", reason: "x", keep: true, name: "proto" }, { card: `${PLAN}#tally`, as: FUNCTION, reason: "x" }] } as any));
    expect(held.decide.attention.find((r: any) => r.index === 0).warnings.join()).toContain("The kept rule 'proto' it would replace is unchanged");
    expect(await readFile(RULES(), "utf-8")).toBe(file);
  }, SLOW);

  it("writes a kept item that matched nothing while another is held", async () => {
    const handler = handlerOf();
    ok(await handler({ rootPath } as any));
    const run = ok(await handler({ rootPath, decide: [{ where: { files: "design/**" }, as: "none", reason: "x" }, { where: { files: "nowhere/**" }, as: "none", reason: "x", keep: true, name: "nowhere" }] } as any));
    expect(run.held.items).toBe(1);
    expect(run.decide.keptRules.items).toEqual([expect.objectContaining({ rule: "nowhere" })]);
    expect(await readFile(RULES(), "utf-8")).toContain("nowhere");
  }, SLOW);

  it("replaces a kept rule when another already says the same: the old one goes, and the answer names the one that holds it", async () => {
    await writeFile(RULES(), `version: 1\nrules:\n  - {name: a, where: {files: ${PLAN}}, as: none, reason: x}\n  - {name: b, where: {files: ${REPORT}}, as: none, reason: x}\n`);
    const run = await decideAll([{ where: { files: REPORT }, as: "none", reason: "x", keep: true, name: "a" }, { where: { files: "design/**" }, as: "none", reason: "x" }]);
    expect(run.decide.rulesFile).toContain("changed only by this call's keep: true items");
    expect(run.decide.keptRules.items).toEqual([expect.objectContaining({ rule: "b" })]);
    expect(run.rules.savedByThisCall).toBeUndefined();
    const text = await readFile(RULES(), "utf-8");
    expect(text).toContain("name: b");
    expect(text).not.toContain("name: a");
  }, SLOW);

  it("stages the element a card item names, not one of a like name", async () => {
    await planWith({ layer: "application", type: "applicationfunction", name: "Planned Tally", description: "Planned." });
    const h = harness();
    h.changes.value = inRange(PLAN);
    const call = { since: "main", changeset: "as-built", intent: "x", plan: "the-plan" };
    const first = await decideAll([{ card: `${PLAN}#tally`, as: FUNCTION, reason: "x" }], call, h);
    const item = { card: `${PLAN}#tally`, element: `${FUNCTION}.planned-tally`, reason: "x" };
    const refused = (await decideAll([item], call, h)).decide.results[0];
    expect(refused.reason).toContain(`${FUNCTION}.tally already names tally`);
    clearModelCache();
    ok(await changesetActivateHandler({ rootPath, changeset: "as-built" } as any));
    ok(await modelUpdateHandler({ rootPath, id: `${FUNCTION}.tally`, removeSourceLocation: { file: PLAN } } as any));
    clearModelCache();
    expect((await decideAll([item], call, h)).decide.results[0]).toMatchObject({ status: "applied", id: `${FUNCTION}.planned-tally` });
    expect(await adds(first.changeset.id)).toContain(`${FUNCTION}.planned-tally`);
  }, SLOW);

  it("keeps every rule when one call swaps two kept rules", async () => {
    await writeFile(RULES(), `version: 1\nrules:\n  - {name: a, where: {files: ${PLAN}}, as: none, reason: x}\n  - {name: b, where: {files: ${REPORT}}, as: none, reason: x}\n`);
    const run = await decideAll([
      { where: { files: REPORT }, as: "none", reason: "x", keep: true, name: "a" },
      { where: { files: PLAN }, as: "none", reason: "x", keep: true, name: "b" },
    ]);
    expect(run.decide.keptRules.items.map((r: any) => [r.rule, r.covers.files])).toEqual([["a", REPORT], ["b", PLAN]]);
    expect((await loadProjectRules(rootPath)).map((r) => [r.rule.name, r.rule.where?.files])).toEqual([["a", REPORT], ["b", PLAN]]);
  }, SLOW);

  it("stages a route as the element its item names, not as the one that names its handler", async () => {
    const op = (name: string, path: string, more = {}) => ({ layer: "api", type: "operation", name, attributes: { http_method: "GET", http_path: path, operationId: name, summary: "x", tags: "x" }, ...more });
    ok(await modelAddHandler({ rootPath, elements: [op("listOwners", "/owners", { sourceFile: "src/app/routes.ts", sourceSymbol: "listOwners", sourceProvenance: "extracted" })] } as any));
    clearModelCache();
    await planWith(op("ownersRoute", "/v2/owners"));
    const p = project();
    const handler = fn("src/app/routes.ts", "listOwners", 1);
    p.nodes.push(handler, { label: "Route", name: "__route__GET__/owners", qualified_name: "__route__GET__/owners", file_path: "src/app/routes.ts", method: "GET" } as any);
    p.edges.push({ type: "HANDLES", from: handler.qualified_name, to: "__route__GET__/owners" } as any);
    const h = harness(p);
    h.changes.value = inRange("src/app/routes.ts");
    const run = await decideAll([{ card: "GET /owners", element: "api.operation.owners-route", reason: "x" }], { since: "main", changeset: "as-built", intent: "x", plan: "the-plan" }, h);
    expect(run.decide.results[0]).toMatchObject({ status: "applied", id: "api.operation.owners-route", staged: 1 });
  }, SLOW);

  it("says the rules file changed when a kept reject item of the call wrote it", async () => {
    const handler = handlerOf();
    ok(await handler({ rootPath } as any));
    for (const reject of [{ card: `${PLAN}#tally`, reason: "y", keep: true }, { files: REPORT, reason: "y", keep: true }]) {
      await rm(RULES(), { force: true });
      const run = ok(await handler({ rootPath, confirm: true, clearRejected: true, reject: [reject], decide: [{ where: { files: "design/**" }, as: "none", reason: "x" }] } as any));
      expect(await readFile(RULES(), "utf-8")).toContain("as: none");
      expect(run.decide.rulesFile).toContain("extraction-rules.yaml was changed only by this call's keep: true items");
    }
  }, SLOW);
});
