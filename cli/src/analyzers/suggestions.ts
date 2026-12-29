/**
 * Suggested relationships and deletions, and how the agent accepts them (#1492).
 *
 * Extraction derives links from CBM edges (a call, a usage, a test file's name) and notices elements
 * whose code is gone. Neither is a rule about how to model the code: each is a suggestion with its
 * evidence, and nothing is staged until the agent decides. The agent accepts suggestions in bulk, as
 * its own decision, by what they rest on (the edge, the predicate, the files, the resolution
 * confidence), so a bootstrap's relationship pass is a few calls and not thousands.
 */
import { minimatch } from "minimatch";
import type { CandidateDelete, PlannedRelationship } from "./extraction-plan.js";

/** What the agent accepts, as the `acceptLinks` items say it. */
export interface AcceptLinkItem {
  edge?: string | string[];
  predicate?: string | string[];
  files?: string | string[];
  source?: string;
  target?: string;
  minConfidence?: number;
  keys?: string[];
  all?: true;
  /** Why the agent accepts them: kept on each staged link's origin (#2252). */
  reason?: string;
}

export interface AcceptDeleteItem {
  evidence?: string | string[];
  files?: string | string[];
  ids?: string[];
  all?: true;
}

const list = (v: string | string[] | undefined): string[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

/** A suggested relationship's key, as a staged relationship's elementId spells it. */
export function linkKey(r: { source: string; predicate: string; target: string }): string {
  return `${r.source}::${r.predicate}::${r.target}`;
}

/** The CBM edge a suggestion rests on (`CALLS`, `TEST_FILE_NAME`), as `edge:` evidence names it. */
export function linkEdge(r: PlannedRelationship): string {
  return r.evidence?.kind.replace(/^edge:/, "") ?? r.edge;
}

/** Whether a file is named by a path, a folder or a glob (relative to the codebase root). */
export function fileMatches(file: string, patterns: string[]): boolean {
  const f = file.replace(/\\/g, "/");
  return patterns.some((p) => {
    const pat = p.replace(/\\/g, "/").replace(/^\.\//, "");
    return f === pat || f.startsWith(pat.endsWith("/") ? pat : `${pat}/`) || minimatch(f, pat, { dot: true });
  });
}

/** The files of the suggested link's source element's code (the caller's, for a test; the callee's, for an inverted predicate). */
export function linkFiles(r: PlannedRelationship): string[] {
  return r.evidence?.sourceFiles ?? [];
}

/**
 * What an acceptLinks item (or a linkFilter) is matched against: the facts of one suggested link, whether it is held as a
 * planned relationship (a run, accepting) or as the item a run's record lists (a read).
 */
interface LinkFacts {
  key: string;
  source: string;
  predicate: string;
  target: string;
  edge: string;
  files: string[];
  confidence?: number;
}

/**
 * Every condition of an item must hold; an item with none matches nothing. `all: true` alone is the explicit "every one"; beside
 * other conditions they narrow it, so an item never takes more than its conditions select (#2768).
 * With `ignoreConfidence` the minConfidence condition holds for every link (an item with only that condition matches every link): it is how an item is asked whether the other conditions
 * hold for a link that has no recorded confidence (#1977).
 */
function factsMatch(item: AcceptLinkItem, facts: LinkFacts, ignoreConfidence = false): boolean {
  let conditions = item.all ? 1 : 0;
  const check = (given: boolean, holds: () => boolean): boolean => {
    if (!given) return true;
    conditions++;
    return holds();
  };
  const edges = list(item.edge);
  const predicates = list(item.predicate);
  const files = list(item.files);
  return (
    check(!!edges, () => edges!.includes(facts.edge)) &&
    check(!!predicates, () => predicates!.includes(facts.predicate)) &&
    check(!!files, () => facts.files.some((f) => fileMatches(f, files!))) &&
    check(item.source !== undefined, () => facts.source === item.source) &&
    check(item.target !== undefined, () => facts.target === item.target) &&
    check(item.minConfidence !== undefined, () => ignoreConfidence || (facts.confidence !== undefined && facts.confidence >= item.minConfidence!)) &&
    check(!!item.keys, () => item.keys!.includes(facts.key)) &&
    conditions > 0
  );
}

function linkMatches(item: AcceptLinkItem, r: PlannedRelationship, ignoreConfidence = false): boolean {
  return factsMatch(item, { key: linkKey(r), source: r.source, predicate: r.predicate, target: r.target, edge: linkEdge(r), files: linkFiles(r), confidence: r.evidence?.confidence }, ignoreConfidence);
}

/** A suggested link as a run's record lists it (codebase_extract's suggestedLinkItem): enough to read it by the conditions acceptLinks takes. */
export interface ListedSuggestedLink {
  key: string;
  source: string;
  predicate: string;
  target: string;
  /** `edge:<the CBM edge>`. */
  by: string;
  evidence?: { sourceFiles?: string[]; confidence?: number };
}

/** The conditions of a link filter: those of an acceptLinks item that read (not `all`, not `reason`). */
export type LinkFilter = Omit<AcceptLinkItem, "all" | "reason">;

/** Whether a link filter has a condition to read by. */
export function linkFilterGiven(filter: LinkFilter): boolean {
  return !!(filter.edge || filter.predicate || filter.files || filter.source !== undefined || filter.target !== undefined || filter.minConfidence !== undefined || filter.keys);
}

function listedFacts(l: ListedSuggestedLink): LinkFacts {
  return { key: l.key, source: l.source, predicate: l.predicate, target: l.target, edge: l.by.replace(/^edge:/, ""), files: l.evidence?.sourceFiles ?? [], confidence: l.evidence?.confidence };
}

/**
 * The listed suggested links a filter covers: exactly the ones an acceptLinks item with the same conditions matches (the one rule
 * {@link linkMatches} holds). acceptLinks stages fewer: it leaves out a link with a conflict or an end the model lacks. `noConfidence` counts the links that meet the filter's other conditions
 * but record no resolution confidence, which is why a minConfidence matches none of them (#1977).
 */
export function suggestedLinkMatches(filter: LinkFilter, listed: readonly ListedSuggestedLink[]): { matched: ListedSuggestedLink[]; noConfidence: number } {
  const matched = listed.filter((l) => factsMatch(filter, listedFacts(l)));
  const noConfidence = filter.minConfidence !== undefined ? listed.filter((l) => listedFacts(l).confidence === undefined && factsMatch(filter, listedFacts(l), true)).length : 0;
  return { matched, noConfidence };
}

/**
 * The suggested links the items accept, and the items that matched none (so the agent hears about a mistyped one).
 * `noConfidence` says, for an item with minConfidence that matched nothing, how many links met its other conditions and have
 * no recorded confidence (a tests link inferred from a file's name has none): that, and not the threshold, is why it matched nothing (#1977).
 */
export function acceptedLinks(
  items: readonly AcceptLinkItem[],
  suggested: readonly PlannedRelationship[]
): {
  accepted: PlannedRelationship[];
  matched: number[];
  unmatched: number[];
  empty: number[];
  noConfidence: Array<{ index: number; links: number }>;
  /** Each accepted link's key to the reasons of the items that accepted it (#2252). */
  reasons: Map<string, string>;
} {
  const accepted = new Map<string, PlannedRelationship>();
  const reasons = new Map<string, string[]>();
  const matched = items.map(() => 0);
  const empty: number[] = [];
  const noConfidence: Array<{ index: number; links: number }> = [];
  items.forEach((item, i) => {
    if (!item.all && !item.edge && !item.predicate && !item.files && item.source === undefined && item.target === undefined && item.minConfidence === undefined && !item.keys) {
      empty.push(i);
      return;
    }
    for (const r of suggested) {
      if (!linkMatches(item, r)) continue;
      matched[i]++;
      accepted.set(linkKey(r), r);
      if (item.reason) {
        const given = reasons.get(linkKey(r)) ?? [];
        if (!given.includes(item.reason)) reasons.set(linkKey(r), [...given, item.reason]);
      }
    }
    if (matched[i] === 0 && item.minConfidence !== undefined) {
      const links = suggested.filter((r) => r.evidence?.confidence === undefined && linkMatches(item, r, true)).length;
      if (links) noConfidence.push({ index: i, links });
    }
  });
  return {
    accepted: [...accepted.values()],
    matched,
    unmatched: matched.flatMap((n, i) => (n === 0 && !empty.includes(i) ? [i] : [])),
    empty,
    noConfidence,
    reasons: new Map([...reasons].map(([key, given]) => [key, given.join("; ")])),
  };
}

/**
 * Why only its id takes a suggested delete, or undefined when any matching item does: an element the plan updates is probably
 * a rename (#1712), one whose symbol another file declares or has a card for may have moved (#2260, #2381), a test may have
 * been renamed (#2057), and one with a location still in the code may only need the other removed (#2317).
 */
export function idOnlyReason(d: CandidateDelete): "plannedUpdate" | "movedTo" | "renamedTo" | "otherLocations" | undefined {
  if (d.plannedUpdate) return "plannedUpdate";
  if (d.movedTo?.length) return "movedTo";
  if (d.renamedTo?.length) return "renamedTo";
  if (d.otherLocations?.length) return "otherLocations";
  return undefined;
}

/** Whether the item's conditions (evidence, files, ids; all alone is every candidate) hold for the candidate, before the id-only rule. */
function conditionsHold(item: AcceptDeleteItem, d: CandidateDelete): boolean {
  const evidence = list(item.evidence);
  const files = list(item.files);
  const given = !!item.all || !!evidence || !!files || !!item.ids;
  return given && (!evidence || evidence.includes(d.evidence)) && (!files || [d, ...(d.alsoGone ?? [])].some((gone) => fileMatches(gone.file, files))) && (!item.ids || item.ids.includes(d.id));
}

function deleteMatches(item: AcceptDeleteItem, d: CandidateDelete): boolean {
  if (idOnlyReason(d)) return !!item.ids && conditionsHold(item, d);
  return conditionsHold(item, d);
}

/**
 * The suggested deletes the items accept, and the ones an item's conditions hold for but only an id takes (heldBack, #2588): the
 * answer names those with the call that takes them, so `all: true` over likely renames never stages nothing without saying why.
 */
export function acceptedDeletes(
  items: readonly AcceptDeleteItem[],
  suggested: readonly CandidateDelete[]
): { accepted: CandidateDelete[]; matched: number[]; unmatched: number[]; empty: number[]; heldBack: CandidateDelete[] } {
  const accepted = new Map<string, CandidateDelete>();
  const heldBack = new Map<string, CandidateDelete>();
  const matched = items.map(() => 0);
  const empty: number[] = [];
  items.forEach((item, i) => {
    if (!item.all && !item.evidence && !item.files && !item.ids) {
      empty.push(i);
      return;
    }
    for (const d of suggested) {
      if (deleteMatches(item, d)) {
        matched[i]++;
        accepted.set(d.id, d);
      } else if (idOnlyReason(d) && conditionsHold(item, d)) heldBack.set(d.id, d);
    }
  });
  return {
    accepted: [...accepted.values()],
    matched,
    unmatched: matched.flatMap((n, i) => (n === 0 && !empty.includes(i) ? [i] : [])),
    empty,
    heldBack: [...heldBack.values()].filter((d) => !accepted.has(d.id)),
  };
}

/** How many suggestions rest on each value (`CALLS` 412, `TEST_FILE_NAME` 9), most first. */
export function tally<T>(items: readonly T[], by: (item: T) => string): Array<{ value: string; count: number }> {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(by(i), (counts.get(by(i)) ?? 0) + 1);
  return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}
