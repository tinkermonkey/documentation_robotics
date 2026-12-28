/**
 * Applying a codebase_extract call's decisions to what the run read: the card decisions, the call's rules and the project's kept
 * ones, and the rules held for the agent to confirm because they reach cards no answer listed (#1941, #2660). Only a held rule
 * waits; every other decision of the call applies.
 */

import { type ExtractedSymbol, type ExtractionGraph } from "../../analyzers/cards/extract.js";
import { PROJECT_RULE_PREFIX, applyProjectRules, type AppliedRules, type ApplyRulesContext, type CompiledRule } from "../../analyzers/project-rules.js";
import { cardRuleName, cardsBeyondView, withCardDecisions, type CompiledDecide } from "./codebase-extract-decide.js";

/** The decisions of a call applied to a run's symbols, ready to plan. */
export interface AppliedDecisions extends AppliedRules {
  /** The cards each rule decides (a rule's name to card ids); for a held rule, the cards it would decide. */
  covered: Map<string, Set<string>>;
  /** The call's rules held for confirm. */
  held: Set<string>;
}

/**
 * Applies the call's decisions with the project's kept rules. With `shown` (the cards the agent was shown), a rule of the call that
 * would decide a card outside them is held: it decides nothing, and the cards it would win stay open. Holding one can hand its cards
 * to another rule that says the same, so this repeats until no further rule reaches past the view.
 */
export function applyDecisions(
  graph: ExtractionGraph,
  decided: CompiledDecide,
  rules: readonly CompiledRule[],
  options: Pick<ApplyRulesContext, "ownerTypeOf" | "changed" | "waits"> & {
    shown?: ReadonlySet<string>;
    /** Whether a symbol is a card of the run: not one an element names, nor one recorded as not an element. */
    isCard: (s: ExtractedSymbol) => boolean;
  }
): AppliedDecisions {
  const { shown, isCard, ...context } = options;
  // A card an item names is that item's, refused items included: no group takes what the agent meant to decide by name.
  const named = new Set([...decided.byCard.keys(), ...decided.refusedCards]);
  const held = new Set<string>();
  const heldCovers = new Map<string, Set<string>>();
  // The rules are matched on the cards as read, suggestions included: deciding a card by name does not change what a group covers.
  const apply = () =>
    applyProjectRules(graph, rules, {
      ...context,
      decidedCards: named,
      cardRules: new Map([...decided.byCard].map(([id, d]) => [id, cardRuleName(d.index)] as const)),
      callRules: new Set(decided.rules.map((r) => r.compiled.rule.name)),
      held,
    });
  const coveredBy = (applied: AppliedRules) => {
    const covered = new Map<string, Set<string>>();
    for (const s of applied.extraction.symbols) {
      const rule = s.tier0?.rule;
      if (!rule?.startsWith(PROJECT_RULE_PREFIX) || !isCard(s)) continue;
      const name = rule.slice(PROJECT_RULE_PREFIX.length);
      (covered.get(name) ?? covered.set(name, new Set()).get(name)!).add(s.card.id);
    }
    return covered;
  };
  for (;;) {
    const applied = apply();
    const covered = coveredBy(applied);
    const reaching = shown ? decided.rules.map((r) => r.compiled.rule).filter((r) => r.where && !held.has(r.name) && cardsBeyondView(covered.get(r.name) ?? [], shown).length) : [];
    if (!reaching.length) return { ...applied, extraction: withCardDecisions(applied.extraction, decided.byCard), covered: new Map([...covered, ...heldCovers]), held };
    for (const r of reaching) {
      held.add(r.name);
      heldCovers.set(r.name, covered.get(r.name)!);
    }
  }
}
