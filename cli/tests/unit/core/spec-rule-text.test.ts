import { describe, expect, test } from "bun:test";
import { explainRule, loadSpecRuleText } from "../../../src/core/spec-rule-text.js";
import { validateRelationshipCombination } from "../../../src/core/relationship-staging.js";

describe("the spec's words for a broken rule (#2363)", () => {
  test("reads predicate meanings, relationship descriptions and alternatives from the spec", async () => {
    const text = await loadSpecRuleText();
    expect(text.predicates.get("composes")?.description).toContain("part cannot exist without whole");
    expect(text.relationships.get("ux.subview.composes.ux.actioncomponent")).toContain("sub-view");
    expect(Object.keys(text.distinguish.get("ux.actioncomponent") ?? {})).toContain("ux.librarycomponent");
  });

  test("an invalid triple is explained from the same text, whatever the types", async () => {
    const text = await loadSpecRuleText();
    const lines = explainRule(text, { kind: "triple", sourceSpec: "api.operation", predicate: "composes", targetSpec: "ux.view" });
    expect(lines[0]).toContain('"composes" means');
    expect(lines.at(-1)).toContain("How should this pattern be modelled with the spec?");
    expect(validateRelationshipCombination("api.operation", "composes", "ux.view").valid).toBe(false);
  });

  test("with no spec text it still asks the question", () => {
    const lines = explainRule(undefined, { kind: "triple", sourceSpec: "a.b", predicate: "x", targetSpec: "c.d" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("How should this pattern be modelled");
  });
});
