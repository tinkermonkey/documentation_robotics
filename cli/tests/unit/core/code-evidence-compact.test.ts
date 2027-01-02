/**
 * changeset_verify against the code stays within its size budget when most elements can't be checked
 * (#2458): the not-checked are counted and grouped by why, with the files to read once per group and
 * the call that lists them; `sections`, `limit`, `ids` and `layers` apply (#2163).
 */

import { describe, expect, it } from "bun:test";
import { verifyAgainstCode, type CodeProbe } from "../../../src/core/code-evidence.js";
import { CODE_EVIDENCE_SECTIONS, compactCodeEvidence, type CodeEvidenceSectionsReport, type CompactCodeEvidence } from "../../../src/core/code-evidence-compact.js";
import type { Plan, PlannedElementChange } from "../../../src/core/changeset-verify.js";
import { compactJson } from "../../../src/mcp/tools/shared.js";
import { DEFAULT_ANSWER_BYTES } from "../../../src/core/paging.js";
import { fitCodeEvidence, VERIFY_RESULT_TARGET } from "../../../src/mcp/tools/changeset-verify.js";

/** A fake graph's files say nothing of a symbol it lacks. */
const lacks = () => ({ state: "lacks" as const });

function planned(id: string, locations: Array<{ file: string; symbol?: string }> = []): PlannedElementChange {
  const [layer, type, ...rest] = id.split(".");
  return {
    id,
    layer,
    type,
    name: rest.join("."),
    description: "planned",
    attributes: {},
    op: "add",
    ...(locations.length ? { sourceReference: { provenance: "manual", locations } } : {}),
  } as PlannedElementChange;
}

const probe = (found: string[] = []): CodeProbe => ({
  inFile: lacks,
  symbols: async (sites) =>
    sites.map((s) => (found.includes(`${s.file}#${s.symbol}`) ? { exact: { file: s.file, symbol: s.symbol, line: 3 }, elsewhere: [] } : { exact: null, elsewhere: [] })),
  paths: async (pairs) => pairs.map(() => null),
});

/**
 * The shape of #2458: a bootstrap plan of Markdown, KiCad and workflow files. 120 elements name a
 * file and no symbol, 40 a workflow file the graph holds no symbols for (a probe that says so), 3 are
 * code the graph finds; links among them can't be looked up either.
 */
async function bootstrap() {
  const elements = [
    ...Array.from({ length: 120 }, (_, i) => planned(`technology.node.doc-${i}`, [{ file: `docs/part-${i % 30}.md` }])),
    ...Array.from({ length: 40 }, (_, i) => planned(`technology.node.job-${i}`, [{ file: `.github/workflows/w${i % 4}.yml`, symbol: `job-${i}` }])),
    ...Array.from({ length: 3 }, (_, i) => planned(`application.applicationfunction.code-${i}`, [{ file: "src/code.ts", symbol: `code${i}` }])),
    planned("motivation.goal.intent"),
  ];
  const plan: Plan = {
    label: "bootstrap",
    elements,
    relationships: [
      ...Array.from({ length: 150 }, (_, i) => ({ source: `technology.node.doc-${i % 120}`, predicate: "composes", target: `technology.node.job-${i % 40}`, op: "add" as const })),
      { source: "application.applicationfunction.code-0", predicate: "depends-on", target: "application.applicationfunction.code-1", op: "add" as const },
    ],
    notes: [],
  };
  const symbols: CodeProbe["symbols"] = async (sites) =>
    sites.map((s) =>
      s.file === "src/code.ts"
        ? { exact: { file: s.file, symbol: s.symbol, line: 3 }, elsewhere: [] }
        : { exact: null, elsewhere: [], fileHoldsNoCode: true }
    );
  return verifyAgainstCode(plan, { ...probe(), symbols });
}

describe("changeset_verify against the code, when most elements can't be checked (#2458)", () => {
  it("is far past the budget as the whole report, and inside it by default", async () => {
    const report = await bootstrap();
    expect(report.summary.elements.notChecked).toBe(161);
    expect(compactJson(report).length).toBeGreaterThan(VERIFY_RESULT_TARGET);
    const compact = fitCodeEvidence(report, {}) as CompactCodeEvidence;
    expect(Buffer.byteLength(compactJson(compact), "utf-8")).toBeLessThan(VERIFY_RESULT_TARGET / 2);
    expect(compact.detail).toBe("compact");
    expect(compact.summary).toEqual(report.summary);
  });

  it("counts and groups what couldn't be checked by reason, files once per group, and names the call that lists them", async () => {
    const compact = compactCodeEvidence(await bootstrap()) as CompactCodeEvidence;
    const groups = compact.notChecked.elements;
    expect(groups.map((g) => g.count)).toEqual([120, 40, 1]);
    expect(groups[0].reason).toContain("names a file but no symbol");
    expect(groups[0].files).toHaveLength(8);
    expect(groups[0].filesTotal).toBe(30);
    expect(groups[0].first).toHaveLength(5);
    expect(groups[1].reason).toContain("configuration file");
    expect(groups[1].filesTotal).toBe(4);
    expect(groups[2].reason).toContain("no source file");
    expect(compact.notChecked.noSourceFile).toEqual({ total: 1, first: ["motivation.goal.intent"] });
    expect(compact.notChecked.toRead).toEqual({ files: 34 });
    expect(compact.more).toContain('sections ["elementsNotChecked"]');
    expect(compact.more).toContain("never as missing");
    // The elements the graph looked up are listed as lines: what was found is on the page, the unchecked are not.
    expect(compact.elements).toHaveLength(3);
    expect(compact.elements[0]).toContain("found at src/code.ts#code0:3");
    expect(compact.elements.join(" ")).not.toContain("technology.node");
  });

  it("groups the links it couldn't look up by reason, not one by one", async () => {
    const compact = compactCodeEvidence(await bootstrap()) as CompactCodeEvidence;
    const groups = compact.notChecked.relationships;
    expect(groups).toHaveLength(1);
    expect(groups[0].count).toBe(150);
    expect(groups[0].reason).toContain("no symbol the code graph can look up");
    expect(groups[0].first).toHaveLength(5);
    expect(groups[0].first[0]).toBe("technology.node.doc-0 --composes--> technology.node.job-0");
    // The one link the graph could ask about is a line of its own.
    expect(compact.relationships).toEqual(["application.applicationfunction.code-0 --depends-on--> application.applicationfunction.code-1: none"]);
  });

  it("lists the not-checked in full behind sections, a page each, and whole with detail: full", async () => {
    const report = await bootstrap();
    const page = compactCodeEvidence(report, { sections: ["elementsNotChecked"], limit: 10 }) as CodeEvidenceSectionsReport;
    expect(page.sections).toEqual(["elementsNotChecked"]);
    expect(page.elementsNotChecked).toHaveLength(10);
    expect(page.elementsNotChecked![0]).toMatchObject({ planned: "technology.node.doc-0", kind: "noSymbol", files: ["docs/part-0.md"] });
    expect(page.page.totals.elementsNotChecked).toBe(161);
    expect(page.page.nextOffset).toBe(10);
    expect(page.more).toContain("offset: 10");
    expect(page).not.toHaveProperty("elements");

    const whole = compactCodeEvidence(report, { sections: ["elementsNotChecked", "toRead"], detail: "full", limit: 10 }) as CodeEvidenceSectionsReport;
    expect(whole.elementsNotChecked).toHaveLength(161);
    expect(whole.toRead).toHaveLength(34);
    expect(whole.noSourceFile).toEqual(["motivation.goal.intent"]);
    expect(whole.page.nextOffset).toBeUndefined();
  });

  it("gives the whole report with detail: full alone", async () => {
    const report = await bootstrap();
    expect(compactCodeEvidence(report, { detail: "full" })).toEqual(report);
  });

  it("pages detail: full alone past one tool result, every entry reached, and takes a limit as given (#2885)", async () => {
    const report = await bootstrap();
    const big = { ...report, elements: Array.from({ length: 5 }, () => report.elements).flat() };
    const bytes = (r: unknown) => Buffer.byteLength(compactJson(r), "utf-8");
    expect(bytes(big)).toBeGreaterThan(DEFAULT_ANSWER_BYTES);

    const seen: unknown[] = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const page = fitCodeEvidence(big, { detail: "full", offset }) as any;
      expect(bytes(page)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
      expect(page.page.totals.elements).toBe(big.elements.length);
      expect(page.summary).toEqual(report.summary);
      expect(page.interpret).toEqual(report.interpret);
      seen.push(...page.elements);
      offset = page.page.nextOffset;
    }
    expect(seen).toEqual(big.elements);
    expect((fitCodeEvidence(big, { detail: "full" }) as any).more).toStartWith("Not the whole report");
    expect((fitCodeEvidence(big, { detail: "full", limit: 100_000 }) as any).elements).toHaveLength(big.elements.length);
  });

  it("narrows by ids and layers, the counts too, with the whole plan's beside them", async () => {
    const report = await bootstrap();
    const byIds = compactCodeEvidence(report, { ids: ["technology.node.doc-3", "application.applicationfunction.code-0"] }) as CompactCodeEvidence;
    expect(byIds.summary.elements).toEqual({ found: 1, elsewhere: 0, absent: 0, notChecked: 1 });
    // doc-3 is an end of two links (i = 3 and 123); code-0's own link was looked up.
    expect(byIds.summary.relationships).toMatchObject({ none: 1, notChecked: 2 });
    expect(byIds.wholePlan?.summary).toEqual(report.summary);
    expect(byIds.subset?.planned.elements).toBe(2);
    expect(byIds.notChecked.elements.map((g) => g.count)).toEqual([1]);

    // The interpret block counts what the answer holds, not the whole plan: one file to read, not 34.
    const startText = byIds.interpret.start.join("\n");
    expect(startText).toContain("Read each file in toRead (1");
    expect(startText).toContain("sections: [\"toRead\"]");
    expect(report.interpret.start.join("\n")).toContain("Read each file in toRead (34");

    const app = compactCodeEvidence(report, { layers: ["application"], sections: ["elements"] }) as CodeEvidenceSectionsReport;
    expect(app.elements).toHaveLength(3);
    expect(app.summary.elements.notChecked).toBe(0);
  });

  it("keeps a test sketch's rename candidates, and its links, in their own groups", async () => {
    const plan: Plan = {
      label: "p",
      elements: [planned("testing.testcasesketch.a", [{ file: "tests/a.test.ts", symbol: "suite > old title" }]), planned("application.applicationfunction.f", [{ file: "src/f.ts", symbol: "f" }])],
      relationships: [{ source: "testing.testcasesketch.a", predicate: "tests", target: "application.applicationfunction.f", op: "add" }],
      notes: [],
    };
    const report = await verifyAgainstCode(plan, { ...probe(["src/f.ts#f"]), testTitles: async () => ({ "tests/a.test.ts": { cases: ["suite > new title"], suites: ["suite"] } }), testCalls: async () => [] });
    const compact = compactCodeEvidence(report) as CompactCodeEvidence;
    expect(compact.notChecked.elements).toMatchObject([{ count: 1, first: ["testing.testcasesketch.a"] }]);
    expect(compact.notChecked.elements[0].reason).toContain("renamedTo");
    expect(compact.notChecked.relationships).toMatchObject([{ count: 1 }]);
    expect(compact.notChecked.relationships[0].reason).toContain("test case");
  });

  it("takes every section it lists", () => {
    expect([...CODE_EVIDENCE_SECTIONS]).toEqual(["elements", "elementsNotChecked", "relationships", "relationshipsNotChecked", "toRead", "sourceReferences"]);
  });
});
