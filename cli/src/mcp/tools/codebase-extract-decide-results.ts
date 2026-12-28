/**
 * How each `decide` item of a codebase_extract call fared, worked out from the plan its rules and card decisions made:
 * what it staged, recorded or left waiting, what it needs, and which items are held for the agent to confirm.
 */

import { requiredAttributesFor } from "../../utils/required-attributes.js";
import { type ExtractedSymbol } from "../../analyzers/cards/extract.js";
import { decisionKey, sameFileNote, sourceSymbolOf, type ElementPlan } from "../../analyzers/extraction-plan.js";
import { PROJECT_RULES_FILE, type CompiledRule } from "../../analyzers/project-rules.js";
import { normFile } from "../../analyzers/triage.js";
import { ruleNameNote, cardsBeyondView, cardRuleName, type CompiledDecide, type DecideResult, type RuleReport, type RuleSaved } from "./codebase-extract-decide.js";

/**
 * The staged elements that sit beside one of their type in the same file, each set of neighbours said once (#2589): elements
 * beside the same ones are listed together, five groups at most, and a group names its first three neighbours and counts the rest.
 */
export function besideWarning(adds: ReadonlyArray<{ id: string; sameFile?: ReadonlyArray<{ id: string }> }>): string {
  const groups = new Map<string, { ids: string[]; beside: string[] }>();
  for (const a of adds) {
    const beside = (a.sameFile ?? []).map((n) => n.id);
    const key = beside.join("\n");
    const group = groups.get(key) ?? groups.set(key, { ids: [], beside }).get(key)!;
    group.ids.push(a.id);
  }
  const all = [...groups.values()];
  const named = (ids: string[], at: number) => (ids.length > at ? `${ids.slice(0, at).join(", ")} and ${ids.length - at} more` : ids.join(", "));
  return (
    all
      .slice(0, 5)
      .map((g) => `${named(g.ids, 5)} (beside ${named(g.beside, 3)})`)
      .join("; ") + (all.length > 5 ? `; and ${all.length - 5} more set(s) of neighbours` : "")
  );
}

/** What {@link decideResultsOf} reads: the call's compiled items, the plan they made, and what the rules did in it. */
export interface DecideOutcome {
  decided: CompiledDecide;
  plan: ElementPlan;
  fileRules: readonly CompiledRule[];
  ruleReports: RuleReport[];
  needsAttributesByRule: ReadonlyMap<string, number>;
  sentInvalidByRule: ReadonlyMap<string, string[]>;
  retiredByRule: ReadonlyMap<string, string[]>;
  ruleWaiting: ReadonlyMap<string, ExtractedSymbol[]>;
  ruleShadowed: ReadonlyMap<string, { by: string; count: number }>;
  ruleOverrodeNone: ReadonlyMap<string, { by: string; cards: string[] }>;
  /** The cards each rule decided in the plan. */
  ruleCovered: ReadonlyMap<string, Set<string>>;
  symbols: readonly ExtractedSymbol[];
  notElementKeys: ReadonlySet<string>;
  liveKeys: ReadonlySet<string>;
  /** The cards the agent was shown: a where item that covers others is held for confirm (#1941). */
  shownIds: ReadonlySet<string>;
  preview: boolean;
  heldForWarming: boolean;
}

/** Each item's result, in the call's order, with the decisions that wait and the items held. Says on each rule report where its rule lives. */
export function decideResultsOf(outcome: DecideOutcome) {
  const { decided, plan, fileRules, ruleReports, needsAttributesByRule, sentInvalidByRule, retiredByRule, ruleWaiting, ruleShadowed, ruleOverrodeNone, ruleCovered, notElementKeys, liveKeys, shownIds, preview, heldForWarming } = outcome;
  const reportedSomething = (r: RuleReport) => r.notElements + r.staged + (r.updated ?? 0) + (r.relationships ?? 0) + (r.untouched ?? 0) > 0;
  const waitingDecisions: WaitingDecision[] = [];
  const decideResults: DecideResult[] = [...decided.problems];
  const symbolOfCard = new Map(outcome.symbols.map((x) => [x.card.id, `${x.card.file_path ?? ""}#${sourceSymbolOf(x)}`] as const));
  /** The decide items held: what they cover beyond the agent's view, or what a none item of the call takes from them. */
  const heldItems = new Map<number, { why: "beyond-view" | "shadowed"; symbols: string[] }>();
  const callRuleNames = new Set(decided.rules.map((r) => r.compiled.rule.name));
  // What a type requires, and the item's attributes: what a needs-attributes card lacks (#1380).
  const NEEDS = (n: number, as: string) =>
    `${n} card(s) it covers need attributes the code can't give for ${as}: they are needs-attributes cards, not staged. ` +
    "Send the item again with attributes (requiredAttributes says what the type requires and the values each takes).";
  const required = (as: string) => {
    const attrs = requiredAttributesFor([as]);
    return Object.keys(attrs).length ? { requiredAttributes: attrs } : {};
  };
  const updatable = new Set(plan.suggestedUpdates.map((u) => decisionKey(u.symbol.card.file_path ?? null, sourceSymbolOf(u.symbol))));
  for (const d of decided.rules) {
    const r = d.compiled.rule;
    const found = ruleReports.find((x) => x.rule === r.name);
    const report = found && reportedSomething(found) ? found : undefined;
    const needs = needsAttributesByRule.get(r.name) ?? 0;
    const retired = retiredByRule.get(r.name)?.length ?? 0;
    // The open cards it covers whose files changed since the run was read: they wait, and its others apply (#2670).
    // A symbol an element names waits when the run had an update to suggest for it, or when the item covers nothing else.
    const waitingOf = (counts: (key: string) => boolean) => (ruleWaiting.get(r.name) ?? []).flatMap((x) => {
      const key = decisionKey(x.card.file_path ?? null, sourceSymbolOf(x));
      return notElementKeys.has(key) || !counts(key) ? [] : [{ card: `${x.card.file_path}#${sourceSymbolOf(x)}`, file: normFile(x.card.file_path)! }];
    });
    let waitingCards = waitingOf((key) => !liveKeys.has(key) || updatable.has(key));
    if (!waitingCards.length && !report && !needs && !retired) waitingCards = waitingOf(() => true);
    if (waitingCards.length) waitingDecisions.push({ in: "decide", index: d.index, cards: waitingCards.map((w) => w.card), files: [...new Set(waitingCards.map((w) => w.file))].sort() });
    if (!report && !needs && !retired && waitingCards.length) {
      decideResults.push({
        index: d.index,
        status: "waiting",
        rule: r.name,
        as: r.as,
        waiting: waitingCards.length,
        reason: `${waitingCards.length} card(s) it covers wait: their files changed since the run they are cards of was read`,
        ...(d.keep ? { kept: !preview } : {}),
      });
      continue;
    }
    // A none item applies ahead of every typed item, whatever the order sent (#1741): say so when it took cards a typed item covers.
    const shadow = ruleShadowed.get(r.name);
    const shadowNote = shadow
      ? `${shadow.count} card(s) it covers were taken by the none item '${shadow.by}': a none item applies ahead of every typed item, whatever the order. ` +
        "Narrow the none item (where.files a smaller folder), name the card with `card`, or give the typed item where.files: an item that names files beats a none rule kept in the rules file (not a none item of this call)."
      : null;
    // A typed item that names files, or a card item, beat a kept none rule (#1896): list the cards it took from it.
    const overrodeKept = overrodeNoneNote(ruleOverrodeNone.get(r.name));
    // A typed item whose cards a none item of this call takes is held, though nothing is left for it to decide (#1977).
    const shadowedBy = shadow && callRuleNames.has(shadow.by) ? shadow : undefined;
    if (shadowedBy) heldItems.set(d.index, { why: "shadowed", symbols: [] });
    if (!report && !needs && !retired) {
      decideResults.push({
        index: d.index,
        status: "no-match",
        rule: r.name,
        as: r.as,
        reason: r.relationship
          ? "covers no relationship this run would stage or has staged"
          : shadowNote ?? "covers no undecided card and no update to an element the model has",
        // A kept item is a rule, whatever it matched (#2097): the file holds it for the code it covers in later runs.
        ...(d.keep
          ? {
              kept: !preview,
              notes: [
                `${preview ? "Would be kept" : "Kept"}: it matched nothing in this run, so nothing was staged or recorded; ${PROJECT_RULES_FILE} holds the rule for the code it covers in later runs. ` +
                  "Check it is spelled as you mean: a rule that matches nothing may be mistyped.",
              ],
            }
          : {}),
      });
      continue;
    }
    // A where item that covers cards no answer of this run listed, or a typed one a none item of this call takes cards from, is held (#1941, #1977).
    const beyond = r.where ? cardsBeyondView(ruleCovered.get(r.name) ?? [], shownIds) : [];
    if (!shadowedBy && beyond.length) heldItems.set(d.index, { why: "beyond-view", symbols: beyond.map((id) => symbolOfCard.get(id) ?? id).sort() });
    const stagedHere = new Set(plan.byRule.get(r.name)?.staged ?? []);
    const besideOthers = plan.adds.filter((a) => stagedHere.has(a.id) && a.sameFile?.length);
    const sameFileWarn = besideOthers.length
      ? `${besideOthers.length} element(s) it staged sit beside an element of their type in the same file: ${besideWarning(besideOthers)}. ` +
        "If one is another location of that element, model_update it with the symbol (sourceFile, sourceSymbol) and unstage the add; two elements in one file are legitimate."
      : null;
    const nameNote = d.named ? ruleNameNote(d.named, found ? (plan.byRule.get(r.name)?.staged ?? []) : []) : null;
    // An item that matched only symbols the range did not touch stages and records nothing: not "applied" (#2097, #2183).
    const matchedNow = (report?.notElements ?? 0) + (report?.staged ?? 0) + (report?.updated ?? 0);
    const onlyUntouched = !matchedNow && !report?.relationships && (report?.untouched ?? 0) > 0 && !needs && !retired;
    decideResults.push({
      index: d.index,
      status: onlyUntouched ? "matched-untouched" : preview ? "would-apply" : d.keep ? "kept" : "applied",
      rule: r.name,
      as: r.as,
      ...(onlyUntouched
        ? {
            reason:
              `matched ${report!.untouched} symbol(s) the range did not touch and nothing it changed: nothing was staged or recorded. ` +
              (d.keep
                ? `The rule is kept, so ${PROJECT_RULES_FILE} applies it to those symbols in a run without since. `
                : `keep: true writes it to ${PROJECT_RULES_FILE}, which applies it to every symbol. `) +
              "To take them now, run without since, or decide the cards with view: {changed: false}.",
          }
        : {}),
      ...(beyond.length ? { beyondView: beyond.length, inView: Math.max((ruleCovered.get(r.name)?.size ?? 0) - beyond.length, 0) } : {}),
      matched: matchedNow,
      ...(report?.updated ? { updated: report.updated } : {}),
      staged: report?.staged ?? 0,
      notElements: report?.notElements ?? 0,
      ...(waitingCards.length ? { waiting: waitingCards.length } : {}),
      ...(report?.relationships ? { relationships: report.relationships } : {}),
      ...(report?.untouched ? { untouched: report.untouched } : {}),
      ...(found?.overrodeTier0?.decided ? { tier0Overridden: found.overrodeTier0.decided } : {}),
      ...(retired ? { retired } : {}),
      sample: report?.sample ?? [],
      ...(needs || shadowNote || overrodeKept || nameNote || sameFileWarn
        ? {
            warnings: [
              ...(sameFileWarn ? [sameFileWarn] : []),
              ...(needs ? [NEEDS(needs, r.as)] : []),
              ...(shadowNote ? [shadowNote] : []),
              ...(overrodeKept ? [overrodeKept] : []),
              ...(nameNote ? [nameNote] : []),
            ],
          }
        : {}),
      ...(needs ? required(r.as) : {}),
      ...(d.keep && !preview ? { kept: true } : {}),
    });
  }
  const stillUndecided = new Map(plan.undecided.map((c) => [c.cardId, c.kind] as const));
  for (const d of decided.byCard.values()) {
    const got = plan.byRule.get(cardRuleName(d.index));
    const needs = needsAttributesByRule.get(cardRuleName(d.index)) ?? 0;
    const sentBad = sentInvalidByRule.get(cardRuleName(d.index)) ?? [];
    const done = (got?.staged.length ?? 0) + (got?.none.length ?? 0);
    // An add beside an element of its type in the same file: said on the result, with the update that would add it there (#2089).
    const sameFileAdd = plan.adds.find((a) => a.id === got?.staged[0] && a.sameFile?.length && a.symbol.card.file_path);
    decideResults.push({
      index: d.index,
      status: done ? (preview ? "would-apply" : "applied") : sentBad.length ? "invalid-attributes" : needs ? "needs-attributes" : "no-match",
      as: d.decision.kind === "type" ? `${d.decision.layer}.${d.decision.type}` : d.decision.kind,
      ...(got?.staged.length ? { id: got.staged[0], staged: 1 } : {}),
      ...(sameFileAdd ? { sameFile: sameFileAdd.sameFile } : {}),
      ...(got?.none.length ? { notElements: 1 } : {}),
      ...(done && (ruleOverrodeNone.get(cardRuleName(d.index)) || sameFileAdd)
        ? {
            warnings: [
              ...(ruleOverrodeNone.get(cardRuleName(d.index)) ? [overrodeNoneNote(ruleOverrodeNone.get(cardRuleName(d.index)))!] : []),
              ...(sameFileAdd ? [sameFileNote(sourceSymbolOf(sameFileAdd.symbol), sameFileAdd.symbol.card.file_path!, sameFileAdd.sameFile!)] : []),
            ],
          }
        : {}),
      ...(done
        ? {}
        : {
            reason: sentBad.length
              ? `${d.card.symbol} was not staged: ${sentBad.join("; ")}. Send the item again with a value the schema accepts ` +
                "(requiredAttributes says what the type requires and the values each takes)"
              : needs
              ? `${d.card.symbol} needs attributes the code can't give for that type: it is a needs-attributes card. Send the item again with attributes ` +
                "(requiredAttributes says what the type requires and the values each takes)"
              : stillUndecided.has(d.card.cardId)
              ? `${d.card.symbol} is still an undecided card (${stillUndecided.get(d.card.cardId)}) but this item did not decide it: the type is in a layer this run does not cover, or the range did not change it. ` +
                "Run without layers (or with its layer), or leave since out, and send the item again"
              : `${d.card.symbol} is no longer an undecided card of this run (it has an element, or a recorded decision)`,
            ...((needs || sentBad.length) && d.decision.kind === "type" ? required(`${d.decision.layer}.${d.decision.type}`) : {}),
          }),
    });
  }
  decideResults.sort((a, b) => a.index - b.index);

  // Where every rule lives (#1940): in the rules file, or applied to this run only. A kept item is written below
  // (once a call is not a preview and not held for warming; those say would-save), whatever it matched: a kept item is a rule (#2097).
  const savedByRule = new Map<string, RuleSaved>(fileRules.map((f) => [f.rule.name, "rules-file" as const]));
  for (const d of decided.rules) {
    const result = decideResults.find((x) => x.index === d.index && x.rule === d.compiled.rule.name);
    const keeps = d.keep && result !== undefined;
    const saved: RuleSaved = keeps ? (preview || heldForWarming ? "would-save" : "rules-file") : savedByRule.get(d.compiled.rule.name) ?? "this-run";
    savedByRule.set(d.compiled.rule.name, saved);
    if (result && result.status !== "invalid") result.saved = saved;
  }
  for (const report of ruleReports) report.saved = savedByRule.get(report.rule) ?? "this-run";
  return { decideResults, heldItems, waitingDecisions };
}

/** Verify mode, after verify: the plan lands, not the as-built changeset. */
/** What a decision that beat a kept none rule says: the cards it took from the rule (#1896), the first few named. */
export function overrodeNoneNote(o: { by: string; cards: string[] } | undefined): string | null {
  if (!o?.cards.length) return null;
  const shown = o.cards.slice(0, 10).join(", ");
  return (
    `${o.cards.length} card(s) the kept none rule '${o.by}' covers were decided by this item instead (an explicit decision on named cards or files beats a kept none rule): ${shown}` +
    `${o.cards.length > 10 ? `, and ${o.cards.length - 10} more` : ""}. The rule still holds every other card it covers.`
  );
}

/** A decision of the call that waits: its files changed since the run was read, so what it decided on may no longer be the code (#2670). */
export interface WaitingDecision {
  /** Which list of the call it is in, and its place there. */
  in: "decide" | "acceptLinks" | "acceptDeletes" | "reject";
  index: number;
  /** The cards (or links, or elements) of the item that wait; the item's others apply. */
  cards: string[];
  files: string[];
}
