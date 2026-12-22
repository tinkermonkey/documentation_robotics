/**
 * The table of what extraction can see (#2353): complete for the spec, and the same verdicts the
 * verify tools read for one element or link (#2068).
 */
import { describe, expect, test } from "bun:test";
import { loadExtractionCoverage, type ExtractionCoverage } from "../../../src/core/extraction-observability.js";
import { NODE_TYPES } from "../../../src/generated/node-types.js";
import { RELATIONSHIPS } from "../../../src/generated/relationship-index.js";

let coverage: ExtractionCoverage;
async function load(): Promise<ExtractionCoverage> {
  coverage ??= (await loadExtractionCoverage("cbm"))!;
  expect(coverage).toBeTruthy();
  return coverage;
}

describe("visibility table is complete", () => {
  test("every spec type, predicate and field has a row, and every row that says no says why", async () => {
    const rows = (await load()).visibilityTable();
    const keys = new Set(rows.map((r) => `${r.kind}:${r.key}`));
    const missing: string[] = [];
    for (const [id, info] of NODE_TYPES) {
      if (!keys.has(`type:${id}`)) missing.push(`type ${id}`);
      for (const f of ["name", "type", "description", ...[...info.requiredAttributes, ...info.optionalAttributes].map((a) => `attributes.${a}`)]) {
        if (!keys.has(`field:${id}#${f}`)) missing.push(`field ${id}#${f}`);
      }
    }
    for (const r of RELATIONSHIPS) if (!keys.has(`predicate:${r.predicate}`)) missing.push(`predicate ${r.predicate}`);
    expect(missing).toEqual([]);
    expect(rows.filter((r) => !r.observable && !r.reason).map((r) => r.key)).toEqual([]);
  });

  test("intent layers and descriptions are never visible, with their reason", async () => {
    const rows = (await load()).visibilityTable();
    const row = (k: string) => rows.find((r) => r.key === k)!;
    expect(row("motivation.goal").observable).toBe(false);
    expect(row("motivation.goal").reason).toContain("intent");
    expect(row("application.applicationfunction#description").observable).toBe(false);
    expect(row("application.applicationfunction").observable).toBe(true);
  });

  test("a type row agrees with the verdict for an element of the type", async () => {
    const cov = await load();
    for (const row of cov.visibilityTable().filter((r) => r.kind === "type")) {
      const [layer, type] = row.key.split(".");
      expect(cov.element({ layer, type, attributes: { http_method: "GET" } }).observable).toBe(row.observable);
    }
  });
});

describe("links a call only suggests are listed to check, never missing (#2068)", () => {
  test("ux actioncomponent triggers api operation is unverifiable with its reason", async () => {
    const v = (await load()).relationship(
      { layer: "ux", type: "actioncomponent" },
      "triggers",
      { layer: "api", type: "operation" }
    );
    expect(v.observable).toBe(false);
    expect(v.reason).toContain("HTTP");
  });

  test("the predicates a call only suggests are the call edge's inverted preferences", async () => {
    const cov = await load();
    const fn = { layer: "application", type: "applicationfunction" };
    const svc = { layer: "application", type: "applicationservice" };
    expect(cov.relationship(fn, "realizes", svc).inferredFromCall).toBe(true);
    // A call is literally a trigger: with no call behind it a triggers link is missing, not a judgement.
    expect(cov.relationship({ layer: "ux", type: "actioncomponent" }, "triggers", fn).observable).toBe(true);
  });

  test("the table marks a predicate seen only as a guess from a call", async () => {
    const rows = (await load()).visibilityTable();
    expect(rows.find((r) => r.key === "realizes")?.via).toContain("CALLS");
    for (const r of rows.filter((x) => x.kind === "predicate" && !x.observable)) expect(r.reason).toBeTruthy();
  });

  test("a call between two functions is still depends-on, visible", async () => {
    const v = (await load()).relationship(
      { layer: "application", type: "applicationfunction" },
      "depends-on",
      { layer: "application", type: "applicationfunction" }
    );
    expect(v.observable).toBe(true);
  });

  test("a JSX call stays visible as composes", async () => {
    const v = (await load()).relationship({ layer: "ux", type: "view" }, "composes", { layer: "ux", type: "subview" });
    // composes between ux types needs a JSX strategy edge: extraction makes it, so it is not a guess from a call.
    expect(v.inferredFromCall).toBeUndefined();
  });
});

describe("a description-only plan is not a build to compare (#2228)", () => {
  test("the interpret block says so first", async () => {
    const { changesetVerifyInterpret } = await import("../../../src/core/verify-interpret.js");
    const none = { missing: 0, divergent: 0, unverifiable: 3, unplanned: 0, probable: 0, matched: 0 };
    const out = changesetVerifyInterpret({
      summary: { elements: none, relationships: { ...none, unverifiable: 0 } },
      elements: { missing: [] },
      relationships: {},
      descriptionOnly: { rangeKnown: true },
    });
    expect(out.evidence[0].what).toBe("description-only plan");
    expect(out.evidence[0].from).toContain("descriptions to read");
  });
});

describe("reasonFor (#2415): cards and verify cite the table's own reason", () => {
  test("a row that says no gives its reason; a row that says yes, or none, gives undefined", async () => {
    const c = await load();
    expect(c.reasonFor("motivation.goal")).toContain("intent");
    expect(c.reasonFor("application.applicationfunction#description")).toContain("author's reading");
    expect(c.reasonFor("application.applicationfunction")).toBeUndefined();
    expect(c.reasonFor("no.such.row")).toBeUndefined();
  });
});
