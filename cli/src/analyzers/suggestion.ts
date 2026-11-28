/**
 * Suggestions: what a deterministic step says about a symbol, never what the model holds.
 *
 * DR interprets everything it uses as input through the coding agent (#1492, CLAUDE.md "Founding
 * rule"). Tier 0 rules, the node mapping, route recognition and Tier 1 therefore produce a
 * {@link Suggestion} on a card: a starting point with the rule that made it and its confidence.
 * Nothing is staged, recorded as "not an element", hidden or linked until the agent decides, and it
 * can accept suggestions in bulk as its own decision (`decide` with `as: "suggestion"`).
 */
import type { Tier0Outcome } from "./tier0-rules.js";

/** The prefix of the rule name on a decision a project rule or a decide item made (`project:not-product-code`). */
export const PROJECT_RULE_PREFIX = "project:";

export type SuggestionConfidence = "high" | "medium" | "low";

export type SuggestionSource = "tier0" | "node-mapping" | "tier1" | "route" | "edge-mapping" | "inferred" | "evidence";

export interface Suggestion {
  /** `layer.type` for an element, `none` for "not an element"; for a relationship, its predicate. */
  as: string;
  /** The rule that made it (`node-mapping:Route`, a Tier-0 rule's name, `tier1:<question set>`). */
  rule: string;
  confidence: SuggestionConfidence;
  source: SuggestionSource;
  /** Types it narrows to, when it can't say one (`as` is then `narrow`). */
  candidates?: string[];
  /** What it was read from, in a few words. */
  evidence?: string;
}

/** Whether an outcome is the agent's own decision: a project rule, a decide item or an accepted Tier 1 answer. */
export function isAgentDecision(outcome: Pick<Tier0Outcome, "rule"> | null | undefined): boolean {
  return !!outcome && (outcome.rule.startsWith(PROJECT_RULE_PREFIX) || outcome.rule.startsWith("tier1:"));
}

function sourceOf(rule: string): SuggestionSource {
  if (rule.startsWith("node-mapping:")) return "node-mapping";
  if (rule.startsWith("tier1:")) return "tier1";
  return "tier0";
}

/** The suggestion an outcome that is not the agent's decision stands for; null for a decision or no outcome. */
export function suggestionOf(outcome: Tier0Outcome | null | undefined): Suggestion | null {
  if (!outcome || isAgentDecision(outcome)) return null;
  const base = { rule: outcome.rule, confidence: outcome.confidence, source: sourceOf(outcome.rule) } as const;
  if (outcome.kind === "decide") return { as: `${outcome.layer}.${outcome.type}`, ...base };
  if (outcome.kind === "reject") return { as: "none", ...base };
  return { as: "narrow", candidates: outcome.candidates.map((c) => `${c.layer}.${c.type ?? "*"}`), ...base };
}
