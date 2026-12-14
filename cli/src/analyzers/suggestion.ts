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

/** The prefix of the rule name on a label-default suggestion (`label-default:Class`). */
export const LABEL_DEFAULT_PREFIX = "label-default:";

export type SuggestionConfidence = "high" | "medium" | "low";

export type SuggestionSource = "tier0" | "node-mapping" | "tier1" | "label-default" | "route" | "edge-mapping" | "inferred" | "evidence";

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
  /**
   * The attributes accepting it would record when the agent gives none (a test sketch's `status: "automated"`): a default
   * DR derives from the code, shown on the card so the agent decides on it and overrides it with `attributes` (#2108).
   */
  attributes?: Record<string, unknown>;
}

/** Whether an outcome is the agent's own decision: a project rule, a decide item or an accepted Tier 1 answer. */
export function isAgentDecision(outcome: Pick<Tier0Outcome, "rule"> | null | undefined): boolean {
  return !!outcome && (outcome.rule.startsWith(PROJECT_RULE_PREFIX) || outcome.rule.startsWith("tier1:"));
}

/** The name a decide item on one card is planned under (`decide-card-<index>`), after the project prefix. */
export const CARD_DECISION_NAME_PREFIX = "decide-card-";

/** Whether an outcome is a decide item on one card (`card`): the agent's explicit decision about that card alone. */
export function isCardDecision(outcome: Pick<Tier0Outcome, "rule"> | null | undefined): boolean {
  return !!outcome && outcome.rule.startsWith(`${PROJECT_RULE_PREFIX}${CARD_DECISION_NAME_PREFIX}`);
}

function sourceOf(rule: string): SuggestionSource {
  if (rule.startsWith("node-mapping:")) return "node-mapping";
  if (rule.startsWith("tier1:")) return "tier1";
  if (rule.startsWith(LABEL_DEFAULT_PREFIX)) return "label-default";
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

/**
 * The suggestion a card with no Tier-0 or node-mapping outcome carries from its CBM label's default type in
 * the node mapping (`label-default:<Label>`). Always `low`: "every Class is X" is the coarsest evidence DR has
 * (a Tier-0 rule that matched the symbol is `medium` unless it says otherwise, a node mapping that decides is
 * `high`), so a bulk accept by confidence never takes it by accident; the agent takes it on purpose, as its own
 * decision, with `decide` `as: "suggestion"` and `suggestedBy: "^label-default:"`.
 */
export function labelDefaultSuggestion(type: string, label: string): Suggestion {
  return {
    as: type,
    rule: `${LABEL_DEFAULT_PREFIX}${label}`,
    confidence: "low",
    source: "label-default",
    evidence: `the node mapping's default type for every ${label}`,
  };
}

/** What a symbol suggests: its Tier-0 or node-mapping outcome, else its label's default type; null when neither. */
export function suggestionFor(s: { tier0: Tier0Outcome | null | undefined; labelDefault?: string; card: { label: string } }): Suggestion | null {
  return suggestionOf(s.tier0) ?? (!s.tier0 && s.labelDefault ? labelDefaultSuggestion(s.labelDefault, s.card.label) : null);
}

/** The outcome the agent's decision to take a suggestion makes: the suggestion's type, or none. Not for a narrowing. */
export function outcomeOfAccepted(suggested: Suggestion, rule: string, attributes?: Record<string, unknown>): Tier0Outcome {
  if (suggested.as === "none") return { kind: "reject", rule, confidence: "high" };
  const dot = suggested.as.indexOf(".");
  // The agent's attributes go with the suggested type (as: suggestion with attributes, #1870); a none suggestion has none to take them.
  return {
    kind: "decide",
    layer: suggested.as.slice(0, dot),
    type: suggested.as.slice(dot + 1),
    ...(attributes ? { attributes } : {}),
    rule,
    confidence: "high",
  };
}
