/**
 * A codebase_extract answer fits its 15 KB whatever the range and the decisions behind it (#2911): the lists about the
 * whole run give way to their counts and the calls that list them.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache, compactJson } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler, foldForSize } from "../../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { decisionsFilePath } from "../../../src/core/extraction-decisions.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import { CONFIG, P, fakeGraph, springProject, type FakeNode, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const HEAD = "1111111111111111111111111111111111111111";
const BUDGET = 15 * 1024;
const SLOW = 120_000;

const bytesOf = (value: unknown) => Buffer.byteLength(compactJson(value), "utf-8");
function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
function within(result: any): any {
  const answer = ok(result);
  const size = Buffer.byteLength(result.content[0].text, "utf-8");
  const heaviest = Object.entries(answer)
    .map(([k, v]) => `${k}=${bytesOf(v ?? null)}`)
    .join(" ");
  expect(`${size <= BUDGET ? "fits" : `${size} bytes: ${heaviest}`}${answer.overBudget ? " (overBudget)" : ""}`).toBe("fits");
  return answer;
}

const fn = (file: string, name: string): FakeNode => ({
  label: "Function",
  name,
  qualified_name: `${P}.${file.replace(/\.ts$/, "").replace(/\//g, ".")}.${name}`,
  file_path: file,
  start_line: 1,
  end_line: 9,
  source: `function ${name}() {}`,
});

/** Names as long as a real repository's, so a list of them weighs what it does there. */
const long = (what: string, i: number) => `${what}TheRecordOfAnEarlierRunAgainstTheModelItWasReadWith${i}`;

/**
 * A made-up large run: 40 functions decided as not elements (their records then lose the code's hash, as records kept by an earlier
 * release have none), and 12 helpers more than three elements call, each calling code no element names.
 */
function largeRun(): { project: FakeProject; files: string[] } {
  const project = springProject();
  const call = (from: FakeNode, to: FakeNode) =>
    project.edges.push({ type: "CALLS", from: from.qualified_name, to: to.qualified_name, evidence: { strategy: "lsp_ts_import", confidence: 0.95, candidates: 1, callee: to.name, importance: 4 } });
  for (let i = 0; i < 40; i++) project.nodes.push(fn(`src/legacy/area${i % 8}/records.ts`, long("readBack", i)));
  for (let i = 0; i < 12; i++) {
    // A helper is followed within its file: it and its four callers share one.
    const file = `src/services/service${i}.ts`;
    const helper = fn(file, long("prepare", i));
    // Exported, so no helper itself: the call the left-out helper makes is to code no element names.
    const persist = long("persist", i);
    const leaf = { ...fn(`src/platform/leaf${i}.ts`, persist), source: `export function ${persist}() {}` };
    project.nodes.push(helper, leaf);
    call(helper, leaf);
    for (let c = 0; c < 4; c++) {
      const caller = fn(file, long(`handle${c}Of`, i));
      project.nodes.push(caller);
      call(caller, helper);
    }
  }
  return { project, files: [...new Set(project.nodes.map((n) => n.file_path).filter((f): f is string => !!f))] };
}

let rootPath: string;
let deps: CodebaseToolDeps;

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-mcp-answer-budget-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Answer Budget Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta({ git_head: HEAD, timestamp: "2026-11-20T12:00:00.000Z", node_count: 120, edge_count: 340 }, rootPath, "cbm");
  const { project, files } = largeRun();
  const backend = { name: "cbm", detect: async () => ({ installed: true, binary_path: "/bin/cbm" }), extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", options) } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  deps = {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => HEAD,
    codeChanges: async () => ({ base: "abc123", changed: new Set(files), deleted: new Map() }),
    codebaseFiles: () => ({ files: [], read: () => undefined }),
  };
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a large run fits 15 KB (#2911)", () => {
  it(
    "counts what earlier decisions did and the helpers left out, each with the call that lists it",
    async () => {
      const handler = createCodebaseExtractHandler(deps);
      const changeset = "extract-large";
      const decided = within(
        await handler({
          since: "main",
          rootPath,
          changeset,
          intent: "a large range",
          decide: [
            { where: { files: "src/legacy/**" }, as: "none", reason: "A step of reading the record back, not a service of its own." },
            { where: { symbol: "^prepare" }, as: "none", reason: "A detail of the services that call it." },
            { where: { symbol: "^handle" }, as: "application.applicationfunction", reason: "Each handles one request." },
          ],
          confirm: true,
        })
      );
      expect(decided.changeset.name).toBe(changeset);
      // Decisions kept without their code's hash: nothing says whether the code changed, so each is listed once as can't tell.
      const decisionsFile = await decisionsFilePath(rootPath);
      const decisions = JSON.parse(await readFile(decisionsFile, "utf-8"));
      for (const record of Object.values(decisions.notElements) as Array<Record<string, unknown>>) delete record.code;
      await writeFile(decisionsFile, JSON.stringify(decisions), "utf-8");

      const run = within(await handler({ since: "main", rootPath, changeset }));
      expect(run.carried.cantTell.total).toBe(52);
      expect(run.carried.cantTell.items.length).toBeLessThan(52);
      expect(run.carried.more).toContain('list: "carried"');
      const helpers = run.unchanged.unmodelledCalls.helperCallsLeftOut;
      expect(helpers.total).toBe(12);
      expect(helpers.first.length).toBeLessThan(12);
      expect(helpers.more).toContain('list: "helperCallsLeftOut"');
      // The lists the calls name hold them all.
      expect(ok(await handler({ changeset, since: "main", list: "helperCallsLeftOut", rootPath })).total).toBe(12);
      expect(ok(await handler({ changeset, since: "main", list: "carried", rootPath })).total).toBe(52);
    },
    SLOW
  );

  it("folds what no list length shortens: earlier decisions, helpers, files, skipped symbols and any other long list", () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `src/legacy/area/records.ts#${long("readBack", i)}`);
    const carried = (n: number) => ({ total: n, items: names(20).map((symbol) => ({ file: "src/legacy/area/records.ts", symbol, decided: "none" })), note: "Their file changed since." });
    const answer: Record<string, unknown> = {
      open: { cards: 900 },
      carried: { cantTell: carried(1431), toCheck: carried(40) },
      unchanged: { unmodelledCalls: { total: 3, helperCallsLeftOut: { total: 30, first: names(10).map((helper) => ({ helper, why: "shared", callers: names(3), callerCount: 4, reaches: [] })) } } },
      routeCandidates: { total: 60, returned: 0, items: [], byFile: names(60) },
      decide: { total: 10, attention: Array.from({ length: 10 }, (_, i) => ({ index: i, status: "applied", skipped: [{ reason: "modelled", count: 40, symbols: names(20) }] })) },
      ruleWarnings: names(50),
    };
    const folded = foldForSize(answer, BUDGET) as any;
    expect(bytesOf(folded)).toBeLessThanOrEqual(BUDGET);
    expect(folded.carried.cantTell).toEqual({ total: 1431, items: [] });
    expect(folded.carried.more).toContain('list: "carried"');
    expect(folded.unchanged.unmodelledCalls.helperCallsLeftOut).toMatchObject({ total: 30, first: [] });
    expect(folded.unchanged.unmodelledCalls.helperCallsLeftOut.more).toContain('list: "helperCallsLeftOut"');
    expect(folded.routeCandidates.filesTotal).toBe(60);
    // A skipped group keeps its count, which is the whole.
    expect(folded.decide.attention[0].skipped[0].count).toBe(40);
    expect(folded.decide.attention[0].skipped[0].symbols.length).toBeLessThan(20);
    // Anything else still long is cut last, with its true length said.
    expect(foldForSize(answer, 5 * 1024)).toMatchObject({ listsCut: { lengths: { ruleWarnings: 50 } } });
    // A full answer is never sent to detail: "full" for what was cut.
    expect((foldForSize(answer, 5 * 1024, { full: true }) as any).listsCut).toBeUndefined();
  });

  it("says once what an answer says twice, and counts the card section's run-wide rows, before it is over", () => {
    const files = Array.from({ length: 11 }, (_, i) => `cli/src/mcp/tools/${long("file", i)}.ts`);
    const stale = "3 source file(s) have uncommitted edits made after the index was taken. Re-index with codebase_index.";
    const answer: Record<string, unknown> = {
      warning: stale,
      listsShortened: "The lists show at most 0 item(s) here.",
      index: { indexed: true, fresh: false, reason: files.join(", "), uncommittedEdits: files },
      next: ["3 source file(s) changed after the index was taken, so this run did not read them: call codebase_index, then run again."],
      tier1: { state: "off", reason: "Tier 1 is opt-in.", notice: "Tier 1 is off: Tier 1 is opt-in." },
      undecided: { total: 900, groups: { total: 40, items: files }, byKind: files.map((label) => ({ label, cards: 1 })) },
    };
    const folded = foldForSize(answer, 2200) as any;
    expect(folded.warning).toBeUndefined();
    expect(folded.listsShortened).toBeUndefined();
    expect(folded.index).toEqual({ indexed: true, fresh: false, uncommittedEditsTotal: 11 });
    expect(folded.tier1).toEqual({ state: "off", reason: "Tier 1 is opt-in." });
    // The next step that says it stays, with the call.
    expect(folded.next).toEqual(answer.next);
    // The page of groups is what was asked for; the rows about the whole run are cut, with their number said.
    expect(folded.undecided.groups.items).toHaveLength(11);
    expect(folded.undecided.byKind).toHaveLength(3);
    expect(folded.listsCut.lengths["undecided.byKind"]).toBe(11);
  });
});
