/**
 * Pairing planned elements with the built elements they became (`matchPlannedElements`).
 *
 * One function, so everything that compares a plan with a build pairs the same way: changeset_verify
 * today, and codebase_extract's plan coverage (#1323) once it uses it. A planned element is paired
 * with at most one built element, tier by tier, the surest tier first:
 *
 * 1. the same id: exact;
 * 2. the same layer and type, and a source file and symbol both sides name: exact (#1318, #1348). A
 *    source reference the plan carries, adopted by hand or confirmed in the code, is evidence enough
 *    that this is the element, whatever the plan and the code call it;
 * 3. the same layer and type, and the same name ignoring case and separators: probable;
 * 4. the same layer and name, built as another type: probable;
 * 5. the same file and symbol, built as another type: probable;
 * 6. the same layer and type, and a shared source file: probable. When several elements share the
 *    file, the one whose description and name are most like the plan's is taken if it stands alone
 *    (#1348). Two that name different symbols there are two things unless they read alike and the
 *    planned symbol is gone: a large file alone says nothing (#2693). A test sketch names a title,
 *    not a symbol, so the file is enough for it;
 * 7. the same layer and type, and a similar description, when the plan names no source file at all:
 *    probable.
 *
 * After the tiers, a planned test sketch that names a test file and no symbol is paired with the
 * per-function sketches built in that file as a group (#1364): see {@link ElementPairing.group}.
 *
 * Tiers 3 to 7 give a probable match: the caller reports why, and the agent confirms it. A built
 * element that cannot be the build of a planned add (it existed before the plan) is never taken.
 */

import type { BuiltSide, MatchKind, Plan, PlannedElementChange, VerifyElement } from "./changeset-verify.js";
import { cleanFile, elementLocations, elementRouteKey, normPath, routeKey, slugReadsAsRoute, testTitleMatches } from "./code-matcher.js";

/** What a planned element was paired with. */
export interface ElementPairing {
  built: string;
  match: MatchKind;
  /** Why a probable match was made. */
  reason?: string;
  /**
   * Paired by the source symbol the plan and the build both name (not by name): the planned name
   * against the built symbol's name says nothing about whether it is the same element.
   */
  bySource?: boolean;
  /**
   * Set when a planned test sketch that names a test file (no symbol) stands for the per-function
   * sketches built in that file: every built id in the group, `built` being the first. The group is
   * the build of the plan's one sketch, so none of them is an unplanned change.
   */
  group?: string[];
  /**
   * A test sketch paired with a built one only because they share a test file (the plan's sketch may
   * span several cases): its name and reference say nothing of the case, so none is offered to copy.
   */
  fileOnly?: boolean;
}

export interface ElementMatching {
  /** Planned element id → what it was paired with. */
  pairs: Map<string, ElementPairing>;
  /** Planned element id → the built ids that each could be it, when no tier picked one. */
  ambiguous: Map<string, string[]>;
  /**
   * No base index was recorded for the plan, so the elements that existed before it are not known
   * exactly (see Plan.baseElementIds): unchanged elements unrelated to the plan were set aside.
   */
  baseUnknown: boolean;
  /**
   * Planned adds whose id is in the built world but not among what the build changed: they were
   * already in the base (a plan applied before its build). They are not paired with themselves; they
   * were looked for among the build's changed elements, and are listed here whether or not one was found.
   */
  alreadyInBase: Set<string>;
}

export interface MatchingOptions {
  /** Pair by shared source file, with or without the symbol (default true). */
  matchBySource?: boolean;
  /**
   * Whether a planned element's own symbol is still declared in the code the build changed: then it
   * was not renamed, and no element with another symbol is its build (#2693). Unknown when absent.
   */
  stillDeclared?: (planned: VerifyElement) => boolean;
}

// ---------------------------------------------------------------------------
// Names, types, source locations
// ---------------------------------------------------------------------------

export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function idNameSegment(id: string): string | undefined {
  const parts = id.split(".");
  return parts.length >= 3 ? parts.slice(2).join(".") : undefined;
}

export function nameKeys(element: VerifyElement): Set<string> {
  const keys = new Set<string>();
  if (element.name) keys.add(normalizeName(element.name));
  const segment = idNameSegment(element.id);
  if (segment) keys.add(normalizeName(segment));
  keys.delete("");
  return keys;
}

export function namesMatch(a: VerifyElement, b: VerifyElement): boolean {
  const keys = nameKeys(b);
  for (const key of nameKeys(a)) if (keys.has(key)) return true;
  return false;
}

/**
 * Why a planned and a built element are one route, or null: the same method and normalised path (from attributes, a
 * name or a source symbol), or a planned id-name that reads as the built route (`get-api-boards-board-id` is
 * `GET /api/boards/{}`).
 */
export function sameRoute(planned: VerifyElement, candidate: VerifyElement): string | null {
  const built = elementRouteKey(candidate);
  if (!built) return null;
  const own = elementRouteKey(planned);
  if (own) return own === built ? `same route (${built}); the parameters' names do not matter` : null;
  const slug = idNameSegment(planned.id);
  return slug && slugReadsAsRoute(slug, built) ? `the planned id reads as the built route ${built}: confirm in the code` : null;
}

export function sameType(a: VerifyElement, b: VerifyElement): boolean {
  return normalizeName(a.type) === normalizeName(b.type);
}

/** Every file an element's source reference names, as the one matcher reads them (core/code-matcher.ts). */
export function sourceFiles(element: VerifyElement): string[] {
  return elementLocations(element).map((l) => l.file);
}

export function sharedSourceFiles(a: VerifyElement, b: VerifyElement): string[] {
  const files = new Set(sourceFiles(b));
  return sourceFiles(a).filter((f) => files.has(f));
}

export function sharesSourceFile(a: VerifyElement, b: VerifyElement): boolean {
  return sharedSourceFiles(a, b).length > 0;
}

/**
 * The `file#symbol` locations both elements name (both carry the symbol, and it is the same). A route
 * symbol compares by the one matcher's route key, so `POST /boards/{boardId}` and `POST /boards/{}` are
 * one (#2274); the planned spelling is returned.
 */
export function sharedSourceSymbols(a: VerifyElement, b: VerifyElement): string[] {
  const keyed = (element: VerifyElement) =>
    elementLocations(element)
      .filter((l) => l.symbol)
      .map((l) => ({ key: `${l.file}#${routeKey(l.symbol!) ?? l.symbol}`, spelled: `${l.file}#${l.symbol}` }));
  const theirs = new Set(keyed(b).map((k) => k.key));
  return [...new Set(keyed(a).filter((k) => theirs.has(k.key)).map((k) => k.spelled))];
}

/** What of a symbol is compared: a route or a path whole, else its name and what qualifies it. */
function symbolParts(symbol: string): { kind: "route" | "path" | "name"; name: string; owner?: string } {
  const route = routeKey(symbol);
  if (route !== null) return { kind: "route", name: route };
  if (symbol.startsWith("/")) return { kind: "path", name: normPath(symbol) };
  const parts = symbol.split(/[.#:/]+/).filter(Boolean);
  const name = normalizeName(parts.pop() ?? symbol);
  const owner = parts.pop();
  return { kind: "name", name, ...(owner ? { owner: normalizeName(owner) } : {}) };
}

/**
 * Whether the two name symbols in a file they share and none is the same one: `Order.cancel` and
 * `cancel` are one, `Order.cancel` and `Invoice.cancel` are not. A route, a path and a name are
 * different spellings, so only like is compared with like; a side that names no symbol there says nothing.
 */
export function namesDifferentSymbols(planned: VerifyElement, candidate: VerifyElement): boolean {
  const shared = new Set(sharedSourceFiles(planned, candidate));
  const named = (element: VerifyElement) => elementLocations(element).flatMap((l) => (l.symbol && shared.has(l.file) ? [symbolParts(l.symbol)] : []));
  const theirs = named(candidate);
  let compared = false;
  for (const mine of named(planned)) {
    for (const other of theirs) {
      if (mine.kind !== other.kind) continue;
      if (mine.name === other.name && (!mine.owner || !other.owner || mine.owner === other.owner)) return false;
      compared = true;
    }
  }
  return compared;
}

/**
 * The planned element with only the first symbol it names in a file the two share: its own, not a
 * companion's (a type beside a function) that stays when the element is built under another name.
 */
function ownSymbol(planned: VerifyElement, candidate: VerifyElement): VerifyElement {
  const shared = new Set(sharedSourceFiles(planned, candidate));
  const first = elementLocations(planned).find((l) => l.symbol && shared.has(l.file));
  return {
    ...planned,
    sourceReference: { provenance: planned.sourceReference?.provenance ?? "manual", locations: first ? [{ file: first.file, symbol: first.symbol }] : [] },
  };
}

// ---------------------------------------------------------------------------
// Description similarity
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "are", "its", "has", "have", "not", "can", "any", "all", "when", "which", "each"]);

function wordsOf(text: string | undefined): Set<string> {
  return new Set(
    (text ?? "")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

/** How alike a planned and a built element read: their descriptions, and what their names say. */
function likeness(planned: VerifyElement, candidate: VerifyElement): number {
  return (
    jaccard(wordsOf(planned.description), wordsOf(candidate.description)) +
    0.5 * jaccard(wordsOf(`${planned.name} ${idNameSegment(planned.id) ?? ""}`), wordsOf(`${candidate.name} ${idNameSegment(candidate.id) ?? ""}`))
  );
}

/** A description this alike a planned element's, with no file to go by, makes a built element a probable match. */
const DESCRIPTION_MATCH = 0.5;
/** Among elements sharing a file, the likeness that must be reached for one to be picked over the rest. */
const FILE_PICK_MIN = 0.15;

// ---------------------------------------------------------------------------
// The matcher
// ---------------------------------------------------------------------------

interface Tier {
  test: (planned: VerifyElement, candidate: VerifyElement) => boolean;
  reason: (planned: VerifyElement, candidate: VerifyElement) => string;
  match: MatchKind;
  bySource?: boolean;
  /** Paired by a shared file alone (see ElementPairing.fileOnly). */
  fileOnly?: boolean;
  /** Several candidates: pick the one most like the plan's, when it stands clearly ahead. */
  rank?: (planned: VerifyElement, candidate: VerifyElement) => number;
  minRank?: number;
}

export function matchPlannedElements(plan: Plan, built: BuiltSide, options: MatchingOptions = {}): ElementMatching {
  const matchBySource = options.matchBySource ?? true;
  const builtById = new Map(built.elements.map((e) => [e.id, e]));
  const changedIds = new Set((built.changedElements ?? []).map((e) => e.id));
  const claimed = new Set<string>();
  const pairs = new Map<string, ElementPairing>();
  const ambiguous = new Map<string, string[]>();

  const live = plan.elements.filter((e) => e.op !== "delete");
  // Against an as-built changeset (what the build changed is known), a planned add that is already in
  // the base unchanged would match itself: the plan was applied before it was built. That says nothing
  // about the build, so it is matched among the build's changed elements instead (#1307).
  const alreadyInBase = new Set<string>();
  for (const planned of live) {
    if (!builtById.has(planned.id)) continue;
    claimed.add(planned.id);
    if (planned.op === "add" && built.changedElements && !changedIds.has(planned.id)) {
      alreadyInBase.add(planned.id);
      continue;
    }
    pairs.set(planned.id, { built: planned.id, match: "exact" });
  }
  const pending = live.filter((e) => !pairs.has(e.id));

  const tiers: Tier[] = [];
  if (matchBySource) {
    tiers.push({
      test: (p, c) => p.layer === c.layer && sameType(p, c) && sharedSourceSymbols(p, c).length > 0,
      reason: (p, c) => `same source file and symbol (${sharedSourceSymbols(p, c).join(", ")})`,
      match: "exact",
      bySource: true,
    });
  }
  tiers.push(
    {
      test: (p, c) => p.layer === c.layer && sameType(p, c) && namesMatch(p, c),
      reason: (p, c) => `same layer and type, name matches ignoring case and separators ("${p.name}" ~ "${c.name}")`,
      match: "probable",
    },
    {
      // An operation names its route by method and path, or by an id made from them: the route's parameter names are the
      // graph's to drop, so the pairing reads both as a route (#2166).
      test: (p, c) => p.layer === c.layer && sameType(p, c) && sameRoute(p, c) !== null,
      reason: (p, c) => sameRoute(p, c)!,
      match: "probable",
    },
    {
      test: (p, c) => p.layer === c.layer && !sameType(p, c) && namesMatch(p, c),
      reason: (p, c) => `same layer and name, but built as ${c.type} instead of ${p.type}`,
      match: "probable",
    }
  );
  if (matchBySource) {
    tiers.push(
      {
        test: (p, c) => p.layer === c.layer && !sameType(p, c) && sharedSourceSymbols(p, c).length > 0,
        reason: (p, c) => `same source file and symbol (${sharedSourceSymbols(p, c).join(", ")}), but built as ${c.type} instead of ${p.type}`,
        match: "probable",
        bySource: true,
      },
      {
        // A test sketch names its case by title: the case's own, or one under suites the sketch leaves out, or an each-template (#2245).
        test: (p, c) => isSketch(p) && p.layer === c.layer && sameType(p, c) && sharedTitles(p, c).length > 0,
        reason: (p, c) => `same test file, and the sketch's title reads as the case's (${sharedTitles(p, c).join("; ")})`,
        match: "probable",
        bySource: true,
      },
      {
        test: (p, c) =>
          p.layer === c.layer &&
          sameType(p, c) &&
          sharesSourceFile(p, c) &&
          (isSketch(p) || !namesDifferentSymbols(p, c) || (likeness(p, c) >= FILE_PICK_MIN && !options.stillDeclared?.(ownSymbol(p, c)))),
        reason: (p, c) =>
          `same layer and type, shares source file ${sharedSourceFiles(p, c).join(", ")}` +
          (isSketch(p) ? "; a test sketch may span several cases, so neither its name nor its reference is offered to change" : ""),
        match: "probable",
        fileOnly: true,
        rank: likeness,
        minRank: FILE_PICK_MIN,
      }
    );
  }
  tiers.push({
    test: (p, c) =>
      p.layer === c.layer && sameType(p, c) && sourceFiles(p).length === 0 && jaccard(wordsOf(p.description), wordsOf(c.description)) >= DESCRIPTION_MATCH,
    reason: (_p, c) =>
      `same layer and type, and the description reads alike ("${(c.description ?? "").slice(0, 60)}${(c.description ?? "").length > 60 ? "…" : ""}")`,
    match: "probable",
    rank: likeness,
    minRank: DESCRIPTION_MATCH,
  });

  // A planned add cannot have been built as an element that existed before the plan. With the plan's
  // base index that is exact; without one, an unchanged element with no relationship to the plan's
  // elements is taken to predate it.
  const baseIds = plan.baseElementIds ? new Set(plan.baseElementIds) : undefined;
  const builtNeighbors = new Map<string, Set<string>>();
  for (const rel of built.relationships) {
    for (const [a, b] of [
      [rel.source, rel.target],
      [rel.target, rel.source],
    ]) {
      const set = builtNeighbors.get(a) ?? new Set<string>();
      set.add(b);
      builtNeighbors.set(a, set);
    }
  }
  const planTouched = new Set<string>([...plan.elements.map((e) => e.id), ...plan.relationships.flatMap((r) => [r.source, r.target])]);
  const neighborCache = new Map<string, Set<string>>();
  const plannedNeighbors = (id: string): Set<string> => {
    const cached = neighborCache.get(id);
    if (cached) return cached;
    const own = plan.relationships
      .filter((r) => r.op === "add" && (r.source === id || r.target === id))
      .map((r) => (r.source === id ? r.target : r.source));
    const ids = own.length > 0 ? own : [...planTouched].filter((other) => other !== id);
    const near = new Set(ids.flatMap((other) => [other, pairs.get(other)?.built ?? other]));
    neighborCache.set(id, near);
    return near;
  };
  let baseUnknown = false;
  const canBeBuildOf = (planned: PlannedElementChange, candidate: VerifyElement): boolean => {
    if (planned.op !== "add") return true;
    if (baseIds) return !baseIds.has(candidate.id);
    if (changedIds.has(candidate.id)) return true;
    baseUnknown = true;
    const near = plannedNeighbors(planned.id);
    for (const other of builtNeighbors.get(candidate.id) ?? []) if (near.has(other)) return true;
    return false;
  };

  for (const tier of tiers) {
    for (const planned of pending) {
      if (pairs.has(planned.id)) continue;
      const candidates = built.elements.filter(
        (c) =>
          !claimed.has(c.id) &&
          (!alreadyInBase.has(planned.id) || changedIds.has(c.id)) &&
          tier.test(planned, c) &&
          canBeBuildOf(planned, c)
      );
      if (candidates.length === 0) continue;
      let chosen = candidates;
      if (chosen.length > 1 && changedIds.size > 0) {
        const changed = chosen.filter((c) => changedIds.has(c.id));
        if (changed.length > 0) chosen = changed;
      }
      if (chosen.length > 1 && tier.rank) {
        const scored = chosen.map((c) => ({ c, score: tier.rank!(planned, c) })).sort((a, b) => b.score - a.score);
        if (scored[0].score >= (tier.minRank ?? 0) && scored[0].score > scored[1].score) chosen = [scored[0].c];
      }
      if (chosen.length === 1) {
        const candidate = chosen[0];
        claimed.add(candidate.id);
        // A file and symbol that other planned elements name too does not tell which of them this
        // built element is: the pair is offered as probable, never exact.
        const sharers =
          tier.match === "exact"
            ? pending.filter((o) => o.id !== planned.id && !pairs.has(o.id) && o.layer === planned.layer && sameType(o, planned) && sharedSourceSymbols(o, candidate).length > 0)
            : [];
        const shared = sharers.length > 0;
        pairs.set(planned.id, {
          built: candidate.id,
          match: shared ? "probable" : tier.match,
          reason: shared
            ? `${tier.reason(planned, candidate)}, but ${sharers.map((o) => o.id).join(", ")} name${sharers.length === 1 ? "s" : ""} it too: confirm which is which`
            : tier.reason(planned, candidate),
          ...(tier.bySource ? { bySource: true } : {}),
          ...(tier.fileOnly && isSketch(planned) ? { fileOnly: true } : {}),
        });
        ambiguous.delete(planned.id);
      } else if (!ambiguous.has(planned.id)) {
        ambiguous.set(
          planned.id,
          chosen.map((c) => c.id)
        );
      }
    }
  }

  // A planned test sketch for a whole test file, built as one sketch per test in it.
  for (const planned of pending) {
    if (pairs.has(planned.id)) continue;
    const group = groupTestFileSketches(planned, built.elements, claimed, (c) => canBeBuildOf(planned, c));
    if (!group) continue;
    for (const id of group.ids) claimed.add(id);
    pairs.set(planned.id, {
      built: group.ids[0],
      match: "probable",
      reason: `a planned sketch of the test file ${group.file}, built as ${group.ids.length} per-test sketches in it (${group.ids.slice(0, 5).join(", ")}${group.ids.length > 5 ? ", ..." : ""}): matched as a group`,
      bySource: true,
      group: group.ids,
    });
    ambiguous.delete(planned.id);
  }
  // A planned test sketch that names a describe block, built as the cases in it: the group is the match (#2245).
  for (const planned of pending) {
    if (pairs.has(planned.id)) continue;
    const group = groupSuiteSketches(planned, built.elements, claimed, (c) => canBeBuildOf(planned, c));
    if (!group) continue;
    for (const id of group.ids) claimed.add(id);
    pairs.set(planned.id, {
      built: group.ids[0],
      match: "probable",
      reason: `a planned sketch of the suite "${group.suite}" in ${group.file}, built as ${group.ids.length} case sketch(es) under it (${group.ids.slice(0, 5).join(", ")}${group.ids.length > 5 ? ", ..." : ""}): matched as a group`,
      bySource: true,
      group: group.ids,
    });
    ambiguous.delete(planned.id);
  }
  return { pairs, ambiguous, baseUnknown, alreadyInBase };
}

const isSketch = (e: VerifyElement) => normalizeName(e.type) === "testcasesketch";

/** `file#symbol` pairs where the planned sketch's title reads as the built case's own or a tail of its suite path (not a describe block). */
function sharedTitles(p: VerifyElement, c: VerifyElement): string[] {
  const out: string[] = [];
  const theirs = elementLocations(c).filter((l) => l.symbol);
  for (const l of elementLocations(p)) {
    if (!l.symbol) continue;
    for (const o of theirs) {
      if (o.file !== l.file) continue;
      const how = testTitleMatches(l.symbol, o.symbol!);
      if (how === "same" || how === "trailing") out.push(`${l.file}: "${l.symbol}" ~ "${o.symbol}"`);
    }
  }
  return out;
}

/** The built case sketches under a describe block a planned sketch names as its symbol (one or more). */
function groupSuiteSketches(
  planned: PlannedElementChange,
  candidates: VerifyElement[],
  claimed: ReadonlySet<string>,
  canBeBuildOf: (c: VerifyElement) => boolean
): { file: string; suite: string; ids: string[] } | undefined {
  if (!isSketch(planned)) return undefined;
  for (const l of elementLocations(planned)) {
    if (!l.symbol) continue;
    const ids = candidates
      .filter(
        (c) =>
          !claimed.has(c.id) &&
          c.layer === planned.layer &&
          sameType(c, planned) &&
          elementLocations(c).some((o) => o.file === l.file && !!o.symbol && testTitleMatches(l.symbol!, o.symbol) === "suite") &&
          canBeBuildOf(c)
      )
      .map((c) => c.id)
      .sort();
    if (ids.length >= 1) return { file: l.file, suite: l.symbol, ids };
  }
  return undefined;
}

/** Elements of this type name the file of a test: a sketch of the test file's tests as a whole. */
const TEST_SKETCH_TYPE = "testcasesketch";

/**
 * The built per-test sketches a planned test sketch stands for: the plan's sketch names a file and
 * no symbol (the tests it describes were not written yet, or are many), and two or more unclaimed
 * built sketches name that file with a symbol each. One built sketch alone is the file-sharing tier's
 * to pair; none leaves the plan's sketch to be reported missing.
 */
function groupTestFileSketches(
  planned: PlannedElementChange,
  candidates: VerifyElement[],
  claimed: ReadonlySet<string>,
  canBeBuildOf: (c: VerifyElement) => boolean
): { file: string; ids: string[] } | undefined {
  if (normalizeName(planned.type) !== TEST_SKETCH_TYPE) return undefined;
  const locations = planned.sourceReference?.locations ?? [];
  const named = locations.filter((l) => cleanFile(l?.file).length > 0);
  // Only a plan that names files alone: a symbol says which test it is, and the symbol tier decides.
  if (named.length === 0 || named.some((l) => l.symbol?.trim())) return undefined;
  for (const file of new Set(named.map((l) => cleanFile(l.file)))) {
    const ids = candidates
      .filter(
        (c) =>
          !claimed.has(c.id) &&
          c.layer === planned.layer &&
          sameType(c, planned) &&
          (c.sourceReference?.locations ?? []).some((l) => cleanFile(l?.file) === file && !!l.symbol?.trim()) &&
          canBeBuildOf(c)
      )
      .map((c) => c.id)
      .sort();
    if (ids.length >= 2) return { file, ids };
  }
  return undefined;
}
