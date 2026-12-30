/**
 * Triage views over an extraction run's undecided cards: the groups an agent decides by before it
 * reads any card, the cards by filter, the functions many services share, and (when verifying) the
 * planned elements with no as-built candidate yet. Pure: `codebase_extract` renders them, and the
 * CLI and the viewer can call the same functions.
 *
 * Every count here is over the whole set given, never over a page of it (the "no unseen limits"
 * principle): {@link pageOf} is the one place a list is shortened, and it always says so.
 */
import type { UndecidedCard } from "./extraction-plan.js";
import { visibilityMatches } from "./cards/visibility.js";
import { filesMatcher } from "./project-rules.js";
import { rejectionRemedy, rejectionStopped, rejectionText, type RejectionLookup } from "./recorded-rejections.js";

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

/** A list shortened to a page, with its true total and how to get the rest. */
export interface Paged<T> {
  /** Items in the whole list. */
  total: number;
  /** Items in this page. */
  returned: number;
  /** Where this page starts, when not at 0. */
  offset?: number;
  /** The offset of the next page; absent when nothing is left. */
  nextOffset?: number;
  items: T[];
  /** The call that returns the next page, in words; absent when nothing is left. */
  more?: string;
}

/**
 * One page of a list. `more` says, given the next offset, the exact call for the next page.
 * A `limit` of 0 returns no items and the total, with the call that lists them.
 */
export function pageOf<T>(items: readonly T[], limit: number, offset = 0, more?: (nextOffset: number) => string): Paged<T> {
  const start = Math.max(0, Math.min(offset, items.length));
  const page = items.slice(start, start + Math.max(0, limit));
  const next = start + page.length;
  return {
    total: items.length,
    returned: page.length,
    ...(start ? { offset: start } : {}),
    items: page,
    ...(next < items.length ? { nextOffset: next, ...(more ? { more: more(next) } : {}) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Cards by filter
// ---------------------------------------------------------------------------

/** Which cards a view lists. Every condition given must hold. */
export interface CardFilter {
  /** A file, a folder or a glob from the codebase root, or several. */
  files?: string | string[];
  label?: string | string[];
  visibility?: string | string[];
  /** The card's kind: no-rule, narrowed, ambiguous, needs-attributes, unhandled-route, decision-record. */
  kind?: string | string[];
  nested?: boolean;
  /** With a since run: true for the symbols the range changed, false for the ones it did not touch. */
  changed?: boolean;
  /** With a plan active before a since run: true for cards an element of the plan names (`planned`), false for the rest. */
  planned?: boolean;
}

function asList(v: string | string[] | undefined): string[] | undefined {
  return v === undefined ? undefined : Array.isArray(v) ? v : [v];
}

/** Whether a since run lists a card to decide: the range changed its lines, or its code changed since it was decided (#2454). */
export function inPile(c: Pick<UndecidedCard, "changedInRange" | "checkAgain">): boolean {
  return !!c.changedInRange || !!c.checkAgain;
}

export function filterCards<T extends UndecidedCard>(cards: readonly T[], filter: CardFilter): T[] {
  const files = asList(filter.files)?.map(filesMatcher);
  const labels = asList(filter.label);
  const visibility = asList(filter.visibility);
  const kinds = asList(filter.kind);
  return cards.filter((c) => {
    if (files && !(c.file && files.some((m) => m(c.file!.replace(/\\/g, "/").replace(/^\.\//, ""))))) return false;
    if (labels && !labels.includes(c.label)) return false;
    if (visibility && !visibilityMatches(visibility, c)) return false;
    if (kinds && !kinds.includes(c.kind)) return false;
    if (filter.nested !== undefined && !!c.nested !== filter.nested) return false;
    if (filter.changed !== undefined && inPile(c) !== filter.changed) return false;
    if (filter.planned !== undefined && !!c.planned !== filter.planned) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

/** Undecided cards in one folder (or one file), counted by what a rule can name. */
export interface TriageGroup {
  /** The folder, ending in `/`, or the file when the group is one file. `(no file)` for cards without one. */
  path: string;
  cards: number;
  files: number;
  /** With a since run: cards the range changed. */
  changed?: number;
  /** Cards by label (`Function`, `Method`, `Interface`, ...). */
  labels: Record<string, number>;
  /** Cards by visibility, `nested` counted on its own; cards with none are left out. */
  visibility: Record<string, number>;
  /** Model elements sourced to a file in this group. */
  elements: number;
  /** No model element names a file here, while the model names files elsewhere: perhaps not product code. */
  noElement?: true;
}

/** Cards by label and visibility: the shape of a rule (`where: {label, visibility}`). */
export interface KindRow {
  label: string;
  /** `nested` for a nested function, else the visibility, else `none` (a card with no visibility). */
  visibility: string;
  cards: number;
  changed?: number;
}

export interface GroupOptions {
  /** How many leading folders name a group (default 2: `cli/src/`). */
  depth?: number;
  /** Group by file instead of by folder: one group per file. */
  byFile?: boolean;
  /** Whether the run is a `since` run, so groups count changed cards. */
  since?: boolean;
}

export const DEFAULT_GROUP_DEPTH = 2;

/** A codebase-relative path as cards and rules compare it: forward slashes, no leading `./`; null stays null. */
export function normFile(file: string): string;
export function normFile(file: string | null | undefined): string | null;
export function normFile(file: string | null | undefined): string | null {
  return file ? file.replace(/\\/g, "/").replace(/^\.\//, "") : null;
}

export function groupPath(file: string | null, depth: number, byFile = false): string {
  if (!file) return "(no file)";
  if (byFile) return normFile(file);
  const parts = normFile(file).split("/");
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, Math.min(depth, parts.length - 1)).join("/")}/`;
}

/**
 * The cards grouped by folder, largest group first. `referenced` is every file a model element is
 * sourced to (with the number of elements): it gives each group's `elements`, and `noElement`
 * marks a group the model names no file in, when it names files at all.
 */
export function groupCards(cards: readonly UndecidedCard[], referenced: ReadonlyMap<string, number>, options: GroupOptions = {}): TriageGroup[] {
  const depth = Math.max(1, options.depth ?? DEFAULT_GROUP_DEPTH);
  const groups = new Map<string, TriageGroup & { fileSet: Set<string> }>();
  for (const c of cards) {
    const key = groupPath(c.file, depth, options.byFile);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { path: key, cards: 0, files: 0, labels: {}, visibility: {}, elements: 0, fileSet: new Set() }));
    g.cards++;
    if (c.file) g.fileSet.add(normFile(c.file));
    g.labels[c.label] = (g.labels[c.label] ?? 0) + 1;
    const v = c.nested ? "nested" : c.visibility;
    if (v) g.visibility[v] = (g.visibility[v] ?? 0) + 1;
    if (options.since && c.changedInRange) g.changed = (g.changed ?? 0) + 1;
  }
  const elementsUnder = new Map<string, number>();
  for (const [file, n] of referenced) {
    const key = groupPath(file, depth, options.byFile);
    elementsUnder.set(key, (elementsUnder.get(key) ?? 0) + n);
  }
  const anyReferenced = referenced.size > 0;
  return [...groups.values()]
    .map(({ fileSet, ...g }) => {
      const elements = elementsUnder.get(g.path) ?? 0;
      // A group that is a single file is named by the file.
      const only = fileSet.size === 1 ? [...fileSet][0] : null;
      return {
        ...g,
        path: only && g.path.endsWith("/") && g.cards > 0 && only.split("/").length - 1 <= depth ? only : g.path,
        files: fileSet.size,
        elements,
        ...(anyReferenced && !elements && g.path !== "(no file)" ? { noElement: true as const } : {}),
      };
    })
    .sort((a, b) => b.cards - a.cards || a.path.localeCompare(b.path));
}

/** The cards by label and visibility, largest first. */
export function kindRows(cards: readonly UndecidedCard[], since = false): KindRow[] {
  const rows = new Map<string, KindRow>();
  for (const c of cards) {
    const visibility = c.nested ? "nested" : (c.visibility ?? "none");
    const key = `${c.label}|${visibility}`;
    let row = rows.get(key);
    if (!row) rows.set(key, (row = { label: c.label, visibility, cards: 0 }));
    row.cards++;
    if (since && c.changedInRange) row.changed = (row.changed ?? 0) + 1;
  }
  return [...rows.values()].sort((a, b) => b.cards - a.cards || a.label.localeCompare(b.label) || a.visibility.localeCompare(b.visibility));
}

// ---------------------------------------------------------------------------
// Functions many services share
// ---------------------------------------------------------------------------

/** A function or component that realizes more services than the threshold: a shared helper, probably. */
export interface SharedHelperGroup {
  id: string;
  /** Services it realizes, by the calls extraction read. */
  services: number;
  /** Of those links, how many this run stages (the rest are in the model or the changeset already). */
  staging: number;
}

export interface SharedHelpers {
  /** A function is listed when it realizes more than this many services. */
  sharedBy: number;
  /** The listed functions' links, in all, and how many of them this run stages. */
  links: number;
  staging: number;
  helpers: SharedHelperGroup[];
}

export const DEFAULT_SHARED_BY = 5;

/**
 * The elements that realize more than `sharedBy` services, from the relationships extraction
 * reads (`all`: every `realizes <service>` link the code shows; `staging`: the subset this run
 * stages). Nothing is dropped here: the caller decides, by a rule or a reject, on record.
 */
export function sharedHelperGroups(
  all: ReadonlyArray<{ source: string; predicate: string; target: string }>,
  staging: ReadonlyArray<{ source: string; predicate: string; target: string }>,
  isService: (id: string) => boolean,
  sharedBy = DEFAULT_SHARED_BY
): SharedHelpers {
  const count = (list: ReadonlyArray<{ source: string; predicate: string; target: string }>) => {
    const by = new Map<string, Set<string>>();
    for (const r of list) {
      if (r.predicate !== "realizes" || !isService(r.target)) continue;
      (by.get(r.source) ?? by.set(r.source, new Set()).get(r.source)!).add(r.target);
    }
    return by;
  };
  const allBy = count(all);
  const stagingBy = count(staging);
  const helpers = [...allBy]
    .filter(([, services]) => services.size > sharedBy)
    .map(([id, services]) => ({ id, services: services.size, staging: stagingBy.get(id)?.size ?? 0 }))
    .sort((a, b) => b.services - a.services || a.id.localeCompare(b.id));
  return {
    sharedBy,
    links: helpers.reduce((n, h) => n + h.services, 0),
    staging: helpers.reduce((n, h) => n + h.staging, 0),
    helpers,
  };
}

// ---------------------------------------------------------------------------
// Plan coverage (verify)
// ---------------------------------------------------------------------------

/** A planned element and what the as-built side has for it. */
export interface PlanCoverageItem {
  /** The planned element's id. */
  planned: string;
  type: string;
  /**
   * `staged`: the as-built changeset (or the model) has an element for it. `candidates`: it has
   * none, and cards in its source files (or of its name) could be staged as it. `none`: nothing
   * in the run's scope is a candidate.
   */
  status: "staged" | "candidates" | "none";
  /** `update` for an element the plan changes (the base model has it): its coverage is whether the as-built side changes it too (#2177). */
  op?: "update";
  /** For an update `candidates` item: extraction suggests the update (suggestedUpdates) and the agent has not accepted it yet. */
  suggestedUpdate?: true;
  /** For an update `candidates` item: the range changed the element's code (or a file it names), with no update to suggest (#2720). */
  codeChanged?: true;
  /** For `staged`: the as-built element. */
  asBuilt?: string;
  /** For `staged`: a probable pairing (by name or by a shared file), with why: the agent confirms it. Absent for an exact one. */
  match?: "probable";
  reason?: string;
  /** For `candidates`: the cards, each with the type the plan gives the element. */
  candidates?: Array<{ cardId: string; symbol: string; file: string | null; label: string; changedInRange?: true; sharedWords?: string[] }>;
  /**
   * For `candidates` of an element the plan gave no code to: how many more changed cards of its type share no word with its name or description.
   * They are in the run's cards (view: {planned: true}), only left out of this element's list (#2484).
   */
  othersNotListed?: number;
}

export interface PlannedElementRef {
  id: string;
  layer: string;
  type: string;
  name: string;
  /** Its description, which its candidates are ranked by when it names no code (#2484). */
  description?: string;
  /** Files (and symbols) its source reference names, when it has one. */
  locations: Array<{ file: string; symbol?: string }>;
  /** `update`: the plan changes an element the model has, rather than adding one. */
  op?: "add" | "update";
}

/** What the as-built side did to the plan's updated elements (staged updates and suggested ones), and what the range did to their code. */
export interface UpdateCoverageInput {
  staged: ReadonlySet<string>;
  suggested: ReadonlySet<string>;
  /**
   * What the range changed of an element's code: the symbols it names, or (where they were not read) a file it names, deleted
   * or renamed ones included. `unread`: the run was limited to other files. Undefined: neither was changed.
   */
  changed?: (p: PlannedElementRef) => "code" | "file" | "unread" | undefined;
}

/** The types a card may be: its candidates and the type its suggestion names. */
function cardTypesOf(c: UndecidedCard): string[] {
  const suggested = c.suggestion && c.suggestion.as !== "none" && c.suggestion.as !== "narrow" ? [c.suggestion.as] : [];
  return [...c.candidates, ...suggested];
}

/** Whether a card of this label can be an element of this type: a test suite or case is only ever a test element (#2106). */
function labelCanBe(c: UndecidedCard, type: string): boolean {
  return type.startsWith("testing.") || (c.label !== "TestSuite" && c.label !== "TestCase");
}

function slug(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

const STOP_WORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "when", "each", "its", "are", "not", "has", "have", "any", "all", "one", "per"]);

/** The words of a name or a sentence, lower-cased, split at camelCase, digits and punctuation, without the short and the common. */
function wordsOf(text: string): string[] {
  return [...new Set(text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !STOP_WORDS.has(w)))];
}

/** Whether two words are the same one: equal, or one the other's stem (`changeset` and `changesets`, `load` and `loader`). */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

/**
 * The words a planned element's name and description share with a card's symbol, for ranking the cards offered for an element the plan gave no
 * code to (#2484). Evidence of likeness only: it picks which cards to list first, and decides nothing about what is modelled.
 */
function sharedWords(nameWords: readonly string[], descriptionWords: readonly string[], c: UndecidedCard): { words: string[]; score: number } {
  const symbolWords = wordsOf(c.symbol);
  const inName = nameWords.filter((w) => symbolWords.some((x) => sameWord(w, x)));
  const inDescription = descriptionWords.filter((w) => !nameWords.includes(w) && symbolWords.some((x) => sameWord(w, x)));
  return { words: [...inName, ...inDescription], score: inName.length * 2 + inDescription.length };
}

/** Whether a symbol is the one a source location names: the name itself, or a member under it. */
export const isNamed = (symbol: string, named: string): boolean => symbol === named || symbol.endsWith(`.${named}`);

/**
 * For each element a plan adds: whether the as-built side has it, and if not, which cards could be
 * it. Whether the as-built side has it is not decided here: `paired` is what the one matcher
 * (matchPlannedElements, core/changeset-matching.ts) paired, the same pairing changeset_verify
 * makes, so the two never disagree (#1323): an id, a layer and type with a name, or a source file
 * and symbol. A card is a candidate for an unpaired element when it is in one of the planned
 * element's source files, or its symbol reads as the planned element's name.
 */
export function planCoverage(
  planned: readonly PlannedElementRef[],
  paired: ReadonlyMap<string, { built: string; match: "exact" | "probable"; reason?: string }>,
  cards: readonly UndecidedCard[],
  updates: UpdateCoverageInput = { staged: new Set(), suggested: new Set() },
  rejectionOf?: RejectionLookup
): PlanCoverageItem[] {
  const cardsByFile = new Map<string, UndecidedCard[]>();
  const cardsBySlug = new Map<string, UndecidedCard[]>();
  for (const c of cards) {
    if (c.file) (cardsByFile.get(normFile(c.file)) ?? cardsByFile.set(normFile(c.file), []).get(normFile(c.file))!).push(c);
    const key = slug(c.symbol);
    (cardsBySlug.get(key) ?? cardsBySlug.set(key, []).get(key)!).push(c);
    // A test case card is named for its suites too (`planPorts (#587) sides > nests two Us`): a sketch planned under the test's own title is that card as well (#2391).
    const title = c.symbol.split(" > ").pop()!;
    if (title !== c.symbol) {
      const titleKey = slug(title);
      if (titleKey !== key) (cardsBySlug.get(titleKey) ?? cardsBySlug.set(titleKey, []).get(titleKey)!).push(c);
    }
  }
  const out: PlanCoverageItem[] = [];
  for (const p of planned) {
    const type = `${p.layer}.${p.type}`;
    // An element the plan updates: the as-built side has it when it stages the update, and offers it when extraction suggests one (#2177).
    if (p.op === "update") {
      if (updates.staged.has(p.id)) out.push({ planned: p.id, type, op: "update", status: "staged", asBuilt: p.id });
      else if (updates.suggested.has(p.id)) out.push({ planned: p.id, type, op: "update", status: "candidates", suggestedUpdate: true, candidates: [] });
      else {
        // The model has the element, and code that says nothing new about it stages nothing: the code itself is what to read (#2720).
        const changed = updates.changed?.(p);
        out.push(
          changed && changed !== "unread"
            ? {
                planned: p.id,
                type,
                op: "update",
                status: "candidates",
                codeChanged: true,
                candidates: [],
                reason: `the model has it, and the range changed ${changed === "code" ? "its code" : "a file it names"}; this run has no update of it to stage: read the change and, if it is what the plan says, stage the update with model_update`,
              }
            : { planned: p.id, type, op: "update", status: "none", reason: changed === "unread" ? "the model has it; this run was limited to other files of the range" : "the model has it, and the range did not change its code" }
        );
      }
      continue;
    }
    const pair = paired.get(p.id);
    if (pair) {
      out.push({
        planned: p.id,
        type,
        status: "staged",
        asBuilt: pair.built,
        ...(pair.match === "probable" ? { match: "probable" as const, ...(pair.reason ? { reason: pair.reason } : {}) } : {}),
      });
      continue;
    }
    const nameSlug = p.id.split(".").slice(2).join(".");
    const found = new Map<string, UndecidedCard>();
    let fileOnly: string | undefined;
    /** Why a symbol the plan names has no card, when a recorded rejection is why (#2684). */
    let stopped: string | undefined;
    for (const l of p.locations) {
      const inFile = cardsByFile.get(normFile(l.file)) ?? [];
      const hits = inFile.filter((c) => !l.symbol || isNamed(c.symbol, l.symbol));
      // With a symbol on the location only that symbol's card; a file-only location offers the file's cards.
      for (const c of hits) found.set(c.cardId, c);
      const rejection = !hits.length && l.symbol ? rejectionOf?.(l.file, l.symbol) : undefined;
      if (rejection) stopped = `no card is ${l.file}#${l.symbol}: ${rejectionStopped(rejection)} it (${rejectionText(rejection)}); if it is this element, ${rejectionRemedy(rejection)}`;
      // The plan names a symbol the code doesn't have under that name (a component built by a function, a props type): the
      // file's cards that could be this type are offered, for the agent to read, never paired (#2393).
      if (!hits.length && l.symbol) {
        for (const c of inFile) {
          const types = cardTypesOf(c);
          if (!types.length || types.some((t) => t === type || t === `${p.layer}.*`)) {
            found.set(c.cardId, c);
            fileOnly = `no card in ${l.file} is named ${l.symbol}; these are its cards that could be ${type}`;
          }
        }
      }
    }
    for (const c of [...(cardsBySlug.get(nameSlug) ?? []), ...(cardsBySlug.get(slug(p.name)) ?? [])]) found.set(c.cardId, c);
    // A planned element the plan gave no code to: the cards the range changed that may be its type, whatever they are named (#2106).
    let byType = false;
    if (!p.locations.length && !found.size) {
      for (const c of cards) if (c.changedInRange && cardTypesOf(c).some((t) => t === type || t === `${p.layer}.*`)) found.set(c.cardId, c);
      byType = true;
    }
    // A card whose label can't realize the type (a test suite for a ux view) is never offered for it.
    for (const [id, c] of found) if (!labelCanBe(c, type)) found.delete(id);
    if (found.size) {
      // Every changed card of the type is a candidate for each element the plan gave no code to, the same list under each one: those whose
      // symbols share words with the element's name or description come first, alone when there are any (#2484). The others stay in the run's cards.
      const nameWords = wordsOf(p.name);
      const descriptionWords = wordsOf(p.description ?? "");
      const ranked = byType ? [...found.values()].map((c) => ({ c, ...sharedWords(nameWords, descriptionWords, c) })) : [];
      const alike = ranked.filter((r) => r.score > 0).sort((a, b) => b.score - a.score || a.c.symbol.localeCompare(b.c.symbol));
      const narrowed = alike.length > 0 && alike.length < found.size;
      // Symbols that hold the planned name, or are held in it, come first: a compact answer shows only the first few, and a
      // planned `differenceAtBase` built as `readDifferenceAtBase` belongs among them (#2720).
      const nearName = (c: UndecidedCard) => Number(nameSlug.length >= 4 && slug(c.symbol).includes(nameSlug));
      const listed = narrowed ? alike : [...found.values()].sort((a, b) => nearName(b) - nearName(a)).map((c) => ({ c, words: [] as string[], score: 0 }));
      out.push({
        planned: p.id,
        type,
        status: "candidates",
        ...(stopped ?? fileOnly ? { reason: stopped ?? fileOnly } : {}),
        ...(narrowed
          ? {
              reason: `the plan gave this element no code: of the ${found.size} changed card(s) that may be ${type}, these share words with its name or description (sharedWords); the other ${found.size - alike.length} are among the run's undecided cards (view: {changed: true} lists them).`,
              othersNotListed: found.size - alike.length,
            }
          : {}),
        candidates: listed.map(({ c, words }) => ({
          cardId: c.cardId,
          symbol: c.symbol,
          file: c.file,
          label: c.label,
          ...(c.changedInRange ? { changedInRange: true as const } : {}),
          ...(narrowed && words.length ? { sharedWords: words } : {}),
        })),
      });
    } else out.push({ planned: p.id, type, status: "none", ...(stopped ? { reason: stopped } : {}) });
  }
  return out;
}
