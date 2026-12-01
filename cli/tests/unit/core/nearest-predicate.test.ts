import { describe, test, expect } from "bun:test";
import { nearestPredicate, validateRelationshipCombination } from "../../../src/core/relationship-staging.js";

describe("nearestPredicate (#1328)", () => {
  test.each([
    ["influences", "influence"],
    ["delivers-value", "delivers"],
    ["satisfy", "satisfies"],
    ["realize", "realizes"],
    ["Serves", "serves"],
  ])("%s -> %s", (name, expected) => {
    expect(nearestPredicate(name)).toBe(expected);
  });

  test("a catalog predicate or something unrelated has no nearest", () => {
    expect(nearestPredicate("realizes")).toBeUndefined();
    expect(nearestPredicate("completely-unrelated-words")).toBeUndefined();
  });

  test("a refused unknown predicate suggests the nearest valid one", () => {
    const result = validateRelationshipCombination("motivation.driver", "influences", "motivation.goal");
    expect(result.valid).toBe(false);
    expect(result.suggestions?.some((s) => s.includes('Did you mean "influence"?'))).toBe(true);
  });

  test("a catalog predicate that is wrong for the pair gets no did-you-mean", () => {
    const result = validateRelationshipCombination("motivation.goal", "serves", "motivation.goal");
    expect(result.suggestions?.some((s) => s.includes("Did you mean"))).toBeFalsy();
  });
});
