/**
 * A layer's status says how much it checked (#2633): a layer with anything left uncompared is never
 * in step.
 */
import { describe, expect, it } from "bun:test";
import { layerStatus, type LayerFindings } from "../../../src/analyzers/verify-status.js";
import { formatVerifyReport } from "../../../src/export/verify-formatters.js";
import type { VerifyReport } from "../../../src/analyzers/types.js";

const NOUNS = { model: "technology elements", code: "infrastructure entries", reads: "compose files" };
const NONE: LayerFindings = { matched: 0, inCodeOnly: 0, inModelOnly: 0, notIndexed: 0, notChecked: 0 };
const status = (findings: Partial<LayerFindings>) => layerStatus({ ...NONE, ...findings }, NOUNS);

describe("a partly checked layer (#2633)", () => {
  it("is partial, not in step, when 1 of 144 elements was compared and nothing differs", () => {
    const s = status({ matched: 1, notChecked: 143 });
    expect(s.status).toBe("partial");
    expect(s.status_text).toStartWith("Checked 1 of the model's 144 technology elements: partial, no differences in what was compared.");
    expect(s.status_text).toContain("143 of the model's 144 technology elements could not be checked");
    expect(s.status_text).not.toContain("in step");
    expect(s.coverage).toMatchObject({ model_elements: 144, checked: 1, not_checked: 143 });
  });

  it("is partial on one unchecked element, with no threshold, a parse gap included", () => {
    expect(status({ matched: 143, notChecked: 1 }).status).toBe("partial");
    expect(status({ matched: 143, notIndexed: 1 }).status).toBe("partial");
  });

  it("is partial when code entries were held out of the comparison, though every element was compared", () => {
    expect(status({ matched: 2, heldCodeEntries: 1 }).status).toBe("partial");
  });

  it("stays partial, saying what an ignore rule covers", () => {
    const some = status({ matched: 1, ignoredInModel: 2, notChecked: 1 });
    expect(some.status).toBe("partial");
    expect(some.status_text).toContain("no differences in what was compared, apart from 2 in the model only that an ignore rule covers.");
    const none = status({ ignoredInModel: 2, notChecked: 1 });
    expect(none.status).toBe("partial");
    expect(none.status_text).toContain("none matched the code; all 2 are in the model only and covered by an ignore rule");
  });

  it("is in step only when every element was compared, and leaves drifted and not_checked as they were", () => {
    expect(status({ matched: 3 }).status).toBe("in_step");
    expect(status({ matched: 1, inCodeOnly: 1, notChecked: 5 }).status).toBe("drifted");
    expect(status({ notChecked: 5 }).status).toBe("not_checked");
    expect(status({ heldCodeEntries: 1 }).status).toBe("not_checked");
    // Symbols and links listed for the agent to check are not model elements left unchecked.
    expect(status({ matched: 1, suggestedToCheck: 9, testsToCheck: 9, inferredToCheck: 9 }).status).toBe("in_step");
  });

  it("prints as Partial in the text and markdown reports", () => {
    const layer = { layer: "technology", ...status({ matched: 1, notChecked: 143 }), buckets: { matched: [], in_graph_only: [], in_model_only: [], not_indexed: [] }, summary: {}, checks: "" };
    const report = {
      generated_at: "2026-12-28T00:00:00.000Z",
      project_root: "/p",
      analyzer: "cbm",
      analyzer_indexed_at: "2026-12-28T00:00:00.000Z",
      changeset_context: { active_changeset: null, verified_against: "base_model" },
      layers_verified: ["technology"],
      buckets: { matched: [], in_graph_only: [], in_model_only: [], ignored: [] },
      summary: { matched_count: 0, gap_count: 0, drift_count: 0, ignored_count: 0, total_graph_entries: 0, total_model_entries: 0, elements_without_source_ref: 0 },
      layers: [layer],
    } as unknown as VerifyReport;
    expect(formatVerifyReport(report, { format: "markdown" })).toContain("**Partial:** Checked 1 of");
    expect(formatVerifyReport(report, { format: "text" })).toMatch(/Partial.*: Checked 1 of/);
  });
});
