/**
 * codebase_extract answers say what happened (#2028): which decided rules were saved to the rules file (#1940), a detect_changes
 * fallback at the top with what to do next (#1991), an empty suggestedUpdates list that answers (#1992), and the argument shapes the
 * tool documents (#1973): acceptDeletes as an item or a string, view carrying the page size.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import {
  acceptDeletesReport,
  codebaseExtractTool,
  createCodebaseExtractHandler,
  listWithinBudget,
  normalizeAcceptDeletes,
  readShown,
  withoutReadingNotes,
  sameFileByFile,
  sameFileSection,
  foldForSize,
  shortSameFileRow,
  writeShown,
} from "../../../src/mcp/tools/codebase-extract.js";
import { acceptedDeletes } from "../../../src/analyzers/suggestions.js";
import { analyzerProcesses } from "../../../src/analyzers/start-failure.js";
import { registeredInputSchema } from "../../../src/mcp/tool-registry.js";
import { compactJson } from "../../../src/mcp/tools/shared.js";
import type { CandidateDelete } from "../../../src/analyzers/extraction-plan.js";
import { detectionFallbackNotice, notACommitEvidence } from "../../../src/mcp/tools/codebase-extract-detect.js";
import { normalizeToolArguments } from "../../../src/mcp/strict-schema.js";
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


interface Harness {
  deps: CodebaseToolDeps;
  project: FakeProject;
  changes: { value: CodeChangesResult | null };
}

function harness(p: FakeProject = springProject()): Harness {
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
  const dir = join(tmpdir(), `dr-mcp-answers-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Answers Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function freshRoot(): Promise<string> {
  const dir = join(tmpdir(), `dr-mcp-answers-fresh-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  const root = await realpath(dir);
  await Model.init(root, { name: "Fresh", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  await writeIndexMeta(META, root, "cbm");
  return root;
}


const RULES_FILE = () => join(rootPath, "documentation-robotics", "extraction-rules.yaml");

describe("decided rules say whether they were saved (#1940)", () => {
  it("a kept item is saved to the rules file; one not kept applies to this run only", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const r = ok(
      await handler({
        rootPath,
        confirm: true,
        verbose: true,
        detail: "full",
        decide: [
          { name: "not-tests", where: { files: "src/test/" }, as: "none", reason: "test helpers", keep: true },
          { name: "not-config", where: { files: "src/main/resources/" }, as: "none", reason: "resources" },
        ],
      })
    );
    const results = r.decide.results as any[];
    expect(results.find((x) => x.rule === "not-tests")).toMatchObject({ status: "kept", saved: "rules-file" });
    expect(results.find((x) => x.rule === "not-config")).toMatchObject({ saved: "this-run" });
    const reports = r.rules.decided.items as any[];
    expect(reports.find((x) => x.rule === "not-tests").saved).toBe("rules-file");
    expect(reports.find((x) => x.rule === "not-config").saved).toBe("this-run");
    expect(r.rules.savedByThisCall).toEqual(["not-tests"]);
    expect(r.rules.note).toContain("this-run was applied to this run only");
    expect(await readFile(RULES_FILE(), "utf-8")).toContain("not-tests");
    expect(await readFile(RULES_FILE(), "utf-8")).not.toContain("not-config");
  }, SLOW);

  it("a preview says would-save and writes nothing; a later run reads the saved rule as in the file", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const preview = ok(
      await handler({ rootPath, preview: true, decide: [{ name: "not-tests", where: { files: "src/test/" }, as: "none", reason: "test helpers", keep: true }], verbose: true })
    );
    expect((preview.decide.results as any[])[0]).toMatchObject({ status: "would-apply", saved: "would-save" });
    expect(existsSync(RULES_FILE())).toBe(false);
    ok(await handler({ rootPath, confirm: true, decide: [{ name: "not-tests", where: { files: "src/test/" }, as: "none", reason: "test helpers", keep: true }] }));
    clearModelCache();
    const later = ok(await handler({ rootPath }));
    expect((later.rules.decided.items as any[]).find((x) => x.rule === "not-tests").saved).toBe("rules-file");
    expect(later.rules.savedByThisCall).toBeUndefined();
  }, SLOW);

  it("a kept item is a rule, whatever it matched: one that matches nothing is saved, and says what it matched (#2097)", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const item = { name: "not-here", where: { files: "nowhere/" }, as: "none", reason: "code to come", keep: true };
    const preview = ok(await handler({ rootPath, preview: true, verbose: true, decide: [item] }));
    expect((preview.decide.results as any[])[0]).toMatchObject({ status: "no-match", saved: "would-save" });
    expect(existsSync(RULES_FILE())).toBe(false);
    const r = ok(await handler({ rootPath, confirm: true, verbose: true, decide: [item, { name: "not-either", where: { files: "nowhere/else/" }, as: "none", reason: "not kept" }] }));
    const results = r.decide.results as any[];
    expect(results[0]).toMatchObject({ status: "no-match", kept: true, saved: "rules-file" });
    expect(results[0].notes[0]).toContain("matched nothing in this run");
    // An item that is not kept and matched nothing writes nothing.
    expect(results[1]).toMatchObject({ status: "no-match", saved: "this-run" });
    expect(results[1].kept).toBeUndefined();
    const text = await readFile(RULES_FILE(), "utf-8");
    expect(text).toContain("name: not-here");
    expect(text).toContain("nowhere/");
    expect(text).not.toContain("not-either");
  }, SLOW);
});

describe("a card with no visibility is addressed as none (#2182)", () => {
  it("decide's where takes visibility: none, and refuses '-' naming the values", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    const view = ok(await handler({ rootPath, view: { visibility: "none" } }));
    expect(view.undecided.total).toBeGreaterThan(0);
    const none = ok(await handler({ rootPath, preview: true, verbose: true, decide: [{ where: { visibility: "none" }, as: "none", reason: "no visibility" }] }));
    expect((none.decide.results as any[])[0]).toMatchObject({ status: "would-apply", matched: view.undecided.total });
    const dash = ok(await handler({ rootPath, preview: true, verbose: true, decide: [{ where: { visibility: "-" }, as: "none", reason: "typo" }] }));
    expect((dash.decide.results as any[])[0].status).toBe("invalid");
    expect(JSON.stringify(dash.decide)).toContain("exported, local, public, private, protected, none");
  }, SLOW);
});

describe("suggestedUpdates is a list even when empty (#1992)", () => {
  it("a run says suggested.updates total 0, and list: suggestedUpdates answers with an empty list", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ rootPath }));
    expect(run.suggested.updates).toMatchObject({ total: 0, items: [] });
    const list = ok(await handler({ rootPath, list: "suggestedUpdates" }));
    expect(list).toMatchObject({ list: "suggestedUpdates", total: 0, items: [] });
  }, SLOW);

  it("list: ruleDecided without a rule is still refused", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ rootPath }));
    const bad = await handler({ rootPath, list: "ruleDecided" });
    expect(bad.isError).toBe(true);
  }, SLOW);
});

describe("a detect_changes fallback is said first, with what to do next (#1991)", () => {
  it("names why, what it costs and the next step, by reason", () => {
    expect(detectionFallbackNotice(undefined)).toBeUndefined();
    const cut = detectionFallbackNotice("detect_changes failed: codebase-memory-mcp detect_changes failed: the result was cut short and can't be continued")!;
    expect(cut.why).toContain("the result was cut short");
    expect(cut.effect).toContain("impacted");
    expect(cut.next).toContain(".cbmignore");
    expect(detectionFallbackNotice("2 source file(s) have uncommitted edits the index hasn't seen, so its symbols' lines there are out of date")!.next).toContain("codebase_index");
    expect(detectionFallbackNotice("the analyzer has no detect_changes")!.next).toContain("the cards don't depend on it");
    expect(detectionFallbackNotice("detect_changes diffed from def4567, not the range's merge base abc123")!.next).toContain("force: true");
    expect(detectionFallbackNotice("something else")!.next).toContain("The cards don't depend on it");
  });

  it("says to run again, not to re-index, when the analyzer could not resolve the commits (#2689)", () => {
    const next = detectionFallbackNotice('detect_changes failed: git revision resolution failed: base_branch "abc123" or HEAD is not a commit')!.next;
    expect(next).toContain("run the same call again");
    expect(next).toContain("No re-index is needed");
    expect(next).not.toContain("force: true");
  });

  it("records what git resolves and which daemon ran, for a report of a commit the analyzer could not resolve (#2689)", async () => {
    const read = analyzerProcesses.read;
    analyzerProcesses.read = () => [{ pid: 4242, age: "3h 12m", seconds: 11520, kind: "daemon" }];
    // A repository of its own: the release gate's Linux run tests an export of the commit, which has none.
    const repo = join(tmpdir(), `dr-evidence-${process.pid}-${Date.now()}`);
    try {
      await mkdir(repo, { recursive: true });
      const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf-8" }).trim();
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "--no-verify", "-m", "one");
      const head = git("rev-parse", "HEAD");
      const none = "0".repeat(40);
      const why = detectionFallbackNotice("detect_changes failed: x", notACommitEvidence(repo, head, head, "2026-12-01T10:00:00.000Z"))!.why;
      expect(why).toContain("Asked twice, failed at 2026-12-01T10:00:00.000Z.");
      expect(why).toContain(`resolved both (base ${head}, HEAD ${head}); analyzer daemon now pid 4242, up 3h 12m`);
      expect(notACommitEvidence(repo, none, head, undefined)).toContain("did not resolve base (");
    } finally {
      analyzerProcesses.read = read;
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe("codebase_extract takes the shapes it documents (#1973)", () => {
  const schema = z.object(codebaseExtractTool.inputSchema as z.ZodRawShape);
  const accepted = Object.keys(codebaseExtractTool.inputSchema);

  it("acceptLinks takes {all: true}, an item, a list or a string", () => {
    for (const acceptLinks of [{ all: true }, [{ all: true }], "all", { edge: "CALLS", minConfidence: 0.9 }]) {
      expect(schema.safeParse({ acceptLinks }).success).toBe(true);
    }
  });

  it("acceptDeletes takes an item, a list, \"all\" or an evidence kind, and refuses another string naming the forms", () => {
    for (const acceptDeletes of [{ evidence: "symbol-missing" }, [{ evidence: "symbol-missing" }], "all", "file-deleted", { all: true }]) {
      expect(schema.safeParse({ acceptDeletes }).success).toBe(true);
    }
    expect(normalizeAcceptDeletes({ evidence: "symbol-missing" })).toEqual([{ evidence: "symbol-missing" }]);
    expect(normalizeAcceptDeletes("all")).toEqual([{ all: true }]);
    expect(normalizeAcceptDeletes("file-deleted")).toEqual([{ evidence: "file-deleted" }]);
    expect(normalizeAcceptDeletes(["file-deleted", { ids: ["a.b.c"] }])).toEqual([{ evidence: "file-deleted" }, { ids: ["a.b.c"] }]);
    expect(normalizeAcceptDeletes(undefined)).toBeUndefined();
    expect(() => normalizeAcceptDeletes("remove everything")).toThrow(/not an item/);
  });

  it("acceptDeletes read as JSON text is the items it holds, checked like an item: a wrong key is named with the keys an item takes (#2258)", () => {
    expect(normalizeAcceptDeletes(JSON.stringify([{ evidence: "symbol-missing" }, { ids: ["a.b.c"] }]))).toEqual([{ evidence: "symbol-missing" }, { ids: ["a.b.c"] }]);
    expect(normalizeAcceptDeletes(JSON.stringify({ all: true }))).toEqual([{ all: true }]);
    expect(normalizeAcceptDeletes([JSON.stringify({ files: "src/gone/" }), "file-deleted"])).toEqual([{ files: "src/gone/" }, { evidence: "file-deleted" }]);
    // A JSON string inside the text is read as the string forms are.
    expect(normalizeAcceptDeletes(JSON.stringify(["all", "file-deleted"]))).toEqual([{ all: true }, { evidence: "file-deleted" }]);
    let unknown: any;
    try {
      normalizeAcceptDeletes(JSON.stringify([{ evidence: "symbol-missing", why: "gone" }]));
    } catch (e) {
      unknown = e;
    }
    expect(unknown.message).toContain("An acceptDeletes[] item doesn't take 'why'");
    expect(unknown.message).toContain("It takes: evidence, files, ids, all");
    expect(unknown.suggestions.join(" ")).toContain("{evidence, files, ids, all}");
    // Text that is neither a form nor JSON names the forms, with the keys an item takes.
    expect(() => normalizeAcceptDeletes("{evidence")).toThrow(/not an item/);
  });

  it("acceptDeletes with an item reaches the handler as a list and accepts what it names", async () => {
    const h = harness();
    const r = await createCodebaseExtractHandler(h.deps)({ rootPath, acceptDeletes: { all: true } as any });
    expect(r.isError).toBeFalsy();
  }, SLOW);

  it("view carries the page size as limit, pageSize or page, read as the top-level argument with a note", () => {
    const { args, notes } = normalizeToolArguments("codebase_extract", { view: { files: "src/", limit: 5 } }, accepted);
    expect(args).toEqual({ view: { files: "src/" }, pageSize: 5 });
    expect(notes).toEqual(["'view.limit' was read as 'pageSize': codebase_extract takes 'pageSize' as its own argument, not inside view"]);
    expect(normalizeToolArguments("codebase_extract", { view: { page: 2, pageSize: 10 } }, accepted).args).toEqual({ view: {}, page: 2, pageSize: 10 });
    // The top-level argument wins: the view's stays in the view, which refuses it as before.
    const both = normalizeToolArguments("codebase_extract", { pageSize: 3, view: { limit: 5 } }, accepted).args as any;
    expect(both).toEqual({ pageSize: 3, view: { limit: 5 } });
    expect(schema.safeParse(both).success).toBe(false);
    // Another tool's view is left alone.
    expect(normalizeToolArguments("model_search", { view: { limit: 5 } }, ["view", "limit"]).args).toEqual({ view: { limit: 5 } });
  });
});

describe("the cards the agent was shown outlive a commit that leaves their files alone, and writes are not lost (#2028)", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

  it("keeps the shown cards whose files the commit did not change, and drops the others", async () => {
    git(rootPath, "init", "-q");
    git(rootPath, "config", "user.email", "t@example.test");
    git(rootPath, "config", "user.name", "t");
    await writeFile(join(rootPath, "a.ts"), "export const a = 1;\n");
    await writeFile(join(rootPath, "b.ts"), "export const b = 1;\n");
    git(rootPath, "add", "a.ts", "b.ts");
    git(rootPath, "commit", "-qm", "one");
    const first = git(rootPath, "rev-parse", "HEAD");
    await writeShown(rootPath, "run", first, [{ cardId: "card-a", file: "a.ts" }, { cardId: "card-b", file: "b.ts" }], rootPath);
    expect([...(await readShown(rootPath, "run", first, rootPath))].sort()).toEqual(["card-a", "card-b"]);

    await writeFile(join(rootPath, "b.ts"), "export const b = 2;\n");
    git(rootPath, "commit", "-qam", "two");
    const second = git(rootPath, "rev-parse", "HEAD");
    expect([...(await readShown(rootPath, "run", second, rootPath))]).toEqual(["card-a"]);
    // Another changeset's record, or a commit git can't compare, shows nothing.
    expect((await readShown(rootPath, "other", second, rootPath)).size).toBe(0);
    expect((await readShown(rootPath, "run", second)).size).toBe(0);
  });

  it("reads a changed file by its path from a codebase folder inside the repository", async () => {
    git(rootPath, "init", "-q");
    git(rootPath, "config", "user.email", "t@example.test");
    git(rootPath, "config", "user.name", "t");
    const sub = join(rootPath, "services", "api");
    await mkdir(join(sub, "src"), { recursive: true });
    await writeFile(join(sub, "src", "a.ts"), "export const a = 1;\n");
    await writeFile(join(sub, "src", "b.ts"), "export const b = 1;\n");
    git(rootPath, "add", ".");
    git(rootPath, "commit", "-qm", "one");
    const first = git(rootPath, "rev-parse", "HEAD");
    await writeShown(rootPath, "run", first, [{ cardId: "card-a", file: "src/a.ts" }, { cardId: "card-b", file: "src/b.ts" }], sub);
    await writeFile(join(sub, "src", "a.ts"), "export const a = 2;\n");
    git(rootPath, "commit", "-qam", "two");
    const second = git(rootPath, "rev-parse", "HEAD");
    // The card paths are from the codebase folder, so a commit that changed src/a.ts there drops card-a and keeps card-b.
    expect([...(await readShown(rootPath, "run", second, sub))]).toEqual(["card-b"]);
  });

  it("a write that lists no card keeps the run's record, a commit since drops only the cards of changed files, and another run starts its own (#2617)", async () => {
    git(rootPath, "init", "-q");
    git(rootPath, "config", "user.email", "t@example.test");
    git(rootPath, "config", "user.name", "t");
    await writeFile(join(rootPath, "a.ts"), "export const a = 1;\n");
    await writeFile(join(rootPath, "b.ts"), "export const b = 1;\n");
    git(rootPath, "add", "a.ts", "b.ts");
    git(rootPath, "commit", "-qm", "one");
    const first = git(rootPath, "rev-parse", "HEAD");
    await writeShown(rootPath, "run", first, [{ cardId: "card-a", file: "a.ts" }, { cardId: "card-b", file: "b.ts" }], rootPath);
    // A grouped re-run at the same head lists nothing: what was shown stays shown.
    await writeShown(rootPath, "run", first, [], rootPath);
    expect([...(await readShown(rootPath, "run", first, rootPath))].sort()).toEqual(["card-a", "card-b"]);
    // A re-run after a commit that changed b.ts lists nothing: card-a is still shown at the new head, card-b is not.
    await writeFile(join(rootPath, "b.ts"), "export const b = 2;\n");
    git(rootPath, "commit", "-qam", "two");
    const second = git(rootPath, "rev-parse", "HEAD");
    await writeShown(rootPath, "run", second, [], rootPath);
    expect([...(await readShown(rootPath, "run", second, rootPath))]).toEqual(["card-a"]);
    // A re-run that lists a card adds it; a run of another name starts a record of its own.
    await writeShown(rootPath, "run", second, [{ cardId: "card-c", file: "b.ts" }], rootPath);
    expect([...(await readShown(rootPath, "run", second, rootPath))].sort()).toEqual(["card-a", "card-c"]);
    await writeShown(rootPath, "other", second, [{ cardId: "card-z", file: "a.ts" }], rootPath);
    expect([...(await readShown(rootPath, "other", second, rootPath))]).toEqual(["card-z"]);
    expect((await readShown(rootPath, "run", second, rootPath)).size).toBe(0);
  });

  it("concurrent writes add to one record without losing each other's cards", async () => {
    await writeShown(rootPath, "run", "head", []);
    await Promise.all(Array.from({ length: 12 }, (_, i) => writeShown(rootPath, "run", "head", [{ cardId: `c${i}`, file: `f${i}.ts` }])));
    expect((await readShown(rootPath, "run", "head")).size).toBe(12);
  });
});


describe("acceptDeletes never stages nothing without saying why (#2588)", () => {
  const plain: CandidateDelete = { id: "application.applicationfunction.gone", layer: "application", type: "applicationfunction", file: "src/gone.ts", evidence: "file-deleted", detail: "" };
  const renamed: CandidateDelete = {
    id: "testing.testcasesketch.old-title",
    layer: "testing",
    type: "testcasesketch",
    file: "tests/a.test.ts",
    symbol: "suite > old title",
    evidence: "symbol-missing",
    detail: "",
    renamedTo: [{ file: "tests/a.test.ts", symbol: "suite > new title", why: "near" }],
  };
  const moved: CandidateDelete = { ...plain, id: "application.applicationfunction.moved", file: "src/m.ts", evidence: "symbol-missing", movedTo: [{ cardId: "card-m", file: "src/n.ts" }] };
  const rerun = 'changeset: "extract-pr", since: "main"';

  it("all: true over likely renames and moves names each, why, and the exact call that takes them by id", () => {
    const items = [{ all: true as const }];
    const report = acceptDeletesReport(items, acceptedDeletes(items, [renamed, moved]), { staged: 0, listed: 2, rerun, shown: 10 }) as any;
    expect(report.staged).toBe(0);
    expect(report.matchedNothing).toEqual([0]);
    expect(report.items[0].message).toContain("likely renames or moves, which only an id takes");
    expect(report.heldBack.count).toBe(2);
    expect(report.heldBack.items).toEqual([
      { id: renamed.id, why: expect.stringContaining("probably renamed"), renamedTo: "suite > new title" },
      { id: moved.id, why: expect.stringContaining("probably moved"), movedTo: "src/n.ts" },
    ]);
    // The call is written out whole: the run's own arguments and the ids.
    expect(report.heldBack.message).toContain(`call codebase_extract with ${rerun}, acceptDeletes: [{ids: ${JSON.stringify([renamed.id, moved.id])}}]`);
    expect(report.heldBack.message).toContain("model_update");
  });

  it("names the ids it lists in the call, and points to the list for the rest", () => {
    const many = Array.from({ length: 4 }, (_, i) => ({ ...renamed, id: `testing.testcasesketch.old-${i}` }));
    const items = [{ all: true as const }];
    const report = acceptDeletesReport(items, acceptedDeletes(items, many), { staged: 0, listed: 4, rerun, shown: 2 }) as any;
    expect(report.heldBack.items).toHaveLength(2);
    expect(report.heldBack.notListed).toBe(2);
    expect(report.heldBack.message).toContain(`acceptDeletes: [{ids: ${JSON.stringify(["testing.testcasesketch.old-0", "testing.testcasesketch.old-1"])}}]`);
    expect(report.heldBack.message).toContain('list: "candidateDeletes" lists the other 2');
  });

  it("an item that matched nothing says whether the run suggested any delete at all", () => {
    const items = [{ all: true as const }];
    const none = acceptDeletesReport(items, acceptedDeletes(items, []), { staged: 0, listed: 0, rerun, shown: 10 }) as any;
    expect(none.items[0].message).toContain("suggests no deletes");
    expect(none.heldBack).toBeUndefined();
    const miss = [{ evidence: "file-renamed" }];
    const missed = acceptDeletesReport(miss, acceptedDeletes(miss, [plain]), { staged: 0, listed: 1, rerun, shown: 10 }) as any;
    expect(missed.items[0].message).toContain('Matched none of the 1 suggested delete(s): list: "candidateDeletes"');
    // An item that took something has no message.
    const took = [{ all: true as const }];
    const staged = acceptDeletesReport(took, acceptedDeletes(took, [plain, renamed]), { staged: 1, listed: 2, rerun, shown: 10 }) as any;
    expect(staged.items).toEqual([{ index: 0, matched: 1 }]);
    expect(staged.heldBack.count).toBe(1);
  });

  it("refuses a shape it doesn't take, naming the shapes and the call, never reading it as accepting nothing", () => {
    const schema = registeredInputSchema("codebase_extract", codebaseExtractTool.inputSchema);
    for (const acceptDeletes of [{ all: false }, { all: "yes" }, true, [{ all: false }]]) {
      const parsed = schema.safeParse({ acceptDeletes });
      expect(parsed.success).toBe(false);
      const message = parsed.error!.issues.map((i) => i.message).join(" ");
      expect(message).toContain("is not one of its forms");
      expect(message).toContain("{evidence, files, ids, all: true}");
      expect(message).toContain("acceptDeletes: {all: true}");
    }
    const links = schema.safeParse({ acceptLinks: { all: false } });
    expect(links.success).toBe(false);
    expect(links.error!.issues.map((i) => i.message).join(" ")).toContain("acceptLinks: {all: true}");
    // The shapes it takes still parse.
    for (const acceptDeletes of [{ all: true }, "all", [{ ids: ["a.b.c"] }], "symbol-missing"]) expect(schema.safeParse({ acceptDeletes }).success).toBe(true);
  });
});

describe("codebase_extract answers keep to the one 15 KB budget (#2589)", () => {
  it("says each file and its same-file neighbours once, however many elements were staged beside them (#2705)", () => {
    const beside = ["t.a", "t.b", "t.c", "t.d", "t.e"].map((id) => ({ id }));
    const add = (id: string, file: string, sameFile: Array<{ id: string }>) => ({ id, sameFile, symbol: { card: { file_path: file, name: id } } });
    const sym = (ids: string[]) => ids.map((id) => ({ id, symbol: id }));
    const adds = [...Array.from({ length: 6 }, (_, i) => add(`new.${i}`, "a.ts", beside)), add("other.x", "b.ts", [{ id: "t.z" }]), add("kept.y", "b.ts", [{ id: "t.z" }])];
    const decided = { rules: [{ compiled: { rule: { name: "call-rule" } } }], byCard: new Map() };
    const byRule = new Map([["call-rule", { staged: adds.slice(0, 7).map((a) => a.id) }]]);
    const rows = sameFileByFile(decided as any, { adds, byRule } as any);
    // kept.y is not of this call's items.
    expect(rows).toEqual([
      { file: "a.ts", beside: ["t.a", "t.b", "t.c", "t.d", "t.e"], added: sym(["new.0", "new.1", "new.2", "new.3", "new.4", "new.5"]) },
      { file: "b.ts", beside: ["t.z"], added: sym(["other.x"]) },
    ]);
    expect(shortSameFileRow(rows[0])).toEqual({ file: "a.ts", beside: ["t.a", "t.b", "t.c"], besideMore: 2, added: sym(["new.0", "new.1", "new.2"]), addedMore: 3 });
    expect(shortSameFileRow(rows[1])).toEqual({ file: "b.ts", beside: ["t.z"], added: sym(["other.x"]) });
  });

  const BUDGET = 15 * 1024;

  it("keeps a row of same-file neighbours small however many cases one file has, and folds the rows of a large answer to their total (#2705)", () => {
    const add = (i: number, file: string) => ({ id: `testing.testcasesketch.${"a-long-title-".repeat(6)}${i}`, sameFile: [{ id: "testing.testcasesketch.beside" }], symbol: { card: { file_path: file, name: `suite > ${"a long title ".repeat(6)}${i}` } } });
    const adds = Array.from({ length: 301 }, (_, i) => add(i, "a.test.ts"));
    const decided = { rules: [{ compiled: { rule: { name: "call-rule" } } }], byCard: new Map() };
    const rows = sameFileByFile(decided as any, { adds, byRule: new Map([["call-rule", { staged: adds.map((x) => x.id) }]]) } as any);
    expect(rows).toHaveLength(31);
    expect(rows.reduce((n, r) => n + r.added.length, 0)).toBe(301);
    for (const row of rows) expect(Buffer.byteLength(compactJson(row), "utf-8")).toBeLessThan(BUDGET / 2);

    const section = sameFileSection(rows, { total: rows.length, returned: 31, items: rows.map(shortSameFileRow) }, false);
    const folded = foldForSize({ decide: { counts: { applied: 301 }, ...section } }, BUDGET) as any;
    expect(folded.decide.counts).toEqual({ applied: 301 });
    expect(folded.decide.sameFile).toMatchObject({ elements: 301, total: 31, returned: 0, items: [], more: expect.stringContaining('list: "sameFile"') });
    expect(Buffer.byteLength(compactJson(folded), "utf-8")).toBeLessThanOrEqual(BUDGET);
    expect((foldForSize({ preview: true, decide: { ...section } }, 100) as any).decide.sameFile.more).toContain("preview: true and no since or changeset");
    // A preview's list call names no range and no changeset, which would preview again without the decide items.
    expect((sameFileSection(rows, {}, true) as any).sameFile.next).toContain('preview: true, list: "sameFile" and no since or changeset');
    expect((sameFileSection(rows, {}, false) as any).sameFile.next).toContain('list: "sameFile" for every id');
  });

  it("a list read holds as many items as keep the whole answer, header included, within the budget, and at least one", () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ id: `item-${i}`, text: "x".repeat(300) }));
    const header = { note: "y".repeat(3000) };
    const answer = (held: number) => ({ ...header, items: items.slice(0, held), returned: held });
    const result = listWithinBudget(items, 0, 100, answer) as any;
    expect(Buffer.byteLength(compactJson(result), "utf-8")).toBeLessThanOrEqual(BUDGET);
    expect(result.returned).toBeGreaterThan(20);
    expect(result.returned).toBeLessThan(100);
    // One item over the budget still comes back alone, so reading on moves on.
    const huge = [{ text: "z".repeat(BUDGET * 2) }, { text: "z" }];
    expect((listWithinBudget(huge, 0, 100, (held) => ({ items: huge.slice(0, held), returned: held })) as any).returned).toBe(1);
  });

  it("an answer without its reading notes keeps the cards' own notes, its kept notes and says how to get the rest", () => {
    const answer = {
      message: "a message stays",
      purposeNote: "kept",
      storeCandidates: { total: 3, note: "a reading note", items: [] },
      undecided: { total: 1, note: "a section note", detailNote: "cards are compact", items: [{ card: "c1", note: "the card's own note" }] },
    };
    const plain = withoutReadingNotes(answer) as any;
    expect(plain.notesLeftOut).toContain('detail: "full"');
    expect(plain.message).toBe("a message stays");
    expect(plain.purposeNote).toBe("kept");
    expect(plain.storeCandidates).toEqual({ total: 3, items: [] });
    expect(plain.undecided.note).toBeUndefined();
    expect(plain.undecided.detailNote).toBe("cards are compact");
    expect(plain.undecided.items).toEqual([{ card: "c1", note: "the card's own note" }]);
  });
});
