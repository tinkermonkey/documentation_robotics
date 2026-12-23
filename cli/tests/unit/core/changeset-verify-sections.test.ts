/**
 * changeset_verify's `sections` and `limit` against an as-built record (#2163): sections come before
 * `detail: "full"`, which gives those sections whole (as changeset_brief does), and every list in them
 * is a page.
 */

import { describe, expect, it } from "bun:test";
import {
  compactVerifyReport,
  verifyChangeset,
  VERIFY_SECTION_PAGE_SIZE,
  type BuiltSide,
  type Plan,
  type PlannedElementChange,
  type VerifySectionsReport,
} from "../../../src/core/changeset-verify.js";

function planned(id: string): PlannedElementChange {
  const [layer, type, ...rest] = id.split(".");
  return { id, layer, type, name: rest.join("."), description: "planned", attributes: {}, op: "add" };
}

const emptyBuild: BuiltSide = { label: "as-built", kind: "changeset", elements: [], relationships: [], changedElements: [], changedRelationships: [], notes: [] };

/** A plan whose elements the build lacks: `count` missing elements. */
function missingReport(count: number) {
  const plan: Plan = {
    label: "plan",
    elements: Array.from({ length: count }, (_, i) => planned(`application.applicationfunction.f-${i}`)),
    relationships: [],
    notes: [],
  };
  return verifyChangeset(plan, emptyBuild);
}

describe("changeset_verify sections with detail: full (#2163)", () => {
  const report = missingReport(7);

  it("gives the sections asked for and not the whole report, whatever detail says", () => {
    const full = compactVerifyReport(report, { sections: ["notes"], detail: "full" }) as VerifySectionsReport;
    expect(full.sections).toEqual(["notes"]);
    expect(full.notes).toBeDefined();
    // The whole report's lists are not there.
    expect(full).not.toHaveProperty("elements");
    expect(full).not.toHaveProperty("relationships");
    expect(full).not.toHaveProperty("missing");
  });

  it("gives those sections whole: limit and offset are not applied, and nothing is left for a next page", () => {
    const paged = compactVerifyReport(report, { sections: ["missing"], limit: 2 }) as VerifySectionsReport;
    expect(paged.missing?.elements).toHaveLength(2);
    expect(paged.page.nextOffset).toBe(2);

    const whole = compactVerifyReport(report, { sections: ["missing"], detail: "full", limit: 2, offset: 3 }) as VerifySectionsReport;
    expect(whole.missing?.elements).toHaveLength(7);
    expect(whole.page.nextOffset).toBeUndefined();
    expect(whole.page.totals["missing.elements"]).toBe(7);
    expect(whole.more).toContain("whole");
  });

  it("pages a section by limit and offset without detail", () => {
    const first = compactVerifyReport(report, { sections: ["notes", "missing"], limit: 3 }) as VerifySectionsReport;
    expect(first.missing?.elements.map((e) => e.planned)).toEqual([0, 1, 2].map((i) => `application.applicationfunction.f-${i}`));
    const next = compactVerifyReport(report, { sections: ["missing"], limit: 3, offset: first.page.nextOffset }) as VerifySectionsReport;
    expect(next.missing?.elements.map((e) => e.planned)).toEqual([3, 4, 5].map((i) => `application.applicationfunction.f-${i}`));
  });

  it("pages suggestedToCheck.deletions too: a long list of suggested deletions is cut at the limit, its total kept", () => {
    const withDeletions = missingReport(0);
    withDeletions.elements.deletionsToCheck = Array.from({ length: VERIFY_SECTION_PAGE_SIZE + 5 }, (_, i) => ({ planned: `application.applicationfunction.d-${i}`, built: `application.applicationfunction.d-${i}` })) as never;
    const paged = compactVerifyReport(withDeletions, { sections: ["suggestedToCheck"] }) as VerifySectionsReport;
    expect(paged.suggestedToCheck?.deletions).toHaveLength(VERIFY_SECTION_PAGE_SIZE);
    expect(paged.page.totals["suggestedToCheck.deletions"]).toBe(VERIFY_SECTION_PAGE_SIZE + 5);
    const whole = compactVerifyReport(withDeletions, { sections: ["suggestedToCheck"], detail: "full" }) as VerifySectionsReport;
    expect(whole.suggestedToCheck?.deletions).toHaveLength(VERIFY_SECTION_PAGE_SIZE + 5);
  });

  it("without sections, detail: full is still the whole report", () => {
    const full = compactVerifyReport(report, { detail: "full" }) as any;
    expect(full.elements.missing).toHaveLength(7);
    expect(full.sections).toBeUndefined();
  });
});
