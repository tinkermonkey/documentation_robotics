/**
 * A label's default type is a low-confidence suggestion on a card no rule covers (#1581): never a decision,
 * and taken only on purpose.
 */
import { describe, expect, it } from "bun:test";
import { labelDefaultSuggestion, outcomeOfAccepted, suggestionFor } from "../../../src/analyzers/suggestion.js";
import type { Tier0Outcome } from "../../../src/analyzers/tier0-rules.js";

const card = { label: "Class" };

describe("label-default suggestion", () => {
  it("has the label's rule name, the low band and its own source", () => {
    expect(labelDefaultSuggestion("application.applicationcomponent", "Class")).toMatchObject({
      as: "application.applicationcomponent",
      rule: "label-default:Class",
      confidence: "low",
      source: "label-default",
    });
  });

  it("is what a symbol with no outcome suggests; any outcome outranks it", () => {
    expect(suggestionFor({ tier0: null, labelDefault: "api.operation", card })).toMatchObject({ rule: "label-default:Class" });
    expect(suggestionFor({ tier0: null, card })).toBeNull();
    const rule: Tier0Outcome = { kind: "reject", rule: "tier0_x", confidence: "medium" };
    expect(suggestionFor({ tier0: rule, labelDefault: "api.operation", card })).toMatchObject({ as: "none", rule: "tier0_x" });
  });

  it("taking it is the agent's decision under the agent's rule, with the suggestion's type", () => {
    const outcome = outcomeOfAccepted(labelDefaultSuggestion("application.applicationcomponent", "Class"), "project:decide-1");
    expect(outcome).toEqual({ kind: "decide", layer: "application", type: "applicationcomponent", rule: "project:decide-1", confidence: "high" });
    expect(outcomeOfAccepted({ as: "none", rule: "tier0_x", confidence: "medium", source: "tier0" }, "project:r")).toMatchObject({ kind: "reject" });
  });
});
