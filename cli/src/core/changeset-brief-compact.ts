/**
 * The compact brief — what `changeset_brief` returns by default.
 *
 * The full brief (`buildBrief`) lists every changed element with its attributes, every connection
 * with the other end's name and layer, every unwired connection, and the code each element touches.
 * On a real plan that is 55–420 KB, more than an agent's client takes in one result. The compact
 * brief keeps what a planning pass reads: counts, reach, gaps (one line each), intent (ids), drift,
 * and each changed element with its connections as `predicate → id` lines. A large plan (more than
 * LARGE_PLAN changed elements, a bootstrap) has its elements summarised by type instead, and long id
 * lists summarised, so the default stays well under 30 KB. `sections` returns only the sections it
 * names (a small header besides), each in a compact form. A list too long for the size target
 * (SECTIONS_COMPACT_TARGET_BYTES, 15 KB, the caller's to change with targetBytes) comes a page at a time: `page` gives each list's
 * true total, how many items the answer holds, and the call that returns the next page. No limit
 * here puts anything out of reach: counts and summaries are over the whole list, and every item is
 * a page away. `detail: "full"` returns the full brief, or the named sections as it has them, paged
 * the same way when they pass the 40 KB one tool result holds (#2699). One element with more
 * connections than a page holds has them a page at a time (`connectionPage`, `connectionOffset`).
 * The default brief is held to its budget by changeset-brief-budget.ts.
 *
 * See "Iterating on a plan" in docs/CHANGE_MODELING.md.
 */

import { getAllLayerIds } from "../generated/layer-registry.js";
import { elementFilter, unknownFilterNote } from "./element-filter.js";
import { COMPACT_ANSWER_BYTES, DEFAULT_ANSWER_BYTES, largestFitting, type Page } from "./paging.js";
import {
  arrayAt,
  connectionWindow,
  cutReview,
  cutReviewNote,
  FILE_IDS_PER_ENTRY,
  OVERSIZED_CONNECTIONS,
  DELTA_SHARE,
  FILTER_IDS_ECHOED,
  REVIEW_SHARE,
  sliceAt,
  type AgentReview,
  type CutReview,
} from "./changeset-brief-cuts.js";
import type { BriefDelta } from "./changeset-brief-delta.js";
import {
  SAME_FILE_PEERS,
  unwiredTotals,
  type BriefAcceptedGap,
  type BriefDrift,
  type BriefFieldChange,
  type BriefGap,
  type ChangesetBrief,
  type ElementUnwired,
} from "./changeset-analysis.js";

/**
 * Sections available through `sections`: each full-brief section, `changes` (the build view of
 * every changed element), and every other top-level block of the compact brief (`summary`,
 * `byLayer`, `reach`, `changesByType`, `neighborFiles`), so a block read in the default brief can be
 * asked for by its name (#1281). Naming sections returns only those, with a small header (revision,
 * the changeset's id, name and status, summary counts).
 */
export const BRIEF_SECTIONS = [
  "summary",
  "byLayer",
  "reach",
  "changes",
  "changesByType",
  "changeset",
  "drift",
  "layers",
  "relationshipChanges",
  "alreadyInBase",
  "gaps",
  "descriptionMentions",
  "acceptedGaps",
  "unwired",
  "intent",
  "codeTouched",
  "neighborFiles",
  "feedback",
  "delta",
  "unreferenced",
  "review",
] as const;

export type BriefSection = (typeof BRIEF_SECTIONS)[number];

/** A changed element's description longer than this is cut (the changeset's own never is). */
const ELEMENT_DESCRIPTION_LIMIT = 160;

/** A feedback comment longer than this is cut. */
const FEEDBACK_LIMIT = 200;

/** A plan with more changed elements than this is summarised by type in the default brief. */
export const LARGE_PLAN = 60;

/** Ids listed per type in a large plan's summary. */
const IDS_PER_TYPE = 5;

/** An id list in the default brief (intent, the delta) longer than this is cut, with its count kept. */
export const LIST_LIMIT = 30;

/**
 * The most a `sections` answer should weigh: under the 25,000 tokens a client takes in one tool
 * result, with room for the ids, which tokenise poorly. It is the default budget of every answer
 * (the size-budget contract test holds them to it) and what a caller passes as `targetBytes` for
 * the largest page; a compact answer aims lower, at {@link SECTIONS_COMPACT_TARGET_BYTES}. A target,
 * not a cut-off: a page always holds at least one item.
 */
export const SECTIONS_TARGET_BYTES = 40 * 1024;

/**
 * The size a compact `sections` answer aims for when the caller names no `targetBytes`: the compact
 * budget every tool keeps (#2541, 0.24.0 "compact by default"), smaller than {@link SECTIONS_TARGET_BYTES},
 * the most a tool result takes. A build reads a big plan a page at a time; each page names the call for the next.
 */
export const SECTIONS_COMPACT_TARGET_BYTES = COMPACT_ANSWER_BYTES;

/**
 * Default for `maxConnections`: connections of one direction, predicate and other layer listed per
 * element in the compact `layers` section. The rest are counted, never dropped.
 */
export const CONNECTIONS_PER_GROUP = 8;

/**
 * A changed element as `sections: ["changes"]` returns it: the build view. What the build needs to
 * write the element (its name, description in full, attributes, the fields an update changes with
 * both values, its files) and its connections as `predicate → id` lines, without the full brief's
 * names and layers per connection.
 */
export interface BuildChange {
  id: string;
  op: "added" | "updated" | "deleted";
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
  /** Updates: each field that changes, before and after. */
  changedFields?: BriefFieldChange[];
  sourceFiles?: string[];
  /** Who decided it, in one line (codebase_extract's changes only; see `originLabel`). */
  origin?: string;
  connections: string[];
  /** Set when `connections` is a page of the element's connections: how many it has. */
  connectionTotal?: number;
  /** Set with `connectionTotal`: where the page sits; `connectionOffset` reads on. */
  connectionPage?: Page;
}

/** The compact change's `sourceLocations`: the source reference's field change without its name, when it changed. */
function sourceLocationsOf(fields: BriefFieldChange[] | undefined): { sourceLocations?: Omit<BriefFieldChange, "field"> } {
  const reference = fields?.find((f) => f.field === "source_reference");
  if (!reference) return {};
  const { field: _field, ...counts } = reference;
  return { sourceLocations: counts };
}

/**
 * Narrows `sections` output to some elements: those with these ids, or those in these layers and of
 * these types (`layers` and `types` narrow together; either alone narrows by itself).
 */
export interface SectionFilter {
  layers?: string[];
  /** Element types, as `applicationservice` or `application.applicationservice`. */
  types?: string[];
  ids?: string[];
  /**
   * The compact `layers` section lists only connections whose other end is in these layers and counts
   * the rest. It narrows connections, not elements (a plan's 40 test cases on one service).
   */
  otherLayers?: string[];
}

/** A large plan's changed elements, per `layer.type`. */
export interface ChangesByType {
  type: string;
  added: number;
  updated: number;
  deleted: number;
  /** The first ids of the type, in brief order. */
  ids: string[];
  /** How many more of the type there are. */
  more?: number;
  /** Changes per decider (`tier0`, `tier1`, `agent`), when codebase_extract staged any of the type. */
  byOrigin?: Record<string, number>;
}

/**
 * Unchanged test-sketch connections an element's compact entry lists before it counts the rest (#2494).
 * The build view (`sections: ["changes"]`) lists every one.
 */
export const TEST_SKETCH_EXAMPLES = 3;

/** An element's test sketches the compact entry counts instead of listing: how many it has, how many are listed. */
export interface TestSketchCount {
  total: number;
  listed: number;
}

export interface CompactChange {
  id: string;
  // The type is the id's second segment (`layer.type.name`), so it is not repeated.
  op: "added" | "updated" | "deleted";
  /** The element's description, cut at 160 characters. */
  description?: string;
  /**
   * The files its source reference names: where the build edits, as the stored repo-relative paths
   * (`model_show` and `changes.yaml` have the same), never a shortened name (#2231).
   */
  sourceFiles?: string[];
  /** Updates: the fields that change. */
  changedFields?: string[];
  /** Updates that change the source reference: its location counts and the locations added and removed (#2192). */
  sourceLocations?: Omit<BriefFieldChange, "field">;
  /** Who decided it, in one line (`tier1 clef p=0.82/0.71`): codebase_extract's changes only. */
  origin?: string;
  /**
   * Set when the element has more than TEST_SKETCH_EXAMPLES test sketches the changeset leaves as they
   * are: `connections` lists a few and this counts them all. A test sketch the plan adds or removes is
   * always listed. `sections: ["changes"]` with ids lists every one.
   */
  testSketches?: TestSketchCount;
  /** Set when `connections` holds only the first of the element's lines, to keep the brief in budget: how many there are. */
  connectionTotal?: number;
  /**
   * `predicate → id` for a relationship from this element, `predicate ← id` for one into it from an
   * element the changeset does not change, or from a changed element the answer leaves out (a filter
   * or ids that do not keep it). One between two changed elements the answer shows is listed once, on
   * its source. `(deleted)` marks a relationship the change removes, `(base)` one the base already has.
   */
  connections: string[];
}

export interface CompactDrift {
  isDrifted: boolean;
  warnings: string[];
  baseIndex?: string;
  /** `id: reason` for elements, `source --predicate--> target: reason` for relationships. */
  overlapping?: string[];
  baseChanges?: {
    counts: NonNullable<BriefDrift["baseChanges"]>["counts"];
    elementsChanged: string[];
    elementsRemoved: string[];
    truncated: boolean;
  };
}

export interface CompactDelta {
  since: number;
  revision: number;
  elements: { added: string[]; removed: string[]; updated: string[] };
  relationships: { added: string[]; removed: string[] };
  unstaged: string[];
  gaps: { opened: string[]; closed: string[] };
  /** Accepted gaps recorded or reopened since, one line each (see `acceptedGapLine`). */
  acceptedGaps?: { accepted: string[]; reopened: string[] };
  unwired: { wired: number; new: number; newElements: number };
  reach: BriefDelta["reach"];
  intent: BriefDelta["intent"];
  /**
   * The full length of each list the answer does not hold whole. `sections: ["delta"]` with `since`
   * pages them (`limit`, `offset`); `detail: "full"` with it has each in full, a page at a time past its size.
   */
  counts?: Record<string, number>;
  warnings?: string[];
}

export interface CompactBrief {
  detail: "compact";
  revision: number;
  revisionToken: string;
  changeset: {
    id: string;
    name: string;
    status: string;
    description?: string;
    drift?: CompactDrift;
  };
  summary: ChangesetBrief["summary"];
  /** Changed elements per layer, in layer order. */
  byLayer: Array<{ layer: string; added: number; updated: number; deleted: number }>;
  reach: ChangesetBrief["reach"];
  /** `element: kind: detail`, one per gap (see `gapLines` for a long list). */
  gaps: string[];
  /** Elements the description names that the plan changes nothing for (#2710); set only when there are some. */
  descriptionMentions?: CompactDescriptionMentions;
  /**
   * Accepted gaps on the changed elements, one line each: decided against, with the reason, so not
   * open (see `acceptedGapLine`). Absent when there are none.
   */
  acceptedGaps?: string[];
  /** Intent: counts, and the ids of what does not trace (see `compactIntent`). */
  intent: CompactIntent;
  /** Unwired connections of added and updated elements, counted per other-end layer (listed when asked for). */
  unwired?: UnwiredCounts | ChangesetBrief["unwired"];
  /**
   * Every changed element. Left out of a brief with a delta, and of a large plan's (which has
   * `changesByType`); `sections: ["changes"]` lists them.
   */
  changes?: CompactChange[];
  /** A large plan's changed elements, counted per type with the first ids of each. */
  changesByType?: ChangesByType[];
  /**
   * Set when the brief was past its budget and lists were cut: each cut list's true length and how
   * many items it holds here. `more` names the call that reads each.
   */
  page?: { offset: number; totals: Record<string, number>; returned: Record<string, number> };
  /** `status source --predicate--> target` for relationships between unchanged elements. */
  relationshipChanges: string[];
  alreadyInBase?: ChangesetBrief["alreadyInBase"];
  /** Elements the plan stages an add and a delete of (#2278): in no count; set only when there are some. */
  netZero?: NetZeroElements;
  /** Files of the changed elements, with how many changed elements each has. */
  codeTouched: string[];
  /** Files that hold only existing elements next to the change: the build must not break them. */
  neighborFiles: string[];
  /** `annotationId on elementId (author, n replies[, staged]): content`. */
  feedback: string[];
  delta?: CompactDelta;
  /** Set when the call had arguments this form doesn't use (e.g. `layers` or `ids` without `sections`). */
  note?: string;
  /** How to get more. */
  more: string;
}

const rel = (r: { source: string; predicate: string; target: string }) => `${r.source} --${r.predicate}--> ${r.target}`;
const gapLine = (g: BriefGap) => `${g.element}: ${g.kind}: ${g.detail}`;

/** `element: accepted: --predicate--> type: reason`, marked when it is staged here or contradicted. */
export function acceptedGapLine(g: Pick<BriefAcceptedGap, "element" | "predicate" | "otherType" | "reason"> & {
  disposition?: "flagged";
  direction: string;
  stagedHere?: true;
  contradictedBy?: BriefAcceptedGap["contradictedBy"];
}): string {
  const triple =
    g.direction === "outgoing" || g.direction === "out"
      ? `--${g.predicate}--> ${g.otherType}`
      : `${g.otherType} --${g.predicate}--> it`;
  // A flagged gap is an open red flag; the connection appearing clears it rather than contradicting it.
  const flagged = g.disposition === "flagged";
  const marks = [
    ...(g.stagedHere ? ["staged here"] : []),
    ...(g.contradictedBy ? [`${flagged ? "cleared by" : "contradicted by"} ${rel(g.contradictedBy)}`] : []),
  ];
  const label = flagged ? (g.contradictedBy ? "flag cleared" : "RED FLAG") : "accepted";
  return `${g.element}: ${label}: ${triple}: ${g.reason}${marks.length > 0 ? ` (${marks.join("; ")})` : ""}`;
}

/**
 * A gap as the gaps section lists it, one per gap. A peer-pattern gap drops the sentence every one of
 * its kind repeats (the type and "wired like this one ... this one has none"): the type is in the id,
 * so 139 of them are not 139 copies of the same clause (#1587). The full form has the whole detail.
 */
function gapSectionLine(g: BriefGap): string {
  const ratio = g.detail.match(/^(\d+ of \d+)/)?.[1];
  if (g.kind !== "peer-pattern" || !g.connection || !ratio) return gapLine(g);
  const { direction, predicate, otherType } = g.connection;
  const connection = direction === "out" ? `--${predicate}--> ${otherType}` : `${otherType} --${predicate}--> it`;
  const which = g.detail.includes(SAME_FILE_PEERS) ? "peers in its source file" : "peers";
  return `${g.element}: peer-pattern: ${ratio} ${which} have ${connection}`;
}

/** The `layer.type` of an element id, or the id when it is not one. */
const typeOfId = (id: string): string => {
  const parts = id.split(".");
  return parts.length >= 3 ? `${parts[0]}.${parts[1]}` : id;
};

/** How many times each key occurs. */
const countBy = (keys: string[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
};

/** What a group of gaps has in common: the kind and detail, or for a peer pattern the type and the connection. */
function gapGroupKey(g: BriefGap): string {
  if (g.kind !== "peer-pattern" || !g.connection) return `${g.kind}: ${g.detail}`;
  const { direction, predicate, otherType } = g.connection;
  const connection = direction === "out" ? `--${predicate}--> ${otherType}` : `${otherType} --${predicate}--> them`;
  const who = g.detail.includes(SAME_FILE_PEERS) ? "in the source file of each of these" : "wired like these";
  return `peer-pattern: most existing ${typeOfId(g.element)} elements ${who} have ${connection}; these have none`;
}

/**
 * Gaps one line each; past `limit` (default LIST_LIMIT; or always, with `group`), gaps that say the
 * same thing (a bootstrap's unconnected adds, a peer pattern many elements of one type lack) share
 * one line, `kind: detail (n elements: first ids, +m more)`. Every gap is on a line or in a count.
 */
export function gapLines(gaps: BriefGap[], options: { group?: boolean; limit?: number; idsPerType?: number } = {}): string[] {
  const idsPerType = options.idsPerType ?? IDS_PER_TYPE;
  if (!options.group && gaps.length <= (options.limit ?? LIST_LIMIT)) return gaps.map(gapLine);
  const groups = new Map<string, string[]>();
  const single = new Map<string, BriefGap>();
  for (const g of gaps) {
    const key = gapGroupKey(g);
    groups.set(key, [...(groups.get(key) ?? []), g.element]);
    single.set(key, g);
  }
  return [...groups].map(([key, elements]) =>
    elements.length === 1
      ? gapLine(single.get(key)!)
      : `${key} (${elements.length} elements: ${elements.slice(0, idsPerType).join(", ")}` +
        `${elements.length > idsPerType ? `, +${elements.length - idsPerType} more` : ""})`
  );
}
const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

/**
 * Unwired connections of added and updated elements. `total` and `byLayer` count the expected links
 * (required or rule-backed) of elements the change touches; `optional` counts the other catalog
 * triples, never listed by default; `preexisting` counts the expected links of updated elements whose
 * type and relationships the change leaves alone, which are not part of `total`.
 */
export interface UnwiredCounts {
  total: number;
  byLayer: Record<string, number>;
  optional: number;
  preexisting: number;
}

export function unwiredCounts(unwired: ElementUnwired[]): UnwiredCounts {
  const counts = new Map<string, number>();
  let total = 0;
  let optional = 0;
  let preexisting = 0;
  for (const element of unwired) {
    for (const { layer, entries } of element.byLayer) {
      const expected = entries.filter((e) => e.expected).length;
      optional += entries.length - expected;
      if (element.preexisting) {
        preexisting += expected;
        continue;
      }
      if (expected > 0) counts.set(layer, (counts.get(layer) ?? 0) + expected);
      total += expected;
    }
  }
  const order = getAllLayerIds();
  const rank = (layer: string) => (order.includes(layer) ? order.indexOf(layer) : order.length);
  const byLayer = Object.fromEntries([...counts].sort(([a], [b]) => rank(a) - rank(b)));
  return { total, byLayer, optional, preexisting };
}

/** How many ids of a list are of one `layer.type`. */
export interface IdsByType {
  type: string;
  count: number;
}

/** The elements a plan stages both an add and a delete of: the two cancel (#2278). */
export interface NetZeroElements {
  count: number;
  ids: string[];
  note: string;
}

const NET_ZERO_NOTE =
  "The plan stages an add and a delete of each of these: the two cancel, so none is in a count above and the build has nothing to do for it. " +
  "changeset_unstage with the element's id takes the pair out of the plan.";

/** The brief's net-zero elements as the compact answers show them: counted, with the first `limit` ids; undefined when there are none. */
function compactNetZero(brief: ChangesetBrief, limit: number): NetZeroElements | undefined {
  const ids = brief.netZero ?? [];
  return ids.length > 0 ? { count: ids.length, ids: ids.slice(0, limit), note: NET_ZERO_NOTE } : undefined;
}

/**
 * The elements the plan's description names that the plan changes nothing for (#2710), as the compact
 * answers show them: each list counted, with a page of its ids.
 */
export interface CompactDescriptionMentions {
  unchanged: { count: number; ids: string[] };
  notInModel: { count: number; ids: string[] };
  note: string;
}

const DESCRIPTION_MENTIONS_NOTE =
  "The description names these and the plan changes none of them. One named as context belongs here; " +
  "check notInModel for a missed add or a mistyped id.";

function compactMentions(mentions: NonNullable<ChangesetBrief["descriptionMentions"]>, limit: number, offset = 0): CompactDescriptionMentions {
  const page = (ids: string[]) => ({ count: ids.length, ids: ids.slice(offset, offset + limit) });
  return { unchanged: page(mentions.unchanged), notInModel: page(mentions.notInModel), note: DESCRIPTION_MENTIONS_NOTE };
}

/**
 * The intent section as the compact brief and `sections` return it. What an agent acts on is
 * listed (the untraced and the unanchored); what it does not is counted (the traced, unless asked
 * for). Every count is over all the elements the filter keeps, whatever the lists hold: a list
 * shorter than its count is a page of it, never the whole.
 */
export interface CompactIntent {
  /** How many changed elements each group holds, listed or not. */
  counts: { traced: number; untraced: number; unanchored?: number; noCatalogRoute?: number; notWalked?: number };
  /**
   * Traced elements. Default brief: the first `limit` ids. Under `sections`: only with
   * `traced: true`, as `element → intent element` lines (`through <whole>` when it traces through
   * the whole that composes it, `anchored by <id>` when the intent element is one the changeset adds).
   */
  traced?: string[];
  /**
   * Untraced ids: the first `limit` in the default brief, a page under `sections`. `counts.untraced` is how many there are.
   * Not the ones the hub rule cut off (`notWalked`).
   */
  untraced: string[];
  /** When `untraced` is not the whole list: every untraced element counted per `layer.type`, largest first. */
  untracedByType?: IdsByType[];
  /** `element → added intent element` for untraced elements that reach only intent which traces to nothing. */
  unanchored?: string[];
  /** When `unanchored` is not the whole list: how many elements reach each added intent element. */
  unanchoredByIntent?: Record<string, number>;
  /**
   * Elements that do not trace and cannot be linked to intent themselves, counted apart from
   * `untraced`: per type, with their ids (a page of them, like `untraced`).
   */
  noCatalogRoute?: { byType: Record<string, number>; ids: string[]; note: string };
  /**
   * Elements the hub rule stopped the trace for (#2437): the walk did not go through a hub, and
   * would reach intent within `maxHops` if it did, by a route the trace allows. Not known untraced,
   * so counted apart from `untraced` and left for the agent to check: a larger `hubThreshold` traces
   * them. Per type, with their ids (a page of them, like `untraced`).
   */
  notWalked?: { byType: Record<string, number>; ids: string[]; note: string };
  /**
   * The two numbers that bound the trace. `blockedByHub` is how many of the elements above do reach
   * intent within `maxHops` once hubs are walked through: not traced under the rule, and traced
   * with a larger `hubThreshold`.
   */
  walk: { maxHops: number; hubThreshold: number; blockedByHub?: number; note?: string };
  /** Why nothing was traced (every changed element is an intent element or a deletion). */
  note?: string;
  /** Default brief: set when a list holds fewer than its count, with the call that pages them all. */
  more?: string;
}

const NO_CATALOG_ROUTE_NOTE =
  "The catalog gives these types no relationship to a motivation, business or product type, so they trace only " +
  "through a neighbour: the element that composes, uses or realizes them. They are not counted as untraced.";

const NOT_WALKED_NOTE =
  "The hub rule stopped the trace: each of these would reach a motivation, business or product element within the same hops if the walk went through " +
  "the hubs (elements with many relationships) on its way, by a route the trace allows. They are not known to be untraced: check them, or pass a larger hubThreshold to trace them.";

/**
 * The brief's untraced ids split by what the hub rule did: `untraced` is the ones the trace found nothing for,
 * `notWalked` the ones it did not walk far enough for (#2437). The `walk.blockedByHub` list says which.
 */
export function splitUntraced(intent: ChangesetBrief["intent"]): { untraced: string[]; notWalked: string[] } {
  const blocked = new Set(intent.walk.blockedByHub);
  if (blocked.size === 0) return { untraced: intent.untraced, notWalked: [] };
  return { untraced: intent.untraced.filter((id) => !blocked.has(id)), notWalked: intent.untraced.filter((id) => blocked.has(id)) };
}

/** Ids counted per `layer.type`, largest type first. */
function idsByType(ids: string[]): IdsByType[] {
  return Object.entries(countBy(ids.map(typeOfId)))
    .sort(([, a], [, b]) => b - a)
    .map(([type, count]) => ({ type, count }));
}

/** `element → intent element`, with how it got there. */
const tracedLine = (t: ChangesetBrief["intent"]["traced"][number]) =>
  `${t.element} → ${t.tracesTo}` + (t.through ? ` (through ${t.through})` : "") + (t.anchoredBy ? ` (anchored by ${t.anchoredBy.id})` : "");

/**
 * The compact form of the brief's intent. Counts always, over the whole of `intent`.
 *
 * - Default brief (no `page`): each list holds its first `listLimit` entries (default LIST_LIMIT).
 *   A longer untraced list is also counted per type, and `more` says which lists are not whole and
 *   names the call that pages them.
 * - Under `sections` (`page`): the untraced ids, the unanchored and the `noCatalogRoute` ids are
 *   each the same page (`limit` entries from `offset`); the traced are listed, as lines, only with
 *   `page.traced`. A list that is a page has its whole counted beside it (per type, per intent element).
 */
export function compactIntent(
  intent: ChangesetBrief["intent"],
  options: {
    listLimit?: number;
    tracedAs?: "ids" | "lines";
    page?: { offset: number; limit: number; traced?: boolean };
  } = {}
): CompactIntent {
  const page = options.page;
  const listLimit = options.listLimit ?? LIST_LIMIT;
  const cutOf = <T>(list: T[]): T[] => (page ? list.slice(page.offset, page.offset + page.limit) : list.slice(0, listLimit));
  const unanchored = intent.unanchored ?? [];
  const noRoute = intent.noCatalogRoute ?? [];
  const byType: Record<string, number> = {};
  for (const id of noRoute) byType[typeOfId(id)] = (byType[typeOfId(id)] ?? 0) + 1;
  const byIntent: Record<string, number> = {};
  for (const u of unanchored) byIntent[u.tracesTo] = (byIntent[u.tracesTo] ?? 0) + 1;

  const split = splitUntraced(intent);
  const untraced = cutOf(split.untraced);
  const notWalked = cutOf(split.notWalked);
  const notWalkedByType: Record<string, number> = {};
  for (const id of split.notWalked) notWalkedByType[typeOfId(id)] = (notWalkedByType[typeOfId(id)] ?? 0) + 1;
  const unanchoredShown = cutOf(unanchored);
  const noRouteShown = cutOf(noRoute);
  const tracedShown = page ? (page.traced ? cutOf(intent.traced) : undefined) : cutOf(intent.traced);
  const lines = page ? true : options.tracedAs === "lines";
  const blocked = intent.walk.blockedByHub.length;

  // Default brief: say which lists are not whole. Under sections the answer's `page` and `more` do.
  const short: string[] = [];
  if (!page) {
    const part = (shown: number, total: number, what: string) => {
      if (shown < total) short.push(`${shown} of ${total} ${what}`);
    };
    part(untraced.length, split.untraced.length, "untraced");
    part(notWalked.length, split.notWalked.length, "notWalked");
    part(unanchoredShown.length, unanchored.length, "unanchored");
    part(noRouteShown.length, noRoute.length, "noCatalogRoute");
    part(tracedShown?.length ?? 0, intent.traced.length, "traced");
  }

  return {
    counts: {
      traced: intent.traced.length,
      untraced: split.untraced.length,
      ...(split.notWalked.length > 0 ? { notWalked: split.notWalked.length } : {}),
      ...(unanchored.length > 0 ? { unanchored: unanchored.length } : {}),
      ...(noRoute.length > 0 ? { noCatalogRoute: noRoute.length } : {}),
    },
    ...(tracedShown && intent.traced.length > 0 ? { traced: lines ? tracedShown.map(tracedLine) : tracedShown.map((t) => t.element) } : {}),
    untraced,
    // The ids are in `untraced` (its first entries, or a page): beside it, every one counted per type.
    ...(untraced.length < split.untraced.length ? { untracedByType: idsByType(split.untraced) } : {}),
    ...(unanchored.length > 0 ? { unanchored: unanchoredShown.map((u) => `${u.element} → ${u.tracesTo}`) } : {}),
    ...(unanchoredShown.length < unanchored.length ? { unanchoredByIntent: byIntent } : {}),
    ...(noRoute.length > 0 ? { noCatalogRoute: { byType, ids: noRouteShown, note: NO_CATALOG_ROUTE_NOTE } } : {}),
    ...(split.notWalked.length > 0 ? { notWalked: { byType: notWalkedByType, ids: notWalked, note: NOT_WALKED_NOTE } } : {}),
    walk: {
      maxHops: intent.walk.maxHops,
      hubThreshold: intent.walk.hubThreshold,
      ...(blocked > 0
        ? {
            blockedByHub: blocked,
            note:
              `The trace walks ${intent.walk.maxHops} hops and does not go through an element with more than ` +
              `${intent.walk.hubThreshold} relationships. ${blocked} of the elements that do not trace would, within ` +
              "the same hops and by a route the trace allows, if it did: a larger hubThreshold traces them" +
              (split.notWalked.length > 0 ? " (notWalked lists the ones that are not counted as untraced)." : "."),
          }
        : {}),
    },
    ...(intent.note ? { note: intent.note } : {}),
    ...(short.length > 0
      ? {
          more:
            `Lists hold their first ${listLimit}: ${short.join(", ")}. counts has every total. ` +
            'changeset_brief with sections: ["intent"] pages every id (traced: true adds the traced), or pass a larger limit here.',
        }
      : {}),
  };
}

function compactDrift(drift: BriefDrift): CompactDrift {
  const overlapping = drift.overlapping
    ? [
        ...drift.overlapping.elements.map((e) => `${e.id}: ${e.reason}`),
        ...drift.overlapping.relationships.map((r) => `${rel(r)}: ${r.reason}${r.endpoints ? ` (${r.endpoints.join(", ")})` : ""}`),
      ]
    : undefined;
  return {
    isDrifted: drift.isDrifted,
    warnings: drift.warnings,
    ...(drift.baseIndex ? { baseIndex: drift.baseIndex } : {}),
    ...(overlapping ? { overlapping } : {}),
    ...(drift.baseChanges
      ? {
          baseChanges: {
            counts: drift.baseChanges.counts,
            elementsChanged: drift.baseChanges.elementsChanged,
            elementsRemoved: drift.baseChanges.elementsRemoved,
            truncated: drift.baseChanges.truncated,
          },
        }
      : {}),
  };
}

/**
 * What the compact drift leaves out: it counts every base change but lists only the elements changed
 * and removed (cut where describeDrift cut them). Undefined when it lists everything there is.
 */
export function driftListsNote(drift: BriefDrift): string | undefined {
  const base = drift.baseChanges;
  if (!base) return undefined;
  const unlisted = base.counts.elementsAdded + base.counts.relationshipsAdded + base.counts.relationshipsRemoved;
  if (unlisted === 0 && !base.truncated) return undefined;
  return (
    "The drift counts every base change (baseChanges.counts) and lists only some of them here: " +
    'changeset_brief with sections: ["drift"] lists them all, a page at a time.'
  );
}

/** The delta's lists that page, by the name `page.totals` and `delta.counts` give them. */
export function deltaLists(delta: BriefDelta): Record<string, unknown[]> {
  return {
    "elements.added": delta.elements.added,
    "elements.removed": delta.elements.removed,
    "elements.updated": delta.elements.updated,
    "relationships.added": delta.relationships.added,
    "relationships.removed": delta.relationships.removed,
    "acceptedGaps.accepted": delta.acceptedGaps.accepted,
    "acceptedGaps.reopened": delta.acceptedGaps.reopened,
    "intent.newlyTraced": delta.intent.newlyTraced,
    "intent.newlyUntraced": delta.intent.newlyUntraced,
    "gaps.opened": gapLines(delta.gaps.opened),
    "gaps.closed": gapLines(delta.gaps.closed),
    // What was unstaged since: up to MAX_UNSTAGED_TOMBSTONES, paged like the rest (an unstage's recovery call reads it).
    unstaged: delta.unstaged,
  };
}

/**
 * The delta with each of its lists (see `deltaLists`) a page: `limit` entries (default LIST_LIMIT)
 * from `offset`, the same for every list. `counts` has the full length of every list the page does
 * not hold whole, so nothing reads as complete when it is not.
 */
export function compactDelta(delta: BriefDelta, options: { limit?: number; offset?: number } = {}): CompactDelta {
  const limit = options.limit ?? LIST_LIMIT;
  const offset = options.offset ?? 0;
  const counts: Record<string, number> = {};
  const capped = <T>(list: T[], name: string): T[] => {
    const page = list.slice(offset, offset + limit);
    if (page.length < list.length) counts[name] = list.length;
    return page;
  };
  const out: CompactDelta = {
    since: delta.since,
    revision: delta.revision,
    elements: {
      added: capped(delta.elements.added, "elements.added"),
      removed: capped(delta.elements.removed, "elements.removed"),
      updated: capped(delta.elements.updated, "elements.updated").map((u) => `${u.element} (${u.fields.join(", ")})`),
    },
    relationships: {
      added: capped(delta.relationships.added, "relationships.added").map(rel),
      removed: capped(delta.relationships.removed, "relationships.removed").map(rel),
    },
    unstaged: capped(delta.unstaged, "unstaged").map(
      (u) =>
        `#${u.sequence} ${u.operation} ${u.source ? rel({ source: u.source, predicate: u.predicate ?? "?", target: u.target ?? "?" }) : (u.elementId ?? "")} (unstaged at ${u.removedAt})`
    ),
    gaps: { opened: capped(gapLines(delta.gaps.opened), "gaps.opened"), closed: capped(gapLines(delta.gaps.closed), "gaps.closed") },
    ...(delta.acceptedGaps.accepted.length + delta.acceptedGaps.reopened.length > 0
      ? {
          acceptedGaps: {
            accepted: capped(delta.acceptedGaps.accepted, "acceptedGaps.accepted").map(acceptedGapLine),
            reopened: capped(delta.acceptedGaps.reopened, "acceptedGaps.reopened").map(acceptedGapLine),
          },
        }
      : {}),
    unwired: { wired: delta.unwired.wired.length, new: delta.unwired.new.length, newElements: delta.unwired.newElements.length },
    reach: delta.reach,
    intent: {
      newlyTraced: capped(delta.intent.newlyTraced, "intent.newlyTraced"),
      newlyUntraced: capped(delta.intent.newlyUntraced, "intent.newlyUntraced"),
    },
    ...(delta.warnings ? { warnings: delta.warnings } : {}),
  };
  if (Object.keys(counts).length > 0) out.counts = counts;
  return out;
}

/** Whether an element id is a test sketch (the testing layer). */
const isTestSketch = (id: string) => id.startsWith("testing.");

/**
 * An element's connection lines with the unchanged test-sketch ones past the first TEST_SKETCH_EXAMPLES
 * left out, and how many there are (#2494): a compact answer grows with the plan, not with how many
 * tests the model has for an element the plan updates. Undefined when there are no more than the
 * examples. Test sketches the plan adds or deletes are not in `testLines`, so they stay listed.
 */
export function countTestSketchConnections(
  connections: string[],
  testLines: string[]
): { connections: string[]; count: TestSketchCount } | undefined {
  if (testLines.length <= TEST_SKETCH_EXAMPLES) return undefined;
  const omit = new Set(testLines.slice(TEST_SKETCH_EXAMPLES));
  return {
    connections: connections.filter((line) => !omit.has(line)),
    count: { total: testLines.length, listed: TEST_SKETCH_EXAMPLES },
  };
}

/**
 * Each changed element in the compact form, and the touched files (changed ones counted, neighbour-only
 * ones apart). `shown` says which changed elements the answer shows: a relationship into an element
 * from a changed one is listed on its source only when the answer shows that source, and on the
 * element itself otherwise (#1258), so no staged relationship is out of sight.
 */
function compactChanges(
  brief: ChangesetBrief,
  shown: (id: string) => boolean = () => true
): {
  changes: CompactChange[];
  build: BuildChange[];
  files: Map<string, number>;
  neighborFiles: string[];
} {
  const changedIds = new Set(brief.layers.flatMap((l) => l.changes.map((c) => c.id)));

  // Files: per changed element, and those holding only neighbours.
  const filesOf = new Map<string, string[]>();
  const files = new Map<string, number>();
  const neighborFiles: string[] = [];
  for (const { file, elements } of brief.codeTouched) {
    const changed = elements.filter((e) => e.role === "changed");
    if (changed.length === 0) neighborFiles.push(file);
    else files.set(file, changed.length);
    for (const e of changed) filesOf.set(e.id, [...(filesOf.get(e.id) ?? []), file]);
  }

  const changes: CompactChange[] = [];
  const build: BuildChange[] = [];
  for (const c of brief.layers.flatMap((l) => l.changes)) {
    const connections: string[] = [];
    const testLines: string[] = [];
    for (const n of c.connections) {
      if (n.direction === "in" && changedIds.has(n.other) && shown(n.other)) continue; // listed on its source
      const mark = n.status === "deleted" ? " (deleted)" : n.status === "unchanged" ? " (base)" : "";
      const line = n.direction === "out" ? `${n.predicate} → ${n.other}${mark}` : `${n.predicate} ← ${n.other}${mark}`;
      connections.push(line);
      if (n.status === "unchanged" && isTestSketch(n.other)) testLines.push(line);
    }
    const counted = countTestSketchConnections(connections, testLines);
    const sourceFiles = filesOf.has(c.id) ? { sourceFiles: filesOf.get(c.id) } : {};
    changes.push({
      id: c.id,
      op: c.op,
      ...(c.description ? { description: cut(c.description, ELEMENT_DESCRIPTION_LIMIT) } : {}),
      ...sourceFiles,
      ...(c.changedFields?.length ? { changedFields: c.changedFields.map((f) => f.field) } : {}),
      ...sourceLocationsOf(c.changedFields),
      ...(c.origin ? { origin: c.origin } : {}),
      ...(counted ? { testSketches: counted.count } : {}),
      connections: counted ? counted.connections : connections,
    });
    build.push({
      id: c.id,
      op: c.op,
      name: c.name,
      ...(c.description ? { description: c.description } : {}),
      ...(c.attributes && Object.keys(c.attributes).length > 0 ? { attributes: c.attributes } : {}),
      ...(c.changedFields?.length ? { changedFields: c.changedFields } : {}),
      ...sourceFiles,
      ...(c.origin ? { origin: c.origin } : {}),
      connections,
    });
  }
  return { changes, build, files, neighborFiles };
}

/** A large plan's changed elements per `layer.type`, in brief order, with the first ids of each. */
export function changesByType(brief: ChangesetBrief, idsPerType = IDS_PER_TYPE): ChangesByType[] {
  const groups = new Map<string, ChangesByType>();
  for (const layer of brief.layers) {
    for (const c of layer.changes) {
      const parts = c.id.split(".");
      const type = parts.length >= 3 ? `${parts[0]}.${parts[1]}` : layer.layer;
      const group = groups.get(type) ?? { type, added: 0, updated: 0, deleted: 0, ids: [] };
      group[c.op] += 1;
      if (group.ids.length < idsPerType) group.ids.push(c.id);
      else group.more = (group.more ?? 0) + 1;
      if (c.origin) {
        const by = c.origin.split(" ")[0];
        group.byOrigin = { ...group.byOrigin, [by]: (group.byOrigin?.[by] ?? 0) + 1 };
      }
      groups.set(type, group);
    }
  }
  return [...groups.values()];
}

function headerOf(brief: ChangesetBrief): { id: string; name: string; status: string } {
  return { id: brief.changeset.id, name: brief.changeset.name, status: brief.changeset.status };
}

/**
 * The compact form of a full brief. `unwired` is the per-element list, counted per layer (pass it
 * when the brief was built without its unwired listing). `briefSections` returns named sections only.
 */
export function compactBrief(
  brief: ChangesetBrief,
  options: {
    unwired?: ElementUnwired[];
    delta?: BriefDelta;
    /** Entries per id list (intent, the delta) and gaps listed before they are grouped (default LIST_LIMIT). */
    limit?: number;
    /** Ids shown per type in the summaries: changesByType and grouped gaps (default 5). */
    idsPerType?: number;
    /** Count the changed elements per type (`changesByType`) whatever their number: listed, they pass the budget. */
    summarise?: boolean;
  } = {}
): CompactBrief {
  const limit = options.limit ?? LIST_LIMIT;
  const idsPerType = options.idsPerType ?? IDS_PER_TYPE;
  const { changes, files, neighborFiles } = compactChanges(brief);
  const changedCount = changes.length;
  const large = changedCount > LARGE_PLAN;

  // The description in full: decisions are recorded there (accepted gaps have their own section).
  const description = brief.changeset.description;
  const header: CompactBrief["changeset"] = { ...headerOf(brief), ...(description ? { description } : {}) };
  if (brief.changeset.drift) header.drift = compactDrift(brief.changeset.drift);

  // Intent: counts, and the first ids of each list (the untraced also per type when there are many: a bootstrap).
  const intent = compactIntent(brief.intent, { listLimit: limit });
  const deltaCut = options.delta ? Object.values(deltaLists(options.delta)).some((list) => list.length > limit) : false;

  const withDelta = !!options.delta;
  const summarise = large || !!options.summarise;
  const elementList = withDelta ? {} : summarise ? { changesByType: changesByType(brief, idsPerType) } : { changes };
  const sectionNames = `sections: [...] for only some sections (${BRIEF_SECTIONS.join(", ")}; add detail: "full" for them in full)`;
  const more =
    (withDelta
      ? 'With since, the changed elements are left out: the delta says what changed (sections: ["changes"] lists them). ' +
        (deltaCut
          ? `The delta's lists hold their first ${limit} entries (delta.counts has the full lengths); ` +
            'sections: ["delta"] with since and offset pages them. '
          : "")
      : summarise
        ? `This plan changes ${changedCount} elements${large ? "" : ", too many to list within the size budget"}, so changesByType counts them per type with the first ${idsPerType} ids ` +
          'of each; sections: ["changes"] lists every one with its connections, a page at a time (page has the totals and nextOffset). '
        : "Each changed element is listed with a short description, its files and its connections; attributes are in the full brief. ") +
    (brief.gaps.length > limit ? 'Gaps that say the same thing share a line, every gap counted (sections: ["gaps"] lists each, a page at a time). ' : "") +
    (Object.values(brief.descriptionMentions ?? {}).some((ids) => ids.length > limit)
      ? 'descriptionMentions lists the first ids of each list (sections: ["descriptionMentions"] pages them all). '
      : "") +
    (!summarise && changes.some((c) => c.testSketches)
      ? `${changes.filter((c) => c.testSketches).length} changed elements have more test sketches than are listed (testSketches counts them): sections: ["changes"] with ids lists every connection. `
      : "") +
    (intent.more ? "intent.more says which intent lists are not whole. " : "") +
    (brief.changeset.drift && driftListsNote(brief.changeset.drift) ? `${driftListsNote(brief.changeset.drift)} ` : "") +
    `Pass ${sectionNames}, or detail: "full" for the whole brief.`;

  const out: CompactBrief = {
    detail: "compact",
    revision: brief.revision,
    revisionToken: brief.revisionToken,
    changeset: header,
    summary: brief.summary,
    byLayer: brief.layers.map((l) => ({
      layer: l.layer,
      added: l.changes.filter((c) => c.op === "added").length,
      updated: l.changes.filter((c) => c.op === "updated").length,
      deleted: l.changes.filter((c) => c.op === "deleted").length,
    })),
    reach: brief.reach,
    gaps: gapLines(brief.gaps, { limit, idsPerType }),
    ...(brief.descriptionMentions ? { descriptionMentions: compactMentions(brief.descriptionMentions, limit) } : {}),
    ...(brief.acceptedGaps.length > 0 ? { acceptedGaps: brief.acceptedGaps.map(acceptedGapLine) } : {}),
    intent,
    ...(brief.unwired && !options.unwired
      ? { unwired: brief.unwired }
      : options.unwired
        ? { unwired: unwiredCounts(options.unwired) }
        : {}),
    ...elementList,
    relationshipChanges: brief.relationshipChanges.map((r) => `${r.status} ${rel(r)}`),
    codeTouched: [...files].map(([file, n]) => `${file} (${n})`),
    neighborFiles,
    feedback: brief.feedback.map(feedbackLine),
    more,
  };
  if (brief.alreadyInBase.elements.length + brief.alreadyInBase.relationships.length > 0) {
    // Short, and commit skips them: listed whenever there are any.
    out.alreadyInBase = brief.alreadyInBase;
  }
  const netZero = compactNetZero(brief, limit);
  if (netZero) out.netZero = netZero;
  if (options.delta) out.delta = compactDelta(options.delta, { limit });
  return out;
}

const feedbackLine = (f: ChangesetBrief["feedback"][number]) =>
  `${f.annotationId} on ${f.elementId} (${f.author}, ${f.replies} ${f.replies === 1 ? "reply" : "replies"}${f.staged ? ", staged in this changeset: lands with it" : ""}): ${cut(f.content, FEEDBACK_LIMIT)}`;


// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/**
 * A changed element in the compact `layers` section: what the full brief's `layers` has for it,
 * with its connections summarised. A connection the changeset adds or deletes is a line
 * (`predicate → id`, `predicate ← id`, marked `(deleted)`), up to `maxConnections` per direction,
 * predicate and other layer, and only when its other end is in `otherLayers` (when that is given).
 * Every other connection is counted, so the lines and the counts together are all of them.
 */
export interface CompactLayerChange {
  op: "added" | "updated" | "deleted";
  id: string;
  type: string;
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
  changedFields?: BriefFieldChange[];
  origin?: string;
  connections: string[];
  /** Connections not listed, per `predicate → layer` (or `←`), marked `(base)` or `(deleted)`. */
  connectionCounts?: Record<string, number>;
  /** Set when `connections` is a page of the lines: how many there are, and where the page sits. */
  connectionTotal?: number;
  connectionPage?: Page;
}

/** The full brief's own fields that hold lists or text, as `briefSections` names them, in the brief's order. */
export const WHOLE_BRIEF_SECTIONS: readonly BriefSection[] = [
  "changeset",
  "descriptionMentions",
  "alreadyInBase",
  "layers",
  "relationshipChanges",
  "reach",
  "gaps",
  "acceptedGaps",
  "unwired",
  "intent",
  "codeTouched",
  "feedback",
  "review",
];

/** A planned code element with no source reference. */
export interface UnreferencedElement {
  id: string;
  op: "added" | "updated";
}

/** Layers whose elements are not code: a goal, a process, a feature carries no source reference to name. */
export const NON_CODE_LAYERS = new Set(["motivation", "business", "product", "testing"]);

/**
 * The plan's added and updated code elements that no changed element's source file covers: the
 * brief's `codeTouched` has every file a changed element names, so an element missing from it has none.
 */
export function unreferencedElements(brief: ChangesetBrief): UnreferencedElement[] {
  const withFile = new Set(brief.codeTouched.flatMap((f) => f.elements.filter((e) => e.role === "changed").map((e) => e.id)));
  return brief.layers
    .filter((l) => !NON_CODE_LAYERS.has(l.layer))
    .flatMap((l) => l.changes)
    .filter((c) => (c.op === "added" || c.op === "updated") && !withFile.has(c.id))
    .map((c) => ({ id: c.id, op: c.op as "added" | "updated" }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** A touched file in the compact `codeTouched` section. */
export interface CompactCodeFile {
  file: string;
  /** The changed elements in it (the ones the filter keeps). */
  changed: string[];
  /** How many existing elements next to the change it holds. */
  neighbors?: number;
}

/** Unwired connections per element type: the summary of an unwired listing that comes a page at a time. */
export interface UnwiredByType {
  /** `layer.type (n elements)` for the types with nothing unwired in the layers shown. */
  nothingUnwired?: string[];
  byType: Array<{
    type: string;
    /** Changed elements of the type (that the filter keeps). */
    elements: number;
    byLayer: Array<{
      layer: string;
      /** The most unwired connections one element of the type has in this layer. */
      count: number;
      /** `out predicate otherType (n existing, m added): k elements` for each connection listed. */
      entries?: string[];
      typesNotInModel?: number;
    }>;
  }>;
}

/**
 * Where a `sections` answer sits in its lists. One `offset` and one page size apply to every list
 * in the answer, so repeating the call with `nextOffset` pages them all together, each item once.
 * The names follow the paging convention the MCP tools share (several lists paged together).
 */
export interface SectionsPage {
  /** Where the page starts, in every list. */
  offset: number;
  /**
   * Each list's true length, by name: a section's name, the intent section's lists as
   * `intent.untraced`, `intent.unanchored`, `intent.noCatalogRoute` (and `intent.traced` when
   * asked for), the delta's as `delta.<list>`.
   */
  totals: Record<string, number>;
  /** How many items of each list this answer holds. Below its total: the list is a page, not the whole. */
  returned: Record<string, number>;
  /** Where the next page starts, for every list. Absent when no list has more. */
  nextOffset?: number;
  /** For each section the answer holds only part of: counts over the whole of it. */
  summaries?: Record<string, Record<string, unknown>>;
}

/** A brief of named sections only: a small header, then each section. */
export interface SectionsBrief {
  /** `compact`: each section in its compact form, long lists a page at a time. `full`: as the full brief has it. */
  detail: "compact" | "full";
  revision: number;
  revisionToken: string;
  /**
   * The changeset's id, name and status; its description and drift with the `changeset` section (the
   * drift only when the `drift` section is not asked for: it is named once, #1373).
   */
  changeset: { id: string; name: string; status: string; description?: string; drift?: BriefDrift | CompactDrift };
  summary: ChangesetBrief["summary"];
  /** Elements the plan stages an add and a delete of (#2278): in no count, named in every answer that has any; ids alone in a full brief. */
  netZero?: NetZeroElements | string[];
  /** With `summary` or `byLayer`: changed elements per layer, in layer order (the filter's, when one is given). */
  byLayer?: CompactBrief["byLayer"];
  reach?: ChangesetBrief["reach"];
  changesByType?: ChangesByType[];
  /** Files that hold only existing elements next to the change. */
  neighborFiles?: string[];
  /**
   * Elements `ids` names that the changeset does not change, each as a card (its connections as
   * the plan leaves them), so the elements a plan links to read in the same call (#1395).
   */
  unchanged?: unknown[];
  /** The sections returned, in the order asked; absent from a full brief that comes a page at a time. */
  sections?: BriefSection[];
  /** The filter applied to the element sections, when one was given. */
  filter?: SectionFilter;
  /** The build view of each changed element (see BuildChange). */
  changes?: BuildChange[];
  drift?: BriefDrift;
  layers?: ChangesetBrief["layers"] | Array<{ layer: string; changes: CompactLayerChange[] }>;
  relationshipChanges?: ChangesetBrief["relationshipChanges"];
  alreadyInBase?: ChangesetBrief["alreadyInBase"];
  /** The reviewer's verdicts: cut to a share of the answer unless `review` is asked for, which pages them. */
  review?: CutReview;
  /** One line per gap; the gaps themselves, with examples, in full. */
  gaps?: string[] | BriefGap[];
  /** A page of each list, with its total; in full, the lists whole. */
  descriptionMentions?: CompactDescriptionMentions | ChangesetBrief["descriptionMentions"];
  acceptedGaps?: BriefAcceptedGap[];
  unwired?: ChangesetBrief["unwired"];
  intent?: CompactIntent | ChangesetBrief["intent"];
  codeTouched?: CompactCodeFile[] | ChangesetBrief["codeTouched"];
  feedback?: ChangesetBrief["feedback"];
  /**
   * Added and updated code elements (outside motivation, business, product and testing) that name no
   * source file: what a landed plan would leave unsourced (#1353).
   */
  unreferenced?: UnreferencedElement[];
  /** With since: the compact delta, or in full the whole one when `delta` is named. */
  delta?: CompactDelta | BriefDelta;
  /**
   * Whenever a compact answer has a list, or a full one is cut: each list's total and how many items
   * the answer holds, and `nextOffset` when any list has more.
   */
  page?: SectionsPage;
  more: string;
}

export interface SectionsOptions {
  delta?: BriefDelta;
  filter?: SectionFilter;
  /** Each section as the full brief has it, whatever its size (`detail: "full"`). */
  full?: boolean;
  /** Skip this many items of every list in the answer. */
  offset?: number;
  /**
   * Items per list. When absent, the page holds as many as keep the answer near `targetBytes`
   * (every list whole, when they fit). When given, it is the page size whatever the bytes.
   */
  limit?: number;
  /**
   * The size the answer keeps to (default SECTIONS_COMPACT_TARGET_BYTES, the compact budget; in full,
   * DEFAULT_ANSWER_BYTES, what one tool result holds). A page holds at least one item.
   */
  targetBytes?: number;
  /** Full only: no budget at all, for a reader with no result limit (`dr changeset brief --detail full`). */
  unbounded?: boolean;
  /** Skip this many connections of each element listed (changes, layers): the previous answer's connectionPage.nextOffset. */
  connectionOffset?: number;
  /** The reviewer's verdicts, when there are any. */
  review?: AgentReview;
  /** Fields the caller adds to the answer (the empty plan's, a milestone's): measured with it. */
  extra?: Record<string, unknown>;
  /**
   * The answer is the full brief a page at a time: its own fields under their own names, the
   * changeset whole, and next-page calls that name no sections. Used with `full`.
   */
  wholeBrief?: boolean;
  /** Connections listed per direction, predicate and other layer in the compact `layers` section (default CONNECTIONS_PER_GROUP). */
  maxConnections?: number;
  /** The intent section also lists the traced elements, each with what it traces to, paged like the others (default: counted). */
  traced?: boolean;
  /**
   * The drift's base-change lists are whole (the caller set no driftLimit or driftOffset): the
   * `drift` section pages them with the answer's other lists.
   */
  driftWhole?: boolean;
  /** Bytes of a value as the caller serialises it (default: indented JSON, the largest it can be). */
  measure?: (value: unknown) => number;
  /** The caller's other arguments (changeset, filters, since), repeated in the next call `more` names. */
  callArgs?: Record<string, unknown>;
  /**
   * Cards for the ids the filter names that the changeset does not change: `cards` for those the
   * projected model has, `missing` for those it does not. Without it they are only named.
   */
  cardsFor?: (ids: string[]) => { cards: unknown[]; missing: string[] };
}

/** One list of a compact answer: its name in `page.totals`, how long it is, and its section's summary of the whole. */
interface PagedList {
  key: string;
  section: BriefSection;
  total: number;
  summary?: () => Record<string, unknown>;
}

function compactLayerChange(
  c: ChangesetBrief["layers"][number]["changes"][number],
  maxConnections: number,
  otherLayers?: Set<string>
): CompactLayerChange {
  const connections: string[] = [];
  const counts: Record<string, number> = {};
  const listed = new Map<string, number>();
  for (const n of c.connections) {
    const arrow = n.direction === "out" ? "→" : "←";
    const layer = n.otherLayer ?? n.other.split(".")[0];
    const mark = n.status === "deleted" ? " (deleted)" : n.status === "unchanged" ? " (base)" : "";
    const group = `${n.predicate} ${arrow} ${layer}${mark}`;
    const inFilter = !otherLayers || otherLayers.has(layer);
    const seen = listed.get(group) ?? 0;
    if (n.status !== "unchanged" && inFilter && seen < maxConnections) {
      connections.push(`${n.predicate} ${arrow} ${n.other}${mark}`);
      listed.set(group, seen + 1);
    } else {
      counts[group] = (counts[group] ?? 0) + 1;
    }
  }
  return {
    op: c.op,
    id: c.id,
    type: c.type,
    name: c.name,
    ...(c.description ? { description: c.description } : {}),
    ...(c.attributes && Object.keys(c.attributes).length > 0 ? { attributes: c.attributes } : {}),
    ...(c.changedFields?.length ? { changedFields: c.changedFields } : {}),
    ...(c.origin ? { origin: c.origin } : {}),
    connections,
    ...(Object.keys(counts).length > 0 ? { connectionCounts: counts } : {}),
  };
}

/**
 * Unwired connections of many elements, per element type: each connection with how many elements
 * lack it. With `entries: false`, only the per-layer counts (for a summary that must stay small).
 */
function unwiredByType(elements: NonNullable<ChangesetBrief["unwired"]>["elements"], entries = true): UnwiredByType {
  type Group = {
    elements: number;
    layers: Map<string, { count: number; typesNotInModel: number; entries?: Map<string, { line: string; elements: number }> }>;
  };
  const groups = new Map<string, Group>();
  for (const element of elements) {
    const group: Group = groups.get(element.type) ?? { elements: 0, layers: new Map() };
    group.elements += 1;
    for (const l of element.byLayer) {
      // Optional triples (full mode lists them) are not expected links: the summary leaves them out.
      if (l.count === 0) continue;
      const layer = group.layers.get(l.layer) ?? { count: 0, typesNotInModel: 0 };
      layer.count = Math.max(layer.count, l.count);
      layer.typesNotInModel = Math.max(layer.typesNotInModel, l.typesNotInModel ?? 0);
      if (l.entries && entries) {
        layer.entries ??= new Map();
        for (const e of l.entries.filter((x) => x.expected)) {
          const key = `${e.direction} ${e.predicate} ${e.otherType}`;
          const entry = layer.entries.get(key) ?? { line: `${key} (${e.existingCount} existing, ${e.addedCount} added)`, elements: 0 };
          entry.elements += 1;
          layer.entries.set(key, entry);
        }
      }
      group.layers.set(l.layer, layer);
    }
    groups.set(element.type, group);
  }
  const order = getAllLayerIds();
  const rank = (layer: string) => (order.includes(layer) ? order.indexOf(layer) : order.length);
  const sorted = [...groups].sort(([, a], [, b]) => b.elements - a.elements);
  const none = sorted.filter(([, group]) => group.layers.size === 0);
  const plural = (n: number) => `${n} ${n === 1 ? "element" : "elements"}`;
  return {
    ...(none.length > 0 ? { nothingUnwired: none.map(([type, group]) => `${type} (${plural(group.elements)})`) } : {}),
    byType: sorted
      .filter(([, group]) => group.layers.size > 0)
      .map(([type, group]) => ({
        type,
        elements: group.elements,
        byLayer: [...group.layers]
          .sort(([a], [b]) => rank(a) - rank(b))
          .map(([layer, l]) => ({
            layer,
            count: l.count,
            ...(l.entries ? { entries: [...l.entries.values()].map((e) => `${e.line}: ${plural(e.elements)}`) } : {}),
            ...(l.typesNotInModel > 0 ? { typesNotInModel: l.typesNotInModel } : {}),
          })),
      })),
  };
}

/**
 * Only the named sections, under a small header. `changes` is the build view of every changed
 * element; with `since`, the delta comes too. `filter` narrows the element sections (changes,
 * layers, gaps, acceptedGaps, unwired, intent, codeTouched, feedback) to the elements in some layers
 * or with some ids.
 *
 * Each section comes in a compact form, and every list in the answer is the same page: `limit`
 * items from `offset`. `page` has each list's true total and how many items the answer holds, and
 * `nextOffset` while any list has more, so the same call with that offset continues them all and
 * the pages together are every item, once. The page is as long as keeps the answer near
 * `targetBytes` (at least one item, at most `limit`); a section the answer holds only part of also
 * gets a summary counted over all of it. An element whose connections alone pass the target lists a
 * page of them (`connectionPage`), read on with `connectionOffset`. With `full`, each section is as
 * the full brief has it: whole when that fits DEFAULT_ANSWER_BYTES (or `targetBytes`), else paged
 * the same way; `unbounded` returns it whole whatever its size.
 */
export function briefSections(brief: ChangesetBrief, sections: readonly BriefSection[], options: SectionsOptions = {}): SectionsBrief {
  const names = [...new Set(sections)];
  const given = options.filter;
  const filter = given && (given.layers?.length || given.types?.length || given.ids?.length) ? given : undefined;
  const ids = filter?.ids?.length ? new Set(filter.ids) : undefined;
  // Layers and types narrow together; ids keep an element by themselves.
  const byKind = filter && (filter.layers?.length || filter.types?.length)
    ? elementFilter({ layers: filter.layers, types: filter.types })
    : undefined;
  const keep = (id: string): boolean => {
    if (!filter) return true;
    return (ids?.has(id) ?? false) || (byKind?.keeps(id) ?? false);
  };
  const full = !!options.full;
  const whole = !!options.wholeBrief;
  const bounded = !(full && options.unbounded);
  const offset = Math.max(0, options.offset ?? 0);
  const connectionOffset = bounded ? Math.max(0, options.connectionOffset ?? 0) : 0;
  const measure = options.measure ?? ((value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 2) ?? ""));
  const target = options.targetBytes ?? (full ? DEFAULT_ANSWER_BYTES : SECTIONS_COMPACT_TARGET_BYTES);
  /** Ids as a note names them: the caller holds the list, so a long one is its first ids and a count. */
  const someIds = (all: string[]): string =>
    all.length <= FILTER_IDS_ECHOED
      ? all.join(", ")
      : `${all.slice(0, FILTER_IDS_ECHOED).join(", ")}, and ${all.length - FILTER_IDS_ECHOED} more of the ids (fewer ids names each)`;
  const netZeroHeader = compactNetZero(brief, LIST_LIMIT);
  /**
   * A call as the answer names it. The caller's arguments can be long (hundreds of ids), and an answer
   * names several calls: past a few ids, the call names them as the ones just passed (#2699).
   */
  const briefCall = (args: Record<string, unknown>): string => {
    const call = `changeset_brief ${JSON.stringify(args)}`;
    const ids = args.ids as string[] | undefined;
    // Only the caller's own list can be named by "the same ids".
    if (!ids || ids !== options.callArgs?.ids || (ids.length <= FILTER_IDS_ECHOED && call.length <= target / 4)) return call;
    const { ids: _ids, ...rest } = args;
    return `changeset_brief ${JSON.stringify(rest)} with the same ids`;
  };
  const out: SectionsBrief = whole
    ? // The full brief under its own names; its lists are set below.
      ({ revision: brief.revision, revisionToken: brief.revisionToken, changeset: brief.changeset, summary: brief.summary, more: "" } as unknown as SectionsBrief)
    : {
        detail: full ? "full" : "compact",
        revision: brief.revision,
        revisionToken: brief.revisionToken,
        changeset: headerOf(brief),
        summary: brief.summary,
        ...(netZeroHeader ? { netZero: netZeroHeader } : {}),
        sections: names,
        ...(filter
          ? {
              filter: {
                ...(filter.layers?.length ? { layers: filter.layers } : {}),
                ...(filter.types?.length ? { types: filter.types } : {}),
                // A long list is the caller's own: its first ids and how many there are (#2699).
                ...(filter.ids?.length ? { ids: filter.ids.slice(0, FILTER_IDS_ECHOED) } : {}),
                ...((filter.ids?.length ?? 0) > FILTER_IDS_ECHOED ? { idsTotal: filter.ids!.length } : {}),
              },
            }
          : {}),
        more: "",
      };
  Object.assign(out, options.extra);
  const notes: string[] = [];
  /** Parts of the answer that are cut outside the paged lists (each named in a note): the answer is then never "whole". */
  const cutApart: string[] = [];
  // A layer or type that is not one keeps nothing: say so, or an empty answer reads as "no changes there".
  const unknownNote = unknownFilterNote(
    elementFilter({ layers: [...(given?.layers ?? []), ...(given?.otherLayers ?? [])], types: given?.types })
  );
  if (unknownNote) notes.push(unknownNote);
  const intent: ChangesetBrief["intent"] = filter
    ? {
        traced: brief.intent.traced.filter((t) => keep(t.element)),
        untraced: brief.intent.untraced.filter(keep),
        ...(brief.intent.unanchored ? { unanchored: brief.intent.unanchored.filter((u) => keep(u.element)) } : {}),
        ...(brief.intent.noCatalogRoute ? { noCatalogRoute: brief.intent.noCatalogRoute.filter(keep) } : {}),
        ...(brief.intent.note ? { note: brief.intent.note } : {}),
        walk: { ...brief.intent.walk, blockedByHub: brief.intent.walk.blockedByHub.filter(keep) },
      }
    : brief.intent;
  const unwired =
    brief.unwired && filter
      ? (() => {
          const kept = brief.unwired.elements.filter((e) => keep(e.element));
          return { ...brief.unwired, totals: unwiredTotals(kept), elements: kept };
        })()
      : brief.unwired;
  const maxConnections = options.maxConnections ?? CONNECTIONS_PER_GROUP;
  const values = out as unknown as Record<string, unknown>;
  const lists: PagedList[] = [];
  /** Each sets its section's value to the page of `n` items from the offset. */
  const renderers: Array<(n: number) => void> = [];
  /** A list section: its items, how a page of them makes the section's value, and its summary of the whole. */
  const list = <T>(name: BriefSection, all: T[], wrap: (page: T[]) => unknown, summary?: () => Record<string, unknown>, key: string = name) => {
    lists.push({ key, section: name, total: all.length, ...(summary ? { summary } : {}) });
    renderers.push((n) => {
      values[key] = wrap(all.slice(offset, offset + n));
    });
  };
  /** A section that is an object holding lists: each list at `paths` is one of the answer's lists, named `prefix.path`. */
  const nested = <T extends object>(name: BriefSection, object: T, paths: string[], assign: (copy: T) => void, key = (path: string) => `${name}.${path}`) => {
    const present = paths.filter((path) => arrayAt(object, path));
    for (const path of present) lists.push({ key: key(path), section: name, total: arrayAt(object, path)!.length });
    renderers.push((n) => assign(sliceAt(object, present, (all) => all.slice(offset, offset + n))));
  };

  // One element's connections: how many the answer lists of each (all, until one alone passes the
  // target), the longest list it holds, and the elements it holds a page of.
  let connectionCap = Number.MAX_SAFE_INTEGER;
  let widest = 0;
  const cutElements: Array<{ section: "changes" | "layers"; id: string; page: Page }> = [];
  const windowOf = <C>(section: "changes" | "layers", id: string, shown: C[], all: () => C[], staged: (connection: C) => boolean) => {
    widest = Math.max(widest, shown.length);
    if (connectionOffset === 0 && shown.length <= connectionCap) return undefined;
    const window = connectionWindow(all(), staged, connectionOffset, connectionCap);
    if (window.connectionPage.nextOffset !== undefined) cutElements.push({ section, id, page: window.connectionPage });
    return window;
  };
  const stagedLine = (line: string) => !line.endsWith(" (base)");
  /** A file with more ids than one entry holds, as several entries, so that it can be paged; whole when the answer is unbounded. */
  const chunked = <T extends { file: string }, K extends keyof T>(entries: T[], key: K, rest: (entry: T) => T): T[] =>
    !bounded
      ? entries
      : entries.flatMap((entry) => {
          const all = entry[key] as unknown as unknown[];
          if (all.length <= FILE_IDS_PER_ENTRY) return [entry];
          return Array.from({ length: Math.ceil(all.length / FILE_IDS_PER_ENTRY) }, (_, i) => ({
            ...(i === 0 ? entry : { ...rest(entry), continued: true }),
            [key]: all.slice(i * FILE_IDS_PER_ENTRY, (i + 1) * FILE_IDS_PER_ENTRY),
          }));
        });

  /** The drift with its lists among the answer's: the overlaps, and the base-change lists when they came whole (#1373). */
  const nestedDrift = (name: BriefSection, drift: BriefDrift, assign: (copy: BriefDrift) => void, prefix: string) => {
    const overlapping = ["overlapping.elements", "overlapping.relationships"];
    const key = (path: string) => `${prefix}.${path.replace("baseChanges.", "")}`;
    if (!options.driftWhole || !drift.baseChanges) return nested(name, drift, overlapping, assign, key);
    const { page: _page, truncated: _truncated, ...rest } = drift.baseChanges as typeof drift.baseChanges & { page?: unknown };
    const baseLists = ["elementsAdded", "elementsRemoved", "elementsChanged", "relationshipsAdded", "relationshipsRemoved"];
    nested(name, { ...drift, baseChanges: rest as typeof drift.baseChanges }, [...baseLists.map((l) => `baseChanges.${l}`), ...overlapping], assign, key);
  };

  for (const name of names) {
    switch (name) {
      case "changeset": {
        const description = brief.changeset.description;
        // The drift is named once: in the drift section when that is asked for, here otherwise (#1373).
        const drift = names.includes("drift") ? undefined : brief.changeset.drift;
        if (!whole) out.changeset = { ...out.changeset, ...(description ? { description } : {}) };
        if (!drift) break;
        const put = (value: BriefDrift | CompactDrift) => {
          out.changeset = { ...out.changeset, drift: value };
        };
        if (full) {
          nestedDrift(name, drift, put, "changeset.drift");
        } else {
          nested(name, compactDrift(drift), ["overlapping"], put, (path) => `changeset.drift.${path}`);
          const dropped = driftListsNote(drift);
          if (dropped) {
            notes.push(dropped);
            cutApart.push("changeset.drift");
          }
        }
        break;
      }
      case "drift": {
        const drift = brief.changeset.drift;
        if (!drift) {
          notes.push("No drift: the changeset is not staged.");
          break;
        }
        const driftPage = (drift.baseChanges as { page?: { nextOffset?: number } } | undefined)?.page;
        nestedDrift(
          name,
          drift,
          (copy) => {
            out.drift = copy;
          },
          "drift"
        );
        if (options.driftWhole) break;
        // The drift's base-change lists page with driftLimit and driftOffset, apart from the answer's other lists.
        if (driftPage?.nextOffset !== undefined) {
          notes.push(
            "The drift's base-change lists are a page (drift.baseChanges.page; baseChanges.counts has the true totals). " +
              `Next: ${briefCall({ ...options.callArgs, sections: names, driftOffset: driftPage.nextOffset })}.`
          );
        } else if (!driftPage && drift.baseChanges?.truncated) {
          notes.push(
            "The drift's base-change lists are cut where they are built (baseChanges.truncated): baseChanges.counts has " +
              "the true totals."
          );
        }
        break;
      }
      case "delta":
        if (!options.delta) notes.push("delta needs since: pass the revisionToken of an earlier brief.");
        break;
      case "summary":
      case "byLayer":
        // The summary counts are in every answer's header; byLayer counts the elements the filter keeps.
        out.byLayer = brief.layers
          .map((l) => {
            const kept = l.changes.filter((c) => keep(c.id));
            const count = (op: string) => kept.filter((c) => c.op === op).length;
            return { layer: l.layer, added: count("added"), updated: count("updated"), deleted: count("deleted") };
          })
          .filter((l) => l.added + l.updated + l.deleted > 0);
        // The header counts the net-zero elements with the first ids: here they are all listed.
        if (name === "summary" && netZeroHeader && netZeroHeader.count > netZeroHeader.ids.length) {
          nested(name, { ...netZeroHeader, ids: brief.netZero! }, ["ids"], (copy) => {
            out.netZero = copy;
          }, () => "netZero");
        }
        break;
      case "reach":
        out.reach = brief.reach;
        break;
      case "changesByType": {
        const kept = { ...brief, layers: brief.layers.map((l) => ({ ...l, changes: l.changes.filter((c) => keep(c.id)) })) };
        let groups = changesByType(kept, full ? Number.MAX_SAFE_INTEGER : IDS_PER_TYPE);
        // Every id of every type, only while that leaves room for something else.
        if (full && bounded && measure(groups) > target / 2) groups = changesByType(kept, IDS_PER_TYPE);
        out.changesByType = groups;
        // Each type lists its first ids and counts the rest: say where every id of a type is listed.
        const cut = groups.filter((g) => g.more);
        if (cut.length > 0) {
          notes.push(
            `changesByType lists the first ${IDS_PER_TYPE} ids of each type and counts the rest in more ` +
              `(${cut.map((g) => `${g.type}: ${g.more} more`).join(", ")}). Every one is listed by ` +
              // Without ids: they would add to the type rather than narrow it.
              `${briefCall({ ...withoutKeys(options.callArgs, ["ids", "milestone", "unwired", "unwiredLayers"]), sections: ["changes"], types: [cut[0].type] })}, ` +
              "one type at a time, a page at a time."
          );
          cutApart.push("changesByType");
        }
        break;
      }
      case "neighborFiles":
        list(name, compactChanges(brief).neighborFiles, (page) => page);
        break;
      case "changes": {
        const all = compactChanges(brief, keep).build.filter((c) => keep(c.id));
        // An element's connections as `ids` with its id alone lists them: a page of them is the same
        // page whatever else is shown.
        let alone: Map<string, string[]> | undefined;
        const linesOf = (id: string) =>
          (alone ??= new Map(compactChanges(brief, () => false).build.map((c) => [c.id, c.connections]))).get(id)!;
        list(
          name,
          all,
          (page) =>
            page.map((c) => {
              const window = windowOf("changes", c.id, c.connections, () => linesOf(c.id), stagedLine);
              return window ? { ...c, ...window } : c;
            }),
          () => ({ byLayer: countBy(all.map((c) => c.id.split(".")[0])), byType: countBy(all.map((c) => typeOfId(c.id))) })
        );
        break;
      }
      case "layers": {
        const otherLayers = options.filter?.otherLayers?.length ? new Set(options.filter.otherLayers) : undefined;
        const all = brief.layers.flatMap((l) => l.changes.filter((c) => keep(c.id)).map((c) => ({ layer: l.layer, change: c })));
        const shownAs = (change: ChangesetBrief["layers"][number]["changes"][number]) => {
          if (full) {
            const window = windowOf("layers", change.id, change.connections, () => change.connections, (n) => n.status !== "unchanged");
            return window ? { ...change, ...window } : change;
          }
          const compact = compactLayerChange(change, maxConnections, otherLayers);
          const window = windowOf("layers", change.id, compact.connections, () => compact.connections, () => true);
          return window ? { ...compact, ...window } : compact;
        };
        list(
          name,
          all,
          (page) => {
            const grouped: Array<{ layer: string; changes: unknown[] }> = [];
            for (const { layer, change } of page) {
              if (grouped[grouped.length - 1]?.layer !== layer) grouped.push({ layer, changes: [] });
              grouped[grouped.length - 1].changes.push(shownAs(change));
            }
            return grouped;
          },
          full ? undefined : () => ({ byType: countBy(all.map((a) => typeOfId(a.change.id))) })
        );
        break;
      }
      case "relationshipChanges":
        list(name, brief.relationshipChanges, (page) => page);
        break;
      case "alreadyInBase": {
        type Entry = { element: string } | { relationship: ChangesetBrief["alreadyInBase"]["relationships"][number] };
        const entries: Entry[] = [
          ...brief.alreadyInBase.elements.map((element) => ({ element })),
          ...brief.alreadyInBase.relationships.map((relationship) => ({ relationship })),
        ];
        list(
          name,
          entries,
          (page) => ({
            elements: page.flatMap((e) => ("element" in e ? [e.element] : [])),
            relationships: page.flatMap((e) => ("relationship" in e ? [e.relationship] : [])),
          }),
          () => ({ elements: brief.alreadyInBase.elements.length, relationships: brief.alreadyInBase.relationships.length })
        );
        break;
      }
      case "gaps": {
        const kept = brief.gaps.filter((g) => keep(g.element));
        list<BriefGap | string>(name, full ? kept : kept.map(gapSectionLine), (page) => page, () => ({
          byKind: countBy(kept.map((g) => g.kind)),
          byType: countBy(kept.map((g) => typeOfId(g.element))),
        }));
        break;
      }
      case "descriptionMentions": {
        const mentions = brief.descriptionMentions;
        if (!mentions) {
          notes.push("The description names no element id that the plan changes nothing for.");
          break;
        }
        // Never narrowed: the finding is about the plan's description, and none of these is a changed element.
        if (full) {
          nested(name, mentions, Object.keys(mentions), (copy) => {
            out.descriptionMentions = copy;
          });
          break;
        }
        for (const [key, ids] of Object.entries(mentions)) lists.push({ key: `${name}.${key}`, section: name, total: ids.length });
        renderers.push((n) => {
          out.descriptionMentions = compactMentions(mentions, n, offset);
        });
        break;
      }
      case "acceptedGaps":
        list(name, brief.acceptedGaps.filter((g) => keep(g.element)), (page) => page);
        break;
      case "unwired": {
        if (!unwired) break;
        const { elements, ...head } = unwired;
        if (full) {
          list(name, elements, (page) => ({ ...head, elements: page }));
          break;
        }
        // Grouped by type, once (#1671): each connection with how many elements lack it, per-layer counts alone when that would be long.
        // The elements are listed beside it, a page at a time, as a row each: the connections are not repeated on every element.
        const withEntries = unwiredByType(elements);
        const grouped = measure(withEntries) <= target / 4 ? withEntries : unwiredByType(elements, false);
        // unwired: "full" asked for every element's own entries: they stay.
        const rows = unwired.mode === "full" ? elements : elements.map(({ byLayer, ...row }) => ({ ...row, byLayer: byLayer.map(({ entries: _entries, ...layer }) => layer) }));
        // byType has no connections to point at when they would be long: name the call that lists them.
        const rowsNote =
          unwired.mode === "full"
            ? "each element's row has its connections"
            : grouped === withEntries
            ? "an element's connections are the ones its type lists in byType (detail: \"full\" gives them per element)"
            : "byType leaves the connections out to keep the answer small; each element's own, a page at a time: " +
              briefCall({ ...options.callArgs, sections: ["unwired"], detail: "full" });
        list(name, rows, (page) => ({ ...head, ...grouped, elements: page, rows: rowsNote }));
        break;
      }
      case "intent": {
        if (full) {
          nested(name, intent, ["traced", "untraced", "unanchored", "noCatalogRoute", "walk.blockedByHub"], (copy) => {
            out.intent = copy;
          });
          break;
        }
        // The untraced, the ones the hub rule did not walk (notWalked), the unanchored and the noCatalogRoute ids, and the traced with `traced`: each the same page; the counts beside them are of all.
        const part = (key: string, total: number) => lists.push({ key: `intent.${key}`, section: name, total });
        const split = splitUntraced(intent);
        part("untraced", split.untraced.length);
        if (split.notWalked.length) part("notWalked", split.notWalked.length);
        if (intent.unanchored?.length) part("unanchored", intent.unanchored.length);
        if (intent.noCatalogRoute?.length) part("noCatalogRoute", intent.noCatalogRoute.length);
        if (options.traced) part("traced", intent.traced.length);
        renderers.push((n) => {
          out.intent = compactIntent(intent, { page: { offset, limit: n, traced: options.traced } });
        });
        break;
      }
      case "codeTouched": {
        if (full) {
          const split = brief.codeTouched.some((f) => f.elements.length > FILE_IDS_PER_ENTRY);
          // Entries pass files when one is split (`continued`): the files are then counted.
          list(name, chunked(brief.codeTouched, "elements", (e) => e), (page) => page, split ? () => ({ files: brief.codeTouched.length }) : undefined);
          break;
        }
        const files: CompactCodeFile[] = [];
        for (const { file, elements } of brief.codeTouched) {
          const changed = elements.filter((e) => e.role === "changed" && keep(e.id)).map((e) => e.id);
          const neighbors = elements.filter((e) => e.role === "neighbor").length;
          // With a filter, only the files of the elements it keeps.
          if (filter && changed.length === 0) continue;
          files.push({ file, changed, ...(neighbors > 0 ? { neighbors } : {}) });
        }
        list(name, chunked(files, "changed", ({ file }) => ({ file, changed: [] })), (page) => page, () => ({
          // A file with many ids is several entries (`continued`): the files are then counted.
          ...(files.some((f) => f.changed.length > FILE_IDS_PER_ENTRY) ? { files: files.length } : {}),
          changedElements: files.reduce((sum, f) => sum + f.changed.length, 0),
          neighborOnlyFiles: files.filter((f) => f.changed.length === 0).length,
        }));
        break;
      }
      case "unreferenced": {
        const kept = unreferencedElements(brief).filter((u) => keep(u.id));
        list(
          name,
          kept,
          (page) => page,
          full
            ? undefined
            : () => ({ byLayer: countBy(kept.map((u) => u.id.split(".")[0])), byType: countBy(kept.map((u) => typeOfId(u.id))) })
        );
        break;
      }
      case "feedback":
        list(name, brief.feedback.filter((f) => keep(f.elementId)), (page) => page);
        break;
      case "review": {
        const review = options.review;
        // Never narrowed: a drop or ask verdict a filter hid would be built over.
        if (!review) notes.push("The reviewer has given no verdict.");
        else list(name, review.decisions, (page) => ({ ...review, decisions: page }));
        break;
      }
    }
  }
  // The full brief lists the net-zero elements by id, and only when there are any.
  if (whole && brief.netZero) list("summary", brief.netZero, (page) => page, undefined, "netZero");
  if (filter && ids) {
    const known = new Set(brief.layers.flatMap((l) => l.changes.map((c) => c.id)));
    const unknown = [...ids].filter((id) => !known.has(id));
    if (unknown.length > 0 && options.cardsFor) {
      // What the plan links to but does not change, read in the same call (#1395): a list of this
      // answer like the others, paged with them.
      const { cards, missing } = options.cardsFor(unknown);
      if (cards.length > 0) {
        notes.push(`Not changed by this changeset, so in unchanged as the plan leaves them: ${cards.length} of the ids.`);
        lists.push({ key: "unchanged", section: "changes", total: cards.length });
        renderers.push((n) => {
          out.unchanged = cards.slice(offset, offset + n);
        });
      }
      if (missing.length > 0) notes.push(`Not in the model or the plan: ${someIds(missing)}.`);
    } else if (unknown.length > 0) {
      notes.push(`Not changed by this changeset: ${someIds(unknown)}.`);
    }
  }
  // The delta's lists are lists of this answer when the delta is named; otherwise it comes from its start.
  const delta = options.delta;
  if (delta && names.includes("delta")) {
    if (full) {
      nested("delta", delta, [...Object.keys(deltaLists(delta)), "unwired.wired", "unwired.new", "unwired.newElements"], (copy) => {
        out.delta = copy;
      });
    } else {
      for (const [key, all] of Object.entries(deltaLists(delta))) lists.push({ key: `delta.${key}`, section: "delta", total: all.length });
      renderers.push((n) => {
        out.delta = compactDelta(delta, { limit: n, offset });
      });
    }
  } else if (delta) {
    // The delta rides along in a share of the first page, and as counts after it: whole on every page, it would leave room for nothing else (#2699).
    const first = offset === 0 && connectionOffset === 0;
    const holds = (n: number) => compactDelta(delta, { limit: n });
    const size = !bounded
      ? LIST_LIMIT
      : first
        ? largestFitting(0, LIST_LIMIT, (n) => measure({ delta: holds(n) }) <= target * DELTA_SHARE)
        : 0;
    out.delta = holds(size);
    if (Object.keys(out.delta.counts ?? {}).length > 0) {
      notes.push(
        `The delta ${size > 0 ? `lists the first ${size} of each of its lists` : "gives counts only here"} (delta.counts has the full lengths): ` +
          `${briefCall({ ...ownArgs(options.callArgs), since: options.callArgs?.since, sections: ["delta"] })} pages them.`
      );
      cutApart.push("delta");
    }
  }
  // The reviewer's verdicts ride along with every answer, cut to a share of it when they are many.
  const review = options.review;
  if (review && !names.includes("review")) {
    out.review = bounded ? cutReview(review, target * REVIEW_SHARE, measure) : review;
    const note = cutReviewNote(out.review, `changeset_brief ${JSON.stringify({ ...ownArgs(options.callArgs), sections: ["review"] })}`);
    if (note) {
      notes.push(note);
      cutApart.push("review");
    }
  }

  const longest = Math.max(0, ...lists.map((l) => l.total - offset));
  const which = `(${names.join(", ")})${filter ? ", for the elements the filter keeps" : ""}`;
  /** The call's arguments as the next page repeats them. */
  const nextArgs = whole ? { ...options.callArgs } : { ...options.callArgs, sections: names };
  /**
   * How to read a build view (`changes`) cut into pages one layer at a time (#2541): the layers it
   * has, with their counts, and the call for the first. Only while the page is cut and no layer is asked for.
   */
  const layerReading = (short: PagedList[]): string => {
    // With ids, a layer adds to them rather than narrowing: there is no one-layer call to name.
    if (!short.some((l) => l.key === "changes") || options.filter?.layers?.length || options.filter?.ids?.length) return "";
    const byLayer = lists.find((l) => l.key === "changes")?.summary?.().byLayer as Record<string, number> | undefined;
    const layers = Object.entries(byLayer ?? {});
    if (layers.length < 2) return "";
    const first = layers[0][0];
    return (
      ` To read it one layer at a time instead (${layers.map(([layer, count]) => `${layer} ${count}`).join(", ")}): ` +
      `${briefCall({ ...options.callArgs, sections: names, layers: [first] })}, ` +
      "then each other layer, each following its own next-page call."
    );
  };
  /** The call that reads on in each element whose connections the answer holds a page of. */
  const connectionNote = (): string[] => {
    if (cutElements.length === 0) return [];
    const shown = cutElements.slice(0, 3).map(
      ({ section, id, page }) =>
        `${id} lists ${page.returned} of its ${page.total} connections: next: ` +
        briefCall({ ...ownArgs(options.callArgs), sections: [section], ids: [id], connectionOffset: page.nextOffset })
    );
    const left = cutElements.length - shown.length;
    return [
      `Connections are a page (connectionPage). ${shown.join("; ")}` +
        `${left > 0 ? `; ${left} more the same way, each with its id and connectionPage.nextOffset` : ""}.`,
    ];
  };

  /** The answer with every list a page of `n` items from the offset; `all` is a full answer that leaves nothing out. */
  const render = (n: number, all = false) => {
    cutElements.length = 0;
    widest = 0;
    for (const renderer of renderers) renderer(n);
    delete out.page;
    if (lists.length > 0 && !all) {
      const returned = (l: PagedList) => Math.max(0, Math.min(n, l.total - offset));
      const more = lists.some((l) => l.total > offset + n);
      const partial = [...new Set(lists.filter((l) => returned(l) < l.total && l.summary).map((l) => l))];
      out.page = {
        offset,
        totals: Object.fromEntries(lists.map((l) => [l.key, l.total])),
        returned: Object.fromEntries(lists.map((l) => [l.key, returned(l)])),
        ...(more ? { nextOffset: offset + n } : {}),
        ...(partial.length > 0 ? { summaries: Object.fromEntries(partial.map((l) => [l.key, l.summary!()])) } : {}),
      };
    }
    const page = out.page;
    if (all) {
      out.more = [...notes, `The sections asked for ${which}, in full. Call without sections for the compact brief.`].join(" ");
      return out;
    }
    const short = page ? lists.filter((l) => page.returned[l.key] < l.total) : [];
    const past = offset > 0 && lists.length > 0 && longest === 0;
    const apart = [...cutApart, ...(cutElements.length > 0 ? ["the connections named above"] : [])];
    const narrower = whole
      ? "For less, name the sections you need, narrowed with layers, types or ids " +
        `(changeset_brief ${JSON.stringify({ ...ownArgs(options.callArgs), detail: "compact", sections: ["changes"] })}).`
      : "";
    const state = !page
      ? ""
      : short.length === 0
        ? apart.length === 0
          ? " Every list is whole (page.totals)."
          : ` The paged lists are whole (page.totals); ${apart.join(" and ")} ${apart.length === 1 ? "is" : "are"} not, as said above.`
        : page.nextOffset === undefined
          ? ` This is the last page (from ${offset}); page.totals has each list's length, and counts and summaries are over the whole lists.`
          : ` Not everything is here: ${short.map((l) => `${l.key} holds ${page.returned[l.key]} of ${l.total}`).join("; ")}` +
            `${offset > 0 ? ` (from ${offset})` : ""}; counts and summaries are over the whole lists.` +
            ` Next page: ${briefCall({ ...nextArgs, offset: page.nextOffset })}.` +
            layerReading(short) +
            (options.limit === undefined
              ? ` The page is sized to keep the answer near ${Math.round(target / 1024)} KB: pass targetBytes for larger or ` +
                `smaller pages, limit for at most that many items${whole ? "" : ", or narrow with layers, types or ids"}.`
              : "");
    out.more = [
      ...notes,
      ...connectionNote(),
      ...(past ? [`offset ${offset} is past the end of every list here (page.totals has their lengths).`] : []),
      (whole
        ? `The full brief is past ${Math.round(target / 1024)} KB, so it comes a page at a time under its own names.`
        : `Only the sections asked for are returned ${which}, each ${full ? "in full" : "in its compact form"}.`) +
        state +
        (whole ? ` ${narrower}` : full ? " Call without sections for the compact brief." : ` Add detail: "full" for these sections in full, or call without sections for the compact brief.`),
    ].join(" ");
    return out;
  };

  if (!bounded) return render(Number.MAX_SAFE_INTEGER, true);
  const fits = (n: number, all = false) => measure(render(n, all)) <= target;
  // A full answer that fits is the whole of what was asked, with no page.
  if (full && !whole && offset === 0 && connectionOffset === 0 && options.limit === undefined && fits(longest, true)) {
    return render(longest, true);
  }

  // The page size: the longest page, up to the caller's limit, that keeps the answer near the target
  // (at least one item). A limit is the most a page holds, not a size that overrides the target (#1334).
  const cap = options.limit === undefined ? longest : Math.min(options.limit, Math.max(longest, 0));
  const limitNote = (held: number) =>
    `limit ${options.limit} would take this answer past the ${Math.round(target / 1024)} KB target, so the page ` +
    `holds ${held}: pass a larger targetBytes for a larger page, or narrow with layers, types or ids.`;
  // With a limit, the note that may say the page holds fewer is measured with the page, so the
  // answer that carries it still fits the target. Its count only shrinks, so its length does too.
  const noteAt = notes.length;
  if (options.limit !== undefined) notes.push(limitNote(cap));
  const size = cap > 0 ? largestFitting(1, cap, fits) : 0;
  if (options.limit !== undefined) {
    if (size < cap) notes[noteAt] = limitNote(size);
    else notes.splice(noteAt, 1);
  }
  // One element with more connections than the answer holds: a page of them, the rest by connectionOffset.
  if (!fits(size) && widest > 1) {
    const most = widest;
    const holds = (connections: number) => {
      connectionCap = connections;
      return fits(size);
    };
    connectionCap = holds(1) ? largestFitting(1, most, holds) : Math.min(most, OVERSIZED_CONNECTIONS);
  }
  return render(size);
}

/** A call's arguments without the ones that narrow or page it: what a call for one part repeats. */
function ownArgs(callArgs: Record<string, unknown> = {}): Record<string, unknown> {
  const narrowing = ["layers", "types", "ids", "milestone", "offset", "limit", "driftLimit", "driftOffset", "since", "connectionOffset"];
  // `unwired` and `unwiredLayers` add the unwired section to any call that carries them.
  return withoutKeys(callArgs, [...narrowing, "unwired", "unwiredLayers"]);
}

function withoutKeys(args: Record<string, unknown> = {}, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => !keys.includes(key)));
}
