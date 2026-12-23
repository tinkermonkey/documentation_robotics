/**
 * codebase_verify's lists are pages, never cut-offs: each list that is not whole gives its true
 * total and next offset, the pages together are the whole list, and a layer's status, coverage and
 * summary are over everything whatever the page.
 */
import { describe, expect, it } from "bun:test";
import { modelDeleteCallFor, pageLayerReport, summaryOf, VERIFY_PAGE_SIZE } from "../../../src/mcp/tools/codebase-verify.js";
import type { LayerVerifyEntry, LayerVerifyReport } from "../../../src/analyzers/types.js";

const entry = (i: number): LayerVerifyEntry => ({ id: `testing.testcasesketch.case-${i}`, type: "testing.testcasesketch", name: `case ${i}`, files: ["tests/a.test.ts"] });

function layer(inCode: number, notChecked: number, relationships: number): LayerVerifyReport {
  return {
    layer: "testing",
    status: "drifted",
    status_text: `Checked 3 of the model's ${3 + notChecked} test case sketches: drifted, ${inCode} test cases in the code only.`,
    coverage: { model_elements: 3 + notChecked, checked: 3, not_checked: notChecked, code_entries: inCode + 3 },
    not_checked: [{ reason: "no source reference", count: notChecked, ids: Array.from({ length: notChecked }, (_, i) => `testing.testcasesketch.unsourced-${i}`) }],
    checks: "test cases against test case sketches",
    buckets: { matched: [entry(-1), entry(-2), entry(-3)], in_graph_only: Array.from({ length: inCode }, (_, i) => entry(i)), in_model_only: [], not_indexed: [] },
    relationships: {
      matched: [],
      in_graph_only: Array.from({ length: relationships }, (_, i) => ({ source: `testing.testcasesketch.case-${i}`, predicate: "tests", target: "application.applicationfunction.f" })),
      tests_to_check: [],
    },
    summary: {
      matched_count: 3,
      gap_count: inCode,
      drift_count: 0,
      not_indexed_count: 0,
      elements_without_source_ref: notChecked,
      elements_not_checked: 0,
      relationships: { matched_count: 0, gap_count: relationships, drift_count: 0 },
    },
  };
}

describe("pageLayerReport", () => {
  const whole = layer(130, 75, 60);

  it("returns the first page of each list, with the true total and the next offset of the ones that are not whole", () => {
    const { layer: paged, pager } = pageLayerReport(whole, {});
    expect(paged.buckets.in_graph_only).toHaveLength(VERIFY_PAGE_SIZE);
    expect(paged.not_checked![0].ids).toHaveLength(VERIFY_PAGE_SIZE);
    expect(paged.relationships!.in_graph_only).toHaveLength(VERIFY_PAGE_SIZE);
    // One offset pages every list; totals holds each list's true length, whole or not.
    expect(paged.page).toEqual({
      limit: VERIFY_PAGE_SIZE,
      offset: 0,
      totals: {
        matched: 3,
        in_graph_only: 130,
        in_model_only: 0,
        not_indexed: 0,
        "not_checked[0].ids": 75,
        "relationships.matched": 0,
        "relationships.in_graph_only": 60,
        "relationships.tests_to_check": 0,
        // Rows of the test-file table: the tests' file, and the sketches with no file (the relationships' sources here).
        test_files: 2,
      },
      nextOffset: VERIFY_PAGE_SIZE,
    });
    expect(paged.buckets.matched).toHaveLength(3);
    expect(pager.nextOffset).toBe(VERIFY_PAGE_SIZE);
    // What the layer says about itself is over everything, not the page.
    expect(paged.status).toBe("drifted");
    expect(paged.coverage).toEqual(whole.coverage);
    expect(paged.summary).toEqual(whole.summary);
    expect(paged.not_checked![0].count).toBe(75);
  });

  it("pages to the end: the pages together are each whole list, and the last page has no next offset", () => {
    const inCode: LayerVerifyEntry[] = [];
    const ids: string[] = [];
    const rels: unknown[] = [];
    let offset: number | undefined = 0;
    let calls = 0;
    while (offset !== undefined) {
      const { layer: paged, pager } = pageLayerReport(whole, { offset });
      inCode.push(...paged.buckets.in_graph_only);
      ids.push(...paged.not_checked![0].ids);
      rels.push(...paged.relationships!.in_graph_only);
      // Past the end of a shorter list the page of it is empty, and totals still says of how many.
      if (offset >= 100) {
        expect(paged.relationships!.in_graph_only).toEqual([]);
        expect(paged.page.totals["relationships.in_graph_only"]).toBe(60);
      }
      offset = pager.nextOffset;
      calls++;
    }
    expect(calls).toBe(3);
    expect(inCode).toEqual(whole.buckets.in_graph_only);
    expect(ids).toEqual(whole.not_checked![0].ids);
    expect(rels).toEqual(whole.relationships!.in_graph_only);
  });

  it("returns everything with a limit that covers it, with no next offset", () => {
    const { layer: paged, pager } = pageLayerReport(whole, { limit: 1000 });
    expect(paged.buckets.in_graph_only).toHaveLength(130);
    expect(paged.not_checked![0].ids).toHaveLength(75);
    expect(paged.page.nextOffset).toBeUndefined();
    expect(paged.page.totals.in_graph_only).toBe(130);
    expect(pager.nextOffset).toBeUndefined();
  });
});

describe("summaryOf (#1895)", () => {
  it("keeps statuses, coverage, summaries and every list's true length, and leaves out the entries", () => {
    const { layer: paged } = pageLayerReport(layer(130, 75, 60), {});
    const result = {
      status: [{ layer: "testing", status: "drifted" }],
      page: { limit: 50, offset: 0, totals: { "testing.in_graph_only": 130 }, nextOffset: 50 },
      more: "next page",
      buckets: { matched: [entry(1)], in_graph_only: [entry(2)] },
      layers: [{ ...paged }],
      interpret: { what: "x" },
      scope: "s",
    };
    const summary: any = summaryOf(result);
    expect(summary.buckets).toBeUndefined();
    expect(summary.page).toEqual({ totals: { "testing.in_graph_only": 130 } });
    expect(summary.layers[0].status).toBe("drifted");
    expect(summary.layers[0].coverage).toEqual(paged.coverage);
    expect(summary.layers[0].summary).toEqual(paged.summary);
    expect(summary.layers[0].buckets).toBeUndefined();
    expect(summary.layers[0].not_checked).toBeUndefined();
    expect(summary.interpret).toEqual({ what: "x" });
    expect(summary.more).toContain("without summary");
  });
});

describe("in_model_only comes with a ready model_delete (#1979)", () => {
  const stale = (n: number) =>
    Array.from({ length: n }, (_, i): LayerVerifyEntry => ({
      id: `testing.testcasesketch.a-very-long-test-title-that-went-stale-after-the-file-was-renamed-and-keeps-going-on-${i}`,
      type: "testing.testcasesketch",
      name: `stale ${i}`,
      files: ["tests/old.test.ts"],
      reason: "the code has no symbol this element names",
    }));

  it("sends the full ids of the page's elements, never shortened, and deletes nothing itself", () => {
    const whole = { ...layer(0, 0, 0), buckets: { matched: [], in_graph_only: [], in_model_only: stale(31), not_indexed: [] } };
    const { layer: paged } = pageLayerReport(whole, { limit: 40 });
    expect(paged.model_delete!.tool).toBe("model_delete");
    const ids = (paged.model_delete!.arguments as { ids: string[] }).ids;
    expect(ids).toHaveLength(31);
    expect(ids[0]).toBe(whole.buckets.in_model_only[0].id);
    expect(ids[0].length).toBeGreaterThan(90);
    expect(paged.model_delete!.note).toContain("Nothing is deleted for you");
    expect(paged.model_delete!.note).toContain("read the code");
  });

  it("covers only the ids on the page, and is absent when the list is empty", () => {
    const whole = { ...layer(0, 0, 0), buckets: { matched: [], in_graph_only: [], in_model_only: stale(10), not_indexed: [] } };
    const { layer: paged } = pageLayerReport(whole, { limit: 4, offset: 4 });
    expect((paged.model_delete!.arguments as { ids: string[] }).ids).toEqual(whole.buckets.in_model_only.slice(4, 8).map((e) => e.id));
    expect(pageLayerReport(layer(3, 0, 0), {}).layer.model_delete).toBeUndefined();
    expect(modelDeleteCallFor([])).toBeUndefined();
  });

  it("uses an API entry's dotted path, not its internal id", () => {
    expect(modelDeleteCallFor([{ id: "2d1c0a0e-uuid", path: "api.operation.get-users" }])!.arguments).toEqual({ ids: ["api.operation.get-users"] });
  });

  it("is left out of the summary, which holds no entries", () => {
    const whole = { ...layer(0, 0, 0), buckets: { matched: [], in_graph_only: [], in_model_only: stale(3), not_indexed: [] } };
    const { layer: paged } = pageLayerReport(whole, {});
    const summary = summaryOf({ page: { totals: {} }, layers: [paged], buckets: {}, model_delete: paged.model_delete }) as { layers: Array<Record<string, unknown>> };
    expect(summary.layers[0]).not.toHaveProperty("model_delete");
    expect(summary).not.toHaveProperty("model_delete");
  });
});

describe("suggested_to_check grouping (#2403)", () => {
  it("groups suggestions by rule and kind, counted with a sample, instead of listing thousands", () => {
    const base = layer(0, 0, 2);
    const sug = (i: number, rule: string, as: string): LayerVerifyEntry => ({
      ...entry(i),
      id: `testing.x.s-${i}`,
      suggested_by: rule,
      suggestion: { as, rule, source: "tier0", confidence: "medium" },
    });
    const many = [
      ...Array.from({ length: 500 }, (_, i) => sug(i, "test-case-rule", "testing.testcasesketch")),
      ...Array.from({ length: 7 }, (_, i) => sug(1000 + i, "suite-rule", "testing.testsuite")),
    ];
    const { layer: paged } = pageLayerReport({ ...base, buckets: { ...base.buckets, suggested_to_check: many } }, {});
    const b = paged.buckets as Record<string, any>;
    expect(b.suggested_to_check).toBeUndefined();
    expect(b.suggested_to_check_total).toBe(507);
    expect(b.suggested_to_check_groups.map((g: any) => [g.suggested_by, g.as, g.count])).toEqual([
      ["test-case-rule", "testing.testcasesketch", 500],
      ["suite-rule", "testing.testsuite", 7],
    ]);
    expect(b.suggested_to_check_groups[0].sample).toHaveLength(3);
    // The relationship differences stay whole beside them.
    expect(paged.relationships!.in_graph_only).toHaveLength(2);
  });
});
