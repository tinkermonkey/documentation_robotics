/**
 * Decisions planned from a saved run (#2670): a run saves what it read, and a decision, an accepted link or a preview is
 * planned from it without reading code again. These run in a real git repository, since git says what changed since a run.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { codeChangesSince } from "../../../src/analyzers/code-changes.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";
import { CONFIG, CONTROLLER_FILE, HELPERS_FILE, OWNER_FILE, SERVICE_FILE, TEST_FILE, fakeGraph, springProject, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const FILES = [CONTROLLER_FILE, OWNER_FILE, SERVICE_FILE, HELPERS_FILE, TEST_FILE];
const SLOW = 30_000;

let root: string;
let project: FakeProject;
let reads: Array<ReadonlySet<string> | undefined>;
let graphReads: number;

const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8" }).trim();
// The tests' agent reads no cards before a rule covers them, so what it decides is confirmed.
const run = (args: Record<string, unknown>, deps = reading()) => (clearModelCache(), createCodebaseExtractHandler(deps)({ rootPath: root, detail: "full", confirm: true, ...args } as any));

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
function refused(result: any): any {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0].text);
}

function backend(read: (options: any) => Promise<unknown>): CodebaseToolDeps {
  const analyzer = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) => read(options),
    withCodeGraph: async (_root: string, ask: (graph: CardGraph) => Promise<unknown>) => (graphReads++, ask(fakeGraph(project))),
  } as unknown as AnalyzerBackend;
  return { getAnalyzer: async () => analyzer, discover: async () => ({ found: [], selected: "cbm" }), isAlive: () => true } as unknown as CodebaseToolDeps;
}

/** The analyzer, answering from the project and noting which files each run searched. */
const reading = () => backend(async (options) => (reads.push(options.files), collectExtraction(fakeGraph(project), CONFIG, "cbm", options)));

/** An analyzer and a code reader that fail the test when a call asks them anything. */
function readsNothing(): CodebaseToolDeps {
  const never = (what: string) => () => {
    throw new Error(`the call read ${what}`);
  };
  return {
    ...backend(never("the graph") as any),
    getAnalyzer: async () => ({ name: "cbm", detect: never("the analyzer"), extract: never("the graph"), withCodeGraph: never("the graph") }) as any,
    codebaseFiles: never("the code"),
    codeChanges: never("git's changes"),
  } as unknown as CodebaseToolDeps;
}

const code = async (file: string, text: string) => {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), text);
};
const commit = (message: string) => (git("add", "-A"), git("commit", "-qm", message), git("rev-parse", "HEAD"));
/** What codebase_index does: the index is of the working tree as it is now. */
const index = async () => {
  await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 9, edge_count: 2 } as any, root, "cbm");
};
const node = (name: string) => project.nodes.find((n) => n.name === name)!;
const cardOf = (answer: any, symbol: string) => answer.undecided.items.find((c: any) => c.symbol === symbol);
const runsDir = () => join(root, ".dr", "analyzers", "extract", "runs");
const savedRuns = async () => (await readdir(runsDir()).catch(() => [] as string[])).filter((f) => f.endsWith(".json.gz"));
const record = async (name: string) => JSON.parse(await readFile(join(root, ".dr", "analyzers", "extract", name), "utf-8"));
const shown = (cards: any[]) => cards.map((c) => JSON.stringify(c)).sort();

/** Commits a change to the service: its class says something new and gains a method. */
async function changeService(): Promise<void> {
  node("OwnerService").docstring = "Owner service, second edition.";
  project.nodes.push({ label: "Method", name: "audit", qualified_name: `${node("OwnerService").qualified_name}.audit`, file_path: SERVICE_FILE, parent_class: node("OwnerService").qualified_name, start_line: 10, end_line: 14, source: "public void audit() {\n}" } as any);
  await code(SERVICE_FILE, "// second edition\n");
}

beforeEach(async () => {
  clearModelCache();
  root = await realpath(await mkdtemp(join(tmpdir(), "dr-saved-run-")));
  project = springProject();
  reads = [];
  graphReads = 0;
  git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".dr/\n");
  await Model.init(root, { name: "Saved Run Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  await writeFile(join(root, "README.md"), "base\n");
  commit("base");
  git("tag", "base");
  for (const f of FILES) await code(f, `// ${f}\n`);
  commit("code");
  await index();
});

afterEach(async () => {
  clearModelCache();
  await rm(root, { recursive: true, force: true });
});

describe("codebase_extract: a decision is planned from the saved run (#2670)", () => {
  it("plans a decision, an accepted link, a reject and a preview without reading code", async () => {
    const first = ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile", decide: [{ where: { symbol: "^Owner$" }, as: "data-model.objectschema", reason: "an entity" }] }));
    expect(await savedRuns()).toHaveLength(1);
    expect(reads).toHaveLength(1);

    const decided = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(first, "OwnerController").cardId, as: "application.applicationinterface", reason: "a controller" }, { where: { files: SERVICE_FILE, label: "Class" }, as: "application.applicationservice", reason: "a service" }] }, readsNothing()));
    expect(decided.staged.adds).toBe(2);
    expect(decided.scope.savedRun).toMatchObject({ commit: git("rev-parse", "--short=7", "HEAD"), changedSince: 0 });
    expect(decided.waiting).toBeUndefined();

    const linked = ok(await run({ changeset: "as-built", acceptLinks: [{ all: true }] }, readsNothing()));
    expect(linked.scope.savedRun).toBeDefined();
    const rejected = ok(await run({ changeset: "as-built", reject: [{ card: cardOf(first, "Helpers").cardId, reason: "a utility" }] }, readsNothing()));
    expect(rejected.notElements.recorded.total).toBe(1);
    const preview = ok(await run({ changeset: "as-built", preview: true, decide: [{ where: { symbol: "format" }, as: "none", reason: "a utility" }] }, readsNothing()));
    expect(preview.preview).toBe(true);
    // No further run was read, so none was saved.
    expect(await savedRuns()).toHaveLength(1);
    expect(reads).toHaveLength(1);
  }, SLOW);

  it("accepts a link from the saved run and stages it", async () => {
    project.edges.push({ type: "DEFINES_METHOD", from: node("Helpers").qualified_name, to: node("format").qualified_name });
    ok(await run({ changeset: "as-built", decide: [{ where: { symbol: "^Helpers$" }, as: "application.applicationcomponent", reason: "a part" }, { where: { symbol: "format" }, as: "application.applicationfunction", reason: "a function" }] }));
    const linked = ok(await run({ changeset: "as-built", acceptLinks: [{ all: true }] }, readsNothing()));
    expect(linked.staged.relationships).toBe(1);
  }, SLOW);

  it("answers a decision as a call that reads the code would", async () => {
    const decide = [{ where: { files: "src/owner/**" }, as: "suggestion", reason: "agreed" }];
    ok(await run({ since: "base" }));
    const saved = ok(await run({ since: "base", preview: true, confirm: true, decide }, readsNothing()));
    // The run is gone; what the agent was shown is not (an item's beyondView is counted from it).
    const seen = await readFile(join(root, ".dr", "analyzers", "extract", "shown.json"), "utf-8");
    await rm(join(root, ".dr", "analyzers", "extract"), { recursive: true });
    await code(join(".dr", "analyzers", "extract", "shown.json"), seen);
    const read = ok(await run({ since: "base", preview: true, confirm: true, decide }));
    expect(read.scope.savedRun).toBeUndefined();
    const comparable = ({ durationMs: _d, scope, next: _n, index: _i, ...rest }: any) => ({ ...rest, scope: { ...scope, savedRun: undefined, range: undefined } });
    expect(comparable(saved)).toEqual(comparable(read));
  }, SLOW);

  it("reads the code again when it was indexed again at the same commit, so no symbol is missing without a word (#2856)", async () => {
    const decide = [{ where: { files: SERVICE_FILE }, as: "none", reason: "not modelled" }];
    const first = ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile" }));
    expect(JSON.stringify(first.undecided)).not.toContain("audit");
    // The index holds a symbol the run didn't read (a changed ignore list): no file changed, and the commit is the same.
    project.nodes.push({ label: "Method", name: "audit", qualified_name: `${node("OwnerService").qualified_name}.audit`, file_path: SERVICE_FILE, parent_class: node("OwnerService").qualified_name, start_line: 10, end_line: 14, source: "public void audit() {\n}" } as any);
    await index();
    for (const args of [{ preview: true }, {}]) {
      const answer = ok(await run({ since: "base", changeset: "as-built", decide: [{ where: { symbol: "audit" }, as: "application.applicationfunction", reason: "a function" }], ...args }));
      expect(answer.scope.savedRun).toBeUndefined();
      expect(answer.scope.savedRunNotUsed).toContain("indexed again");
      expect(answer.decide.counts).toEqual(args.preview ? { "would-apply": 1 } : { applied: 1 });
    }
    expect(reads.length).toBeGreaterThan(1);
    // The run that read the new index is planned from again.
    const after = ok(await run({ changeset: "as-built", decide }, readsNothing()));
    expect(after.scope.savedRun).toBeDefined();
    expect(after.scope.savedRun.indexedSince).toBeUndefined();
    // Indexed again with a file changed since: the run is planned from, so the decisions on the other files apply, and it says so.
    await index();
    await writeFile(join(root, HELPERS_FILE), `${await readFile(join(root, HELPERS_FILE), "utf-8")}\n// edited\n`);
    const waited = ok(await run({ changeset: "as-built", decide }, readsNothing()));
    expect(waited.scope.savedRun.indexedSince).toContain("indexed again");
  }, SLOW);

  it("reads the code again after a re-index though a file the run didn't read was edited (#2856)", async () => {
    ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile" }));
    project.nodes.push({ label: "Method", name: "audit", qualified_name: `${node("OwnerService").qualified_name}.audit`, file_path: SERVICE_FILE, parent_class: node("OwnerService").qualified_name, start_line: 10, end_line: 14, source: "public void audit() {\n}" } as any);
    await writeFile(join(root, "README.md"), "edited\n");
    await index();
    const answer = ok(await run({ changeset: "as-built", decide: [{ where: { symbol: "audit" }, as: "application.applicationfunction", reason: "a function" }] }));
    expect(answer.scope.savedRun).toBeUndefined();
    expect(answer.decide.counts).toEqual({ applied: 1 });
  }, SLOW);

  it("waits on an edited file of a whole-codebase run, re-indexed or not (#2856, #2670)", async () => {
    const first = ok(await run({ changeset: "as-built" }));
    expect(cardOf(first, "OwnerService")).toBeDefined();
    await changeService();
    await index();
    const answer = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(first, "OwnerService").cardId, as: "application.applicationservice", reason: "a service" }] }));
    expect(answer.scope.savedRun.indexedSince).toBeDefined();
    expect(answer.waiting).toBeDefined();
  }, SLOW);

  it("reads the code for a saved run that doesn't say when its index was taken (#2856)", async () => {
    ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile" }));
    const [name] = await savedRuns();
    const file = join(runsDir(), name);
    const saved = JSON.parse(gunzipSync(await readFile(file)).toString("utf-8"));
    delete saved.index.freshness.meta.timestamp;
    await writeFile(file, gzipSync(JSON.stringify(saved)));
    reads.length = 0;
    const answer = ok(await run({ changeset: "as-built", decide: [{ where: { symbol: "^Owner$" }, as: "data-model.objectschema", reason: "an entity" }] }));
    expect(answer.scope.savedRun).toBeUndefined();
    expect(answer.staged.adds).toBe(1);
    expect(reads).toHaveLength(1);
  }, SLOW);

  it("reads the rules file, the plan, the model and the recorded rejections fresh", async () => {
    ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile" }));
    await writeFile(join(root, "documentation-robotics", "extraction-rules.yaml"), `version: 1\nrules:\n  - name: utilities\n    where:\n      files: "${HELPERS_FILE}"\n    as: none\n    reason: utilities\n`);
    const answer = ok(await run({ changeset: "as-built", decide: [{ where: { files: SERVICE_FILE, label: "Class" }, as: "application.applicationservice", reason: "a service" }] }, readsNothing()));
    expect(cardOf(answer, "Helpers")).toBeUndefined();
    expect(cardOf(answer, "Owner")).toBeDefined();
    // The element staged by that call is in the model the next one plans against.
    const again = ok(await run({ changeset: "as-built", reject: [{ card: cardOf(answer, "Owner").cardId, reason: "not modelled" }], decide: [{ where: { files: SERVICE_FILE, label: "Class" }, as: "application.applicationservice", reason: "a service" }] }, readsNothing()));
    expect(again.staged.adds).toBe(0);
    expect(cardOf(again, "Owner")).toBeUndefined();
  }, SLOW);

  it("says in planCoverage when a recorded rejection stopped a planned symbol's card (#2684)", async () => {
    ok(await changesetCreateHandler({ name: "the-plan", rootPath: root } as any));
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "helpers", attributes: { type: "internal" }, sourceFile: HELPERS_FILE, sourceSymbol: "Helpers", sourceProvenance: "manual", rootPath: root } as any));
    const args = { since: "base", plan: "the-plan", changeset: "as-built" };
    const first = ok(await run(args));
    ok(await run({ ...args, reject: [{ card: cardOf(first, "Helpers").cardId, reason: "a utility" }] }, readsNothing()));
    const after = ok(await run(args));
    expect(JSON.stringify(after.planCoverage)).toContain("a recorded rejection stopped it");
    expect(after.planCoverage.rejectionsUnread).toBeUndefined();
  }, SLOW);

  it("reads a plan changed since the run fresh", async () => {
    ok(await changesetCreateHandler({ name: "the-plan", rootPath: root } as any));
    const planned = (name: string, sourceFile: string) => modelAddHandler({ layer: "application", type: "applicationcomponent", name, attributes: { type: "internal" }, sourceFile, sourceSymbol: name, sourceProvenance: "manual", rootPath: root } as any);
    ok(await planned("Owner", OWNER_FILE));
    const args = { since: "base", plan: "the-plan", changeset: "as-built" };
    const first = ok(await run({ ...args, decide: [{ where: { symbol: "testShowOwner" }, as: "testing.testcase", reason: "a test" }] }));
    expect(first.planCoverage.total).toBe(1);
    expect(cardOf(first, "Helpers").planned).toBeUndefined();
    ok(await planned("Helpers", HELPERS_FILE));
    const second = ok(await run({ ...args, decide: [{ where: { symbol: "format" }, as: "none", reason: "a utility" }] }, readsNothing()));
    expect(second.planCoverage.total).toBe(2);
    expect(cardOf(second, "Helpers").planned).toBeDefined();
  }, SLOW);

  it("asks for a new run when the changeset's run is missing or of another version, and stages nothing", async () => {
    ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile", decide: [{ where: { symbol: "^Owner$" }, as: "data-model.objectschema", reason: "an entity" }] }));
    const decide = [{ where: { files: SERVICE_FILE, label: "Class" }, as: "application.applicationservice", reason: "a service" }];
    const [name] = await savedRuns();
    const file = join(runsDir(), name);
    const saved = JSON.parse(gunzipSync(await readFile(file)).toString("utf-8"));
    const as = (changes: object) => () => writeFile(file, gzipSync(JSON.stringify({ ...saved, ...changes })));
    const lost: Array<[() => Promise<unknown>, string]> = [
      [as({ dr: "0.0.1" }), "read by DR 0.0.1"],
      [as({ format: 0 }), "saved by another build of DR"],
      [as({ analyzer: "cbm@0.0.1" }), "read from an index of cbm@0.0.1"],
      [() => writeFile(file, "not a run"), "could not be loaded"],
      [() => rm(file), "no longer saved"],
    ];
    for (const [lose, why] of lost) {
      await lose();
      const answer = refused(await run({ changeset: "as-built", decide }, readsNothing()));
      expect(answer.error).toContain("Nothing was staged or recorded");
      expect(answer.error).toContain(why);
      expect(JSON.stringify(answer.suggestions)).toContain('since: \\"base\\"');
    }
    // The new run it asks for, and then the decision.
    ok(await run({ since: "base", changeset: "as-built" }));
    expect(ok(await run({ changeset: "as-built", decide }, readsNothing())).staged.adds).toBe(1);
  }, SLOW);
});

describe("codebase_extract: a decision on a file that changed since the run waits (#2670)", () => {
  const both = (first: any) => [
    { card: cardOf(first, "OwnerService").cardId, as: "application.applicationservice", reason: "a service" },
    { card: cardOf(first, "OwnerController").cardId, as: "application.applicationinterface", reason: "a controller" },
    { where: { symbol: "^(Owner|OwnerService)$" }, as: "none", reason: "not modelled" },
  ];
  const start = async () => ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile", decide: [{ where: { symbol: "testShowOwner" }, as: "testing.testcase", attributes: undefined, reason: "a test" }] }));

  it("waits after a commit, says which, and applies the call's others", async () => {
    const first = await start();
    await changeService();
    commit("service");
    const answer = ok(await run({ changeset: "as-built", decide: both(first), reject: [{ card: cardOf(first, "Helpers").cardId, reason: "a utility" }] }, readsNothing()));
    expect(answer.staged.adds).toBe(1);
    // The group covers the card too, and leaves it to the item that names it (#2660): only that one waits.
    expect(answer.waiting.decisions).toEqual([{ in: "decide", index: 0, cards: [`${SERVICE_FILE}#OwnerService`], files: [SERVICE_FILE] }]);
    expect(answer.waiting.next).toContain('changeset: "as-built"');
    expect(answer.waiting.next).not.toContain("codebase_index");
    expect(cardOf(answer, "OwnerService")).toBeDefined();
    expect(cardOf(answer, "Owner")).toBeUndefined();

    // What it asks for reads the changed file, and the decision then applies.
    await index();
    const reread = ok(await run({ changeset: "as-built", since: "base" }));
    const now = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(reread, "OwnerService").cardId, as: "application.applicationservice", reason: "a service" }] }, readsNothing()));
    expect(now.waiting).toBeUndefined();
    expect(now.staged.adds).toBe(1);
  }, SLOW);

  it("waits on an uncommitted edit, asking for a new index, and not once it is undone", async () => {
    const first = await start();
    await code(SERVICE_FILE, "// edited\n");
    const reject = [{ card: cardOf(first, "OwnerService").cardId, reason: "not modelled" }];
    const answer = ok(await run({ changeset: "as-built", reject }, readsNothing()));
    expect(answer.waiting.decisions).toEqual([{ in: "reject", index: 0, cards: [`${SERVICE_FILE}#OwnerService`], files: [SERVICE_FILE] }]);
    expect(answer.waiting.next).toContain("codebase_index");
    git("checkout", "--", SERVICE_FILE);
    const undone = ok(await run({ changeset: "as-built", reject }, readsNothing()));
    expect(undone.waiting).toBeUndefined();
    expect(undone.notElements.recorded.total).toBe(1);
  }, SLOW);

  it("waits with a link whose end changed", async () => {
    project.edges.push({ type: "DEFINES_METHOD", from: node("Helpers").qualified_name, to: node("format").qualified_name });
    ok(await run({ changeset: "as-built", decide: [{ where: { symbol: "^Helpers$" }, as: "application.applicationcomponent", reason: "a part" }, { where: { symbol: "format" }, as: "application.applicationfunction", reason: "a function" }] }));
    await code(HELPERS_FILE, "// edited\n");
    const answer = ok(await run({ changeset: "as-built", acceptLinks: [{ all: true }] }, readsNothing()));
    expect(answer.staged.relationships).toBe(0);
    expect(answer.waiting.decisions).toEqual([{ in: "acceptLinks", index: 0, cards: [expect.stringContaining("helpers::assigned-to::")], files: [HELPERS_FILE] }]);
  }, SLOW);
});

describe("codebase_extract: every item of a call waits when its code changed (#2670)", () => {
  const entity = { where: { symbol: "^Owner$" }, as: "data-model.objectschema", reason: "an entity" };
  const service = { as: "application.applicationservice", reason: "a service" };
  const start = async () => ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile", decide: [entity] }));
  const waitingOn = (list: string, symbol: string, file: string) => [{ in: list, index: 0, cards: [`${file}#${symbol}`], files: [file] }];

  it("a changed file whose name isn't ASCII", async () => {
    const cafe = "src/owner/Caf\u00e9 bar.java";
    project.nodes.push({ label: "Class", name: "Cafe", qualified_name: "proj.src.owner.Cafe.Cafe", file_path: cafe, start_line: 1, end_line: 9, source: "public class Cafe {\n}" } as any);
    await code(cafe, "// one\n");
    commit("cafe");
    await index();
    const first = await start();
    await code(cafe, "// two\n");
    commit("cafe again");
    const answer = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(first, "Cafe").cardId, ...service }] }, readsNothing()));
    expect(answer.staged.adds).toBe(0);
    expect(answer.waiting.decisions).toEqual(waitingOn("decide", "Cafe", cafe));
    // And the next run reads it again.
    await index();
    reads.length = 0;
    ok(await run({ since: "base", changeset: "as-built" }));
    expect([...reads[0]!]).toEqual([cafe]);
  }, SLOW);

  it("a file edited while the run read the code, though it is as it was left", async () => {
    const editing = backend(async (options) => {
      const graph = await collectExtraction(fakeGraph(project), CONFIG, "cbm", options);
      await code(SERVICE_FILE, "// edited while it ran\n");
      return graph;
    });
    const first = ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile", decide: [entity] }, editing));
    const answer = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(first, "OwnerService").cardId, ...service }] }, readsNothing()));
    expect(answer.staged.adds).toBe(0);
    expect(answer.waiting.decisions).toEqual(waitingOn("decide", "OwnerService", SERVICE_FILE));
  }, SLOW);

  it("a file edited after the index was checked and before the graph was read", async () => {
    const base = reading();
    const editing = { ...base, codeChanges: async (...a: any[]) => (await code(SERVICE_FILE, "// edited early\n"), (codeChangesSince as any)(...a)) } as CodebaseToolDeps;
    const first = ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile", decide: [entity] }, editing));
    const answer = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(first, "OwnerService").cardId, ...service }] }, readsNothing()));
    expect(answer.staged.adds).toBe(0);
    expect(answer.waiting.decisions).toEqual(waitingOn("decide", "OwnerService", SERVICE_FILE));
  }, SLOW);

  it("a call that names no changeset, when the as-built it belongs to is not active", async () => {
    ok(await changesetCreateHandler({ name: "the-plan", rootPath: root } as any));
    const args = { since: "base", plan: "the-plan" };
    const first = ok(await run({ ...args, decide: [entity] }));
    expect(first.changeset.name).toStartWith("extract-");
    await code(SERVICE_FILE, "// edited\n");
    await index();
    const card = cardOf(first, "OwnerService").cardId;
    const rejected = ok(await run({ reject: [{ card, reason: "not modelled" }] }, readsNothing()));
    expect(rejected.waiting.decisions).toEqual(waitingOn("reject", "OwnerService", SERVICE_FILE));
    const decided = ok(await run({ ...args, decide: [{ card, ...service }] }, readsNothing()));
    expect(decided.changeset.name).toBe(first.changeset.name);
    expect(decided.staged.adds).toBe(0);
    expect(decided.waiting.decisions).toEqual(waitingOn("decide", "OwnerService", SERVICE_FILE));
  }, SLOW);

  it("a decision that names no changeset, on the cards a run left waiting", async () => {
    const first = ok(await run({ since: "base" }));
    await changeService();
    commit("service");
    await index();
    const answer = ok(await run({ since: "base", decide: [{ card: cardOf(first, "OwnerService").cardId, ...service }] }, readsNothing()));
    expect(answer.staged.adds).toBe(0);
    expect(answer.waiting.decisions).toEqual(waitingOn("decide", "OwnerService", SERVICE_FILE));
  }, SLOW);

  it("an accepted delete", async () => {
    clearModelCache();
    ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "Gone", attributes: {}, sourceFile: HELPERS_FILE, sourceSymbol: "gone", sourceProvenance: "extracted", rootPath: root } as any));
    const first = await start();
    expect(first.candidateDeletes.total).toBe(1);
    const acceptDeletes = [{ all: true }];
    expect(ok(await run({ changeset: "as-built", acceptDeletes, preview: true }, readsNothing())).waiting).toBeUndefined();
    await code(HELPERS_FILE, "// it is back\n");
    commit("helpers");
    const answer = ok(await run({ changeset: "as-built", acceptDeletes }, readsNothing()));
    expect(answer.waiting.decisions).toHaveLength(1);
    expect(answer.waiting.decisions[0]).toMatchObject({ in: "acceptDeletes", files: [HELPERS_FILE] });
    expect(answer.staged.deletes ?? 0).toBe(0);
  }, SLOW);

  it("says which elements it could not judge: those whose file the run did not read", async () => {
    // A run of the whole codebase asks for the symbols of the files the model names, so not of one an element names since.
    ok(await run({ changeset: "as-built", decide: [entity] }));
    clearModelCache();
    ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "Elsewhere", attributes: {}, sourceFile: "README.md", sourceSymbol: "elsewhere", sourceProvenance: "extracted", rootPath: root } as any));
    const answer = ok(await run({ changeset: "as-built", decide: [{ where: { symbol: "^Helpers$" }, as: "none", reason: "a utility" }] }, readsNothing()));
    expect(JSON.stringify(answer.candidateDeletes ?? {})).not.toContain("elsewhere");
    expect(JSON.stringify(answer.unjudged)).toContain("application.applicationfunction.elsewhere");
  }, SLOW);

  it("a reject by files, alone and beside a decision", async () => {
    await start();
    await changeService();
    commit("service");
    const reject = [{ files: SERVICE_FILE, reason: "not modelled" }];
    for (const decide of [undefined, [{ where: { symbol: "^Helpers$" }, as: "none", reason: "a utility" }]]) {
      const answer = ok(await run({ changeset: "as-built", reject, ...(decide ? { decide } : {}) }, readsNothing()));
      const waiting = answer.waiting.decisions.filter((d: any) => d.in === "reject");
      expect(waiting).toHaveLength(1);
      expect(waiting[0].files).toEqual([SERVICE_FILE]);
      expect(waiting[0].cards).toContain(`${SERVICE_FILE}#OwnerService`);
      expect(JSON.stringify(answer.reject)).toContain('"status":"waiting"');
      // Only what the decision beside it said is recorded.
      const recorded = await readFile(join(root, ".dr", "analyzers", "extract", "decisions.json"), "utf-8").catch(() => "");
      expect(recorded).not.toContain(SERVICE_FILE);
    }
  }, SLOW);

  it("a decision by where on an element the model has, with an update suggested or not", async () => {
    clearModelCache();
    ok(await modelAddHandler({ layer: "application", type: "applicationservice", name: "OwnerService", description: "", attributes: { serviceType: "synchronous" }, sourceFile: SERVICE_FILE, sourceSymbol: "OwnerService", sourceProvenance: "extracted", rootPath: root } as any));
    node("OwnerService").docstring = "Owner service handles owners.";
    await start();
    await code(SERVICE_FILE, "// changed\n");
    commit("service");
    for (const item of [{ as: "suggestion", reason: "agreed" }, { as: "none", reason: "not modelled" }]) {
      const answer = ok(await run({ changeset: "as-built", preview: true, decide: [{ where: { symbol: "^OwnerService$" }, ...item }] }, readsNothing()));
      expect(answer.waiting.decisions).toEqual(waitingOn("decide", "OwnerService", SERVICE_FILE));
      expect(JSON.stringify(answer.decide)).not.toContain("no-match");
    }
  }, SLOW);

  it("a reject whose run is lost records nothing, and asks for a new run", async () => {
    const first = await start();
    await rm(runsDir(), { recursive: true });
    const reject = [{ card: cardOf(first, "OwnerService").cardId, reason: "not modelled" }];
    const answer = refused(await run({ changeset: "as-built", reject }, readsNothing()));
    expect(answer.error).toContain("Nothing was staged or recorded");
  }, SLOW);

  it("applies decisions sent at once on the same run", async () => {
    const first = await start();
    const item = (symbol: string, as: string) => [{ card: cardOf(first, symbol).cardId, as, reason: "read" }];
    const answers = await Promise.all([
      run({ changeset: "as-built", decide: item("OwnerService", "application.applicationservice") }, readsNothing()),
      run({ changeset: "as-built", reject: [{ card: cardOf(first, "Helpers").cardId, reason: "a utility" }] }, readsNothing()),
      run({ changeset: "as-built", decide: item("OwnerController", "application.applicationinterface") }, readsNothing()),
    ]);
    const [service, rejected, controller] = answers.map(ok);
    expect(service.staged.adds + controller.staged.adds).toBe(2);
    expect(rejected.notElements.recorded.total).toBe(1);
  }, SLOW);

  it("reads the code for a decision whose record names no run: a pass over some files at a newer commit, or an earlier DR", async () => {
    const first = await start();
    await code("README.md", "newer\n");
    commit("readme");
    await index();
    ok(await run({ changeset: "as-built", files: [SERVICE_FILE] }));
    ok(await run({ changeset: "as-built", reject: [{ card: `${HELPERS_FILE}#Helpers`, reason: "a utility" }] }));
    reads.length = 0;
    const answer = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(first, "OwnerService").cardId, ...service }] }));
    expect(answer.staged.adds).toBe(1);
    expect(reads).toHaveLength(1);
  }, SLOW);

  it.each([[SERVICE_FILE], [`${SERVICE_FILE.slice(0, SERVICE_FILE.lastIndexOf("/"))}/`], [SERVICE_FILE.replace("OwnerService", "*Service")]])("applies a decision on an edited file a pass over it has read: %s", async (files) => {
    await start();
    await changeService();
    await index();
    const pass = ok(await run({ changeset: "as-built", files: [files] }));
    const answer = ok(await run({ changeset: "as-built", decide: [{ card: cardOf(pass, "OwnerService").cardId, ...service }] }));
    expect(answer.waiting).toBeUndefined();
    expect(answer.staged.adds).toBe(1);
  }, SLOW);

  it("refuses a decision whose run another call replaced while it waited for the lock", async () => {
    const first = await start();
    await changeService();
    commit("service");
    await index();
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const slow = backend(async (options) => {
      entered();
      await new Promise((r) => setTimeout(r, 1500));
      return collectExtraction(fakeGraph(project), CONFIG, "cbm", options);
    });
    const reading = run({ since: "base", changeset: "as-built" }, slow);
    await inside;
    const deciding = run({ changeset: "as-built", decide: [{ card: cardOf(first, "OwnerController").cardId, as: "application.applicationinterface", reason: "a controller" }] }, readsNothing());
    ok(await reading);
    expect(refused(await deciding).error).toContain("while this call waited, another codebase_extract call read the code again");
    const id = JSON.parse(JSON.stringify(ok(await run({ changeset: "as-built", page: 1 })))).changeset.id;
    expect((await record(`${id}.json`)).gitHead).toBe(git("rev-parse", "HEAD"));
  }, SLOW);
});

describe("codebase_extract: a run after a commit is merged with the saved one (#2670)", () => {
  it("reads only the changed file and gives the cards of a full read, whatever else changed", async () => {
    // A call from a file that isn't read again into the one that is, and an edge the commit adds to an unchanged symbol.
    project.edges.push({ type: "CALLS", from: node("showOwner").qualified_name, to: node("OwnerService").qualified_name });
    ok(await run({ since: "base" }));
    await changeService();
    project.edges.push({ type: "CALLS", from: node("OwnerService").qualified_name, to: node("format").qualified_name });
    commit("service");
    await index();
    // A rule kept since, which the merged plan reads fresh.
    await writeFile(join(root, "documentation-robotics", "extraction-rules.yaml"), `version: 1\nrules:\n  - name: tests\n    where:\n      files: "${TEST_FILE}"\n    as: none\n    reason: not modelled\n`);
    reads.length = 0;
    const merged = ok(await run({ since: "base" }));
    expect([...reads[0]!]).toEqual([SERVICE_FILE]);
    expect(merged.scope.incremental.reread).toMatchObject({ total: 1, files: [SERVICE_FILE] });
    const mergedRecord = await record("pending.json");

    await rm(join(root, ".dr", "analyzers", "extract"), { recursive: true });
    const whole = ok(await run({ since: "base" }));
    const wholeRecord = await record("pending.json");
    expect(whole.scope.incremental).toBeUndefined();
    expect(shown(mergedRecord.cards)).toEqual(shown(wholeRecord.cards));
    expect(mergedRecord.lists).toEqual(wholeRecord.lists);
    expect(merged.suggested).toEqual(whole.suggested);
    expect(merged.undecided.total).toBe(whole.undecided.total);
  }, SLOW);

  it("gives the cards of a full read after a commit that adds, deletes and renames files", async () => {
    // The range starts where every file is there already, so a file it deletes is one it lost.
    git("tag", "-f", "base");
    for (const f of [CONTROLLER_FILE, TEST_FILE]) await code(f, "// edited\n".repeat(90));
    commit("edits");
    await index();
    // The model names code in the deleted and the renamed file, so there are candidate deletes and moved elements to compare.
    for (const [name, sourceFile] of [["Helpers", HELPERS_FILE], ["Owner", OWNER_FILE]]) {
      clearModelCache();
      ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name, attributes: { type: "internal" }, sourceFile, sourceSymbol: name, sourceProvenance: "extracted", rootPath: root } as any));
    }
    ok(await run({ since: "base" }));
    const renamed = "src/owner/PetOwner.java";
    const added = "src/owner/Audit.java";
    git("mv", OWNER_FILE, renamed);
    git("rm", "-q", HELPERS_FILE);
    await code(added, "// audit\n");
    project.nodes = project.nodes.filter((n) => n.file_path !== HELPERS_FILE);
    node("Owner").file_path = renamed;
    project.nodes.push({ label: "Class", name: "Audit", qualified_name: "proj.src.owner.Audit.Audit", file_path: added, start_line: 1, end_line: 9, source: "public class Audit {\n}" } as any);
    // An unchanged file's call now resolves to the new class.
    project.edges.push({ type: "CALLS", from: node("showOwner").qualified_name, to: "proj.src.owner.Audit.Audit" });
    commit("move things");
    await index();
    reads.length = 0;
    const merged = ok(await run({ since: "base" }));
    expect(merged.scope.incremental.reread).toBeDefined();
    expect([...reads[0]!].sort()).toEqual([added, renamed].sort());
    expect(merged.candidateDeletes.total).toBeGreaterThan(0);
    const mergedRecord = await record("pending.json");
    // The same range read whole, with no earlier run.
    await rm(join(root, ".dr", "analyzers", "extract"), { recursive: true });
    reads.length = 0;
    const whole = ok(await run({ since: "base" }));
    expect([...reads[0]!].sort()).toEqual([CONTROLLER_FILE, TEST_FILE, added, renamed].sort());
    const wholeRecord = await record("pending.json");
    expect(shown(mergedRecord.cards)).toEqual(shown(wholeRecord.cards));
    expect(mergedRecord.lists).toEqual(wholeRecord.lists);
    expect(merged.candidateDeletes).toEqual(whole.candidateDeletes);
    expect(merged.suggested).toEqual(whole.suggested);
  }, SLOW);

  it("reads the whole range when .cbmignore changed, also after a decision planned from the saved run", async () => {
    const hidden = project.nodes.filter((n) => n.file_path === HELPERS_FILE);
    await code(".cbmignore", "src/util\n");
    commit("ignore");
    await index();
    project.nodes = project.nodes.filter((n) => n.file_path !== HELPERS_FILE);
    const first = ok(await run({ since: "base", changeset: "as-built", purpose: "reconcile", decide: [{ where: { symbol: "^Owner$" }, as: "data-model.objectschema", reason: "an entity" }] }));
    expect(cardOf(first, "Helpers")).toBeUndefined();
    await code(".cbmignore", "\n");
    commit("read them");
    await index();
    project.nodes.push(...hidden);
    ok(await run({ changeset: "as-built", decide: [{ card: cardOf(first, "OwnerController").cardId, as: "application.applicationinterface", reason: "a controller" }] }, readsNothing()));
    const answer = ok(await run({ since: "base", changeset: "as-built" }));
    expect(cardOf(answer, "Helpers")).toBeDefined();
  }, SLOW);

  it("reads a file again whose uncommitted edit, which the run read, was undone", async () => {
    await code(SERVICE_FILE, "// draft\n");
    await index();
    const docstring = node("OwnerService").docstring;
    node("OwnerService").docstring = "A draft.";
    ok(await run({ since: "base" }));
    git("checkout", "--", SERVICE_FILE);
    node("OwnerService").docstring = docstring;
    await changeService();
    await code(SERVICE_FILE, `// ${SERVICE_FILE}\n`);
    await code(HELPERS_FILE, "// committed\n");
    commit("helpers");
    await index();
    reads.length = 0;
    const merged = ok(await run({ since: "base" }));
    expect(reads[0]!.has(SERVICE_FILE)).toBe(true);
    const mergedRecord = await record("pending.json");
    await rm(join(root, ".dr", "analyzers", "extract"), { recursive: true });
    ok(await run({ since: "base" }));
    expect(shown(mergedRecord.cards)).toEqual(shown((await record("pending.json")).cards));
    expect(merged.undecided.total).toBe(mergedRecord.cards.length);
  }, SLOW);

  it("reads the whole range when the saved run is gone", async () => {
    ok(await run({ since: "base" }));
    await rm(runsDir(), { recursive: true });
    await changeService();
    commit("service");
    await index();
    reads.length = 0;
    const answer = ok(await run({ since: "base" }));
    expect(answer.scope.incremental.wholeRead).toBeDefined();
    expect(reads[0]!.size).toBe(FILES.length);
  }, SLOW);
});

describe("saved runs on disk (#2670)", () => {
  it("removes a run no record names, once it is an hour old", async () => {
    ok(await run({ since: "base" }));
    const [old] = await savedRuns();
    await changeService();
    commit("service");
    await index();
    ok(await run({ since: "base" }));
    expect(await savedRuns()).toContain(old);
    const hoursAgo = new Date(Date.now() - 3 * 3600_000);
    await utimes(join(runsDir(), old), hoursAgo, hoursAgo);
    ok(await run({ since: "base" }));
    const left = await savedRuns();
    expect(left).not.toContain(old);
    expect(left.length).toBeGreaterThan(0);
  }, SLOW);
});
