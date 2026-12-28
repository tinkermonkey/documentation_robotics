/**
 * Which decision each card gets when several cover it (#2660).
 *
 * 1. A decision that names the card wins over every group.
 * 2. Among groups (rules with a `where`), the one whose cards are a strict subset of every group that
 *    disagrees with it wins, whether it says none or a type, kept in the rules file or sent in the call.
 *    Narrower is judged by the cards each group covers in the run, not by how many conditions it states.
 * 3. Groups that say the same are no conflict.
 * 4. Two that disagree and only partly overlap, or cover the same cards in one call, leave the card open
 *    and both are named. Over a kept rule with the same cards, the call's decision wins.
 *
 * Cards are counted whether or not they were decided before, so an earlier decision does not change which
 * group is narrower. In a since run a decision of the call covers the cards the range changed; two kept
 * rules, which stand beyond any range, are compared over every card the run read.
 */
import type { CompiledRule, RuleSubject } from "./project-rules.js";
import type { Suggestion } from "./suggestion.js";

/** What resolving needs to know of a card. */
export interface DecisionCard {
  id: string;
  subject: RuleSubject;
  suggestion: Suggestion | null;
  /** Whether the run's range covers it (always, for a run without a range): the call's groups cover no other. */
  inRange: boolean;
  /** A decision names it (a card item of the call): no group decides it. */
  byName: boolean;
  /** Whether a rule may give it a type: a route nothing handles, or a card already decided, takes none. */
  typable: boolean;
}

/** What {@link resolveDecisions} says of one card: the decision that won, or the ones that left it open, and the ones it beat. */
export interface ResolvedDecision {
  /** The card's id. */
  card: string;
  /** The rule that decides it. */
  wonBy?: string;
  /** The rule that would decide it is held for confirm, so the card stays open. */
  held?: true;
  /** Rules that disagree on it, none of them narrower than the others: the card stays open. */
  openBetween?: string[];
  /** The rules that disagree with the one that won. */
  beat?: string[];
}

/** Why a decision matched a card and did not decide it. */
export type SkipReason =
  | "decided-by-name"
  | "narrower-group"
  | "shared"
  | "same-decision"
  | "held"
  | "waiting"
  | "untouched"
  | "label-default"
  | "nothing-to-take"
  | "not-typable"
  | "needs-attributes"
  | "invalid-attributes"
  | "modelled"
  | "recorded"
  | "outside-layers"
  | "not-staged";

/** One card a rule matched and did not decide, with the decisions that took or share it. */
export interface Skip {
  rule: string;
  card: string;
  reason: SkipReason;
  by?: string[];
}

export interface ResolveContext {
  /** The names of the call's own rules, as opposed to the ones the project keeps. */
  callRules?: ReadonlySet<string>;
  /** Rules held for confirm: they still count when working out which group wins, and decide nothing. */
  held?: ReadonlySet<string>;
}

/**
 * Whether a rule asks for label-default suggestions on purpose: it names the rule (`suggestedBy` with `label-default`)
 * or the low band (`confidence` with `low`). `suggestedBy: "."`, a type or a place does not: a label's default type
 * ("every Class is X") is the coarsest suggestion there is and is taken by name, not in a sweep (#1581).
 */
function namesLabelDefault(r: CompiledRule): boolean {
  const w = r.rule.where;
  if (!w) return false;
  return (typeof w.suggestedBy === "string" && w.suggestedBy.includes("label-default")) || (w.confidence !== undefined && [w.confidence].flat().includes("low"));
}

/** What a rule says of a card, as text two rules can be compared by; or why it has nothing to say. */
function says(r: CompiledRule, card: DecisionCard): { outcome: string } | { skip: SkipReason } {
  if (r.decision.kind === "none") return { outcome: "none" };
  if (!card.typable) return { skip: "not-typable" };
  const attributes = r.rule.attributes ? JSON.stringify(Object.entries(r.rule.attributes).sort(([a], [b]) => a.localeCompare(b))) : "";
  if (r.decision.kind === "type") return { outcome: `${r.decision.layer}.${r.decision.type}${attributes}` };
  if (!card.suggestion || card.suggestion.as === "narrow") return { skip: "nothing-to-take" };
  if (card.suggestion.source === "label-default" && !namesLabelDefault(r)) return { skip: "label-default" };
  return { outcome: card.suggestion.as === "none" ? "none" : `${card.suggestion.as}${attributes}` };
}

type Compared = "narrower" | "wider" | "same" | "partial";

function compare(a: ReadonlySet<string>, b: ReadonlySet<string>): Compared {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const id of small) if (!large.has(id)) return "partial";
  return a.size === b.size ? "same" : a.size < b.size ? "narrower" : "wider";
}

/** Which decision each card gets, and every card a rule matched and did not decide, with why. Rules without a `where` are left out. */
export function resolveDecisions(
  cards: readonly DecisionCard[],
  rules: readonly CompiledRule[],
  context: ResolveContext = {}
): { decisions: Map<string, ResolvedDecision>; skips: Skip[] } {
  const groups = rules.filter((r) => r.rule.where).map((rule) => ({ rule, name: rule.rule.name, inCall: !!context.callRules?.has(rule.rule.name), inRange: new Set<string>(), all: new Set<string>() }));
  type Group = (typeof groups)[number];
  const matching = new Map<string, Group[]>();
  for (const card of cards) {
    const covers = groups.filter((g) => g.rule.matches(card.subject));
    if (!covers.length) continue;
    matching.set(card.id, covers);
    for (const g of covers) {
      g.all.add(card.id);
      if (card.inRange) g.inRange.add(card.id);
    }
  }
  const compared = new Map<string, Compared>();
  const compareGroups = (a: Group, b: Group): Compared => {
    const key = `${a.name}\0${b.name}`;
    const known = compared.get(key);
    if (known) return known;
    const result = !a.inCall && !b.inCall ? compare(a.all, b.all) : compare(a.inRange, b.inRange);
    compared.set(key, result);
    return result;
  };
  const beats = (a: Group, b: Group): boolean => {
    const c = compareGroups(a, b);
    return c === "narrower" || (c === "same" && a.inCall && !b.inCall);
  };

  const decisions = new Map<string, ResolvedDecision>();
  const skips: Skip[] = [];
  for (const card of cards) {
    const covers = matching.get(card.id);
    if (!covers) continue;
    if (card.byName) {
      for (const g of covers) if (card.inRange || !g.inCall) skips.push({ rule: g.name, card: card.id, reason: "decided-by-name" });
      continue;
    }
    const contending: Array<{ group: Group; outcome: string }> = [];
    for (const group of covers) {
      if (group.inCall && !card.inRange) {
        skips.push({ rule: group.name, card: card.id, reason: "untouched" });
        continue;
      }
      const said = says(group.rule, card);
      if ("skip" in said) skips.push({ rule: group.name, card: card.id, reason: said.skip });
      else contending.push({ group, outcome: said.outcome });
    }
    if (!contending.length) continue;
    const winners = contending.filter((c) => contending.every((o) => o.outcome === c.outcome || beats(c.group, o.group)));
    if (!winners.length) {
      decisions.set(card.id, { card: card.id, openBetween: contending.map((c) => c.group.name) });
      for (const c of contending) {
        skips.push({ rule: c.group.name, card: card.id, reason: "shared", by: contending.filter((o) => o.outcome !== c.outcome).map((o) => o.group.name) });
      }
      continue;
    }
    // Every winner says the same: one that is not held, the narrowest of them, else the call's, else the first.
    const free = winners.filter((c) => !context.held?.has(c.group.name));
    const won = (free.length ? free : winners).reduce((best, c) => (beats(c.group, best.group) ? c : best));
    const beaten = contending.filter((c) => c.outcome !== won.outcome);
    const held = context.held?.has(won.group.name);
    decisions.set(card.id, {
      card: card.id,
      wonBy: won.group.name,
      ...(held ? { held: true as const } : {}),
      ...(beaten.length ? { beat: beaten.map((c) => c.group.name) } : {}),
    });
    if (held) skips.push({ rule: won.group.name, card: card.id, reason: "held" });
    for (const c of contending) {
      if (c === won) continue;
      skips.push({ rule: c.group.name, card: card.id, reason: c.outcome === won.outcome ? "same-decision" : "narrower-group", by: [won.group.name] });
    }
  }
  return { decisions, skips };
}
