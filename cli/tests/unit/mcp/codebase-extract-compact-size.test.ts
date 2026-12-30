/**
 * The compact answers of codebase_extract stay within a size budget (#2235, #2370, #2406): counts and what changed,
 * the run-wide evidence lists (storeCandidates, unmodelledCalls, weakCallPairs, ...) as totals with the call that reads them.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache, compactJson } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { createCodebaseExtractHandler, foldForSize, sharedCardFields } from "../../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import {
  writeIndexMeta,
  writeSession
} from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CodeChangesResult } from "../../../src/analyzers/code-changes.js";
import {
  CONFIG,
  P,
  fakeGraph,
  springProject,
  type FakeNode,
  type FakeProject
} from "../../helpers/fake-cbm-graph.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = {
  git_head: HEAD,
  timestamp: "2026-11-20T12:00:00.000Z",
  node_count: 120,
  edge_count: 340
};
const SLOW = 120_000;

/** What a compact answer may weigh: a few KB once nothing is open, under 8 KB for a run with cards left. */
const NOTHING_OPEN_BYTES = 4 * 1024;
const COMPACT_BYTES = 8 * 1024;
/** A decide with a hundred items that did nothing also lists the first ten of them in full. */
const ATTENTION_BYTES = 10 * 1024;

function text(result: any): string {
  return result.content[0].text;
}
function ok(result: any): any {
  if (result.isError) throw new Error(text(result));
  return JSON.parse(text(result));
}
const bytes = (result: any) => Buffer.byteLength(text(result), "utf-8");
/** The answer, once it weighs no more than the budget: a failure names what weighs most. */
function within(result: any, budget: number): any {
  const answer = ok(result);
  if (bytes(result) > budget)
    throw new Error(
      `the answer is ${bytes(result)} bytes, over ${budget}: ${weigh(answer)}`
    );
  return answer;
}
/** Bytes of each top-level key, largest first: what a failing size test prints. */
function weigh(answer: Record<string, unknown>): string {
  return Object.entries(answer)
    .map(
      ([k, v]) =>
        [k, Buffer.byteLength(JSON.stringify(v) ?? "", "utf-8")] as const
    )
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([k, n]) => `${k}=${n}`)
    .join(" ");
}

interface Harness {
  deps: CodebaseToolDeps;
  project: FakeProject;
  changes: { value: CodeChangesResult | null };
  files: Record<string, string>;
}

function harness(p: FakeProject): Harness {
  const h: Harness = {
    project: p,
    changes: { value: null },
    files: {},
    deps: undefined as unknown as CodebaseToolDeps
  };
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) =>
      collectExtraction(fakeGraph(h.project), CONFIG, "cbm", options)
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () =>
    Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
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
    codebaseFiles: () => ({
      files: Object.keys(h.files),
      read: (f) => h.files[f]
    })
  };
  return h;
}

const fn = (file: string, name: string): FakeNode => ({
  label: "Function",
  name,
  qualified_name: `${P}.${file.replace(/\.tsx?$/, "").replace(/\//g, ".")}.${name}`,
  file_path: file,
  start_line: 1,
  end_line: 9,
  source: `export function ${name}() {}`
});

/** The pile a since run over a busy range leaves: callers that call code no element names, folders of changed data, and writes to unplaced paths. */
const CALLERS = 30;
function busyProject(folders: number): {
  project: FakeProject;
  callers: FakeNode[];
  files: Record<string, string>;
  changed: string[];
} {
  const project = springProject();
  const callers: FakeNode[] = [];
  for (let i = 0; i < CALLERS; i++) {
    const caller = fn(`src/scripts/caller${i}.ts`, `runStep${i}`);
    const callee = fn(`src/scripts/library${i}.ts`, `inspectThing${i}`);
    callers.push(caller);
    project.nodes.push(caller, callee);
    project.edges.push({
      type: "CALLS",
      from: caller.qualified_name,
      to: callee.qualified_name,
      evidence: {
        strategy: "lsp_ts_import",
        confidence: 0.95,
        candidates: 1,
        callee: callee.name,
        importance: 4
      }
    });
  }
  // Calls the index matched by name alone (a low-confidence suffix match): weak pairs for the agent to check.
  for (let i = 0; i + 1 < 6; i++) {
    project.edges.push({
      type: "CALLS",
      from: callers[i].qualified_name,
      to: callers[i + 1].qualified_name,
      evidence: {
        strategy: "suffix_match",
        confidence: 0.28,
        candidates: 3,
        callee: callers[i + 1].name,
        importance: 4
      }
    });
  }
  const files: Record<string, string> = {
    "scripts/dump.ts": Array.from(
      { length: 40 },
      (_, i) => `fs.writeFileSync(name${i}, data${i});`
    ).join("\n")
  };
  // Folders of data the code reads: each one a store candidate in a range that changed them.
  const changed: string[] = [];
  for (let i = 0; i < folders; i++) {
    for (const f of [
      `fixtures/set${i}/a.layer.json`,
      `fixtures/set${i}/b.layer.json`
    ]) {
      files[f] = "{}";
      changed.push(f);
    }
    files[`tests/set${i}.test.ts`] =
      `readFileSync("fixtures/set${i}/a.layer.json")`;
  }
  return { project, callers, files, changed };
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  const dir = join(
    tmpdir(),
    `dr-mcp-compact-size-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, {
    name: "Compact Size Test Model",
    version: "0.1.0"
  });
  await writeSession(
    { active_analyzer: "cbm", selected_at: new Date().toISOString() },
    rootPath
  );
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function busy(folders = 6): Promise<{ h: Harness; callers: FakeNode[] }> {
  const { project, callers, files, changed } = busyProject(folders);
  const h = harness(project);
  h.files = files;
  h.changes.value = {
    base: "abc123",
    changed: new Set([
      ...project.nodes.map((n) => n.file_path).filter((f): f is string => !!f),
      ...changed
    ]),
    deleted: new Map()
  };
  return { h, callers };
}

describe("compact answers stay within their size budget (#2235, #2370, #2406)", () => {
  it(
    "a range that changed many documents: the count is whole, the files are the first ten, detail full lists more (#2520)",
    async () => {
      const { h } = await busy();
      const docs = Array.from({ length: 150 }, (_, i) => `docs/notes/guide-${String(i).padStart(3, "0")}.md`);
      h.changes.value = {
        ...h.changes.value!,
        changed: new Set([...h.changes.value!.changed, ...docs])
      };
      const handler = createCodebaseExtractHandler(h.deps);
      const first = await handler({
        since: "main",
        rootPath,
        changeset: "extract-busy-docs",
        intent: "busy range with documents",
        detail: "compact"
      });
      // The busy range's own answer plus the list of 150 documents that gave no card: the files add a few hundred bytes, not a line each.
      const run = within(first, ATTENTION_BYTES);
      expect(Buffer.byteLength(JSON.stringify(run.scope), "utf-8")).toBeLessThan(2048);
      const notRead = run.scope.notRead;
      // The 150 documents and the busy range's own data files (fixtures/*.json): every one counted.
      const total = notRead.notCode.total;
      expect(total).toBeGreaterThanOrEqual(150);
      expect(notRead.notCode.files).toHaveLength(10);
      expect(notRead.notCode.filesNotListed).toBe(total - 10);
      expect(notRead.notCode.more).toContain('list: "rangeFiles"');
      const full = ok(
        await handler({
          since: "main",
          rootPath,
          changeset: "extract-busy-docs",
          detail: "full"
        })
      );
      expect(full.scope.notRead.notCode.total).toBe(total);
      expect(full.scope.notRead.notCode.files.length).toBeGreaterThan(10);
    },
    SLOW
  );

  it(
    "a since run with cards open: counts and what changed, the evidence lists as totals with the call that reads them",
    async () => {
      const { h } = await busy();
      const handler = createCodebaseExtractHandler(h.deps);
      const first = await handler({
        since: "main",
        rootPath,
        changeset: "extract-busy",
        intent: "busy range",
        detail: "compact"
      });
      const run = within(first, COMPACT_BYTES);
      // Never hides that cards are open, nor what the tools could not check.
      expect(run.open.cards).toBeGreaterThan(0);
      expect(run.open.list).toBe("view: {}");
      // The store candidates are a total and the call that lists them; not the items, and not their reading notes.
      expect(run.storeCandidates.total).toBeGreaterThan(0);
      expect(run.storeCandidates.items).toEqual([]);
      expect(run.storeCandidates.more).toContain('list: "storeCandidates"');
      expect(run.storeCandidates.note).toBeUndefined();
      // The writes it could not place are a could-not-check list: a total and the call that reads them.
      // The range didn't touch the script, so they are counted outside it (#2726).
      expect(run.storeCandidates.unplacedWrites.total).toBe(0);
      expect(run.storeCandidates.unplacedWrites.more).toContain('list: "unplacedWrites"');
      expect(run.storeCandidates.unplacedWrites.items).toEqual([]);
      // What changed is still listed.
      expect(run.contentChanges.items.length).toBeGreaterThan(0);
      // The list the answer points to has the items.
      const listed = ok(
        await handler({
          since: "main",
          list: "storeCandidates",
          rootPath,
          changeset: "extract-busy"
        })
      );
      expect(listed.total).toBe(run.storeCandidates.total);
      expect(listed.items.length).toBeGreaterThan(0);
      const writes = ok(
        await handler({
          since: "main",
          list: "unplacedWrites",
          rootPath,
          changeset: "extract-busy"
        })
      );
      // The list holds them all, the ones outside the range included.
      expect(writes.total).toBe(run.storeCandidates.unplacedWrites.outsideRange.count);
      expect(writes.items.length).toBeGreaterThan(0);
      // The whole report is still there for the asking.
      const full = ok(
        await handler({
          since: "main",
          rootPath,
          changeset: "extract-busy",
          detail: "full"
        })
      );
      expect(full.storeCandidates.items.length).toBeGreaterThan(0);
      expect(JSON.stringify(full).length).toBeGreaterThan(
        JSON.stringify(run).length
      );
    },
    SLOW
  );

  it(
    "accepting links answers with counts, the unmodelled calls and weak pairs as totals (#2235)",
    async () => {
      const { h, callers } = await busy();
      const handler = createCodebaseExtractHandler(h.deps);
      ok(
        await handler({
          since: "main",
          rootPath,
          pageSize: 5,
          changeset: "extract-busy",
          intent: "busy range"
        })
      );
      await modelAddHandler({
        elements: callers.map((c) => ({
          layer: "application",
          type: "applicationfunction",
          name: c.name,
          sourceFile: c.file_path,
          sourceSymbol: c.name,
          sourceProvenance: "extracted" as const
        })),
        rootPath
      });
      clearModelCache();
      const accept = within(
        await handler({
          since: "main",
          acceptLinks: [{ all: true }],
          changeset: "extract-busy",
          rootPath
        }),
        COMPACT_BYTES
      );
      expect(accept.open).toBeDefined();
      // Each list is a total and the call that reads it, never its items.
      for (const [name, call] of [
        ["unmodelledCalls", "unmodelledCalls"],
        ["weakCallPairs", "weakCalls"]
      ] as const) {
        const list = accept.unchanged?.[name] ?? accept[name];
        expect(list, `${name} is in the answer`).toBeDefined();
        expect(list.total).toBeGreaterThan(0);
        expect(list.items ?? []).toEqual([]);
        expect(list.more).toContain(`list: "${call}"`);
      }
    },
    SLOW
  );

  it(
    "once nothing is undecided, a compact answer is a few KB (#2370)",
    async () => {
      const { h } = await busy(0);
      const handler = createCodebaseExtractHandler(h.deps);
      ok(
        await handler({
          since: "main",
          rootPath,
          pageSize: 5,
          changeset: "extract-busy",
          intent: "busy range"
        })
      );
      const decided = await handler({
        since: "main",
        confirm: true,
        changeset: "extract-busy",
        decide: [
          { where: { files: "src/" }, as: "none", reason: "scripts" },
          { where: { files: "scripts/" }, as: "none", reason: "scripts" }
        ],
        rootPath
      });
      within(decided, COMPACT_BYTES);
      const after = within(
        await handler({
          since: "main",
          detail: "compact",
          changeset: "extract-busy",
          rootPath
        }),
        NOTHING_OPEN_BYTES
      );
      expect(after.open.cards).toBe(after.undecided.total);
    },
    SLOW
  );

  it(
    "a decide of hundreds of items answers with what it decided, not the run report (#2406)",
    async () => {
      const project = springProject();
      const BULK = 400;
      for (let i = 0; i < BULK; i++)
        project.nodes.push(fn(`src/bulk/item${i}.ts`, `handleItem${i}`));
      const h = harness(project);
      h.changes.value = {
        base: "abc123",
        changed: new Set(
          project.nodes.map((n) => n.file_path).filter((f): f is string => !!f)
        ),
        deleted: new Map()
      };
      const handler = createCodebaseExtractHandler(h.deps);
      const decide = [
        {
          where: { files: "src/bulk/" },
          as: "application.applicationfunction",
          reason: "every bulk function is an application function"
        }
      ];
      const answered = await handler({
        since: "main",
        confirm: true,
        changeset: "extract-bulk",
        intent: "bulk",
        decide,
        rootPath
      });
      const run = within(answered, COMPACT_BYTES);
      // What it decided: how many items, how each ended, and what it staged; not each item, and not the run's evidence lists.
      expect(run.decide).toMatchObject({ total: 1, counts: { applied: 1 } });
      expect(run.staged.adds).toBeGreaterThanOrEqual(BULK);
      // The cards still open and the way to the whole report are said.
      expect(run.open.cards).toBeGreaterThan(0);
      expect(run.detailNote).toContain('detail: "full"');
    },
    SLOW
  );

  it(
    "a decide of hundreds of items, some that name nothing, lists the ones to check and groups the rest (#2406)",
    async () => {
      const project = springProject();
      const BULK = 300;
      for (let i = 0; i < BULK; i++)
        project.nodes.push(fn(`src/bulk/item${i}.ts`, `handleItem${i}`));
      const h = harness(project);
      h.changes.value = {
        base: "abc123",
        changed: new Set(
          project.nodes.map((n) => n.file_path).filter((f): f is string => !!f)
        ),
        deleted: new Map()
      };
      const handler = createCodebaseExtractHandler(h.deps);
      const decide = [
        ...Array.from({ length: BULK }, (_, i) => ({
          where: { symbol: `^handleItem${i}$` },
          as: "application.applicationfunction",
          reason: "an application function"
        })),
        ...Array.from({ length: 100 }, (_, i) => ({
          where: { symbol: `^missingItem${i}$` },
          as: "application.applicationfunction",
          reason: "named nothing"
        }))
      ];
      const answered = await handler({
        since: "main",
        confirm: true,
        changeset: "extract-many",
        intent: "many",
        decide,
        rootPath
      });
      const run = within(answered, ATTENTION_BYTES);
      expect(run.decide.total).toBe(BULK + 100);
      expect(run.decide.counts.applied).toBe(BULK);
      // Every item that did nothing is accounted for by its position: the first few in full, the rest grouped under their reason.
      expect(run.decide.attentionTotal).toBe(100);
      expect(run.decide.attention.length).toBeLessThanOrEqual(10);
      expect(run.decide.attentionNotListed.count).toBe(
        100 - run.decide.attention.length
      );
      expect(run.decide.attentionNotListed.groups[0].items.length).toBeLessThan(
        run.decide.attentionNotListed.count
      );
      expect(JSON.stringify(run.decide.attentionNotListed)).toContain("limit");
      // What the answer says about the rest matches what it lists: positions of a group are cut, and it says so.
      expect(run.decide.attentionNotListed.more).toContain("compact answer");
      expect(run.decide.attentionNotListed.more).toContain("itemsNotListed");
      // limit gives every one in full.
      const everyone = ok(
        await handler({
          since: "main",
          confirm: true,
          changeset: "extract-many",
          decide,
          limit: 500,
          rootPath
        })
      );
      // (the 300 applied in the first call name nothing now: they are decided)
      expect(everyone.decide.attention.length).toBe(
        everyone.decide.attentionTotal
      );
      expect(everyone.decide.attentionNotListed).toBeUndefined();
    },
    SLOW
  );

  it(
    "a decide over a busy range answers with what it decided and counts, not the store, call and route candidate lists again (#2497)",
    async () => {
      const { h } = await busy();
      const handler = createCodebaseExtractHandler(h.deps);
      // The run's own answer: the paged report with the evidence lists.
      const first = await handler({
        since: "main",
        rootPath,
        pageSize: 5,
        changeset: "extract-busy",
        intent: "busy range"
      });
      const firstBytes = bytes(first);
      expect(firstBytes).toBeGreaterThan(COMPACT_BYTES);
      expect(ok(first).storeCandidates.items.length).toBeGreaterThan(0);
      // Decide: every item applied; the answer is the compact one.
      const decided = await handler({
        since: "main",
        confirm: true,
        changeset: "extract-busy",
        decide: [
          {
            where: { files: "src/scripts/", label: "Function" },
            as: "application.applicationfunction",
            reason: "each script step is an application function"
          }
        ],
        rootPath
      });
      const run = within(decided, COMPACT_BYTES);
      // The run's own answer keeps to 15 KB too (#2589), its lists shortened: the decide's is smaller still, and lists no candidate.
      expect(bytes(decided)).toBeLessThan(firstBytes);
      expect(run.decide).toMatchObject({ total: 1, counts: { applied: 1 } });
      // Every evidence list is its total and the call that lists it: no candidate is repeated.
      expect(run.storeCandidates.total).toBeGreaterThan(0);
      expect(run.storeCandidates.items).toEqual([]);
      expect(run.storeCandidates.more).toContain('list: "storeCandidates"');
      expect(run.storeCandidates.unplacedWrites.items).toEqual([]);
      for (const list of [
        "unmodelledCalls",
        "weakCallPairs",
        "routeCandidates"
      ]) {
        const answered = run[list] ?? run.unchanged?.[list];
        if (answered) expect(answered.items ?? []).toEqual([]);
      }
      // What it staged and what is still open are said; the lists are one call away.
      expect(run.staged.adds).toBeGreaterThan(0);
      expect(run.open.cards).toBeDefined();
      expect(run.detailNote).toContain('detail: "full"');
    },
    SLOW
  );

  it(
    "a compact view of a large pile fits 15 KB, says what its cards share once and names the exact next page (#2542)",
    async () => {
      const project = springProject();
      const files = [0, 1, 2].map((k) => `src/big/module${k}.ts`);
      for (let i = 0; i < 60; i++) project.nodes.push(fn(files[i % 3], `freshFunction${i}`));
      const h = harness(project);
      h.changes.value = { base: "abc123", changed: new Set(files), deleted: new Map() };
      // The one element of the cards' type the model already has in each file: each card of the file carries it as sameFile.
      await modelAddHandler({
        elements: files.flatMap((file, k) =>
          [0].map((j) => ({
            layer: "application",
            type: "applicationfunction",
            name: `modelled ${k} ${j}`,
            sourceFile: file,
            sourceSymbol: `modelled${k}x${j}`,
            sourceProvenance: "extracted" as const
          }))
        ),
        rootPath
      });
      clearModelCache();
      const handler = createCodebaseExtractHandler(h.deps);
      const run = ok(await handler({ since: "main", rootPath, changeset: "extract-big", intent: "a big pile", detail: "compact" }));
      expect(run.open.cards).toBeGreaterThanOrEqual(60);
      const view = within(await handler({ rootPath, changeset: "extract-big", view: {}, detail: "compact" }), 15 * 1024);
      const page = view.undecided;
      // Nothing is hidden: the total is every card, and the next page is one exact call away.
      expect(page.total).toBe(run.open.cards);
      expect(page.items.length).toBeGreaterThan(0);
      const shown = page.cut ? page.items.length : page.pageSize;
      expect(view.next).toContain('view: {}, detail: "compact", page: 2');
      expect(shown).toBeGreaterThan(0);
      // What the cards share is said once: each file's sameFile, each rule's source and evidence.
      const pageFiles = [...new Set(page.items.map((c: any) => c.file))].sort();
      expect(pageFiles.length).toBeGreaterThan(0);
      expect(Object.keys(page.sameFileElements).sort()).toEqual(pageFiles);
      expect(page.sameFileElements[files[0]]).toHaveLength(1);
      expect(page.items.some((c: any) => c.sameFile)).toBe(false);
      const rule = page.items[0].suggestion.rule;
      expect(page.suggestionRules[rule].evidence).toBeDefined();
      expect(page.items[0].suggestion.evidence).toBeUndefined();
      expect(page.sharedFieldsNote).toContain("sameFileElements[file]");
      // The full view keeps each card whole.
      const full = ok(await handler({ rootPath, changeset: "extract-big", view: {}, pageSize: 3, detail: "full" }));
      expect(full.undecided.sameFileElements).toBeUndefined();
      expect(full.undecided.items[0].sameFile).toHaveLength(1);
      // The next page reads on, compact, with nothing listed twice.
      const second = within(await handler({ rootPath, changeset: "extract-big", view: {}, detail: "compact", page: 2 }), 15 * 1024);
      const firstIds = new Set(page.items.map((c: any) => c.cardId));
      expect(second.undecided.items.some((c: any) => firstIds.has(c.cardId))).toBe(false);
      // A compact page read without view names a compact next page too.
      const third = within(await handler({ rootPath, changeset: "extract-big", detail: "compact", page: 2 }), 15 * 1024);
      expect(JSON.stringify(third.next)).toContain('detail: \\"compact\\", page: 3');
    },
    SLOW
  );

  it(
    "a verify step at default detail keeps every answer within 15 KB: the run, its card pages and each list, read on by the call each names (#2589)",
    async () => {
      const { h } = await busy(12);
      const handler = createCodebaseExtractHandler(h.deps);
      const run = within(await handler({ since: "main", changeset: "extract-busy", intent: "busy range", rootPath }), 15 * 1024);
      expect(run.open.cards).toBeGreaterThan(0);
      const view = within(await handler({ view: {}, changeset: "extract-busy", rootPath }), 15 * 1024);
      expect(view.undecided.items.length).toBeGreaterThan(0);
      // Each list, read on by the call its answer names until every item has been read.
      const readAll = async (list: string) => {
        let read = within(await handler({ list, changeset: "extract-busy", rootPath }), 15 * 1024);
        let items = read.items.length;
        while (read.nextOffset !== undefined && read.nextOffset < read.total) {
          const offset = Number(/offset: (\d+)/.exec(read.more)![1]);
          expect(offset).toBe(items);
          read = within(await handler({ list, offset, changeset: "extract-busy", rootPath }), 15 * 1024);
          items += read.items.length;
        }
        expect(items).toBe(read.total);
        return read.total as number;
      };
      for (const list of ["storeCandidates", "unplacedWrites", "contentChanges"]) expect(await readAll(list)).toBeGreaterThan(0);
      // Cards decided as none, each with a long reason: the notElements list pages by bytes too.
      within(
        await handler({
          since: "main",
          changeset: "extract-busy",
          confirm: true,
          decide: [{ where: { files: "src/" }, as: "none", reason: `not an element: ${"a step of a script that is read as part of its caller, not on its own. ".repeat(4)}` }],
          rootPath,
        }),
        15 * 1024
      );
      expect(await readAll("notElements")).toBeGreaterThan(0);
    },
    SLOW
  );

  it(
    "a first run with no changeset says the exact call that makes it, with since and intent (#2538)",
    async () => {
      const { h } = await busy(1);
      const run = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath, detail: "compact" }));
      expect(run.changeset).toBeNull();
      expect(run.message).toMatch(/call codebase_extract with changeset: "[^"]+", since: "main" and your decisions/);
      // The cards are grouped, so reading them is the first step (#2757) and the call that makes the changeset is the next.
      expect(run.next[0]).toMatch(/call codebase_extract with changeset: "[^"]+", since: "main", view: \{\}/);
      expect(run.next[1]).toMatch(/call codebase_extract again with changeset: "[^"]+", since: "main" and your decisions/);
    },
    SLOW
  );
});

/** What every answer of a codebase_extract call may weigh: the one 15 KB budget of the 0.24.0 contract (#2589, #2612). */
const BUDGET_BYTES = 15 * 1024;

/** A busy range as a real PR leaves it: documents and data folders the range changed, and the pile of function cards. */
async function bigRange(folders: number, docs: number) {
  const { h, callers } = await busy(0);
  const changed: string[] = [];
  // Data folders as a real repository's fixtures: several files with long names, each folder read by a few tests.
  for (let i = 0; i < folders; i++) {
    for (let f = 0; f < 6; f++) {
      const file = `fixtures/recorded-responses/analyzer-collection-${i}/response-for-case-${f}.layer.json`;
      h.files[file] = "{}";
      changed.push(file);
    }
    for (let r = 0; r < 4; r++)
      h.files[`tests/unit/readers/collection-${i}-reader-${r}.test.ts`] = `readFileSync("fixtures/recorded-responses/analyzer-collection-${i}/response-for-case-0.layer.json")`;
  }
  for (let i = 0; i < docs; i++) changed.push(`docs/notes/guide-${String(i).padStart(3, "0")}.md`);
  h.changes.value = { ...h.changes.value!, changed: new Set([...h.changes.value!.changed, ...changed]) };
  return { h, callers };
}

describe("a since run over a large range stays within 15 KB, folding what is over to counts and the exact call (#2612)", () => {
  /** A decision about a contradicted accepted gap, as a run renders it. */
  const gap = (i: number, reason: string) => ({
    element: `application.applicationfunction.loader-${i}`,
    direction: "outgoing",
    predicate: "depends-on",
    otherType: "application.applicationfunction",
    reason,
    decidedBy: "agent",
    decidedAt: "2026-12-22T21:54:07.490Z",
    changeset: "changeset-1797974739906-vaatu75py",
    evidence: { source: `application.applicationfunction.loader-${i}`, predicate: "depends-on", target: `application.applicationfunction.helper-${i}`, edge: "CALLS" }
  });

  it("folds the heaviest sections one at a time, each to its counts and the call that lists it, and leaves a fitting answer alone", () => {
    const reason = "The loader reads sibling plans through ProjectRegistry.siblingChangeset and StagedChangesetStorage; those are not modelled as separate functions, so there is no function for it to depend on.";
    const answer: Record<string, unknown> = {
      open: { cards: 3 },
      contentChanges: {
        total: 20,
        unit: "folders",
        files: 40,
        returned: 20,
        items: Array.from({ length: 20 }, (_, i) => ({
          folder: `fixtures/set${i}`,
          changed: 2,
          deleted: 0,
          kinds: { json: 2 },
          sample: [`fixtures/set${i}/a.layer.json`, `fixtures/set${i}/b.layer.json`],
          referencedBy: { files: [`tests/set${i}.test.ts`], total: 1, tests: 1 }
        }))
      },
      acceptedGaps: {
        contradicted: { total: 12, returned: 12, items: Array.from({ length: 12 }, (_, i) => gap(i, reason)) },
        note: "Not staged: ask the user which."
      },
      scope: {
        since: "main",
        notRead: { notCode: { total: 60, files: Array.from({ length: 40 }, (_, i) => `docs/notes/guide-${i}.md`) } }
      }
    };
    expect(foldForSize(answer, 1_000_000)).toBe(answer);

    const bytesOf = (a: Record<string, unknown>) => Buffer.byteLength(compactJson(a), "utf-8");
    const whole = bytesOf(answer);
    // Each fold is tried only while the answer is over: a budget just under the whole answer takes the first fold and no more.
    const first = foldForSize(answer, whole - 1);
    expect(first.foldedForSize).toEqual(["contentChanges (counts per folder)"]);
    const items = (first.contentChanges as any).items;
    expect(items).toHaveLength(20);
    expect(items[0]).toEqual({ folder: "fixtures/set0", changed: 2, deleted: 0, kinds: { json: 2 }, referencedBy: { total: 1, tests: 1 } });
    expect((first.contentChanges as any).slimmed).toContain('list: "contentChanges"');
    // The folded section still says what its total counts (#2618).
    expect(first.contentChanges).toMatchObject({ total: 20, unit: "folders", files: 40 });
    // A reason several gaps share is said once, with who decided it and the gaps it covers.
    const second = foldForSize(answer, bytesOf(first) - 1);
    expect(second.foldedForSize).toEqual(["contentChanges (counts per folder)", "acceptedGaps (each reason once)"]);
    const reasons = (second.acceptedGaps as any).contradicted.reasons;
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({ reason, decidedBy: "agent", count: 12 });
    expect(reasons[0].gaps).toHaveLength(12);
    expect(JSON.stringify(second).split("siblingChangeset").length - 1).toBe(1);
    expect((second.acceptedGaps as any).contradicted.items).toBeUndefined();
    expect((second.acceptedGaps as any).contradicted.total).toBe(12);
    // Folded far enough, every list is its total and the exact call that reads it: nothing hidden, nothing dropped.
    const tiny = foldForSize(answer, 1500);
    expect((tiny.contentChanges as any)).toMatchObject({ total: 20, unit: "folders", files: 40, items: [] });
    expect((tiny.contentChanges as any).more).toContain('list: "contentChanges"');
    expect((tiny.acceptedGaps as any).contradicted).toMatchObject({ total: 12, items: [] });
    expect((tiny.acceptedGaps as any).contradicted.more).toContain('list: "contradictedGaps"');
    expect((tiny.acceptedGaps as any).note).toBe("Not staged: ask the user which.");
    const notCode = (tiny.scope as any).notRead.notCode;
    expect(notCode).toMatchObject({ total: 60, filesNotListed: 50 });
    expect(notCode.files).toHaveLength(10);
    // A list folded to its total carries no page keys of the list it was (nothing says it holds items or has a next page), nor the words of an earlier fold.
    expect((tiny.contentChanges as any)).toMatchObject({ returned: 0 });
    expect((tiny.contentChanges as any).slimmed).toBeUndefined();
    expect((tiny.contentChanges as any).nextOffset).toBeUndefined();
    expect((tiny.acceptedGaps as any).contradicted.reasons).toBeUndefined();
    expect((tiny.acceptedGaps as any).contradicted.grouped).toBeUndefined();
    // The last fold keeps the reading guide's first lines and says the call that has the rest; every fold is whole in what it counts.
    const guided: Record<string, unknown> = { ...answer, interpret: { start: Array.from({ length: 8 }, (_, i) => `step ${i}`) } };
    const last = foldForSize(guided, 300);
    expect((last.interpret as any).start).toHaveLength(4);
    expect((last.interpret as any).start[3]).toContain('detail: "full"');
    expect(last.foldedForSize).toContain("interpret.start (first lines)");
    // Light folds keep every item of what they fold, only shorter: no list is emptied, no files dropped, no reading guide cut.
    const light = foldForSize(guided, 300, { light: true });
    expect(light.foldedForSize).toEqual(["contentChanges (counts per folder)", "acceptedGaps (each reason once)"]);
    expect((light.contentChanges as any).items).toHaveLength(20);
    expect((light.interpret as any).start).toHaveLength(8);
    // An answer that already is the full one is not sent to detail: "full" for what a fold left out.
    const full = foldForSize(guided, 300, { full: true });
    expect(full.foldedForSize).not.toContain("interpret.start (first lines)");
    // Its file lists, which a list: call reads, go only when nothing else brings it under, and after everything else (#2809).
    // First each list's first files; and, still over, the counts alone (#2911).
    expect((full.foldedForSize as string[]).slice(-2)).toEqual(["scope.notRead (first files)", "scope files (counts and call)"]);
    expect((full.scope as any).filesList).toContain('list: "rangeFiles"');
    expect((full.scope as any).notRead).toBeUndefined();
    const shortened = foldForSize(guided, 2000, { full: true });
    expect((shortened.scope as any).notRead.notCode.files).toHaveLength(10);
    expect((shortened.scope as any).notRead.notCode.more).toContain('list: "rangeFiles"');
    expect((foldForSize(guided, bytesOf(second), { full: true }).scope as any).notRead.notCode.files).toHaveLength(40);
  });

  it(
    "a compact since run over many data folders and documents fits 15 KB: the folders as counts, the call that lists their files",
    async () => {
      const { h } = await bigRange(60, 150);
      const handler = createCodebaseExtractHandler(h.deps);
      const compact = await handler({ since: "main", rootPath, changeset: "extract-big", intent: "big range", detail: "compact" });
      const run = within(compact, BUDGET_BYTES);
      expect(run.overBudget).toBeUndefined();
      // Every count whole, whatever was folded.
      expect(run.contentChanges.total).toBeGreaterThanOrEqual(60);
      expect(run.contentChanges).toMatchObject({ unit: "folders" });
      expect(run.contentChanges.files).toBeGreaterThanOrEqual(run.contentChanges.total);
      expect(run.scope.notRead.notCode.total).toBeGreaterThanOrEqual(150);
      expect(run.open.cards).toBeGreaterThan(0);
      // What was folded says the exact call that reaches all of it, and that call does.
      expect(run.foldedForSize.length).toBeGreaterThan(0);
      const listed = ok(await handler({ since: "main", rootPath, changeset: "extract-big", list: "contentChanges", limit: 100 }));
      expect(listed.total).toBe(run.contentChanges.total);
      expect(listed.items[0].sample.length).toBeGreaterThan(0);
    },
    SLOW
  );

  it(
    "a default-detail since run over the same range, and its decide, fit 15 KB",
    async () => {
      const { h } = await bigRange(60, 150);
      const handler = createCodebaseExtractHandler(h.deps);
      const plain = within(await handler({ since: "main", rootPath, changeset: "extract-big", intent: "big range" }), BUDGET_BYTES);
      expect(plain.overBudget).toBeUndefined();
      expect(plain.scope.notRead.notCode.total).toBeGreaterThanOrEqual(150);
      const decided = within(
        await handler({
          since: "main",
          rootPath,
          changeset: "extract-big",
          confirm: true,
          decide: [{ where: { files: "src/scripts/caller" }, as: "none", reason: "scripts" }]
        }),
        BUDGET_BYTES
      );
      expect(decided.overBudget).toBeUndefined();
      expect(decided.decide).toBeDefined();
    },
    SLOW
  );
});

describe("a bulk decide is held only for cards no answer of the run listed, and says the rule and the call that applies it (#2614)", () => {
  it(
    "the cards a page cut for size left out are in the view: only the cards of pages nobody read are held",
    async () => {
      const { h } = await busy(0);
      const handler = createCodebaseExtractHandler(h.deps);
      ok(await handler({ since: "main", rootPath, changeset: "extract-busy", intent: "busy range" }));
      // 60 of the 68 cards on one page: it is cut for size, to its first cards, and says how to read on.
      const page = ok(await handler({ since: "main", rootPath, changeset: "extract-busy", view: {}, pageSize: 60 }));
      expect(page.undecided.cut).toBeDefined();
      expect(page.undecided.items.length).toBeLessThan(60);
      const sweep = [{ where: { files: "src/scripts/" }, as: "none", reason: "scripts" }];
      const held = ok(await handler({ since: "main", rootPath, changeset: "extract-busy", decide: sweep }));
      const item = held.decide.attention[0];
      // Only the cards of page 2, which nobody read, are held. Those of the page, the ones its cut left out among them, are in view: more than the page listed.
      expect(item).toMatchObject({ index: 0, status: "held", hold: "beyond-view" });
      expect(item.beyondView).toBeGreaterThan(0);
      expect(item.beyondView + item.inView).toBe(item.matched);
      expect(item.inView).toBeGreaterThan(page.undecided.items.length);
      expect(item.symbols).toHaveLength(item.beyondView);
      // The held answer names the rule it applied and the exact call that applies the item.
      expect(held.held.message).toContain("A card is in your view when an answer you read listed it");
      expect(held.held.message).toContain("a page cut for size counts whole");
      expect(held.held.message).toContain("call codebase_extract again with the same arguments and confirm: true");
      // Reading the rest (page 2 of the same page size) puts every card in view: the same item applies as sent.
      ok(await handler({ since: "main", rootPath, changeset: "extract-busy", view: {}, pageSize: 60, page: 2 }));
      const applied = ok(await handler({ since: "main", rootPath, changeset: "extract-busy", decide: sweep, verbose: true }));
      expect(applied.held).toBeUndefined();
      expect(applied.decide.results[0]).toMatchObject({ status: "applied" });
    },
    SLOW
  );
});

describe("a re-run keeps the record of the cards the caller was shown (#2617)", () => {
  it(
    "shown cards, a grouped re-run, then a bulk decide: not held for the cards the caller saw",
    async () => {
      const { h } = await busy(0);
      const handler = createCodebaseExtractHandler(h.deps);
      ok(await handler({ since: "main", rootPath, changeset: "extract-busy", intent: "busy range" }));
      // Read every card, one page at a time: all are in view.
      ok(await handler({ since: "main", rootPath, changeset: "extract-busy", view: {}, pageSize: 40 }));
      ok(await handler({ since: "main", rootPath, changeset: "extract-busy", view: {}, pageSize: 40, page: 2 }));
      // A re-run of the grouped run lists no card (it is grouped): it must not forget what was read.
      const rerun = ok(await handler({ since: "main", rootPath, changeset: "extract-busy" }));
      expect(rerun.undecided.total).toBeGreaterThan(0);
      expect(rerun.undecided.items ?? []).toHaveLength(0);
      const sweep = [{ where: { files: "src/scripts/" }, as: "none", reason: "scripts" }];
      const applied = ok(await handler({ since: "main", rootPath, changeset: "extract-busy", decide: sweep, verbose: true }));
      expect(applied.held).toBeUndefined();
      expect(applied.decide.results[0]).toMatchObject({ status: "applied" });
    },
    SLOW
  );

  it(
    "a grouped re-run after one page was read keeps that page in view: a sweep is held for the unread page only (#2617)",
    async () => {
      const { h } = await busy(0);
      const handler = createCodebaseExtractHandler(h.deps);
      ok(await handler({ since: "main", rootPath, changeset: "extract-busy", intent: "busy range" }));
      const page = ok(await handler({ since: "main", rootPath, changeset: "extract-busy", view: {}, pageSize: 40 }));
      const read = page.undecided.items.length;
      expect(read).toBeGreaterThan(0);
      // A grouped re-run lists no card, and must not drop the page that was read.
      ok(await handler({ since: "main", rootPath, changeset: "extract-busy" }));
      const sweep = [{ where: { files: "src/" }, as: "none", reason: "everything" }];
      const held = ok(await handler({ since: "main", rootPath, changeset: "extract-busy", decide: sweep }));
      const item = held.decide.attention[0];
      expect(item).toMatchObject({ status: "held", hold: "beyond-view" });
      // Page 2 was never read, so it is held; the cards of page 1 stay in view (before the fix every card was held, inView 0).
      expect(item.inView).toBeGreaterThanOrEqual(read);
      expect(item.beyondView).toBeGreaterThan(0);
      expect(item.beyondView + item.inView).toBe(item.matched);
    },
    SLOW
  );
});

describe("sharedCardFields moves a value to the page only when every card that names it has it (#2542)", () => {
  const sf = [{ id: "application.applicationfunction.e", type: "application.applicationfunction", symbols: ["e"] }];
  it("a card in the file with no sameFile keeps the file's list off the page", () => {
    const cards: any[] = [
      { cardId: "a", file: "f.ts", sameFile: sf },
      { cardId: "b", file: "f.ts", sameFile: sf },
      { cardId: "c", file: "f.ts" },
    ];
    const { items, shared } = sharedCardFields(cards);
    expect(shared.sameFileElements).toBeUndefined();
    expect(items.filter((c) => c.sameFile).length).toBe(2);
  });
  it("cards of one rule with different evidence, or one with none, keep their own", () => {
    const s = (evidence?: string) => ({ as: "none", rule: "r", confidence: "high", source: "tier0", ...(evidence ? { evidence } : {}) });
    const differ = sharedCardFields([{ suggestion: s("x") }, { suggestion: s("y") }] as any[]);
    expect(differ.shared.suggestionRules).toBeUndefined();
    const same = sharedCardFields([{ suggestion: s("x") }, { suggestion: s("x") }] as any[]);
    expect(same.shared.suggestionRules?.r).toEqual({ source: "tier0", evidence: "x" });
    expect((same.items[0].suggestion as any).evidence).toBeUndefined();
  });
  it("a hintFrom with a card that has no hint is not lifted", () => {
    const { shared, items } = sharedCardFields([{ hintFrom: "h", hint: "x" }, { hintFrom: "h", hint: "x" }, { hintFrom: "h" }] as any[]);
    expect(shared.hints).toBeUndefined();
    expect(items.filter((c) => c.hint).length).toBe(2);
  });
});
