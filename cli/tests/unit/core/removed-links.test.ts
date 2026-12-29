/**
 * A planned link delete whose call the range removed reads as built (#2742): the as-built record stages no
 * relationship deletes, so the code answers. One the code can't settle stays to check, with what was seen.
 */

import { describe, expect, it } from "bun:test";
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
const BASE: Record<string, string> = {
  "src/land.ts": 'import { lock } from "./lock.js";\nimport { check } from "./check.js";\nexport function land() {\n  lock();\n  check();\n}\n',
};
const NOW: Record<string, string> = {
  "src/land.ts": 'import { check } from "./check.js";\nexport function land() {\n  check();\n}\n',
  "src/lock.ts": "export function lock() {}\n",
  "src/check.ts": "export function check() {}\n",
};
const none: CallPathFinder = async (pairs) => pairs.map(() => null);

async function settle(link: [string, string, string], options: { callPaths?: CallPathFinder; suggested?: boolean } = { callPaths: none }) {
  const planned = { source: FN + link[0], predicate: link[1], target: FN + link[2] };
  const plan: Plan = { label: "plan", elements: [], relationships: [{ ...planned, op: "delete" }], notes: [] };
  const built: BuiltSide = { label: "as-built", kind: "changeset", elements: ELEMENTS, relationships: [planned], changedElements: [], changedRelationships: [], notes: [] };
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
    expect(matched[0].reason).toContain("src/land.ts#land called lock at the start of the range and names nothing of it now");
  });

  it("stays to check, as it was, when the code still has the call", async () => {
    const { moved, matched, toCheck } = await settle(["land", "depends-on", "check"]);
    expect({ moved, matched }).toEqual({ moved: false, matched: [] });
    expect(toCheck[0].reason).not.toContain("at the start of the range");
  });

  const left: Array<[string, Parameters<typeof settle>, string]> = [
    ["the code graph was not asked", [["land", "depends-on", "lock"], {}], "the code graph was not asked"],
    ["calls join the ends another way", [["land", "depends-on", "lock"], { callPaths: async () => [["src/land.ts#land", "src/check.ts#check", "src/lock.ts#lock"]] }], "calls still join the ends another way"],
    ["extraction suggests the link", [["land", "depends-on", "lock"], { callPaths: none, suggested: true }], "extraction suggests the link"],
    ["a call does not show the predicate gone", [["land", "references", "lock"], { callPaths: none }], "a call alone does not show"],
    ["the call ran the other way", [["lock", "depends-on", "land"], { callPaths: none }], "a call alone does not show"],
  ];
  for (const [why, args, says] of left) {
    it(`stays to check, with what was seen, when ${why}`, async () => {
      const { moved, matched, toCheck } = await settle(...args);
      expect({ moved, matched }).toEqual({ moved: false, matched: [] });
      expect(toCheck[0].reason).toContain("names nothing of it now, but ");
      expect(toCheck[0].reason).toContain(says);
    });
  }
});
