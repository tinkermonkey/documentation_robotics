/**
 * The 0.23.0 extraction batch: shared use on cards (#2362), the changed files a since run read no cards from (#2199),
 * plan coverage and rename gaps (#2391, #2393). All of it is evidence on a card or an answer: nothing is staged.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { loadSpecCriteria } from "../../../src/analyzers/classifier/criteria.js";
import { extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planElements, sameFileElements, type UndecidedCard } from "../../../src/analyzers/extraction-plan.js";
import { accountForRangeFiles, cbmIgnored, rangeCoverage, rangeReadCounts, type RangeAccountInput } from "../../../src/analyzers/range-coverage.js";
import { compactRangeRead } from "../../../src/mcp/tools/codebase-extract.js";
import { alternativesFrom, sharedUseOf } from "../../../src/analyzers/shared-use.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import { planCoverage } from "../../../src/analyzers/triage.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);

const element = (type: string, name: string, locations: Array<{ file: string; symbol?: string }>, layer = "application") => ({
  id: `${layer}.${type}.${name}`,
  layer,
  type,
  name,
  status: "active",
  attributes: {},
  sourceReference: { provenance: "manual", locations },
});
const model = (...elements: ReturnType<typeof element>[]) => ({ elements: new Map(elements.map((e) => [e.id, e])), getRelationship: () => undefined }) as any;
const options = { fileExists: () => true, fileText: () => null };
const card = (symbol: string, file: string, extra: Partial<UndecidedCard> = {}): UndecidedCard => ({
  cardId: `${file}#${symbol}`,
  kind: "narrowed",
  label: "Function",
  symbol,
  file,
  lines: "1-2",
  qualifiedName: symbol,
  candidates: [],
  reason: "",
  ...extra,
});
const symbolCard = (name: string, file: string, label: string, facts: Record<string, unknown> = {}, tier0: unknown = null) =>
  ({
    qualifiedName: `p.${file}.${name}`,
    card: { id: `${file}:${name}`, label, name, qualified_name: `p.${file}.${name}`, file_path: file, start_line: 1, end_line: 9 },
    facts: { decorator_names: [], usage_files: 0, ...facts },
    tier0,
  }) as any;
const extraction = (symbols: any[]) =>
  ({
    analyzer: "cbm",
    project: "p",
    config: CONFIG,
    symbols,
    edges: [],
    fileSymbols: {},
    routes: [],
    summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
  }) as unknown as ExtractionGraph;

describe("shared use on a card (#2362)", () => {
  const usedBy = [
    { file: "src/PageA.tsx", symbol: "p.src/PageA.tsx.PageA" },
    { file: "src/PageB.tsx", symbol: "p.src/PageB.tsx.PageB" },
  ];

  it("names who uses a symbol several files use, the spec's alternatives to its type, and asks how the spec models it", async () => {
    const alt = alternativesFrom(await loadSpecCriteria());
    const shared = sharedUseOf({ usage_files: 2, used_by: usedBy }, ["ux.actioncomponent"], alt, "p")!;
    expect(shared.files).toBe(2);
    expect(shared.usedBy).toEqual([
      { file: "src/PageA.tsx", symbol: "src/PageA.tsx.PageA" },
      { file: "src/PageB.tsx", symbol: "src/PageB.tsx.PageB" },
    ]);
    // read from the spec's "Use X instead when" guidance, not hard-coded
    expect(shared.alternatives.map((a) => a.type)).toContain("ux.librarycomponent");
    expect(shared.alternatives.find((a) => a.type === "ux.librarycomponent")!.when).toContain("reusable");
    expect(shared.ask).toContain("how does the spec model a part more than one whole uses");
    expect(shared.ask).toContain("spec_type");
    expect(shared.ask).toContain("Nothing is staged");
  });

  it("says nothing of a symbol one file uses", () => {
    expect(sharedUseOf({ usage_files: 1, used_by: usedBy.slice(0, 1) }, ["ux.actioncomponent"], () => [], "p")).toBeUndefined();
  });

  it("reaches the card, and decides, hides and stages nothing", async () => {
    const alt = alternativesFrom(await loadSpecCriteria());
    const s = symbolCard("DeleteButton", "src/DeleteButton.tsx", "Function", { usage_files: 2, used_by: usedBy });
    const plan = planElements(extraction([s]), model(), { ...options, alternativesOf: alt });
    expect(plan.adds).toEqual([]);
    expect(plan.undecided).toHaveLength(1);
    expect(plan.undecided[0].sharedUse?.files).toBe(2);
    const plain = planElements(extraction([symbolCard("DeleteButton", "src/DeleteButton.tsx", "Function", { usage_files: 1 })]), model(), options);
    expect(plain.undecided[0]?.sharedUse).toBeUndefined();
  });

  it("#2430: says the graph can't tell, and claims no shared use, when other files only share the name", async () => {
    const alt = alternativesFrom(await loadSpecCriteria());
    const facts = { usage_files: 0, name_only_files: 2, name_only_by: usedBy };
    const s = symbolCard("setup", "tests/one.test.ts", "Function", facts);
    const [card] = planElements(extraction([s]), model(), { ...options, alternativesOf: alt }).undecided;
    expect(card.sharedUse).toBeUndefined();
    expect(card.unconfirmedUse).toMatchObject({ files: 2, usedBy: [{ file: "src/PageA.tsx" }, { file: "src/PageB.tsx" }] });
    expect(card.unconfirmedUse!.note).toContain("not counted as shared use");
    // A local function can't be named from another file without an import, so there is nothing to say.
    const local = { ...symbolCard("setup", "tests/one.test.ts", "Function", facts), triage: { visibility: "local" } };
    expect(planElements(extraction([local]), model(), options).undecided[0].unconfirmedUse).toBeUndefined();
    // Where tied uses already make it shared, the card says that and no more.
    const shared = symbolCard("setup", "src/dom.ts", "Function", { usage_files: 2, used_by: usedBy, name_only_files: 5 });
    const [both] = planElements(extraction([shared]), model(), options).undecided;
    expect(both.sharedUse?.files).toBe(2);
    expect(both.unconfirmedUse).toBeUndefined();
  });

  it("is not claimed for a function declared inside another: the other files' uses are the index matching a name (#2478)", async () => {
    const alt = alternativesFrom(await loadSpecCriteria());
    const s = { ...symbolCard("error", "src/vocab.ts", "Function", { usage_files: 240, used_by: usedBy }), triage: { nested: true } };
    const plan = planElements(extraction([s]), model(), { ...options, alternativesOf: alt });
    expect(plan.undecided).toHaveLength(1);
    expect(plan.undecided[0].nested).toBe(true);
    expect(plan.undecided[0].sharedUse).toBeUndefined();
  });
});

describe("the changed files a since run read no cards from (#2199)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** The account of a range where every `code` file was read and gave one symbol, unless it says otherwise. */
  const account = (over: Partial<RangeAccountInput>) =>
    accountForRangeFiles({
      changed: new Set(),
      deleted: new Map(),
      read: new Set(),
      graphFiles: new Set(),
      symbols: new Map(),
      cards: new Map(),
      modelElements: new Map(),
      isCode: (f) => /\.(ts|py)$/.test(f),
      isVendored: (f) => f.startsWith("vendor/"),
      cbmignored: () => new Set(),
      ...over,
    });

  it("accounts for every changed and deleted file once, by what became of it, and puts files the model names first (#2632)", () => {
    const files = account({
      changed: new Set(["scripts/bench.py", "src/a.ts", "src/b.ts", "src/done.ts", "site.yml", "README.md", "vendor/x.ts", "src/left-out.ts", "src/stale.ts"]),
      deleted: new Map([["src/old.ts", "src/a.ts"], ["src/gone.ts", null]]),
      read: new Set(["scripts/bench.py", "src/a.ts", "src/b.ts", "src/done.ts", "site.yml", "src/stale.ts"]),
      stale: new Set(["src/stale.ts"]),
      graphFiles: new Set(["src/a.ts", "src/done.ts", "site.yml"]),
      symbols: new Map([["src/a.ts", 3], ["src/done.ts", 2], ["src/stale.ts", 4]]),
      cards: new Map([["src/a.ts", 1]]),
      changedSymbols: new Map([["site.yml", 5]]),
      modelElements: new Map([["scripts/bench.py", 4], ["site.yml", 1]]),
      isCode: (f) => /^(src|scripts)\//.test(f),
      cbmignored: (asked) => new Set(asked.filter((f) => f === "scripts/bench.py")),
    });
    expect(files).toEqual([
      // Read from the index as it was: what the file says now was not compared.
      { file: "src/stale.ts", status: "staleIndex", symbols: 4 },
      { file: "site.yml", status: "noCardKinds", changedSymbols: 5, modelElements: 1 },
      { file: "scripts/bench.py", status: "noGraphNodes", modelElements: 4, cbmignored: true },
      { file: "src/b.ts", status: "noGraphNodes" },
      { file: "src/left-out.ts", status: "outsidePass" },
      { file: "vendor/x.ts", status: "vendored" },
      { file: "README.md", status: "notCode" },
      { file: "src/a.ts", status: "carded", symbols: 3, cards: 1 },
      { file: "src/done.ts", status: "read", symbols: 2 },
      { file: "src/gone.ts", status: "deleted" },
      { file: "src/old.ts", status: "deleted", renamedTo: "src/a.ts" },
    ]);
    const coverage = rangeCoverage(files);
    expect(coverage.counts).toEqual({ staleIndex: 1, noCardKinds: 1, noGraphNodes: 2, outsidePass: 1, vendored: 1, notCode: 1, carded: 1, read: 1, deleted: 2 });
    expect(coverage.read).toEqual({ total: 2, files: ["src/a.ts", "src/done.ts"] });
    expect(coverage.notRead!.noGraphNodes!.files).toEqual([{ file: "scripts/bench.py", modelElements: 4, cbmignored: true }, { file: "src/b.ts" }]);
    expect(coverage.notRead!.notCode).toEqual({ total: 1, files: ["README.md"] });
    expect(coverage.notRead!.noGraphNodes!.note).toContain("Read their diffs yourself");
    expect(rangeReadCounts(coverage)).toEqual({ read: 2, notRead: 7 });
  });

  it("a compact answer keeps every total whole, lists the first ten files with the files the model names first, and names the call for the rest (#2520, #2632)", () => {
    const code = Array.from({ length: 60 }, (_, i) => `src/gen/f${String(i).padStart(2, "0")}.ts`);
    const docs = Array.from({ length: 25 }, (_, i) => `docs/d${String(i).padStart(2, "0")}.md`);
    const compact = compactRangeRead(
      rangeCoverage(account({ changed: new Set([...code, ...docs]), read: new Set(code), modelElements: new Map([["src/gen/f59.ts", 2]]) }))
    ).notRead as { noGraphNodes: Record<string, any>; notCode: Record<string, any> };
    expect(compact.noGraphNodes.total).toBe(60);
    expect(compact.noGraphNodes.files).toHaveLength(10);
    expect(compact.noGraphNodes.files[0]).toEqual({ file: "src/gen/f59.ts", modelElements: 2 });
    expect(compact.noGraphNodes.filesNotListed).toBe(50);
    expect(compact.noGraphNodes.more).toContain('list: "rangeFiles"');
    expect(compact.noGraphNodes.note).toContain("Read their diffs yourself");
    expect(compact.notCode.total).toBe(25);
    expect(compact.notCode.files).toHaveLength(10);
    expect(compact.notCode.filesNotListed).toBe(15);
    expect(compact.notCode.note).toBeUndefined();
    // A short list is shown whole and says nothing is left out.
    expect(compactRangeRead({ counts: {}, notRead: { notCode: { total: 2, files: ["a.md", "b.md"] } } })).toEqual({ notRead: { notCode: { total: 2, files: ["a.md", "b.md"] } } });
  });

  it("names no file as not read when every changed file gave cards", () => {
    const coverage = rangeCoverage(account({ changed: new Set(["a.ts"]), read: new Set(["a.ts"]), symbols: new Map([["a.ts", 1]]), cards: new Map([["a.ts", 1]]) }));
    expect(coverage).toEqual({ counts: { carded: 1 }, read: { total: 1, files: ["a.ts"] } });
  });

  it("reads .cbmignore with git's matching", () => {
    const root = mkdtempSync(path.join(tmpdir(), "cbmignore-"));
    dirs.push(root);
    const git = (...a: string[]) => spawnSync("git", a, { cwd: root, stdio: "pipe" });
    git("init", "-q");
    writeFileSync(path.join(root, ".cbmignore"), "scripts/\n");
    spawnSync("mkdir", ["-p", path.join(root, "scripts")]);
    writeFileSync(path.join(root, "scripts/bench.py"), "x = 1\n");
    writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
    expect([...cbmIgnored(root, ["scripts/bench.py", "a.ts"])]).toEqual(["scripts/bench.py"]);
    expect(cbmIgnored(root, []).size).toBe(0);
    // A deleted or renamed-away path is matched by its name (#2239), and a negation is honoured.
    writeFileSync(path.join(root, ".cbmignore"), "scripts/\n*.gen.ts\n!keep.gen.ts\n");
    expect([...cbmIgnored(root, ["scripts/gone.py", "old.gen.ts", "keep.gen.ts", "src/gone.ts"])].sort()).toEqual(["old.gen.ts", "scripts/gone.py"]);
  });
});

describe("a renamed file in same-file evidence (#2391)", () => {
  it("reads an element that names the file's old path at its new path", () => {
    const live = [element("applicationfunction", "pinned-check", [{ file: "src/old.ts", symbol: "pinnedDragViolations" }])] as any;
    const renames = new Map([["src/old.ts", "src/new.ts"]]);
    expect(sameFileElements(live, "src/new.ts", "pinnedGapGrowth", ["application.applicationfunction"])).toEqual([]);
    expect(sameFileElements(live, "src/new.ts", "pinnedGapGrowth", ["application.applicationfunction"], renames).map((n) => n.id)).toEqual(["application.applicationfunction.pinned-check"]);
  });
});

describe("test suites (#2391)", () => {
  it("a suite card says the sketches that name it, and is still never paired", () => {
    const sketch = element("testcasesketch", "nests-two", [{ file: "t/ports.test.ts", symbol: "planPorts > nests two Us" }], "testing");
    const suite = symbolCard("planPorts", "t/ports.test.ts", "TestSuite");
    const plan = planElements(extraction([suite]), model(sketch), options);
    const c = plan.undecided.find((u) => u.label === "TestSuite");
    expect(c?.suiteModelledBy).toEqual([{ id: sketch.id, symbols: ["planPorts > nests two Us"] }]);
    expect(plan.elementOf.size).toBe(0);
  });

  it("a suite card in a renamed file still says the sketches that name it at the old path", () => {
    const sketch = element("testcasesketch", "nests-two", [{ file: "t/old.test.ts", symbol: "planPorts > nests two Us" }], "testing");
    const suite = symbolCard("planPorts", "t/ports.test.ts", "TestSuite");
    const changes = { deleted: new Map([["t/old.test.ts", "t/ports.test.ts"]]), files: new Set(["t/ports.test.ts"]), lines: new Map() } as any;
    const plan = planElements(extraction([suite]), model(sketch), { ...options, changes });
    expect(plan.undecided.find((u) => u.label === "TestSuite")?.suiteModelledBy).toEqual([{ id: sketch.id, symbols: ["planPorts > nests two Us"] }]);
  });

  it("planCoverage offers a test card named for its suites to a sketch planned under the test's own title", () => {
    const planned = [{ id: "testing.testcasesketch.nests-two-us", layer: "testing", type: "testcasesketch", name: "nests two Us", locations: [] }];
    const cards = [card("planPorts (#587) sides > nests two Us", "t/ports.test.ts", { label: "TestCase", candidates: ["testing.testcasesketch"] })];
    const [item] = planCoverage(planned, new Map(), cards);
    expect(item.status).toBe("candidates");
    expect(item.candidates![0].symbol).toContain("nests two Us");
  });
});

describe("planCoverage when the plan's symbol is not the code's (#2393)", () => {
  it("offers the file's cards that could be the planned type, and says why", () => {
    const planned = [{ id: "ux.actioncomponent.save-menu", layer: "ux", type: "actioncomponent", name: "Save menu", locations: [{ file: "ux/Toolbar.tsx", symbol: "SaveMenu" }] }];
    const cards = [
      card("buildMenu", "ux/Toolbar.tsx", { candidates: ["ux.actioncomponent"] }),
      card("ToolbarProps", "ux/Toolbar.tsx", { candidates: ["data-model.objectschema"] }),
      card("elsewhere", "ux/Other.tsx", { candidates: ["ux.actioncomponent"] }),
    ];
    const [item] = planCoverage(planned, new Map(), cards);
    expect(item.status).toBe("candidates");
    expect(item.candidates!.map((c) => c.symbol)).toEqual(["buildMenu"]);
    expect(item.reason).toContain("no card in ux/Toolbar.tsx is named SaveMenu");
  });
});

describe("planCoverage candidates for an element the plan gave no code to (#2484)", () => {
  const changed = (symbol: string, file: string): UndecidedCard => card(symbol, file, { candidates: ["application.applicationfunction"], changedInRange: true });
  const cards = [
    changed("landedByRecord", "src/core/landing.ts"),
    changed("collectSiblingChangesets", "src/core/sibling-plans.ts"),
    changed("formatWarning", "src/core/sibling-plans.ts"),
    changed("renderTable", "src/core/table.ts"),
  ];
  const planned = (name: string, description?: string) => ({
    id: `application.applicationfunction.${name.toLowerCase().replace(/\s+/g, "-")}`,
    layer: "application",
    type: "applicationfunction",
    name,
    ...(description ? { description } : {}),
    locations: [],
  });

  it("lists the cards whose symbols share words with the element's name or description, first the one sharing the most, and counts the rest", () => {
    const [landed, sibling] = planCoverage([planned("Plan landed signal"), planned("Sibling changeset loader")], new Map(), cards);
    expect(landed.candidates!.map((c) => c.symbol)).toEqual(["landedByRecord"]);
    expect(landed.candidates![0].sharedWords).toEqual(["landed"]);
    expect(landed.othersNotListed).toBe(3);
    expect(landed.reason).toContain("share words with its name or description");
    // `changeset` is the stem of `changesets`, and `sibling` is in both names of the same file's cards.
    expect(sibling.candidates!.map((c) => c.symbol)).toEqual(["collectSiblingChangesets"]);
    expect(sibling.candidates![0].sharedWords).toEqual(["sibling", "changeset"]);
  });

  it("reads the description too, and lists every changed card when nothing shares a word", () => {
    const [byDescription] = planCoverage([planned("Gate", "Shows the table of results")], new Map(), cards);
    expect(byDescription.candidates!.map((c) => c.symbol)).toEqual(["renderTable"]);
    const [nothing] = planCoverage([planned("Zebra crossing")], new Map(), cards);
    expect(nothing.candidates).toHaveLength(4);
    expect(nothing.othersNotListed).toBeUndefined();
    expect(nothing.reason).toBeUndefined();
  });

  it("leaves the cards of an element that names code as they were", () => {
    const withCode = { ...planned("Plan landed signal"), locations: [{ file: "src/core/sibling-plans.ts" }] };
    const [item] = planCoverage([withCode], new Map(), cards);
    expect(item.candidates!.map((c) => c.symbol)).toEqual(["collectSiblingChangesets", "formatWarning"]);
    expect(item.othersNotListed).toBeUndefined();
  });
});
