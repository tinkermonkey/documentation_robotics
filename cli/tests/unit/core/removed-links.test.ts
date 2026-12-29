/**
 * A planned link delete whose call the range removed reads as built (#2742): the as-built record stages no
 * relationship deletes, so the code answers. One the code can't settle stays to check, with what was seen.
 */

import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verifyChangeset, type BuiltSide, type CallPathFinder, type Plan, type VerifyElement } from "../../../src/core/changeset-verify.js";
import { settleRemovedLinks } from "../../../src/core/removed-links.js";

const FN = "application.applicationfunction.";
const element = (name: string, file: string, symbol: string): VerifyElement => ({
  id: FN + name,
  layer: "application",
  type: "applicationfunction",
  name,
  attributes: {},
  sourceReference: { provenance: "extracted", locations: [{ file, symbol }] } as never,
});
const ELEMENTS = [element("land", "src/land.ts", "land"), element("lock", "src/lock.ts", "lock"), element("check", "src/check.ts", "check")];
const TWO_PLACES = ELEMENTS.map((e) => (e.name === "land" ? { ...e, sourceReference: { provenance: "extracted", locations: [{ file: "src/land.ts", symbol: "land" }, { file: "src/check.ts", symbol: "check" }] } as never } : e));
const BASE: Record<string, string> = {
  "src/land.ts": 'import { lock } from "./lock.js";\nimport { check } from "./check.js";\nexport function land() {\n  lock();\n  check();\n}\n',
};
const NOW: Record<string, string> = {
  "src/land.ts": 'import { check } from "./check.js";\nexport function land() {\n  check();\n}\n',
  "src/lock.ts": "export function lock() {}\n",
  "src/check.ts": "export function check() {}\n",
};
const none: CallPathFinder = async (pairs) => pairs.map(() => null);
type Placed = NonNullable<Parameters<typeof settleRemovedLinks>[0]["placed"]>;
const all: Placed = async (symbols) => new Set(symbols.map((s) => `${s.file}#${s.symbol}`));

async function settle(link: [string, string, string], options: { callPaths?: CallPathFinder; placed?: Placed; suggested?: boolean; elements?: VerifyElement[] } = { callPaths: none }) {
  const planned = { source: FN + link[0], predicate: link[1], target: FN + link[2] };
  const plan: Plan = { label: "plan", elements: [], relationships: [{ ...planned, op: "delete" }], notes: [] };
  const built: BuiltSide = { label: "as-built", kind: "changeset", elements: options.elements ?? ELEMENTS, relationships: [planned], changedElements: [], changedRelationships: [], notes: [] };
  const report = verifyChangeset(plan, built);
  expect(report.relationships.deletionsToCheck).toHaveLength(1);
  const moved = await settleRemovedLinks({
    report,
    plan,
    built,
    changes: { changed: new Set(["src/land.ts"]), deleted: new Map(), fileAtBase: (file) => BASE[file] ?? NOW[file] ?? null },
    fileText: (file) => NOW[file] ?? null,
    root: "/nowhere",
    callPaths: options.callPaths,
    placed: options.placed ?? all,
    ...(options.suggested ? { suggested: new Set([`${planned.source}::${planned.predicate}::${planned.target}`]) } : {}),
  });
  return { moved, matched: report.relationships.matched, toCheck: report.relationships.deletionsToCheck ?? [] };
}

describe("a planned link delete", () => {
  it("is a probable match when the range removed the call and no path is left", async () => {
    const { moved, matched, toCheck } = await settle(["land", "depends-on", "lock"]);
    expect(moved).toBe(true);
    expect(toCheck).toEqual([]);
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({ op: "delete", match: "probable" });
    expect(matched[0].reason).toContain("src/land.ts#land called lock at the start of the range and makes no such call now");
  });

  it("stays to check, as it was, when the code still has the call", async () => {
    const { moved, matched, toCheck } = await settle(["land", "depends-on", "check"]);
    expect({ moved, matched }).toEqual({ moved: false, matched: [] });
    expect(toCheck[0].reason).not.toContain("at the start of the range");
  });

  const left: Array<[string, Parameters<typeof settle>, string]> = [
    ["the code graph was not asked", [["land", "depends-on", "lock"], {}], "the code graph was not asked"],
    ["calls join the ends another way", [["land", "depends-on", "lock"], { callPaths: async () => [["src/land.ts#land", "src/check.ts#check", "src/lock.ts#lock"]] }], "calls still join the ends another way"],
    ["the code graph lacks an end", [["land", "depends-on", "lock"], { callPaths: none, placed: async () => new Set(["src/lock.ts#lock"]) }], "could not be shown to have src/land.ts#land"],
    ["the code graph can't say what it has", [["land", "depends-on", "lock"], { callPaths: none, placed: async () => null }], "could not be shown to have src/land.ts#land"],
    ["another place the source names still leads there", [["land", "depends-on", "lock"], { elements: TWO_PLACES, callPaths: async (pairs) => pairs.map((p) => (p.from.symbol === "check" ? ["src/check.ts#check", "src/lock.ts#lock"] : null)) }], "calls still join the ends another way"],
    ["the source also names a whole file", [["land", "depends-on", "lock"], { elements: ELEMENTS.map((e) => (e.name === "land" ? { ...e, sourceReference: { provenance: "extracted", locations: [{ file: "src/land.ts", symbol: "land" }, { file: "src/check.ts" }] } as never } : e)), callPaths: none }], "names the whole of src/check.ts"],
    ["the source names its own file whole too", [["land", "depends-on", "lock"], { elements: ELEMENTS.map((e) => (e.name === "land" ? { ...e, sourceReference: { provenance: "extracted", locations: [{ file: "src/land.ts", symbol: "land" }, { file: "src/land.ts" }] } as never } : e)), callPaths: none }], "names the whole of src/land.ts"],
    ["extraction suggests the link", [["land", "depends-on", "lock"], { callPaths: none, suggested: true }], "extraction suggests the link"],
    ["a call does not show the predicate gone", [["land", "references", "lock"], { callPaths: none }], "a call alone does not show"],
    ["the call ran the other way", [["lock", "depends-on", "land"], { callPaths: none }], "a call alone does not show"],
  ];
  for (const [why, args, says] of left) {
    it(`stays to check, with what was seen, when ${why}`, async () => {
      const { moved, matched, toCheck } = await settle(...args);
      expect({ moved, matched }).toEqual({ moved: false, matched: [] });
      expect(toCheck[0].reason).toContain("makes no such call now, but ");
      expect(toCheck[0].reason).toContain(says);
    });
  }

  it("asks the code graph once for all the deletes", async () => {
    let asked = 0;
    const { moved } = await settle(["land", "depends-on", "lock"], { elements: TWO_PLACES, callPaths: async (pairs) => (asked++, pairs.map(() => null)) });
    expect({ moved, asked }).toEqual({ moved: true, asked: 1 });
  });
});

describe("a planned delete of a tests link", () => {
  const TEST = "tests/land.test.ts";
  const CASE: VerifyElement = { ...element("lands", TEST, "lands"), id: "testing.testcasesketch.lands", layer: "testing", type: "testcasesketch" };
  const planned = { source: CASE.id, predicate: "tests", target: `${FN}lock` };
  const CONFIG = JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" } });
  const before = 'import { it } from "bun:test";\nimport { lock } from "../src/lock.js";\nit("lands", () => {\n  lock();\n});\n';

  async function settleTest(now: string) {
    const files: Record<string, string> = {
      "tsconfig.json": CONFIG,
      "src/lock.ts": NOW["src/lock.ts"],
      "tests/helpers/run.ts": 'import { lock } from "../../src/lock.js";\nexport function run() {\n  return lock();\n}\n',
      [TEST]: now,
    };
    const root = await mkdtemp(join(tmpdir(), "removed-links-"));
    try {
      for (const [file, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }
      const plan: Plan = { label: "plan", elements: [], relationships: [{ ...planned, op: "delete" }], notes: [] };
      const built: BuiltSide = { label: "as-built", kind: "changeset", elements: [CASE, ELEMENTS[1]], relationships: [planned], changedElements: [], changedRelationships: [], notes: [] };
      const report = verifyChangeset(plan, built);
      const changes = { changed: new Set([TEST]), deleted: new Map(), fileAtBase: (file: string) => (file === TEST ? before : (files[file] ?? null)) };
      const moved = await settleRemovedLinks({ report, plan, built, changes, fileText: (file) => files[file] ?? null, root, callPaths: none, placed: all });
      return { moved, reason: report.relationships.deletionsToCheck?.[0]?.reason };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("stays to check when the case reaches the target through a helper now", async () => {
    const { moved, reason } = await settleTest('import { it } from "bun:test";\nimport { run } from "./helpers/run.js";\nit("lands", () => {\n  run();\n});\n');
    expect(moved).toBe(false);
    expect(reason).toContain("tests/helpers/run.ts");
  });

  it("stays to check when nothing seen leads there, since a case can get there unseen", async () => {
    const { moved, reason } = await settleTest('import { it } from "bun:test";\nit("lands", async () => {\n  await fetch("http://localhost/lock");\n});\n');
    expect(moved).toBe(false);
    expect(reason).toContain("makes no such call now, but the test case names none of the project's code outside its tests");
  });
});
