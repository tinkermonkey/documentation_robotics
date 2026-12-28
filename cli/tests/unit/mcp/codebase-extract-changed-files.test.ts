import { afterEach, beforeEach, describe, it, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CodeChangesResult } from "../../../src/analyzers/code-changes.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { Model } from "../../../src/core/model.js";
import { createCodebaseExtractHandler, filesChangedBetween } from "../../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { CONFIG, fakeGraph, HELPERS_FILE, OWNER_FILE, SERVICE_FILE, springProject, type FakeNode, type FakeProject } from "../../helpers/fake-cbm-graph.js";

describe("filesChangedBetween (#1697)", () => {
  it("names the files two commits differ in, and says nothing when git can't compare them", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dr-changed-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf-8" }).trim();
      git("init", "-q");
      writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
      git("add", ".");
      git("commit", "-q", "-m", "one");
      const first = git("rev-parse", "HEAD");
      writeFileSync(path.join(dir, "spec.e2e.ts"), "test();\n");
      git("add", ".");
      git("commit", "-q", "-m", "two");
      const second = git("rev-parse", "HEAD");

      expect(filesChangedBetween(dir, first, second)).toEqual(["spec.e2e.ts"]);
      expect(filesChangedBetween(dir, first, first)).toEqual([]);
      expect(filesChangedBetween(dir, "1".repeat(40), second)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The account of a since run's range (#2632)
// ---------------------------------------------------------------------------

const HEAD = "1111111111111111111111111111111111111111";
let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = realpathSync(mkdtempSync(path.join(tmpdir(), "dr-range-files-")));
  await Model.init(rootPath, { name: "Range Files Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta({ git_head: HEAD, timestamp: "2026-11-20T12:00:00.000Z", node_count: 120, edge_count: 340 }, rootPath, "cbm");
});

afterEach(() => {
  clearModelCache();
  rmSync(rootPath, { recursive: true, force: true });
});

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function handlerFor(project: FakeProject, changes: Partial<CodeChangesResult> & { changed: Set<string> }, over: Partial<CodebaseToolDeps> = {}) {
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", options),
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  const deps = {
    getAnalyzer: async (name: string) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => HEAD,
    codeChanges: async () => ({ base: "abc123", deleted: new Map(), ...changes }),
    codebaseFiles: () => ({ files: [], read: () => undefined }),
    sourceEdits: async () => [],
    ...over,
  } as unknown as CodebaseToolDeps;
  return createCodebaseExtractHandler(deps);
}

/** What the code graph makes of a YAML task: a Function in a file that is not source. */
const task = (file: string, name: string): FakeNode => ({ label: "Function", name, qualified_name: `proj.${file.replace(/[/.]/g, "_")}.${name}`, file_path: file, start_line: 1, end_line: 5 });

/** An Ansible role: tasks the graph has nodes in, defaults and templates it has none in. */
const TASKS = ["roles/web/tasks/main.yml", "roles/web/tasks/install.yml"];
const DEFAULTS = "roles/web/defaults/main.yml";
const TEMPLATES = ["roles/web/templates/site.conf.j2", "roles/web/templates/unit.service.j2"];
const ansible = (): FakeProject => ({ nodes: TASKS.flatMap((f) => [task(f, "Install"), task(f, "Start")]), edges: [] });

/** Elements sourced to whole files, with no symbol: what puts a file that is not code in the run's scope. */
async function modelled(files: string[]): Promise<void> {
  ok(
    await modelAddHandler({
      rootPath,
      elements: files.map((file, i) => ({ layer: "technology", type: "artifact", name: `Role file ${i}`, attributes: { artifactType: "configuration" }, sourceFile: file, sourceProvenance: "manual" })),
    })
  );
  clearModelCache();
}

/** Every file of the range is in the account once, and the answer's counts add up to them. */
async function accounted(handler: ReturnType<typeof handlerFor>, run: any, files: string[], read: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const listed = ok(await handler({ rootPath, list: "rangeFiles", ...read }));
  expect(listed.total).toBe(files.length);
  expect(listed.items.map((f: any) => f.file).sort()).toEqual([...files].sort());
  expect(Object.values(run.scope.files as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(files.length);
  return Object.fromEntries(listed.items.map((f: any) => [f.file, f]));
}

it("Every changed file is carded or named with a reason", async () => {
  execFileSync("git", ["init", "-q"], { cwd: rootPath });
  writeFileSync(path.join(rootPath, ".cbmignore"), "bench.ts\n");
  writeFileSync(path.join(rootPath, "bench.ts"), "export const a = 1;\n");
  await modelled([...TASKS, DEFAULTS, ...TEMPLATES]);
  const project = ansible();
  project.nodes.push(...springProject().nodes);
  const changed = [...TASKS, DEFAULTS, ...TEMPLATES, SERVICE_FILE, "bench.ts", "README.md", ".gitignore", "node_modules/x/index.js"];
  const handler = handlerFor(project, { changed: new Set(changed), deleted: new Map([["docs/gone.md", null]]) });
  const run = ok(await handler({ since: "main", rootPath }));

  expect(run.scope).toMatchObject({
    changedFiles: 10,
    deletedFiles: 1,
    files: { carded: 1, noCardKinds: 2, noGraphNodes: 4, notCode: 2, vendored: 1, deleted: 1 },
    read: { total: 1, files: [SERVICE_FILE] },
  });
  expect(run.scope.notRead.noCardKinds.files.map((f: any) => f.file)).toEqual([...TASKS].sort());
  expect(run.scope.notRead.noGraphNodes.files).toContainEqual({ file: "bench.ts", cbmignored: true });
  const byFile = await accounted(handler, run, [...changed, "docs/gone.md"]);
  expect(byFile[TEMPLATES[0]]).toEqual({ file: TEMPLATES[0], status: "noGraphNodes", modelElements: 1 });
  expect(byFile[SERVICE_FILE]).toMatchObject({ status: "carded", cards: 1, symbols: 1 });
  expect(run.interpret.start.join(" ")).toContain("Nothing here says the model matches them");
});

describe("a since run's message claims only what it read (#2632)", () => {
  const CLAIM = /already says|matches the code/;

  it("says nothing was compared when no symbol of the changed files was read, whichever way the run ends", async () => {
    const changed = [...TASKS, DEFAULTS, ...TEMPLATES];
    await modelled(changed);
    const handler = handlerFor(ansible(), { changed: new Set(changed) });

    const run = ok(await handler({ since: "main", rootPath }));
    expect(run.budget.symbols).toBe(0);
    expect(run.message).toContain("no symbol was read from the range's 5 changed file(s), so nothing was compared with the model");
    expect(run.message).toContain("5 of the range's 5 changed file(s) gave no symbol to compare");
    expect(run.message).toContain('list: "rangeFiles"');
    expect(run.message).not.toMatch(CLAIM);
    await accounted(handler, run, changed);

    // With a changeset asked for, landing it is not offered as a record that the model matches.
    const created = ok(await handler({ since: "main", rootPath, purpose: "reconcile", changeset: "reconcile-role", intent: "Reconcile the role" }));
    expect(created.changeset.created).toBe(true);
    expect(created.message).toContain("nothing was compared with the model");
    expect(created.message).not.toMatch(CLAIM);
    const again = ok(await handler({ changeset: "reconcile-role", since: "main", rootPath }));
    expect(again.message).toContain("nothing was compared with the model");
    expect(again.message).not.toMatch(CLAIM);
  });

  it("claims the code it read, and names what it didn't, when some files gave symbols", async () => {
    await modelled([DEFAULTS]);
    ok(await modelAddHandler({ rootPath, layer: "application", type: "applicationservice", name: "Owner Service", description: "Owners.", attributes: { serviceType: "synchronous" }, sourceFile: SERVICE_FILE, sourceSymbol: "OwnerService", sourceProvenance: "manual" }));
    clearModelCache();
    const handler = handlerFor(springProject(), { changed: new Set([SERVICE_FILE, DEFAULTS]) });
    const run = ok(await handler({ since: "main", rootPath }));
    expect(run.open.cards).toBe(0);
    expect(run.message).toContain("the model already says what the code this run read says");
    expect(run.message).toContain("1 of the range's 2 changed file(s) gave no symbol to compare");
    expect((await accounted(handler, run, [SERVICE_FILE, DEFAULTS]))[SERVICE_FILE]).toMatchObject({ status: "read", symbols: 1, modelElements: 1 });
  });
});

describe("files that changed after the index was taken (#2672)", () => {
  const NEW_FILES = ["src/new/Invoice.java", "src/new/InvoiceService.java"];

  it("names new uncommitted files the index hasn't seen as not read, with the codebase_index call, and never says there is nothing to do", async () => {
    ok(await changesetCreateHandler({ name: "invoices", rootPath }));
    const handler = handlerFor(springProject(), { changed: new Set(NEW_FILES) }, { sourceEdits: async () => NEW_FILES });
    const run = ok(await handler({ since: "HEAD", plan: "invoices", rootPath }));
    expect(run.open.cards).toBe(0);
    expect(run.index.state).toBe("fresh-with-uncommitted-edits");
    expect(run.scope.files).toEqual({ staleIndex: 2 });
    expect(run.scope.notRead.staleIndex).toMatchObject({ total: 2, files: NEW_FILES.map((file) => ({ file })) });
    const call = `codebase_index ${JSON.stringify({ wait: 30, rootPath })}`;
    expect(run.message).toContain(call);
    expect(run.message).toContain("nothing was compared with the model");
    expect(run.next[0]).toContain(call);
    const said = JSON.stringify([run.message, run.next, run.detectChangesFallback]);
    expect(said).not.toMatch(/nothing in the range is observable|already says|nothing needs doing/i);
  });

  it("an edited file whose earlier code gave cards is not read either, and a run with cards says so too", async () => {
    const handler = handlerFor(springProject(), { changed: new Set([SERVICE_FILE, HELPERS_FILE]) }, { sourceEdits: async () => [SERVICE_FILE] });
    const preview = ok(await handler({ since: "main", rootPath, preview: true }));
    expect(preview.message).toContain("1 source file(s) changed after the index was taken");
    const run = ok(await handler({ since: "main", rootPath }));
    expect(run.open.cards).toBeGreaterThan(0);
    expect(run.scope.notRead.staleIndex.files).toEqual([expect.objectContaining({ file: SERVICE_FILE, cards: 1 })]);
    expect(run.message).toContain("1 source file(s) changed after the index was taken");
    expect(run.next[0]).toContain("codebase_index");
  });

  it("a run of the whole codebase says so as well", async () => {
    const run = ok(await handlerFor({ nodes: [], edges: [] }, { changed: new Set() }, { sourceEdits: async () => NEW_FILES })({ rootPath }));
    expect(run.message).toContain("2 source file(s) changed after the index was taken");
    expect(run.message).not.toMatch(/already says/);
  });
});

describe("the account of the range in narrower and long runs (#2632)", () => {
  it("a narrower pass keeps the run's account of the files it didn't read", async () => {
    const changed = [SERVICE_FILE, HELPERS_FILE, OWNER_FILE, "README.md"];
    const handler = handlerFor(springProject(), { changed: new Set(changed) });
    const whole = ok(await handler({ since: "main", rootPath, changeset: "as-built", intent: "As built" }));
    const before = await accounted(handler, whole, changed, { changeset: "as-built" });
    const narrow = ok(await handler({ changeset: "as-built", files: [SERVICE_FILE], rootPath }));
    expect(narrow.scope.files).toEqual(whole.scope.files);
    expect(await accounted(handler, narrow, changed, { changeset: "as-built" })).toEqual(before);
  });

  it("a shortened list names the call that lists every file, and a preview's call reads the preview", async () => {
    const docs = Array.from({ length: 120 }, (_, i) => `docs/d${i}.md`);
    const handler = handlerFor(springProject(), { changed: new Set([SERVICE_FILE, ...docs]) });
    const preview = ok(await handler({ since: "main", rootPath, preview: true, detail: "compact" }));
    expect(preview.scope.notRead.notCode).toMatchObject({ total: 120, filesNotListed: 110 });
    expect(preview.scope.notRead.notCode.more).toContain('call codebase_extract with preview: true, list: "rangeFiles"');
    const page = ok(await handler({ rootPath, preview: true, list: "rangeFiles", limit: 50, offset: 100 }));
    expect(page.total).toBe(121);
    expect(page.items).toHaveLength(21);
  });
});
