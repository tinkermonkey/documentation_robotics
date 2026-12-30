/**
 * How each `decide` item of a codebase_extract call fared, worked out from the plan its rules and card decisions made:
 * what it staged, recorded or left waiting, what it needs, and which items are held for the agent to confirm.
 */

import { requiredAttributesFor } from "../../utils/required-attributes.js";
import { type SkipReason } from "../../analyzers/decision-rules.js";
import { type ExtractedSymbol } from "../../analyzers/cards/extract.js";
import { suggestionFor } from "../../analyzers/suggestion.js";
import { decisionKey, extractedElementId, sourceSymbolOf, type ElementPlan, type PlannedElement } from "../../analyzers/extraction-plan.js";
import { PROJECT_RULES_FILE, type CompiledRule } from "../../analyzers/project-rules.js";
import { normFile } from "../../analyzers/triage.js";
import type { ChangesetGraph } from "../../core/changeset-graph.js";
import { type AppliedDecisions } from "./codebase-extract-apply.js";
import type { CarriedEdits } from "./codebase-extract-carry.js";
import { ownersOfSymbols } from "./codebase-extract-reject.js";
import { heldMessage, ruleNameNote, cardsBeyondView, cardRuleName, type CompiledDecide, type DecideResult, type RuleReport, type RuleSaved, type SkippedCards } from "./codebase-extract-decide.js";

/** One file's added elements that sit beside the same elements of their type: `added` by this call, `beside` in the model or changeset. */
export interface SameFileRow {
  file: string;
  beside: string[];
  added: Array<{ id: string; symbol: string }>;
}

/** How many ids a same-file row names on each side in an answer; `list: "sameFile"` has them all. */
const SAME_FILE_IDS = 3;

/** How many added elements one row holds, so that a page of `list: "sameFile"` has a bounded size however large the file is. */
const SAME_FILE_ROW_ADDED = 10;

/** What to do about an element this call staged beside one of its type. */
const SAME_FILE_NEXT =
  "Of the elements this call's items stage: each added one is in a file where the model already has the beside ones, of its type (the only one there, or one whose name extends its own, or the other way round). " +
  "If an added one is another location of a beside one, not a second element, model_update the beside one with addSourceLocation: {file: the row's file, symbol: the added one's symbol} and unstage the add " +
  "(sourceFile and sourceSymbol would replace the locations it has). Two elements in one file are legitimate.";

/**
 * The elements the call's items stage beside one of their type in the same file (#2089), each file said once with its neighbours
 * however many cards the call decided there (#2589, #2705): the most added first. A file with more than {@link SAME_FILE_ROW_ADDED}
 * of them has a row for each such run of them, and one with two sets of neighbours a row for each.
 *
 * `apart` says a neighbour is surely another element than the card: a test sketch that stands for another test of the file, since a sketch
 * stands for one test (#2774). It is left out of the row, and an element with no other neighbour has none.
 */
export function sameFileByFile(
  decided: CompiledDecide,
  plan: Pick<ElementPlan, "adds" | "byRule">,
  apart?: (beside: string, card: { file: string; symbol: string }) => boolean
): SameFileRow[] {
  const rules = [...decided.rules.map((d) => d.compiled.rule.name), ...[...decided.byCard.values()].map((d) => cardRuleName(d.index))];
  const staged = new Set(rules.flatMap((name) => plan.byRule.get(name)?.staged ?? []));
  const rows = new Map<string, SameFileRow>();
  for (const a of plan.adds) {
    const file = a.symbol.card.file_path;
    if (!file || !a.sameFile?.length || !staged.has(a.id)) continue;
    const card = { file, symbol: sourceSymbolOf(a.symbol) };
    const beside = a.sameFile.map((n) => n.id).filter((id) => !apart?.(id, card));
    if (!beside.length) continue;
    const key = [file, ...beside].join("\n");
    (rows.get(key) ?? rows.set(key, { file, beside, added: [] }).get(key)!).added.push({ id: a.id, symbol: sourceSymbolOf(a.symbol) });
  }
  return [...rows.values()]
    .sort((a, b) => b.added.length - a.added.length || a.file.localeCompare(b.file))
    .flatMap(({ file, beside, added }) => Array.from({ length: Math.ceil(added.length / SAME_FILE_ROW_ADDED) }, (_, i) => ({ file, beside, added: added.slice(i * SAME_FILE_ROW_ADDED, (i + 1) * SAME_FILE_ROW_ADDED) })));
}

/** A row as an answer lists it: its first ids, the rest counted. */
export function shortSameFileRow({ file, beside, added }: SameFileRow) {
  return {
    file,
    beside: beside.slice(0, SAME_FILE_IDS),
    ...(beside.length > SAME_FILE_IDS ? { besideMore: beside.length - SAME_FILE_IDS } : {}),
    added: added.slice(0, SAME_FILE_IDS),
    ...(added.length > SAME_FILE_IDS ? { addedMore: added.length - SAME_FILE_IDS } : {}),
  };
}

/** The `sameFile` part of a call's decide section, given the rows as the answer's length shows them. */
export function sameFileSection<L extends object>(rows: readonly SameFileRow[], listed: L, preview: boolean) {
  if (!rows.length) return {};
  const cut = rows.some((r) => r.added.length > SAME_FILE_IDS || r.beside.length > SAME_FILE_IDS);
  // A list call that names a range or a changeset previews again, without the decide items these rows are of.
  const all = preview
    ? ` For every id, call codebase_extract with preview: true, list: "sameFile" and no since or changeset (either one previews again, without these decide items).`
    : ` Call codebase_extract with list: "sameFile" for every id (the list is this call's: a later run replaces it).`;
  return {
    sameFile: {
      elements: rows.reduce((n, r) => n + r.added.length, 0),
      ...listed,
      // Not a note, which a compact answer leaves out: it is what to check.
      next: cut ? `${SAME_FILE_NEXT}${all}` : SAME_FILE_NEXT,
    },
  };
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
  /** What the decisions did to the run's symbols: which won each card, which are held, what waits. */
  applied: AppliedDecisions;
  /** The cards whose add lacks an attribute its type requires, or gives one the schema refuses. */
  invalidCards: ReadonlySet<string>;
  symbols: readonly ExtractedSymbol[];
  /** The code the plan's elements name (`file#symbol`), with the element that names it. */
  plannedAt: ReadonlyMap<string, string>;
  notElementKeys: ReadonlySet<string>;
  liveKeys: ReadonlySet<string>;
  /** The model with the changeset's changes, before this call's plan: the elements an item's symbol or name already has. */
  graph: ChangesetGraph;
  /** The changeset the call stages into, by name, and whether it is there yet. */
  changeset: { name: string; exists: boolean };
  /** The elements this call unstaged, as their cards were decided otherwise. */
  replaced: CarriedEdits["replaced"];
  /** The cards the agent was shown: a where item that covers others is held for confirm (#1941). */
  shownIds: ReadonlySet<string>;
  preview: boolean;
  heldForWarming: boolean;
  /** Which of a held item's symbols to list. */
  page: { offset: number; limit: number };
}

/** `, changeset: "x"` for a write call, so it goes into the extraction's changeset and not the active one. */
const into = (changeset: DecideOutcome["changeset"]) => (changeset.exists ? `, changeset: "${changeset.name}"` : "");

/** The calls that change an element a symbol already has (#2756). */
export function changeCalls(id: string, graph: ChangesetGraph, changeset: DecideOutcome["changeset"]): string {
  const element = graph.getElement(id);
  const unstage = element?.status === "added" && !element.alreadyInBase && changeset.exists;
  if (!changeset.exists) return `Change it with model_update {id: "${id}"} (no as-built '${changeset.name}' exists yet, so this stages into the active changeset, or writes the model when none is active).`;
  return `Change it with model_update {id: "${id}"${into(changeset)}}${unstage ? `, or take it out with changeset_unstage {elementId: "${id}"${into(changeset)}}` : ""}.`;
}

/** What a `card` that is no card says when an element names it, as a bare symbol or file#symbol (#2756). */
export function modelledNote(ref: string, graph: ChangesetGraph, changeset: DecideOutcome["changeset"]): string | null {
  const ids = [...graph.elements.values()]
    .filter((e) => e.status !== "deleted" && e.sourceReference?.locations?.some((l) => l.symbol === ref || `${normFile(l.file)}#${l.symbol}` === ref))
    .map((e) => e.id)
    .sort();
  return ids.length ? `'${ref}' has no card to decide: ${namedBy(ids)} it. ${changeThem(ids, graph, changeset)}` : null;
}

const namedBy = (ids: readonly string[]) => `${ids.join(", ")} already name${ids.length > 1 ? "" : "s"}`;

/** The calls for a symbol's element; of several, which one is meant is not this answer's to pick. */
const changeThem = (ids: readonly string[], graph: ChangesetGraph, changeset: DecideOutcome["changeset"]) =>
  ids.length > 1
    ? `Change the one you mean with model_update, sending its id${changeset.exists ? ` and changeset: "${changeset.name}"` : ""}.`
    : changeCalls(ids[0], graph, changeset);

/**
 * Says a staged add was given a name an element of its type already has, in the model, the changeset or this call, and how to make
 * them one (#2832). Its id was told apart from that one's, so nothing else says there are two.
 */
function sameNameNote(add: PlannedElement, sent: string, outcome: DecideOutcome, besides: string | undefined): string | null {
  const wanted = extractedElementId(add.layer, add.type, sent);
  // Of this call's own adds, the one told apart from another is the second: the first says nothing.
  const others = [...[...outcome.graph.elements.values()].filter((e) => e.status !== "deleted"), ...(add.id === wanted ? [] : outcome.plan.adds)];
  const twin = others.find((e) => e.id !== add.id && e.id !== besides && e.layer === add.layer && e.type === add.type && (e.id === wanted || extractedElementId(e.layer, e.type, e.name) === wanted));
  if (!twin) return null;
  const locationOf = (e: { sourceReference?: PlannedElement["sourceReference"] }) => e.sourceReference?.locations?.[0];
  const there = locationOf(twin);
  const here = locationOf(add);
  const said = `${twin.id}${there ? ` (${there.file}${there.symbol ? `#${there.symbol}` : ""})` : ""} already has the name '${twin.name}'`;
  if (outcome.preview) {
    // An element only this call would add can't be named until it is staged.
    const how = outcome.graph.getElement(twin.id)
      ? `send {card, element: "${twin.id}"} instead of as and name`
      : `stage the other item first, then send {card, element: "${twin.id}"}`;
    return `${said}, and this would stage a second element of its type, ${add.id}. If this code is that element, ${how}; send the item as it is when they are two.`;
  }
  const target = into({ ...outcome.changeset, exists: true });
  return (
    `${said}, and this staged a second element of its type, ${add.id}. If they are one element: changeset_unstage {elementId: "${add.id}"${target}}, then model_update {id: "${twin.id}"${target}` +
    `${here ? `, addSourceLocation: {file: "${here.file}", symbol: "${here.symbol}"}` : ""}} (sourceFile and sourceSymbol instead when its code moved here). Two elements of one name are fine when the code has two.`
  );
}

/** How many symbols a skipped entry names; the rest are counted. */
export const SKIPPED_SHOWN = 20;

/** How many modelled symbols a skipped entry names an element for. */
const MODELLED_NAMED = 3;

/** Skips of a card that another item or rule of the call decided. */
const ANOTHERS: ReadonlySet<SkipReason> = new Set(["decided-by-name", "same-decision", "narrower-group"]);

/** Skips that need no attention: the card already has its answer, and the item said nothing else about it. */
export const QUIET_SKIPS: ReadonlySet<SkipReason> = new Set(["modelled", "recorded", "same-decision"]);

/** Whether an applied item is listed for the agent to read: it says something, or skipped cards for a reason worth knowing (#2629). */
export function decisionNeedsAttention(r: DecideResult): boolean {
  return !!r.warnings?.length || !!r.notes?.length || !!r.skipped?.some((s) => !QUIET_SKIPS.has(s.reason));
}

/** What to do about the cards a decision skipped, by why it did. */
const SKIP_NEXT: Record<Exclude<SkipReason, "waiting" | "held" | "untouched">, string> = {
  "decided-by-name": "An item of this call names the card: its own result says what became of it.",
  "narrower-group": "A narrower decision covers them (by): one whose cards are all among this one's, or an item of the call over a kept rule with the same cards. An item's own result says whether it decided them. To decide one otherwise, name it with card.",
  shared: "They stay open: the decisions in by cover them too, disagree with this one, and neither is narrower. Decide each with card, or narrow one of the items.",
  "same-decision": "Another decision that says the same took them (by). Nothing to do.",
  "label-default": "They stay open: their only suggestion is their label's default type, which a sweep takes only when it asks for it (where.suggestedBy: \"^label-default:\"). Read them and decide.",
  "nothing-to-take": "They stay open: they carry no single suggestion to take. Decide each with a layer.type, or none.",
  "not-typable": "They stay open: a route nothing in the graph handles takes no type from a rule. Read the code, then name it with card or model_add it.",
  "needs-attributes": "They stay open as needs-attributes cards. Send the item again with attributes.",
  "invalid-attributes": "They stay open: the schema refuses an attribute sent. Send the item again with a value it accepts.",
  modelled: "An element already names each. Change it with model_update.",
  recorded: "Recorded earlier as not an element. clearRejected takes that back.",
  "not-staged": "They stay open: an element that may be the same one is on the card. Read the card, then name it with card, as a new element (separate: true when the element lost the symbol) or with element for the one it is.",
  "outside-layers": "The type is in a layer this run does not cover. Run without layers, or with its layer.",
};

/** For each rule of the call, the cards it matched and did not decide, grouped by why; cards that wait, are held or are outside the range are counted apart. */
function skippedByRule(outcome: DecideOutcome): (rule: string) => SkippedCards[] {
  const { applied, plan, notElementKeys, liveKeys, invalidCards, sentInvalidByRule } = outcome;
  const owners = ownersOfSymbols([outcome.graph]);
  const symbolOf = new Map(outcome.symbols.map((s) => [s.card.id, s] as const));
  const addIds = new Set(plan.adds.map((a) => a.id));
  const openCards = new Set(plan.undecided.map((c) => c.cardId));
  const candidates = new Map<string, Array<{ card: string; reason: SkipReason | null; by?: string[] }>>();
  const note = (rule: string, card: string, reason: SkipReason | null, by?: string[]) =>
    (candidates.get(rule) ?? candidates.set(rule, []).get(rule)!).push({ card, reason, ...(by ? { by } : {}) });
  for (const s of applied.skips) note(s.rule, s.card, s.reason, s.by);
  for (const [card, r] of applied.resolved) if (r.wonBy && !r.held) note(r.wonBy, card, null);
  return (rule) => {
    const got = plan.byRule.get(rule);
    const none = new Set((got?.none ?? []).map((n) => decisionKey(n.file, n.symbol)));
    const waiting = new Set((applied.waiting.get(rule) ?? []).map((s) => s.card.id));
    const groups = new Map<string, SkippedCards>();
    /** The first modelled symbols, each with the element that names it (#2756). */
    const named: string[] = [];
    for (const c of candidates.get(rule) ?? []) {
      const s = symbolOf.get(c.card);
      if (!s || waiting.has(c.card) || c.reason === "untouched" || c.reason === "held") continue;
      const key = decisionKey(s.card.file_path ?? null, sourceSymbolOf(s));
      const element = plan.elementOf.get(s.qualifiedName);
      if (element && got?.updated.includes(element)) continue;
      let reason = c.reason;
      if (liveKeys.has(key) || (element && !addIds.has(element))) reason = "modelled";
      else if (notElementKeys.has(key)) reason = "recorded";
      else if (reason === null) {
        if (none.has(key) || element) continue;
        reason = invalidCards.has(c.card) ? (sentInvalidByRule.get(rule)?.length ? "invalid-attributes" : "needs-attributes") : openCards.has(c.card) ? "not-staged" : "outside-layers";
      }
      if (reason === "waiting") continue;
      const by = reason === c.reason ? (c.by ?? []) : [];
      const id = `${reason}\0${by.join("\0")}`;
      const group = groups.get(id) ?? groups.set(id, { reason, count: 0, symbols: [], ...(by.length ? { by } : {}), next: SKIP_NEXT[reason] }).get(id)!;
      group.count++;
      const symbol = `${s.card.file_path ?? ""}#${sourceSymbolOf(s)}`;
      if (group.symbols.length < SKIPPED_SHOWN) group.symbols.push(symbol);
      if (reason === "modelled" && named.length < MODELLED_NAMED) {
        const ids = owners(key);
        const by = ids.length ? ids.join(", ") : element;
        if (by) named.push(`${symbol} is ${by}`);
        if (named.length) group.next = `${SKIP_NEXT.modelled} ${named.join("; ")}.`;
      }
    }
    return [...groups.values()].sort((a, b) => Number(QUIET_SKIPS.has(a.reason)) - Number(QUIET_SKIPS.has(b.reason)) || b.count - a.count);
  };
}

/** The results of a rule item that did nothing: held for confirm, or refused for its attributes. */
export const UNAPPLIED: ReadonlySet<string> = new Set(["held", "needs-attributes", "invalid-attributes"]);

/** Each item's result, in the call's order, with the decisions that wait and the items held. Says on each rule report where its rule lives. */
export function decideResultsOf(outcome: DecideOutcome) {
  const { decided, plan, fileRules, ruleReports, needsAttributesByRule, sentInvalidByRule, retiredByRule, applied, notElementKeys, liveKeys, shownIds, preview, heldForWarming, page } = outcome;
  const reportedSomething = (r: RuleReport) => r.notElements + r.staged + (r.updated ?? 0) + (r.relationships ?? 0) + (r.untouched ?? 0) > 0;
  const waitingDecisions: WaitingDecision[] = [];
  const decideResults: DecideResult[] = [...decided.problems];
  const symbolOfCard = new Map(outcome.symbols.map((x) => [x.card.id, `${x.card.file_path ?? ""}#${sourceSymbolOf(x)}`] as const));
  /** The decide items held, each with how many symbols it covers beyond the agent's view. */
  const heldItems = new Map<number, number>();
  const skippedOf = skippedByRule(outcome);
  const owners = ownersOfSymbols([outcome.graph]);
  /** The elements this call unstaged for a `none`, by the symbol: with another element naming it, nothing else records the decision. */
  const unstaged = new Map(outcome.replaced.filter((r) => r.by === "none").map((r) => [decisionKey(normFile(r.file), r.symbol), r] as const));
  const unstagedNote = (gone: CarriedEdits["replaced"]) => {
    const listed = gone.slice(0, MODELLED_NAMED).map((r) => {
      const others = owners(decisionKey(normFile(r.file), r.symbol));
      const also = others.length
        ? ` ${others.join(", ")} also names ${r.symbol}, so it is not recorded as not an element; if it isn't that either, take the location off with model_update {id: "${others[0]}"${into(outcome.changeset)}, removeSourceLocation: {file: "${r.file}", symbol: "${r.symbol}"}}.`
        : "";
      return `${preview ? "Would unstage" : "Unstaged"} ${r.id}${r.kept ? " (only this location: it names other code too)" : ""}.${also}`;
    });
    return `${listed.join(" ")}${gone.length > listed.length ? ` carried.replaced lists all ${gone.length}.` : ""}`;
  };
  // What a type requires, and the item's attributes: what a needs-attributes card lacks (#1380).
  const NEEDS = (n: number, as: string) =>
    `${n} card(s) it covers need attributes the code can't give for ${as}: they are needs-attributes cards, not staged. ` +
    "Send the item again with attributes (requiredAttributes says what the type requires and the values each takes).";
  const required = (as: string) => {
    const attrs = requiredAttributesFor([as]);
    return Object.keys(attrs).length ? { requiredAttributes: attrs } : {};
  };
  const updatable = new Set(plan.suggestedUpdates.map((u) => decisionKey(u.symbol.card.file_path ?? null, sourceSymbolOf(u.symbol))));
  const symbolAt = new Map(outcome.symbols.map((x) => [x.card.id, x] as const));
  const inFile = new Set(fileRules.map((f) => f.rule.name));
  /** A held or refused item that would replace a kept rule: that rule is not changed, and did not run beside it. */
  const standsAside = (name: string) =>
    inFile.has(name) ? [`The kept rule '${name}' it would replace is unchanged in ${PROJECT_RULES_FILE}, but decided nothing in this run: cards it holds show as open here, and are its again in the next run`] : [];
  for (const d of decided.rules) {
    const r = d.compiled.rule;
    const skipped = skippedOf(r.name);
    const beyond = r.where ? cardsBeyondView(applied.covered.get(r.name) ?? [], shownIds) : [];
    const coverage = beyond.length ? { beyondView: beyond.length, inView: Math.max((applied.covered.get(r.name)?.size ?? 0) - beyond.length, 0) } : {};
    // A where item that covers cards no answer of this run listed is held, and only it (#1941, #2552).
    if (applied.held.has(r.name)) {
      const symbols = beyond.map((id) => symbolOfCard.get(id) ?? id).sort();
      const listed = symbols.slice(page.offset, page.offset + page.limit);
      heldItems.set(d.index, symbols.length);
      decideResults.push({
        index: d.index,
        status: "held",
        hold: "beyond-view",
        rule: r.name,
        as: r.as,
        reason: `covers ${beyond.length} card(s) no answer of this run listed to you: nothing it covers was decided`,
        ...coverage,
        matched: applied.covered.get(r.name)?.size ?? 0,
        staged: 0,
        notElements: 0,
        symbols: listed,
        symbolsPage: { total: symbols.length, offset: page.offset, returned: listed.length },
        ...(skipped.length ? { skipped } : {}),
        ...(standsAside(r.name).length ? { warnings: standsAside(r.name) } : {}),
      });
      continue;
    }
    const found = ruleReports.find((x) => x.rule === r.name);
    const report = found && reportedSomething(found) ? found : undefined;
    const needs = needsAttributesByRule.get(r.name) ?? 0;
    const retired = retiredByRule.get(r.name)?.length ?? 0;
    // The open cards it covers whose files changed since the run was read: they wait, and its others apply (#2670).
    // A symbol an element names waits when the run had an update to suggest for it, or when the item covers nothing else.
    const waitingOf = (counts: (key: string) => boolean) => (applied.waiting.get(r.name) ?? []).flatMap((x) => {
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
    // Nothing it covers could be staged: the type needs attributes the code can't give. Refused, in a preview and in the call alike
    // (#2560), whatever it matched outside the range.
    const did = (report?.notElements ?? 0) + (report?.staged ?? 0) + (report?.updated ?? 0) + (report?.relationships ?? 0);
    if (!did && needs && !retired) {
      const sent = sentInvalidByRule.get(r.name) ?? [];
      decideResults.push({
        index: d.index,
        status: sent.length ? "invalid-attributes" : "needs-attributes",
        rule: r.name,
        as: r.as,
        reason: sent.length ? `nothing it covers was staged: ${sent.join("; ")}` : "nothing it covers was staged: the type needs attributes the item doesn't give",
        warnings: [NEEDS(needs, r.as), ...standsAside(r.name)],
        ...(skipped.length ? { skipped } : {}),
        ...(report?.untouched ? { untouched: report.untouched } : {}),
        ...required(r.as),
        ...(d.keep ? { kept: false } : {}),
      });
      continue;
    }
    // A none item whose only effect was to unstage an element another also names (#2761): applied, not a miss.
    // Not the cards another item took: this one unstaged nothing for them.
    const its = [...applied.skips.filter((x) => x.rule === r.name && !ANOTHERS.has(x.reason)).map((x) => x.card), ...[...applied.resolved].filter(([, x]) => x.wonBy === r.name && !x.held).map(([card]) => card)];
    const took = [...new Set(its)].flatMap((id) => {
      const s = symbolAt.get(id);
      const gone = s && r.as === "none" ? unstaged.get(decisionKey(normFile(s.card.file_path ?? null), sourceSymbolOf(s))) : undefined;
      return gone ? [gone] : [];
    });
    if (!did && !needs && !retired && took.length) {
      decideResults.push({
        index: d.index,
        status: preview ? "would-apply" : d.keep ? "kept" : "applied",
        rule: r.name,
        as: r.as,
        matched: took.length,
        staged: 0,
        notElements: 0,
        warnings: [unstagedNote(took)],
        ...(skipped.length ? { skipped } : {}),
        ...(d.keep && !preview ? { kept: true } : {}),
      });
      continue;
    }
    // An item that beat a kept none rule lists the cards it took from it (#1896).
    const overrodeKept = overrodeNoneNote(applied.overrodeNone.get(r.name));
    if (!report && !needs && !retired) {
      decideResults.push({
        index: d.index,
        status: "no-match",
        rule: r.name,
        as: r.as,
        reason: r.relationship
          ? "covers no relationship this run would stage or has staged"
          : skipped.some((x) => !QUIET_SKIPS.has(x.reason))
            ? "decided none of the cards it covers: skipped says why"
            : "covers no undecided card and no update to an element the model has",
        ...(skipped.length ? { skipped } : {}),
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
    const nameNote = d.named ? ruleNameNote(d.named, found ? (plan.byRule.get(r.name)?.staged ?? []) : []) : null;
    // An item that matched only symbols the range did not touch stages and records nothing: not "applied" (#2097, #2183).
    const matchedNow = (report?.notElements ?? 0) + (report?.staged ?? 0) + (report?.updated ?? 0);
    // One that also covers changed cards it passed over says that, not that all it matched was unchanged (#2761).
    const idle = !matchedNow && !report?.relationships && (report?.untouched ?? 0) > 0 && !needs && !retired;
    const waits = idle && waitingCards.length > 0;
    const passedOver = idle && !waits && skipped.some((x) => !QUIET_SKIPS.has(x.reason));
    const onlyUntouched = idle && !waits && !passedOver;
    decideResults.push({
      index: d.index,
      status: waits ? "waiting" : passedOver ? "no-match" : onlyUntouched ? "matched-untouched" : preview ? "would-apply" : d.keep ? "kept" : "applied",
      rule: r.name,
      as: r.as,
      ...(waits ? { reason: `${waitingCards.length} card(s) it covers wait: their files changed since the run they are cards of was read` } : {}),
      ...(passedOver ? { reason: "decided none of the cards it covers: skipped says why" } : {}),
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
      ...coverage,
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
      ...(skipped.length ? { skipped } : {}),
      ...(needs || overrodeKept || nameNote || took.length
        ? {
            warnings: [
              ...(needs ? [NEEDS(needs, r.as)] : []),
              ...(overrodeKept ? [overrodeKept] : []),
              ...(nameNote ? [nameNote] : []),
              ...(took.length ? [unstagedNote(took)] : []),
            ],
          }
        : {}),
      ...(needs ? required(r.as) : {}),
      ...(d.keep && !preview ? { kept: true } : {}),
    });
  }
  const takesSuggestion = (cardId: string) => {
    const symbol = symbolAt.get(cardId);
    const suggested = symbol && suggestionFor(symbol);
    return !!suggested && suggested.as !== "narrow";
  };
  const stillUndecided = new Map(plan.undecided.map((c) => [c.cardId, c] as const));
  for (const d of decided.byCard.values()) {
    const got = plan.byRule.get(cardRuleName(d.index));
    const needs = needsAttributesByRule.get(cardRuleName(d.index)) ?? 0;
    const sentBad = sentInvalidByRule.get(cardRuleName(d.index)) ?? [];
    const done = (got?.staged.length ?? 0) + (got?.updated.length ?? 0) + (got?.none.length ?? 0);
    // Staged beside the element the plan has for the symbol: said, with the item that stages that one (#2534).
    const inPlan = d.card.planned ?? outcome.plannedAt.get(decisionKey(normFile(d.card.file), d.card.symbol));
    const planned = inPlan && got?.staged.length && got.staged[0] !== inPlan ? inPlan : undefined;
    // A card for a symbol that probably moved, decided without element: held, with the element the model has offered (#2381).
    const movedFrom = !done && !d.element && d.decision.kind !== "none" ? stillUndecided.get(d.card.cardId)?.movedFrom : undefined;
    const key = decisionKey(normFile(d.card.file), d.card.symbol);
    const gone = !done && d.decision.kind === "none" ? unstaged.get(key) : undefined;
    if (gone) {
      decideResults.push({ index: d.index, status: preview ? "would-apply" : "applied", as: d.decision.kind, warnings: [unstagedNote([gone])] });
      continue;
    }
    const add = d.name && got?.staged.length ? plan.adds.find((a) => a.id === got.staged[0]) : undefined;
    const sameName = add ? sameNameNote(add, d.name!, outcome, planned) : null;
    const holders = done ? [] : owners(key);
    const warnings = !done
      ? []
      : [
          ...(applied.overrodeNone.get(cardRuleName(d.index)) ? [overrodeNoneNote(applied.overrodeNone.get(cardRuleName(d.index)))!] : []),
          ...(planned ? [`the plan's element for ${d.card.symbol} is ${planned}, and this staged another: if it is the planned one, unstage this add and decide the card with element: "${planned}"`] : []),
          ...(sameName ? [sameName] : []),
        ];
    decideResults.push({
      index: d.index,
      status: done ? (preview ? "would-apply" : "applied") : movedFrom ? "held" : sentBad.length ? "invalid-attributes" : needs ? "needs-attributes" : "no-match",
      ...(movedFrom ? { hold: "moved-symbol" as const } : {}),
      as: d.decision.kind === "type" ? `${d.decision.layer}.${d.decision.type}` : d.decision.kind,
      ...(got?.staged.length ? { id: got.staged[0], staged: 1 } : got?.updated.length ? { id: got.updated[0], updated: 1 } : {}),
      ...(got?.none.length ? { notElements: 1 } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(done
        ? {}
        : {
            reason: movedFrom
              ? `${d.card.symbol} may be ${movedFrom.map((m) => m.id).join(" or ")} moved (the model has it in ${movedFrom[0].file}, where the code no longer has it), so nothing was staged: ` +
                `send {card, element: "${movedFrom[0].id}"} instead of as to give that element this location, or, if this is a separate symbol, send the same item with separate: true to stage it as an element of its own`
              : sentBad.length
              ? `${d.card.symbol} was not staged: ${sentBad.join("; ")}. Send the item again with a value the schema accepts ` +
                "(requiredAttributes says what the type requires and the values each takes)"
              : needs
              ? `${d.card.symbol} needs attributes the code can't give for that type: it is a needs-attributes card. Send the item again with attributes ` +
                "(requiredAttributes says what the type requires and the values each takes)"
              : holders.length && !stillUndecided.has(d.card.cardId)
              ? `${d.card.symbol} has no card to decide: ${namedBy(holders)} it, so this item changed nothing. ${changeThem(holders, outcome.graph, outcome.changeset)}`
              : d.decision.kind === "suggestion" && !takesSuggestion(d.card.cardId)
              ? `${d.card.symbol} carries no single suggestion to take: decide it with a layer.type, or none`
              : stillUndecided.has(d.card.cardId)
              ? `${d.card.symbol} is still an undecided card (${stillUndecided.get(d.card.cardId)!.kind}) but this item did not decide it: the type is in a layer this run does not cover, another element names its code${holders.length ? ` (${holders.join(", ")})` : ""}, or the range did not change it. ` +
                "Run without layers (or with its layer), or leave since out, and send the item again"
              : `${d.card.symbol} is no longer an undecided card of this run: it has a recorded decision (clearRejected takes one back)`,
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
    // One held or refused is written nowhere and applied to nothing.
    if (!result || UNAPPLIED.has(result.status)) {
      savedByRule.delete(d.compiled.rule.name);
      continue;
    }
    const keeps = d.keep;
    const saved: RuleSaved = keeps ? (preview || heldForWarming ? "would-save" : "rules-file") : savedByRule.get(d.compiled.rule.name) ?? "this-run";
    savedByRule.set(d.compiled.rule.name, saved);
    result.saved = saved;
  }
  for (const report of ruleReports) {
    const saved = savedByRule.get(report.rule);
    if (saved) report.saved = saved;
  }
  return { decideResults, heldItems, waitingDecisions };
}

/** How many recorded rules the answer describes; the rest are counted. */
const RECORDED_SHOWN = 10;

/**
 * What the call's items leave behind for later runs, what each covers and how to undo it (#2305): a none item is recorded for this
 * worktree symbol by symbol, and a kept item is a rule in the project's file.
 */
export function whatWasRecorded(decided: CompiledDecide, results: readonly DecideResult[], /** The kept items whose rule the file held under another name. */ heldAs: ReadonlyMap<string, string> = new Map(), /** Whether a kept item of the call, a reject included, changed the file. */ fileWritten = false): Record<string, unknown> {
  const resultAt = new Map(results.map((r) => [r.index, r] as const));
  const rows = decided.rules.flatMap(({ index, compiled }) => {
    const r = resultAt.get(index);
    return r ? [{ r, rule: compiled.rule }] : [];
  });
  const covers = ({ r, rule }: (typeof rows)[number]) => ({ index: r.index, rule: rule.name, covers: rule.where ?? rule.relationship });
  const cards = [...decided.byCard.values()].flatMap(({ index, card }) => {
    const r = resultAt.get(index);
    return r?.status === "applied" && r.notElements ? [{ index, covers: { card: `${card.file ?? ""}#${card.symbol}` }, symbols: 1 }] : [];
  });
  const listed = <T>(items: T[]) => ({ items: items.slice(0, RECORDED_SHOWN), ...(items.length > RECORDED_SHOWN ? { notListed: items.length - RECORDED_SHOWN } : {}) });
  const kept = rows.filter(({ r }) => r.kept);
  const local = rows.filter(({ r }) => r.status === "applied" && ((r.notElements ?? 0) > 0 || (r.relationships ?? 0) > 0));
  const keepsNone = local.filter(({ r }) => r.as === "none").length + cards.length;
  return {
    ...(local.length || cards.length
      ? {
          recorded: {
            ...listed([...cards, ...local.map((x) => ({ ...covers(x), ...(x.r.notElements ? { symbols: x.r.notElements } : {}), ...(x.r.relationships ? { relationships: x.r.relationships } : {}) }))].sort((a, b) => a.index - b.index)),
            // Not notes, which a compact answer leaves out: what a decision leaves behind is said in every answer.
            lasts: "Each symbol or relationship these items decided against now is recorded for this worktree, and later runs here leave it out; code added later is not covered.",
            undo: "clearRejected with the file#symbol (or source::predicate::target) to clear, or true for all of them.",
          },
        }
      : {}),
    ...(keepsNone
      ? {
          rulesFile:
            `${keepsNone} none item(s) were recorded as not elements for this worktree (not in git); ${PROJECT_RULES_FILE} was ${fileWritten ? "changed only by this call's keep: true items" : "not changed"}. ` +
            "keep: true on a where or relationship item writes it to that file for every later run and checkout.",
        }
      : {}),
    ...(kept.length
      ? {
          keptRules: {
            ...listed(kept.map((x) => ({ ...covers(x), rule: heldAs.get(x.rule.name) ?? x.rule.name }))),
            lasts: `In documentation-robotics/${PROJECT_RULES_FILE}: each rule applies to every symbol it covers, in later runs and other checkouts, code added later included.`,
            undo: "Remove the rule from that file.",
          },
        }
      : {}),
  };
}

/** How many of a held item's symbols an answer lists, unless limit says. */
export const DEFAULT_HELD_SYMBOLS = 50;

/** The part of an answer about its held items: what waits and why, and the call that lists more of the symbols of one with more than were listed (#2028). */
export function heldSection(heldItems: ReadonlyMap<number, number>, viewed: number, page: { offset: number; limit: number }, othersApplied: boolean) {
  if (!heldItems.size) return {};
  const { offset, limit } = page;
  const again = othersApplied ? "the same arguments, without the items that applied," : "the same arguments";
  const more = [...heldItems].flatMap(([index, total]) =>
    total > offset + limit
      ? [
          {
            index,
            total,
            // limit: 0 lists none: the call that lists them names a page size, so reading on always moves on (#2595).
            next: limit
              ? `Call codebase_extract with ${again} and offset: ${offset + limit} (limit: ${limit}) for the next held symbols of item ${index}.`
              : `Call codebase_extract with ${again} and offset: ${offset}, limit: ${DEFAULT_HELD_SYMBOLS} for the held symbols of item ${index}.`,
          },
        ]
      : []
  );
  return { held: { items: heldItems.size, message: heldMessage([...heldItems.keys()], viewed, othersApplied) }, ...(more.length ? { heldSymbols: more } : {}) };
}

/** What a decision that beat a kept none rule says: the cards it took from the rule (#1896), the first few named. */
export function overrodeNoneNote(o: { by: string; cards: string[] } | undefined): string | null {
  if (!o?.cards.length) return null;
  const shown = o.cards.slice(0, 10).join(", ");
  return (
    `${o.cards.length} card(s) the kept none rule '${o.by}' covers were decided by this item instead (a decision that names a card wins, then the narrower group, and an item of the call over a kept rule with the same cards): ${shown}` +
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

/** How many cards a kept-rule conflict names. */
const CONFLICT_SHOWN = 5;

/**
 * The open cards the project's own rules leave open: two that disagree and only partly overlap, or cover the same cards (#2660). An item
 * of the call has its own `skipped`; a conflict between kept rules alone has no result to be said on, so it is a warning of the run.
 */
export function keptRuleConflicts(applied: AppliedDecisions, decided: CompiledDecide, openCards: ReadonlySet<string>, symbols: readonly ExtractedSymbol[]): string[] {
  const inCall = new Set(decided.rules.map((r) => r.compiled.rule.name));
  const groups = new Map<string, { rules: string[]; cards: string[] }>();
  for (const s of symbols) {
    const between = applied.resolved.get(s.card.id)?.openBetween;
    if (!between || !openCards.has(s.card.id) || between.some((r) => inCall.has(r))) continue;
    const group = groups.get(between.join("\0")) ?? groups.set(between.join("\0"), { rules: between, cards: [] }).get(between.join("\0"))!;
    group.cards.push(`${s.card.file_path ?? ""}#${sourceSymbolOf(s)}`);
  }
  return [...groups.values()].map(
    ({ rules, cards }) =>
      `${cards.length} card(s) stay open because kept rules disagree on them and none is narrower (${rules.map((r) => `'${r}'`).join(", ")}): ${cards.slice(0, CONFLICT_SHOWN).join(", ")}` +
      `${cards.length > CONFLICT_SHOWN ? `, and ${cards.length - CONFLICT_SHOWN} more` : ""}. Decide each with card, or narrow a rule in ${PROJECT_RULES_FILE}.`
  );
}
