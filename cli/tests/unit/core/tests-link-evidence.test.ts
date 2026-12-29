/**
 * What a new test case sketch's links say once its test file is read (#2446): a `tests` link names the way to
 * what it tests, or why there is none to name; a `composes` link says whether the file has the case.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyLinkEvidence,
  compactVerifyReport,
  holdsTestCase,
  readComposedSketches,
  verifyChangeset,
  type BuiltSide,
  type CallPathFinder,
  type Plan,
  type PlannedElementChange,
  type SymbolLinesFinder,
  type VerifyReport,
} from "../../../src/core/changeset-verify.js";

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

const TEST = "tests/store.test.ts";
const STEPS = Array.from({ length: 60 }, (_, i) => `step${i}`);
const FILES: Record<string, string> = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true } }),
  "src/store.ts": "export function save(x: number) {\n  return write(x);\n}\nexport function write(x: number) {\n  return x;\n}\nexport class Store {\n  put(x: number) {\n    return save(x);\n  }\n}\n",
  "src/steps.ts": STEPS.map((name) => `export function ${name}() {}\n`).join(""),
  "src/other.ts": "export function other() {\n  return 1;\n}\n",
  "tests/helpers/cli.ts": 'import { spawnSync } from "node:child_process";\nexport function runCli(args: string[]) {\n  return spawnSync("node", ["dist/cli.js", ...args]);\n}\n',
  "tests/helpers/store.ts": 'import { save } from "../../src/store.js";\nexport const saved = (x: number) => inner(x);\nfunction inner(x: number) {\n  return save(x);\n}\n',
  [TEST]: [
    'import { beforeEach, describe, expect, it } from "bun:test";',
    'import { Store, save, write } from "../src/store.js";',
    `import { other } from "../src/other.js"; import { ${STEPS.join(", ")} } from "../src/steps.js";`,
    'import { runCli } from "./helpers/cli.js";',
    'import { saved } from "./helpers/store.js";',
    'describe("store", () => {',
    '  it("saves", () => expect(save(1)).toBe(1));',
    '  it("saves through a helper", () => expect(saved(1)).toBe(1));',
    '  it("puts", () => expect(new Store().put(1)).toBe(1));',
    '  it("runs the program", () => expect(runCli(["save"]).status).toBe(0));',
    '  it("runs it again", () => expect(runCli(["write"]).status).toBe(0));',
    '  it("starts a process itself", () => expect(Bun.spawnSync(["node", "dist/cli.js"]).exitCode).toBe(0));',
    '  it("tests something else", () => expect(other()).toBe(1));',
    '  it("matches a pattern", () => expect(/a/.exec("a")).toBeTruthy());',
    "});",
    'describe("set up", () => {',
    "  let value = 0;",
    "  beforeEach(() => void (value = write(1)));",
    '  it("is written before", () => expect(value).toBe(1));',
    "});",
    ...[14, 60].map((n) => `describe("steps", () => { it("takes ${n}", () => { ${STEPS.slice(0, n).map((name) => `${name}();`).join(" ")} }); });`),
  ].join("\n"),
};

async function project(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tests-links-")));
  roots.push(root);
  for (const [file, text] of Object.entries(FILES)) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), text);
  }
  return root;
}

const element = (id: string, file: string, symbol: string): PlannedElementChange => {
  const [layer, type, name] = id.split(".");
  return { id, layer, type, name, attributes: {}, op: "add", sourceReference: { provenance: "extracted", locations: [{ file, symbol }] } as never };
};
const SAVE = element("application.applicationfunction.save", "src/store.ts", "save");
const WRITE = element("application.applicationfunction.write", "src/store.ts", "write");
const sketch = (title: string) => element(`testing.testcasesketch.${title.replace(/\W+/g, "-")}`, TEST, title);
const builtOf = (elements: PlannedElementChange[]): BuiltSide => ({ label: "as-built", kind: "snapshot", elements: elements.map(({ op: _op, ...e }) => e), relationships: [], notes: [] });

const none: CallPathFinder = async (pairs) => pairs.map(() => null);
const everyLine: SymbolLinesFinder = async (files) => new Map(files.map((f) => [f, ["save", "write", "other", "Store", ...STEPS].map((name) => ({ qualifiedName: name, name, start: 1, end: 2 }))]));

async function read(titles: string[], options: { target?: PlannedElementChange; find?: CallPathFinder; lines?: SymbolLinesFinder } = {}) {
  const target = options.target ?? SAVE;
  const elements = [...titles.map(sketch), target];
  const plan: Plan = { label: "plan", elements, relationships: titles.map((t) => ({ source: sketch(t).id, predicate: "tests", target: target.id, op: "add" })), notes: [] };
  const built = builtOf(elements);
  const report = verifyChangeset(plan, built);
  await applyLinkEvidence(report, plan, built, await project(), { callPaths: options.find, symbolLines: options.lines });
  return report;
}
const links = (report: VerifyReport) => report.relationships.testsToCheck!;

describe("a planned tests link", () => {
  it("says the case refers to what it tests, itself or through a helper kept with the tests, with the way there", async () => {
    const [itself, helped] = links(await read(["store > saves", "store > saves through a helper"]));
    expect(itself).toMatchObject({ reading: "refers", reason: expect.stringContaining("The test case refers to save (tests/store.test.ts:7)") });
    expect(itself.path).toBeUndefined();
    expect(helped).toMatchObject({
      reading: "path",
      path: [`${TEST}#store > saves through a helper`, "tests/helpers/store.ts#saved", "tests/helpers/store.ts#inner", "src/store.ts#save"],
      reason: expect.stringContaining("refers to save through saved, inner (tests/helpers/store.ts:4)"),
    });
  });

  it("asks the code graph for a path from what the case calls", async () => {
    const asked: string[] = [];
    const [entry] = links(
      await read(["store > puts"], {
        find: async (pairs) =>
          pairs.map(({ from, to }) => {
            asked.push(`${from.symbol} ${to.symbol}`);
            return from.symbol === "put" ? ["src/store.ts#put", "src/store.ts#save"] : null;
          }),
      })
    );
    expect(asked).toContain("put save");
    expect(entry).toMatchObject({ reading: "path", path: [`${TEST}#store > puts`, "src/store.ts#put", "src/store.ts#save"] });
  });

  it("says no path only when the graph was asked and has the target", async () => {
    const title = ["store > tests something else"];
    expect(links(await read(title, { find: none, lines: everyLine }))[0]).toMatchObject({ reading: "no-path", reason: expect.stringContaining("shows no path of calls to it") });
    expect(links(await read(title))[0]).toMatchObject({ reading: "not-followed", reason: expect.stringContaining("the code graph was not asked") });
    const lacking: SymbolLinesFinder = async (files) => new Map([...(await everyLine(files))].map(([f, symbols]) => [f, symbols.filter((s) => s.name !== "other")]));
    expect(links(await read(title, { find: none, lines: lacking }))[0]).toMatchObject({ reading: "not-followed", reason: expect.stringContaining("The code graph has no src/other.ts#other, which the test case leads to") });
    expect(links(await read(title, { find: none }))[0]).toMatchObject({ reading: "not-followed", reason: expect.stringContaining("could not say whether it has the code as it is now") });
    expect(links(await read(title, { find: none, lines: async () => new Map() }))[0]).toMatchObject({ reading: "not-followed", reason: expect.stringContaining("The code graph has no save in src/store.ts") });
  });

  it("says a path can't be followed into another process, once for the cases that share the helper", async () => {
    const report = await read(["store > runs the program", "store > runs it again", "store > starts a process itself"], { find: none, lines: everyLine });
    expect(links(report).map((l) => l.reading)).toEqual(["not-followed", "not-followed", "not-followed"]);
    expect(links(report)[0].reason).toContain("starts another process (spawnSync in tests/helpers/cli.ts), and calls are not followed into one");
    expect(links(report)[2].reason).toContain("(Bun.spawnSync in tests/store.test.ts)");
    const lines = (compactVerifyReport(report) as { testsToCheck: string[] }).testsToCheck;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("(2 tests links: ");
  });

  it("asks about every function a case calls, and says so when they are too many to ask", async () => {
    const asked = new Set<string>();
    const last = (n: number): CallPathFinder => async (pairs) =>
      pairs.map(({ from }) => (asked.add(from.symbol), from.symbol === `step${n - 1}` ? [`src/steps.ts#step${n - 1}`, "src/store.ts#save"] : null));
    expect(links(await read(["steps > takes 14"], { find: last(14), lines: everyLine }))[0].reading).toBe("path");
    asked.clear();
    const [many] = links(await read(["steps > takes 60"], { find: last(60), lines: everyLine }));
    expect(many.reading).toBe("not-followed");
    expect(many.reason).toContain("leads to 60 of the project's functions");
    expect(many.reason).toContain(`from the first ${asked.size} (`);
    const lacking: SymbolLinesFinder = async (files) => new Map([...(await everyLine(files))].map(([f, symbols]) => [f, symbols.filter((s) => s.name !== "step1")]));
    const [some] = links(await read(["steps > takes 60"], { find: none, lines: lacking }));
    expect(some.reason).toContain(`from the rest; ${60 - asked.size} more were not asked`);
  });

  it("does not take a regular expression's exec for a process", async () => {
    expect(links(await read(["store > matches a pattern"], { find: none, lines: everyLine }))[0].reading).toBe("no-path");
  });

  it("reads the hooks around the case, and says so", async () => {
    const [around] = links(await read(["set up > is written before"], { target: WRITE }));
    expect(around).toMatchObject({ reading: "path", path: [`${TEST}#set up > is written before`, `${TEST}#beforeEach`, "src/store.ts#write"] });
    expect(links(await read(["store > tests something else"], { target: WRITE, find: none, lines: everyLine }))[0].reading).toBe("no-path");
  });

  it("says when the file has no such case, and when the target names no code", async () => {
    expect(links(await read(["store > gone"]))[0]).toMatchObject({ reading: "not-followed", reason: expect.stringContaining('no test case titled "store > gone"') });
    const { sourceReference: _reference, ...bare } = SAVE;
    expect(links(await read(["store > saves"], { target: bare }))[0]).toMatchObject({ reading: "not-followed", reason: expect.stringContaining("names no symbol in the code") });
  });
});

describe("a planned composes link to a test case sketch", () => {
  it("is checked by the file and title, and says what can't be checked once", async () => {
    const root = await project();
    const target: PlannedElementChange = { id: "testing.testcoveragetarget.store", layer: "testing", type: "testcoveragetarget", name: "Store", attributes: {}, op: "add" };
    const titles = ["store > saves", "store > puts", "store > gone"];
    const elements = [target, ...titles.map(sketch)];
    const plan: Plan = { label: "plan", elements, relationships: titles.map((t) => ({ source: target.id, predicate: "composes", target: sketch(t).id, op: "add" })), notes: [] };
    const built = builtOf(elements.slice(1));
    const report = verifyChangeset(plan, built, {
      observability: { element: (e) => (e.type === "testcoveragetarget" ? { observable: false, reason: "no rule produces it" } : { observable: true }), relationship: () => ({ observable: true }) } as never,
    });
    readComposedSketches(report, plan, built, (file, symbol) => holdsTestCase(root, file, symbol));
    const [saves, puts, gone] = report.relationships.unverifiable;
    expect(puts.reason).toBe(saves.reason);
    expect(saves.reason).toContain("the sketch's test case is in the file it names");
    expect(saves.files).toEqual([TEST]);
    // A title the file holds only as a part of another is not one of its cases.
    expect(holdsTestCase(root, TEST, "runs the")).toBe(false);
    expect(gone.reason).toContain(`${TEST} has no test case of the title`);
    expect((compactVerifyReport(report) as { unverifiable: string[] }).unverifiable.filter((l) => l.includes("is in the file it names"))).toHaveLength(1);
  });
});
