/**
 * Reading aid for a `since` run (#1910): the cards for private helpers/methods and for test cases of
 * an element the model already holds are folded into one card under that element, "N helpers/tests
 * of X changed", whose `members` are the full cards, evidence and all.
 *
 * This only collapses reading. Every symbol stays in the group with the card it would have had, any
 * of them can still be opened, decided or rejected by its own cardId (view and decide read the
 * run's cards, never the groups), and nothing is hidden, staged or decided here (founding rule:
 * agents interpret everything). Which element a symbol belongs under is evidence read from the
 * model's source references, a way to group the page and not a rule for how to model the symbol.
 */
import path from "node:path";
import { toKebabCase } from "../utils/id-generator.js";
import { TEST_PATH } from "./cards/routes.js";
import { TEST_CASE_LABEL, TEST_SUITE_LABEL } from "./cards/test-cases.js";
import type { UndecidedCard } from "./extraction-plan.js";
import { testedStem } from "./extraction-plan.js";
import { normFile } from "./triage.js";

/** What grouping needs of a model element: its id and the code its source reference names. */
export interface HeldElement {
  id: string;
  locations: Array<{ file: string; symbol?: string }>;
}

/** A group needs at least this many cards: one card is read as it is. */
const MIN_GROUP = 2;

function isTest(card: UndecidedCard): boolean {
  return card.label === TEST_CASE_LABEL || card.label === TEST_SUITE_LABEL || (!!card.file && TEST_PATH.test(normFile(card.file)));
}

function isHelper(card: UndecidedCard): boolean {
  return card.visibility === "private" || card.visibility === "local";
}

function stemOf(file: string): string {
  return toKebabCase(path.posix.basename(file).replace(/\.[^.]+$/, ""));
}

/**
 * The element a card sits under, when the model holds one for it. A helper: the element of its
 * class (`owner`), or one whose source symbol is the card's enclosing symbol, or else the only
 * element sourced to its file. A test: the only element sourced to the file its test file is named
 * after (`orders.test.ts` is of `orders.ts`). Null when none, or when more than one fits: it stays
 * its own card.
 */
function holderOf(card: UndecidedCard, byFile: Map<string, HeldElement[]>, byStem: Map<string, Set<string>>): string | null {
  const file = card.file ? normFile(card.file) : null;
  if (isTest(card)) {
    const stem = file ? testedStem(file) : null;
    const files = stem ? [...(byStem.get(toKebabCase(stem)) ?? [])] : [];
    const held = new Set(files.flatMap((f) => (byFile.get(f) ?? []).map((e) => e.id)));
    return held.size === 1 ? [...held][0] : null;
  }
  if (!isHelper(card) || !file) return null;
  if (card.owner) return card.owner;
  const inFile = byFile.get(file) ?? [];
  const enclosing = inFile.filter((e) =>
    e.locations.some((l) => l.file === file && l.symbol && (card.symbol.startsWith(`${l.symbol}.`) || card.symbol.startsWith(`${l.symbol}#`)))
  );
  if (enclosing.length === 1) return enclosing[0].id;
  return inFile.length === 1 ? inFile[0].id : null;
}

export interface FoldedCards {
  /** The cards with each element's helpers and tests folded into one group card, at the place of its first member. */
  cards: UndecidedCard[];
  /** How many group cards, and how many cards they hold. */
  groups: number;
  folded: number;
}

/**
 * Fold the cards of private helpers and tests of an element the model holds into one card per
 * element. Cards the model already names (`modelled`) are left as they are.
 */
export function foldHelperCards(cards: UndecidedCard[], elements: Iterable<HeldElement>): FoldedCards {
  const byFile = new Map<string, HeldElement[]>();
  const byStem = new Map<string, Set<string>>();
  for (const e of elements) {
    for (const file of new Set(e.locations.map((l) => normFile(l.file)))) {
      if (TEST_PATH.test(file)) continue;
      (byFile.get(file) ?? byFile.set(file, []).get(file)!).push(e);
      (byStem.get(stemOf(file)) ?? byStem.set(stemOf(file), new Set()).get(stemOf(file))!).add(file);
    }
  }
  const members = new Map<string, UndecidedCard[]>();
  const holderFor = new Map<string, string>();
  for (const card of cards) {
    if ((card as { modelled?: string }).modelled) continue;
    const holder = holderOf(card, byFile, byStem);
    if (!holder) continue;
    holderFor.set(card.cardId, holder);
    (members.get(holder) ?? members.set(holder, []).get(holder)!).push(card);
  }
  const out: UndecidedCard[] = [];
  const placed = new Set<string>();
  let groups = 0;
  let folded = 0;
  for (const card of cards) {
    const holder = holderFor.get(card.cardId);
    const held = holder ? members.get(holder)! : [];
    if (!holder || held.length < MIN_GROUP) {
      out.push(card);
      continue;
    }
    if (placed.has(holder)) continue;
    placed.add(holder);
    groups++;
    folded += held.length;
    out.push(groupCard(holder, held));
  }
  return { cards: out, groups, folded };
}

function groupCard(element: string, held: UndecidedCard[]): UndecidedCard {
  const tests = held.filter(isTest).length;
  const helpers = held.length - tests;
  const files = new Set(held.map((c) => c.file));
  const summary =
    `${held.length} helpers/tests of ${element} changed` +
    ` (${[helpers ? `${helpers} helper${helpers === 1 ? "" : "s"}` : "", tests ? `${tests} test${tests === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ")}).`;
  return {
    cardId: `group:${element}`,
    kind: "group",
    label: "HelpersOf",
    symbol: element,
    ...(held.some((c) => c.changedInRange) ? { changedInRange: true as const } : {}),
    file: files.size === 1 ? [...files][0] : null,
    lines: null,
    qualifiedName: element,
    candidates: [],
    reason: summary,
    summary,
    element,
    members: held,
    memberNote:
      "A reading aid: the cards of these symbols are listed in members, each with its own evidence and cardId. Open, decide or reject any of them by that cardId; " +
      "nothing here is decided, hidden or staged for them.",
  };
}
