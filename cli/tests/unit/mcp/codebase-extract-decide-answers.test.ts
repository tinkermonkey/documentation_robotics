import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
/**
 * A decide answer says what was recorded, and names the element a symbol already has with the call that changes it
 * (#2756, #2761, #2832), a moved function stays its element's (#2797), and a preview's pointers read the preview (#2870).
 */
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { readDecisionsText } from "../../../src/core/extraction-decisions.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { asPreviewReads, createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { changesetActivateHandler, changesetDeactivateHandler, changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";
import { CONFIG, P, fakeGraph, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const FUNCTION = "application.applicationfunction";
const id = (name: string) => `${FUNCTION}.${name}`;
let root: string;
let project: FakeProject = { nodes: [], edges: [] };
const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8" }).trim();
const analyzer = {
  name: "cbm",
  detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
  extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", options),
  withCodeGraph: async (_root: string, ask: (graph: CardGraph) => Promise<unknown>) => ask(fakeGraph(project)),
} as unknown as AnalyzerBackend;
const deps = { getAnalyzer: async () => analyzer, discover: async () => ({ found: [], selected: "cbm" }), isAlive: () => true } as unknown as CodebaseToolDeps;
function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const run = async (args: Record<string, unknown> = {}) => (clearModelCache(), ok(await createCodebaseExtractHandler(deps)({ rootPath: root, detail: "full", verbose: true, since: "base", plan: "the-plan", ...args } as any)));
/** name -> [file, body] */
const setCode = async (files: Record<string, Record<string, string> | null>) => {
  for (const [file, fns] of Object.entries(files)) {
    project.nodes = project.nodes.filter((n: any) => n.file_path !== file);
    if (fns === null) { await rm(join(root, file)); continue; }
    let line = 1; let text = "";
    for (const [name, body] of Object.entries(fns)) {
      const src = `export function ${name}() {\n  return ${body};\n}`;
      text += src + "\n";
      project.nodes.push({ label: "Function", name, qualified_name: `${P}.${file.replace(/\.ts$/, "").replace(/\//g, ".")}.${name}`, file_path: file, start_line: line, end_line: line + 2, source: src } as any);
      line += 3;
    }
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
};
const commit = async (message: string) => {
  git("add", "-A");
  git("commit", "-qm", message);
  await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 9, edge_count: 2 } as any, root, "cbm");
};
const add = async (name: string, file: string, symbol: string) =>
  ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, sourceFile: file, sourceSymbol: symbol, sourceProvenance: "manual", rootPath: root } as any));

beforeEach(async () => {
  clearModelCache();
  project = { nodes: [], edges: [] };
  root = await realpath(await mkdtemp(join(tmpdir(), "dr-ans-")));
  git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".dr/\n");
  await Model.init(root, { name: "Answers", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  await setCode({ "src/a.ts": { alpha: "1" } });
  await add("alpha", "src/a.ts", "alpha");
  await commit("base");
  git("tag", "base");
  await setCode({ "src/a.ts": { alpha: "10", beta: "2", gamma: "3" } });
  await commit("build");
  ok(await changesetCreateHandler({ name: "the-plan", rootPath: root } as any));
});
afterEach(async () => { clearModelCache(); await rm(root, { recursive: true, force: true }); });

const CODE = "[1, 2].map((n) => n * 2)";
const staged = async (name: string) => {
  clearModelCache();
  const changes = (await new StagingAreaManager(root, await Model.load(root)).load(name))?.changes as any[];
  return changes.map((c) => ({ type: c.type as string, id: c.elementId as string, name: c.after?.name as string, at: (c.after?.source_reference?.locations ?? []).map((l: any) => `${l.file}#${l.symbol}`) }));
};
const results = (answer: any): any[] => answer.decide.results;
const deactivate = async () => ok(await changesetDeactivateHandler({ rootPath: root } as any));
const rejected = async () => (await readDecisionsText(root)).text ?? "";
/** beta decided, then changed, with a second element added by hand that names it too. */
const betaNamedTwice = async () => {
  await run();
  await run({ decide: [{ card: "beta", as: FUNCTION }] });
  await deactivate();
  await add("beta-two", "src/a.ts", "beta");
  await setCode({ "src/a.ts": { alpha: "10", beta: "20", gamma: "3" } });
  await commit("again");
  await run();
};

describe("decide on a symbol that has an element (#2756)", () => {
  it("names the element and the call that changes it", async () => {
    await run();
    const [byPath] = results(await run({ decide: [{ card: "src/a.ts#alpha", as: FUNCTION }] }));
    const [byName] = results(await run({ decide: [{ card: "alpha", as: FUNCTION }] }));
    expect(byPath.status).toBe("no-match");
    expect(byPath.reason).toContain(`${id("alpha")} already names it`);
    expect(byPath.reason).toContain(`model_update {id: "${id("alpha")}"}`);
    expect(byName.reason).toContain(`${id("alpha")} already names it`);
  });

  it("offers no call for one of several elements a bare symbol names", async () => {
    await deactivate();
    await add("alpha-two", "src/a.ts", "alpha");
    await commit("two");
    await run();
    const [result] = results(await run({ decide: [{ card: "alpha", as: FUNCTION }] }));
    expect(result.reason).toMatch(/alpha-two already name it,.*Change the one you mean/);
    expect(result.reason).not.toContain("model_update {");
  });

  it("names it for the cards a where item skips as modelled", async () => {
    await run();
    const [result] = results(await run({ decide: [{ where: { name: "alpha" }, as: FUNCTION, reason: "a step" }] }));
    expect(result.skipped[0]).toMatchObject({ reason: "modelled" });
    expect(result.skipped[0].next).toContain(`src/a.ts#alpha is ${id("alpha")}`);
  });
});

describe("answers for cards that share an element (#2761)", () => {
  it("refuses a second name for one element, naming the first item", async () => {
    await run();
    await run({ decide: [{ card: "beta", as: FUNCTION, name: "Shared" }] });
    await run({ decide: [{ card: "gamma", element: id("shared") }] });
    await setCode({ "src/a.ts": { alpha: "10", beta: "20", gamma: "30" } });
    await commit("again");
    await run();
    const answer = await run({ decide: [{ card: "beta", as: FUNCTION, name: "One" }, { card: "gamma", as: FUNCTION, name: "Two" }] });
    const [first, second] = results(answer);
    expect(first.status).toBe("applied");
    expect(second).toMatchObject({ status: "invalid", reason: expect.stringContaining("item 0 of this call names the element 'One'") });
    expect((await staged(answer.changeset.name)).map((c) => c.name)).toEqual(["One"]);
  });

  it("answers applied for none on a symbol another element names, naming it", async () => {
    await betaNamedTwice();
    const answer = await run({ decide: [{ card: "beta", as: "none", reason: "helper" }] });
    const [result] = results(answer);
    expect(result.status).toBe("applied");
    expect(result.warnings[0]).toContain(`Unstaged ${id("beta")}`);
    expect(result.warnings[0]).toContain(`${id("beta-two")} also names beta`);
    expect(await staged(answer.changeset.name)).toEqual([]);
    expect(await rejected()).not.toContain("beta");
  });

  it("answers the same for a where item", async () => {
    await betaNamedTwice();
    const [result] = results(await run({ decide: [{ where: { name: "beta" }, as: "none", reason: "helper" }] }));
    expect(result.status).toBe("applied");
    expect(result.warnings[0]).toContain(`${id("beta-two")} also names beta`);
  });

  it("says what a where item unstaged when it decided other cards too", async () => {
    await betaNamedTwice();
    const [result] = results(await run({ decide: [{ where: { files: "src/a.ts" }, as: "none", reason: "helpers" }] }));
    expect(result).toMatchObject({ status: "applied", notElements: 1 });
    expect(result.warnings[0]).toContain(`Unstaged ${id("beta")}`);
  });

  it("leaves what a card item unstaged to that item's result", async () => {
    await betaNamedTwice();
    const [card, where] = results(await run({ decide: [{ card: "beta", as: "none", reason: "helper" }, { where: { files: "src/a.ts" }, as: "none", reason: "helpers" }] }));
    expect(card.warnings[0]).toContain(`Unstaged ${id("beta")}`);
    expect(JSON.stringify(where.warnings ?? [])).not.toContain("Unstaged");
  });

  it("answers waiting, not matched-untouched, when the changed cards it covers wait", async () => {
    git("tag", "-f", "base");
    await setCode({ "src/a.ts": { alpha: "10", beta: "20", gamma: "3" } });
    await commit("only beta");
    await run();
    await setCode({ "src/a.ts": { alpha: "10", beta: "200", gamma: "3" } });
    const [result] = results(await run({ decide: [{ where: { files: "src/a.ts" }, as: FUNCTION, reason: "steps" }] }));
    expect(result).toMatchObject({ status: "waiting", waiting: 1 });
  });

  it("holds a retitled test case a where item covers, and says why instead of matched-untouched", async () => {
    const file = "src/a.test.ts";
    const cases = (...titles: string[]) => writeFile(join(root, file), ['describe("plan", () => {', ...titles.map((t) => `  it("${t}", () => {});`), "});", ""].join("\n"));
    project.modules = [{ file, qualified_name: `${P}.src.a.test`, is_test: true }];
    const reading = { ...deps, getAnalyzer: async () => ({ ...analyzer, extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", { ...options, sourceRoot: root }) }) } as unknown as CodebaseToolDeps;
    const read = async (args: Record<string, unknown> = {}) => (clearModelCache(), ok(await createCodebaseExtractHandler(reading)({ rootPath: root, detail: "full", verbose: true, since: "base", plan: "the-plan", ...args } as any)));
    await deactivate();
    await cases("builds a plan from a seed", "stays as it is");
    ok(await modelAddHandler({ layer: "testing", type: "testcasesketch", name: "builds a plan", attributes: { status: "implemented" }, sourceFile: file, sourceSymbol: "plan > builds a plan from a seed", sourceProvenance: "extracted", rootPath: root } as any));
    await commit("tests");
    git("tag", "-f", "base");
    await cases("builds a plan from a seed file", "stays as it is");
    await commit("retitled");
    await read();
    const [result] = results(await read({ decide: [{ where: { label: "TestCase", files: file }, as: "testing.testcasesketch", attributes: { status: "implemented" }, reason: "tests" }] }));
    expect(result).toMatchObject({ status: "no-match", reason: "decided none of the cards it covers: skipped says why" });
    expect(result.skipped[0]).toMatchObject({ reason: "not-staged" });
  });

  it("takes a none decision back when the changeset write fails", async () => {
    await run();
    await run({ decide: [{ card: "beta", as: FUNCTION }] });
    await setCode({ "src/a.ts": { alpha: "10", beta: "20", gamma: "3" } });
    await commit("again");
    await run();
    const spy = spyOn(StagingAreaManager.prototype, "stageMany").mockImplementation(async () => {
      throw new Error("disk full");
    });
    try {
      await expect(run({ decide: [{ card: "beta", as: "none", reason: "helper" }] })).rejects.toThrow("disk full");
    } finally {
      spy.mockRestore();
    }
    expect(await rejected()).not.toContain("beta");
  });
});

describe("a name an element already has (#2832)", () => {
  it("stages the add and says there are two, with the calls that make them one", async () => {
    await run();
    const answer = await run({ decide: [{ card: "beta", as: FUNCTION, name: "alpha" }] });
    const [result] = results(answer);
    expect(result.status).toBe("applied");
    expect(result.warnings[0]).toContain(`${id("alpha")} (src/a.ts#alpha) already has the name 'alpha'`);
    expect(result.warnings[0]).toContain(`changeset_unstage {elementId: "${result.id}"`);
    expect(result.warnings[0]).toContain(`model_update {id: "${id("alpha")}"`);
    expect(await staged(answer.changeset.name)).toHaveLength(1);
  });

  it("says in a preview to decide the card with element instead", async () => {
    const [result] = results(await run({ preview: true, decide: [{ card: "beta", as: FUNCTION, name: "alpha" }] }));
    expect(result.warnings[0]).toContain(`{card, element: "${id("alpha")}"}`);
  });

  it("says in a preview to stage one item first when the other is this call's own", async () => {
    await run();
    const [, second] = results(await run({ preview: true, decide: [{ card: "beta", as: FUNCTION, name: "Step" }, { card: "gamma", as: FUNCTION, name: "Step" }] }));
    expect(second.warnings[0]).toContain("stage the other item first");
  });

  it("stops listing links of the element once it is unstaged", async () => {
    project.edges.push({ type: "CALLS", from: `${P}.src.a.alpha`, to: `${P}.src.a.beta` });
    const first = await run({ decide: [{ card: "beta", as: FUNCTION, name: "alpha" }] });
    const listed = async () => (await run({ list: "suggestedLinks", changeset: first.changeset.name, since: undefined, plan: undefined })).items as any[];
    expect((await listed()).some((l) => l.target === results(first)[0].id)).toBe(true);
    ok(await changesetUnstageHandler({ elementId: results(first)[0].id, changeset: first.changeset.id, rootPath: root } as any));
    expect((await listed()).some((l) => l.target === results(first)[0].id)).toBe(false);
  });

  it("warns once when two items of a call take one new name", async () => {
    await run();
    const [first, second] = results(await run({ decide: [{ card: "beta", as: FUNCTION, name: "Step" }, { card: "gamma", as: FUNCTION, name: "Step" }] }));
    expect(first.warnings).toBeUndefined();
    expect(second.warnings[0]).toContain(`${first.id} (src/a.ts#beta) already has the name 'Step'`);
  });

  it("says nothing for a name of its own", async () => {
    await run();
    const [result] = results(await run({ decide: [{ card: "beta", as: FUNCTION, name: "Beta step" }] }));
    expect(result.warnings).toBeUndefined();
  });
});

describe("a function that moved (#2797)", () => {
  it("follows its staged element out of a file that stays", async () => {
    await setCode({ "src/new.ts": { moved: CODE, stays: "1" } });
    await commit("added");
    await run({ decide: [{ card: "moved", as: FUNCTION }] });
    await setCode({ "src/new.ts": { stays: "1" }, "src/other.ts": { moved: CODE } });
    await commit("moved");
    const answer = await run();
    expect(answer.carried.renamed.items[0].to).toMatchObject({ id: id("moved"), file: "src/other.ts" });
    expect((await staged(answer.changeset.name))[0].at).toEqual(["src/other.ts#moved"]);
  });

  it("is not called a wrong reference when the range added the file it left", async () => {
    await setCode({ "src/new.ts": { moved: CODE, stays: "1" } });
    await deactivate();
    await add("moved", "src/new.ts", "moved");
    await commit("added");
    await setCode({ "src/new.ts": { stays: "1" }, "src/other.ts": { moved: CODE } });
    await commit("moved");
    const answer = await run();
    const [gone] = answer.candidateDeletes.items;
    expect(gone).toMatchObject({ evidence: "symbol-missing", movedTo: [{ file: "src/other.ts" }] });
    expect(gone.detail).toContain("the range added the file");
    expect(answer.undecided.items.find((c: any) => c.symbol === "moved").movedFrom[0].id).toBe(id("moved"));
  });

  it("still calls a reference wrong in an added file when no file declares the symbol", async () => {
    await setCode({ "src/new.ts": { real: "1" } });
    await deactivate();
    await add("reel", "src/new.ts", "reel");
    await commit("added");
    const [gone] = (await run()).candidateDeletes.items;
    expect(gone).toMatchObject({ evidence: "reference-never-matched" });
    expect(gone.detail).toContain("can't show whether the reference was ever right");
  });

  it("does not say no file declares a symbol that an added file's reference names elsewhere", async () => {
    await setCode({ "src/new.ts": { real: "1" } });
    await deactivate();
    await add("alpha-here", "src/new.ts", "alpha");
    await commit("added");
    const [gone] = (await run()).candidateDeletes.items;
    expect(gone.detail).toContain("no file the range changed newly declares it");
  });

  /** An element of another type than the card's suggestion, sourced to a function the range moves to a file with another element. */
  const movedAcross = async (now: string) => {
    await setCode({ "src/status.ts": { fileKind: CODE, other: "0" }, "src/shared.ts": { boom: "1" } });
    await deactivate();
    ok(await modelAddHandler({ layer: "application", type: "applicationprocess", name: "file-kind", sourceFile: "src/status.ts", sourceSymbol: "fileKind", sourceProvenance: "manual", rootPath: root } as any));
    await add("boom", "src/shared.ts", "boom");
    await commit("before the move");
    git("tag", "-f", "base");
    await setCode({ "src/status.ts": { other: "0" }, "src/shared.ts": { boom: "1", fileKind: now } });
    await commit("moved");
    return (await run()).undecided.items.find((c: any) => c.symbol === "fileKind");
  };

  it("ties the card to the element of another type when the code moved unchanged", async () => {
    const card = await movedAcross(CODE);
    expect(card.movedFrom[0].id).toBe("application.applicationprocess.file-kind");
    expect(card.reason).not.toContain("boom");
  });

  it("does not tie them on the name alone", async () => {
    expect((await movedAcross("somethingElse()")).movedFrom).toBeUndefined();
  });

  it("holds a rule's add for a symbol that moved unchanged from an element of another type", async () => {
    await movedAcross(CODE);
    const answer = await run({ decide: [{ where: { name: "fileKind" }, as: FUNCTION, reason: "a step" }] });
    expect(results(answer)[0]).toMatchObject({ status: "no-match", skipped: [{ reason: "not-staged" }] });
    expect(answer.changeset?.name ? await staged(answer.changeset.name) : []).toEqual([]);
  });
});

describe("a preview's pointers (#2870)", () => {
  it("adds preview: true to each way of naming a list or the cards", () => {
    const read = (text: string) => asPreviewReads(true, { text }).text;
    expect(read('list: "planCoverage" lists them')).toBe('preview: true, list: "planCoverage" lists them');
    expect(read('Read the cards with view: {} (and page), a list with list: "<name>".')).toBe('Read the cards with preview: true, view: {} (and page), a list with preview: true, list: "<name>".');
    expect(read('call codebase_extract with list: "rules" for all')).toBe('call codebase_extract with preview: true, list: "rules" for all');
    expect(read("Read further pages with page: 2 and on")).toBe("Read further pages with preview: true, page: 2 and on");
    for (const kept of ['call codebase_extract with preview: true, list: "sameFile"', 'list: "carried" with preview: true', "call codebase_extract with the same arguments and no preview.", "render(<View view: { id }) />"]) {
      expect(read(kept)).toBe(kept);
    }
  });

  it("leaves text quoted from the code as it is", () => {
    const card = { signature: "(view: {files: string[]})", docstring: 'the list: "rules" of a view: {} object', symbols: ['list: "rules"'], sample: ['src/a.test.ts#reads list: "rules"'] };
    expect(asPreviewReads(true, card)).toEqual(card);
  });

  it("has no pointer without it in a preview's answer", async () => {
    const answer = await run({ preview: true, detail: "compact", verbose: false, decide: [{ card: "beta", as: FUNCTION }] });
    const unsaid = JSON.stringify(answer).match(/(?<!preview: true, )(list: \\"\w+|view: \{[}a-z]|with page: )/g);
    expect(unsaid).toBeNull();
  });
});
