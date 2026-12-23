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
import { codebaseExtractTool, createCodebaseExtractHandler, normalizeAcceptDeletes, readShown, writeShown } from "../../../src/mcp/tools/codebase-extract.js";
import { detectionFallbackNotice } from "../../../src/mcp/tools/codebase-extract-detect.js";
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
    expect(detectionFallbackNotice("the analyzer has no detect_changes")!.next).toContain("nothing needs doing");
    expect(detectionFallbackNotice("detect_changes diffed from def4567, not the range's merge base abc123")!.next).toContain("force: true");
    expect(detectionFallbackNotice("something else")!.next).toContain("Nothing needs doing");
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
    await writeShown(rootPath, "run", first, [{ cardId: "card-a", file: "a.ts" }, { cardId: "card-b", file: "b.ts" }], false, rootPath);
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
    await writeShown(rootPath, "run", first, [{ cardId: "card-a", file: "src/a.ts" }, { cardId: "card-b", file: "src/b.ts" }], false, sub);
    await writeFile(join(sub, "src", "a.ts"), "export const a = 2;\n");
    git(rootPath, "commit", "-qam", "two");
    const second = git(rootPath, "rev-parse", "HEAD");
    // The card paths are from the codebase folder, so a commit that changed src/a.ts there drops card-a and keeps card-b.
    expect([...(await readShown(rootPath, "run", second, sub))]).toEqual(["card-b"]);
  });

  it("concurrent writes add to one record without losing each other's cards", async () => {
    await writeShown(rootPath, "run", "head", [], false);
    await Promise.all(Array.from({ length: 12 }, (_, i) => writeShown(rootPath, "run", "head", [{ cardId: `c${i}`, file: `f${i}.ts` }], true)));
    expect((await readShown(rootPath, "run", "head")).size).toBe(12);
  });
});
