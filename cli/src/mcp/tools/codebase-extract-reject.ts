/**
 * codebase_extract's `reject`: the argument, what each item names (a card, a symbol, the files of cards, a relationship),
 * what it records, and how the recorded decisions read back in an answer.
 */

import { readFileSync } from "node:fs";
import { z } from "zod";
import { type CodeHashes } from "../../analyzers/cards/code-hash.js";
import type { NotFollowed } from "../../analyzers/cards/types.js";
import { strictItem } from "../strict-schema.js";
import { decisionKey, parseRouteReference, type UndecidedCard } from "../../analyzers/extraction-plan.js";
import { Changeset, type StagedChange } from "../../core/changeset.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { stagedRelationshipTriple } from "../../core/relationship-staging.js";
import { stagedSourceReference } from "../../core/staged-source-reference.js";
import { filesMatcher } from "../../analyzers/project-rules.js";
import { normFile } from "../../analyzers/triage.js";
import { joinRoutePrefix, sameRouteSymbol } from "../../core/code-matcher.js";
import { unnamedRoute } from "../../core/drift-rule.js";
import { DECLARED_LABELS, hasWord, isExportedIn } from "../../analyzers/cards/visibility.js";
import type { CodeChangesResult } from "../../analyzers/code-changes.js";
import { cardsNamed } from "./codebase-extract-decide.js";
import {
  MAX_LISTED,
  type StoredCards,
  type NotElementDecision,
  type NotRelationshipDecision,
  type DecisionsFile,
  relationshipKey,
  type Decisions,
  type RelationshipRef,
  resolvedTriple,
  stagedRelationshipAdds,
} from "./codebase-extract-records.js";

/** The two forms a reject's relationship takes, for its description and the refusal of a shape that is neither (#2596). */
export const RELATIONSHIP_FORMS = 'the key "source::predicate::target" (as a suggested link\'s key) or {source, predicate, target}';

export const rejectItemSchema = strictItem("A reject[] item", {
        card: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The card's cardId, its symbol (or file#symbol), the id of an element this extraction staged, or code no run showed as a card (outside the since range, or listed by codebase_verify), as file#symbol (a method as file#Class.method) or, for a route, file#METHOD /path. " +
              "Code an element names is not recorded (modelled), and a symbol its file's text does not have is recorded with a warning."
          ),
        files: z
          .string()
          .min(1)
          .optional()
          .describe(
            "A file, a folder or a glob relative to the codebase root (docs/**, scripts/, src/test-pages/**/*.tsx): every undecided card of the last run in matching files."
          ),
        relationship: z
          .union(
            [
              strictItem("A reject[] item's relationship", {
                source: z.string().min(1).describe("The source element id."),
                predicate: z.string().min(1).describe("The predicate, e.g. depends-on."),
                target: z.string().min(1).describe("The target element id."),
              }, [], `A relationship is ${RELATIONSHIP_FORMS}.`),
              z.string().min(1),
            ],
            {
              // Every refusal names both forms (#2596). An object whose only fault is a key it doesn't take is answered by the
              // item's own message above; this one is the union's, for everything else.
              error: (issue) => {
                if (issue.code !== "invalid_union") return undefined;
                const unknownKeys = (issue.errors ?? []).flat().find((e) => e.code === "unrecognized_keys" && e.message);
                if (unknownKeys) return unknownKeys.message;
                return `'reject[].relationship' is not one of its forms: pass ${RELATIONSHIP_FORMS}. Got ${JSON.stringify(issue.input)}.`;
              },
            }
          )
          .optional()
          .describe(
            `A relationship extraction staged (or would stage) that the code doesn't have: ${RELATIONSHIP_FORMS}. The key is the one a suggested link, a recorded not-a-relationship decision and clearRejected carry.`
          ),
        predicate: z
          .string()
          .min(1)
          .optional()
          .describe(
            "With files: not the cards in those files but the relationships with this predicate whose source element is sourced there, as a group (files plus predicate \"tests\" is every test link of a test file or folder)."
          ),
        except: z
          .array(z.string().min(1))
          .optional()
          .describe("With files: cards to leave out of it (cardId, symbol or file#symbol), such as the ones you will model."),
        untouched: z
          .boolean()
          .optional()
          .describe(
            "With files, in a since run: also record the symbols the range did not touch in those files (undecided.untouched). Without it, files covers the cards the range changed, " +
              "the ones you were shown, and leaves the untouched symbols alone (counted per item as untouched)."
          ),
        keep: z
          .boolean()
          .optional()
          .describe(
            "true: write it as a rule to documentation-robotics/extraction-rules.yaml (commit that file) instead of recording it for this worktree, " +
              "so other checkouts leave it out too. A card becomes a rule on its file and symbol, which also stops drift listing what a landed as-built record says of it; files a rule on the pattern (not with except); a relationship a relationship rule."
          ),
        reason: z.string().min(1).describe("Why it is not a model element (or relationship), in a few words."),
      });

/**
 * What a call recorded, as counts (#1182): the decisions the caller asked for are counted, not
 * echoed; the ones this tool inferred (an element or relationship it staged that was unstaged) are
 * listed, since nobody sent them. `verbose` lists every one.
 */
export function recordedSummary<T extends { how: "rejected" | "unstaged" }>(recorded: T[], verbose: boolean | undefined) {
  const inferred = recorded.filter((r) => r.how === "unstaged");
  const listed = verbose ? recorded : inferred;
  return {
    total: recorded.length,
    rejected: recorded.length - inferred.length,
    unstaged: inferred.length,
    // Never shortened: an inferred decision is one nobody sent, so each is shown.
    ...(listed.length ? { items: listed } : {}),
    ...(!verbose && recorded.length > inferred.length ? { note: "The rejected ones are counted, not listed; verbose: true lists every one." } : {}),
  };
}

export function notElementsResult(
  decisions: DecisionsFile,
  skipped: number,
  recorded: Array<{ symbol: string; file: string | null; how: NotElementDecision["how"] }>,
  cleared: number,
  _listLimit = MAX_LISTED,
  verbose?: boolean,
  /** Of a since run: the symbols its range changed that an earlier decision left out, null when the changed lines aren't known. */
  inRange: LeftOutOfRange | null = null
) {
  const total = Object.keys(decisions.notElements).length;
  if (!total && !skipped && !recorded.length && !cleared) return {};
  return {
    notElements: {
      total,
      skipped,
      ...(inRange?.total ? { inRange } : {}),
      ...(recorded.length ? { recorded: recordedSummary(recorded, verbose) } : {}),
      ...(cleared ? { cleared } : {}),
      note: 'Symbols decided not to be elements (rejected, or unstaged after this tool staged them). Runs leave them out; clearRejected forgets them; list: "notElements" lists them.',
    },
  };
}

/** What a range changed of a symbol decided not to be an element (#2800): read in this order. */
export type RangeChange = "now exported" | "added" | "edited";
const RANGE_CHANGES: readonly RangeChange[] = ["now exported", "added", "edited"];

export interface LeftOutSymbol {
  symbol: string;
  file: string;
  how: NotElementDecision["how"];
  reason: string;
  changed: RangeChange;
}

/**
 * The symbols decided not to be elements whose code a range changed (#2800), the newly exported first. A JS/TS symbol is "now
 * exported" when the base declared it without exporting it, whether or not its own lines changed (`export { name }` changes none);
 * other languages' exports are not read. "added" when the base file didn't have it. The records stand: each row is for the agent
 * to read and decide.
 */
export function notElementsInRange(
  symbols: ReadonlyArray<{ key: string; file: string | null; name: string; label: string; changed: boolean }>,
  notElements: DecisionsFile["notElements"],
  range: Pick<CodeChangesResult, "changed" | "deleted" | "fileAtBase" | "readAtBase">,
  textNow: (file: string) => string | null | undefined,
  /** When a file was last written (epoch ms): a decision recorded after that was made with this code to read. */
  writtenAt: (file: string) => number | undefined = () => undefined
): { rows: LeftOutSymbol[]; answered: Set<LeftOutSymbol> } {
  const renamedFrom = new Map([...range.deleted].flatMap(([from, to]) => (to ? [[to, from] as const] : [])));
  const atBase = (file: string) => renamedFrom.get(file) ?? file;
  const recorded = new Map<string, { file: string; name: string; label: string; changed: boolean }>();
  for (const s of symbols) {
    if (!notElements[s.key] || !s.file || !(s.changed || range.changed.has(s.file))) continue;
    recorded.set(s.key, { file: s.file, name: s.name, label: s.label, changed: s.changed || !!recorded.get(s.key)?.changed });
  }
  range.readAtBase?.(new Set([...recorded.values()].filter((r) => range.changed.has(r.file)).map((r) => atBase(r.file))));
  const rows: LeftOutSymbol[] = [];
  const answered = new Set<LeftOutSymbol>();
  for (const [key, r] of recorded) {
    let changed: RangeChange | undefined = r.changed ? "edited" : undefined;
    const base = range.changed.has(r.file) ? range.fileAtBase?.(atBase(r.file)) : undefined;
    const name = r.name.slice(r.name.lastIndexOf(".") + 1);
    if (base === null) {
      if (r.changed) changed = "added";
    } else if (base !== undefined && DECLARED_LABELS.has(r.label)) {
      const member = r.label === "Method";
      const jsts = /\.[cm]?[jt]sx?$/i.test(r.file);
      // What the base text declares is read for JS/TS; elsewhere, only whether it had the name at all.
      const then = jsts ? isExportedIn(base, name, member) : hasWord(base, name) || undefined;
      if (then === undefined) {
        if (r.changed) changed = "added";
      } else if (jsts && !then && isExportedIn(textNow(r.file) ?? "", name, member)) changed = "now exported";
    }
    if (!changed) continue;
    const { symbol, how, reason, at } = notElements[key];
    const row = { symbol, file: r.file, how, reason, changed };
    rows.push(row);
    const written = writtenAt(r.file);
    if (written !== undefined && Date.parse(at) >= written) answered.add(row);
  }
  const order = (row: LeftOutSymbol) => RANGE_CHANGES.indexOf(row.changed);
  return { rows: rows.sort((a, b) => order(a) - order(b) || a.file.localeCompare(b.file) || a.symbol.localeCompare(b.symbol)), answered };
}

/** How many of the newly exported symbols an answer names, and how much of each recorded reason. */
const NOW_EXPORTED_SHOWN = 5;
const REASON_SHOWN = 100;

/** The symbols a range changed that decisions recorded before this call left out of its cards (#2378, #2800). */
export interface LeftOutOfRange {
  total: number;
  rejected: number;
  unstaged: number;
  /** Of them, the ones the range made reachable from other files, read these first: how many, and some by name. */
  nowExported?: { total: number; first?: Array<{ symbol: string; file: string; reason: string }> };
  more?: string;
}

/** The counts of {@link notElementsInRange}'s rows; `nowExported` leaves out the ones decided since the code was committed. */
export function leftOutOfRange({ rows, answered }: ReturnType<typeof notElementsInRange>): LeftOutOfRange {
  const unstaged = rows.filter((r) => r.how === "unstaged").length;
  const exported = rows.filter((r) => r.changed === "now exported" && !answered.has(r));
  return {
    total: rows.length,
    rejected: rows.length - unstaged,
    unstaged,
    ...(exported.length
      ? {
          nowExported: {
            total: exported.length,
            first: exported.slice(0, NOW_EXPORTED_SHOWN).map(({ symbol, file, reason }) => ({ symbol, file, reason: reason.length > REASON_SHOWN ? `${reason.slice(0, REASON_SHOWN)}…` : reason })),
          },
        }
      : {}),
    ...(rows.length ? { more: 'list: "notElementsInRange" lists each with its recorded reason and what changed.' } : {}),
  };
}

/**
 * One row per test case a run read whose card names calls it could not follow (#2789): `list: "notFollowed"` reads them after the
 * card is decided or modelled. Something to check in the test, never drift: nothing is staged from them.
 */
export function notFollowedCases(symbols: ReadonlyArray<{ file: string | null; symbol: string; calls: NotFollowed[] | undefined }>) {
  return symbols.flatMap(({ file, symbol, calls }) => (file && calls?.length ? [{ file, symbol, calls }] : []));
}

/** Said when a range's cards are all decided already, or none is left: why, and how to see them again. */
export function leftOutNote(left: LeftOutOfRange | null): string {
  if (!left?.total) return "";
  const how = [...(left.rejected ? [`${left.rejected} rejected`] : []), ...(left.unstaged ? [`${left.unstaged} unstaged`] : [])].join(", ");
  return ` ${left.total} symbol(s) the range changed are left out by decisions recorded earlier in this worktree (${how}): list: "notElementsInRange" lists them with what changed, and clearRejected with a file#symbol makes one a card again.`;
}

/**
 * A piece of code a `reject` may name: a card of this extraction (this run's or an earlier one's),
 * a symbol it staged, or an element of its changeset that names code (staged now, or unstaged).
 */
export interface Rejectable {
  file: string | null;
  symbol: string;
  label?: string;
  cardId?: string;
  qualifiedName?: string;
  elementId?: string;
  code?: CodeHashes;
}

/**
 * The code an extraction changeset's own extracted elements name: its staged adds, and the adds
 * unstaged from it. Only `extracted` provenance: an element someone wrote by hand (a planned one,
 * with a manual reference) is never a rejection target.
 */
export function changesetRejectables(changeset: Changeset | null, graph: ChangesetGraph | null): Rejectable[] {
  const out: Rejectable[] = [];
  for (const e of graph?.elements.values() ?? []) {
    if (e.status !== "added" || e.sourceReference?.provenance !== "extracted") continue;
    for (const l of e.sourceReference.locations ?? []) {
      if (l.symbol) out.push({ file: normFile(l.file), symbol: l.symbol, elementId: e.id });
    }
  }
  for (const t of changeset?.unstaged ?? []) {
    if (t.rewritten || t.change.type !== "add") continue;
    const ref = stagedSourceReference(t.change.after as Record<string, unknown> | undefined);
    if (ref?.provenance !== "extracted") continue;
    for (const l of ref.locations ?? []) {
      if (l.symbol) out.push({ file: normFile(l.file), symbol: l.symbol, elementId: t.change.elementId });
    }
  }
  return out;
}

/**
 * The extracted elements this extraction staged (not the unstaged ones), one per symbol they name,
 * as cards a `reject` with `files` can match by file: the element id is the card id, which
 * `cardsToReject` reads as the element to unstage. Only adds that carry an origin, which codebase_extract
 * writes: an element the agent staged with model_add has none, and a files reject leaves it alone (#1461).
 */
export function stagedExtractedCards(graph: ChangesetGraph | null, changeset: Changeset | null): UndecidedCard[] {
  const fromExtraction = new Set(
    ((changeset?.changes ?? []) as StagedChange[]).filter((c) => c.type === "add" && c.origin).map((c) => c.elementId)
  );
  const out: UndecidedCard[] = [];
  for (const e of graph?.elements.values() ?? []) {
    if (e.status !== "added" || e.sourceReference?.provenance !== "extracted" || !fromExtraction.has(e.id)) continue;
    for (const l of e.sourceReference.locations ?? []) {
      if (l.symbol) out.push({ cardId: e.id, file: normFile(l.file), symbol: l.symbol, label: e.name } as unknown as UndecidedCard);
    }
  }
  return out;
}

/**
 * The other live elements of the graph that name a symbol (`file#symbol`), besides the one a reject
 * names by id: rejecting an element by its id unstages that element only, and the symbol stays an
 * element's when another still names it (#1255: a planned sketch pointed at the test the duplicate
 * was staged for).
 */
export function otherOwnersOfSymbol(graph: ChangesetGraph | null, key: string, exceptId: string): string[] {
  const owners: string[] = [];
  for (const e of graph?.elements.values() ?? []) {
    if (e.id === exceptId || e.status === "deleted") continue;
    if ((e.sourceReference?.locations ?? []).some((l) => l.symbol && decisionKey(normFile(l.file), l.symbol) === key)) owners.push(e.id);
  }
  return owners;
}

/** One symbol a `reject` names. */
export interface FoundReject {
  file: string | null;
  symbol: string;
  label?: string;
  /** What its code hashed to, when a run read it: the decision keeps it. */
  code?: CodeHashes;
  reason: string;
  index: number;
  elementId?: string;
  /** No run showed it as a card: whether its file's text has the symbol (#2378). */
  outsideCards?: "in-file" | "not-found";
  /** A landed as-built record adds it or left it undecided (#2695): a kept rule on it says so for drift, though its code may be gone. */
  recorded?: true;
  /** A route a landed record spells with another path (the router's prefix, a last slash): recorded and kept under that too (#2930). */
  alsoAs?: string;
}

/** What tells whether code no run showed is there, and whose it is (#2378). */
export interface RejectEvidence {
  /** The live elements (the model's, the extraction changeset's, the plan's) that name a `file#symbol`. */
  owners: (key: string) => string[];
  /** For a route, `in-file` is a route the code has there, `not-found` one it hasn't (#2930). */
  read: (file: string, symbol: string) => "no-file" | "in-file" | "not-found";
  /** The spelling a landed as-built record gives that symbol of that file, where one adds it or left it undecided. */
  recorded?: (file: string, symbol: string) => string | undefined;
  /** The code's own spelling of a route of that file. */
  spelled?: (file: string, symbol: string) => string | undefined;
}

/**
 * The spelling the code gives a route of a file (#2930), also for one named with the router prefix the file
 * declares, which the code graph reads the route without.
 */
export function routeInCode(routes: ReadonlyArray<{ file: string; symbol: string }>, prefixes: readonly string[], file: string, symbol: string): string | undefined {
  const inFile = routes.filter((r) => normFile(r.file) === file);
  const unslashed = (route: string) => route.replace(/(?<=\S)\/+$/, "");
  const same = (route: string) => sameRouteSymbol(unslashed(route), unslashed(symbol));
  const underPrefix = (route: string): boolean => {
    const space = route.indexOf(" ");
    const [method, path] = [route.slice(0, space), route.slice(space + 1)];
    // A path that already starts with the prefix keeps its own.
    return prefixes.some((prefix) => path !== prefix && !path.startsWith(`${prefix}/`) && same(`${method} ${joinRoutePrefix(prefix, path)}`));
  };
  // The closest spelling first: as named, then under other parameter names, then with or without the last slash.
  return (
    inFile.find((r) => r.symbol === symbol) ??
    inFile.find((r) => sameRouteSymbol(r.symbol, symbol)) ??
    inFile.find((r) => same(r.symbol)) ??
    inFile.find((r) => underPrefix(r.symbol))
  )?.symbol;
}

/** Which of the spellings the records give one decision key is this symbol's: the same text, else the same route. */
export function recordedSpelling(spellings: readonly string[] | undefined, symbol: string): string | undefined {
  return spellings?.find((s) => s === symbol) ?? spellings?.find((s) => sameRouteSymbol(s, symbol));
}

/** Whether a file has this text as a whole string literal. */
export function quotesText(file: string, text: string): boolean {
  try {
    const source = readFileSync(file, "utf-8");
    return [`"`, `'`, "`"].some((quote) => source.includes(`${quote}${text}${quote}`));
  } catch {
    return false;
  }
}

/** `file#symbol`, split at the first `#` (a private method's own `#` stays in the symbol; a test's title may have spaces), or null. */
export function codeReference(ref: string): { file: string; symbol: string } | null {
  const hash = ref.indexOf("#");
  return hash > 0 && hash < ref.length - 1 ? { file: normFile(ref.slice(0, hash))!, symbol: ref.slice(hash + 1) } : null;
}

/** The elements that name each `file#symbol` in any of these graphs. */
export function ownersOfSymbols(graphs: readonly ChangesetGraph[]): (key: string) => string[] {
  const owners = new Map<string, Set<string>>();
  for (const graph of graphs) {
    for (const e of graph.elements.values()) {
      if (e.status === "deleted") continue;
      for (const l of e.sourceReference?.locations ?? []) {
        if (!l.symbol) continue;
        const key = decisionKey(normFile(l.file), l.symbol);
        (owners.get(key) ?? owners.set(key, new Set()).get(key)!).add(e.id);
      }
    }
  }
  return (key) => [...(owners.get(key) ?? [])].sort();
}

/**
 * What a `reject` names, one symbol per entry, and the entries it can't place ({@link RejectProblem}).
 * An entry may be a cardId (of the last run, or an earlier run's card the agent has modelled
 * since), an element id the extraction staged, or a symbol (bare, file#symbol or qualified name)
 * that only one of those has. A `file#symbol` none of those has (codebase_verify lists code outside a run's
 * range) is recorded when its file is there and no element names it (#2378): a route in the spelling a landed
 * record or the code gives it (#2930), anything else as named.
 */
export function cardsToReject(
  stored: StoredCards | null,
  fromChangeset: Rejectable[],
  changesetName: string,
  refs: Array<{ card: string; reason: string; index: number }>,
  evidence: RejectEvidence
): { found: FoundReject[]; problems: RejectProblem[] } {
  const known: Rejectable[] = [
    ...(stored?.cards ?? []).map((c) => ({ file: c.file, symbol: c.symbol, label: c.label, cardId: c.cardId, qualifiedName: c.qualifiedName, ...(c.code ? { code: c.code } : {}) })),
    ...(stored?.earlierCards ?? []).map((c) => ({ file: c.file, symbol: c.symbol, label: c.label, cardId: c.cardId, qualifiedName: c.qualifiedName, ...(c.code ? { code: c.code } : {}) })),
    ...(stored?.staged ?? []).map((s) => ({ file: s.file, symbol: s.symbol, label: s.label, elementId: s.id, ...(s.code ? { code: s.code } : {}) })),
    ...fromChangeset,
  ];
  const found: FoundReject[] = [];
  const problems: RejectProblem[] = [];
  // The same symbol can be known several ways (a card, then the element staged for it).
  const distinctSymbols = (matches: Rejectable[]): Rejectable[] => {
    const bySymbol = new Map<string, Rejectable>();
    for (const m of matches) {
      const key = decisionKey(m.file, m.symbol);
      const seen = bySymbol.get(key);
      if (!seen || (!seen.label && m.label)) bySymbol.set(key, m);
    }
    return [...bySymbol.values()];
  };
  const noRun = !stored?.cards?.length && !stored?.earlierCards?.length;
  for (const ref of refs) {
    // An element id names the element: every symbol it names (one per source location).
    const ofElement = known.filter((k) => k.elementId === ref.card);
    if (ofElement.length) {
      // The card's hash over the element's: a check-again card has the code as it is now.
      const codeNow = (d: Rejectable) => known.find((k) => !k.elementId && k.code && decisionKey(k.file, k.symbol) === decisionKey(d.file, d.symbol))?.code ?? d.code;
      for (const d of distinctSymbols(ofElement)) found.push({ file: d.file, symbol: d.symbol, label: d.label, ...(codeNow(d) ? { code: codeNow(d) } : {}), reason: ref.reason, index: ref.index, elementId: ref.card });
      continue;
    }
    const matches = cardsNamed(known, ref.card);
    const distinct = distinctSymbols(matches);
    if (distinct.length === 1) found.push({ file: distinct[0].file, symbol: distinct[0].symbol, label: distinct[0].label, ...(distinct[0].code ? { code: distinct[0].code } : {}), reason: ref.reason, index: ref.index });
    else if (distinct.length > 1) {
      problems.push({
        index: ref.index,
        item: `card: ${ref.card}`,
        status: "ambiguous",
        message: `names more than one card: ${distinct.map((d) => d.cardId ?? `${d.file ?? ""}#${d.symbol}`).join(", ")}`,
      });
    } else {
      const item = `card: ${ref.card}`;
      // A route has no card unless a run shows one: codebase_verify lists the routes in the code only, each as file#METHOD /path (#2189).
      const route = parseRouteReference(ref.card);
      const named = route ? { file: normFile(route.file)!, symbol: route.symbol } : codeReference(ref.card);
      if (!named) {
        problems.push({
          index: ref.index,
          item,
          status: "unknown",
          message: noRun
            ? `no cards recorded for '${changesetName}' in this worktree to reject from: cards are kept per worktree, so a run in another checkout does not count. ` +
              "Run codebase_extract with since (the base commit) here first, or name the code as file#symbol."
            : `not among the cards or staged symbols of '${changesetName}'. Code outside the run is named as file#symbol`,
        });
        continue;
      }
      // The code's own spelling of a route, which may leave off the router prefix the agent wrote (#2930).
      const spelled = route ? evidence.spelled?.(named.file, named.symbol) : undefined;
      const spellings = spelled && spelled !== named.symbol ? [spelled, named.symbol] : [named.symbol];
      const records = () => spellings.flatMap((s) => evidence.recorded?.(named.file, s) ?? []);
      const recordFor = () => records()[0];
      // A record that spells the route with another path is settled under its own spelling too, by the same entry.
      const alsoAs = (symbol: string): { alsoAs?: string } => {
        const record = route ? records().find((r) => unnamedRoute(r) !== unnamedRoute(symbol)) : undefined;
        return record !== undefined ? { alsoAs: record } : {};
      };
      // A card a run showed under the code's spelling is that card, however the route was named.
      const shown = spelled ? distinctSymbols(cardsNamed(known, `${named.file}#${spelled}`)) : [];
      if (shown.length === 1) {
        const [card] = shown;
        found.push({ file: card.file, symbol: card.symbol, label: card.label, ...(card.code ? { code: card.code } : {}), reason: ref.reason, index: ref.index, ...alsoAs(card.symbol) });
        continue;
      }
      const owners = [...new Set(spellings.flatMap((s) => evidence.owners(decisionKey(named.file, s))))];
      if (owners.length) {
        problems.push({ index: ref.index, item, status: "modelled", message: `${owners.join(", ")} name${owners.length === 1 ? "s" : ""} it: nothing recorded. If it is not an element, model_delete that one (or unstage it) instead` });
        continue;
      }
      const read = evidence.read(named.file, named.symbol);
      const record = route || read !== "in-file" ? recordFor() : undefined;
      const recorded = read !== "in-file" && record !== undefined;
      const seen = recorded ? "not-found" : read;
      if (seen === "no-file") {
        problems.push({ index: ref.index, item, status: "unknown", message: `not among the cards or staged symbols of '${changesetName}', and there is no file ${named.file} under the codebase root` });
        continue;
      }
      // A route is held in the first spelling that names its parameters (the code's, a record's, the one sent), which a kept
      // rule then reads as written. A spelling of another path, a router's prefix left on, is not the code's route.
      const held = [spelled, record, named.symbol].find((s) => s !== undefined && !s.includes("{}") && (spelled === undefined || sameRouteSymbol(s, spelled)));
      const asRoute = route ? { symbol: held ?? spelled ?? named.symbol, label: "Route" } : {};
      found.push({ ...named, ...asRoute, reason: ref.reason, index: ref.index, outsideCards: seen, ...(recorded ? { recorded } : {}), ...alsoAs(held ?? spelled ?? named.symbol) });
    }
  }
  return { found, problems };
}

export type RejectItem = z.infer<typeof rejectItemSchema>;

/**
 * A `reject` item that was not applied: it is malformed, or names nothing this extraction has. The
 * other items of the call are still recorded (#1213).
 */
export interface RejectProblem {
  /** The item's place in the call's `reject` list, from 0. */
  index: number;
  /** What the item named, as sent (`files: docs/**`). */
  item: string;
  status: "malformed" | "no-match" | "unknown" | "ambiguous" | "decided" | "waiting" | "modelled";
  message: string;
}

/**
 * A reject item's relationship (#2596): the object, or the key `source::predicate::target` that a suggested link, a recorded decision and
 * clearRejected carry. A string that is not three parts of that form is no relationship (undefined): the item is a problem naming both forms.
 */
export function relationshipRefOf(given: string | RelationshipRef): RelationshipRef | undefined {
  if (typeof given !== "string") return given;
  const [source, predicate, target, ...rest] = given.split("::").map((part) => part.trim());
  return source && predicate && target && !rest.length ? { source, predicate, target } : undefined;
}

/** A reject's items by what they name; an item that doesn't name exactly one of card, files and relationship is a problem. */
export function splitRejects(items: RejectItem[]) {
  const cards: Array<{ card: string; reason: string; index: number }> = [];
  const files: FilesRef[] = [];
  const relationships: Array<{ relationship: RelationshipRef; reason: string; index: number }> = [];
  /** `files` plus `predicate`: every relationship with the predicate whose source is sourced in those files. */
  const groups: Array<{ files: string; predicate: string; reason: string; index: number }> = [];
  const problems: RejectProblem[] = [];
  items.forEach((item, index) => {
    if (item.predicate !== undefined) {
      if (item.files === undefined || item.card !== undefined || item.relationship !== undefined || item.except !== undefined || item.keep) {
        problems.push({ index, item: `predicate: ${item.predicate}`, status: "malformed", message: "predicate goes with files alone (no card, relationship, except or keep): files plus predicate rejects the relationships of that predicate staged now, in this worktree" });
      } else groups.push({ files: item.files, predicate: item.predicate, reason: item.reason, index });
      return;
    }
    const named = (["card", "files", "relationship"] as const).filter((k) => item[k] !== undefined);
    if (named.length !== 1) {
      problems.push({
        index,
        item: named.length ? named.join(" and ") : "(nothing)",
        status: "malformed",
        message: `names ${named.length ? named.join(" and ") : "none of card, files and relationship"}: each item names exactly one of them`,
      });
    } else if (item.except !== undefined && item.files === undefined) {
      problems.push({
        index,
        item: "card or relationship with except",
        status: "malformed",
        message: "except goes with files: it leaves cards out of a files item",
      });
    } else if (item.untouched !== undefined && item.files === undefined) {
      problems.push({
        index,
        item: "card or relationship with untouched",
        status: "malformed",
        message: "untouched goes with files: it says a files item also covers the symbols a since run's range did not touch",
      });
    } else if (item.keep && item.except?.length) {
      problems.push({
        index,
        item: `files: ${item.files}`,
        status: "malformed",
        message: "keep can't carry except: a kept rule covers its whole pattern. Keep a narrower pattern, or decide with a where",
      });
    } else if (item.card !== undefined) cards.push({ card: item.card, reason: item.reason, index });
    else if (item.files !== undefined) files.push({ files: item.files, reason: item.reason, index, ...(item.except ? { except: item.except } : {}), ...(item.untouched ? { untouched: true } : {}) });
    else {
      const relationship = relationshipRefOf(item.relationship!);
      if (relationship) relationships.push({ relationship, reason: item.reason, index });
      else {
        problems.push({
          index,
          item: `relationship: ${JSON.stringify(item.relationship)}`,
          status: "malformed",
          message: `is not a relationship: give ${RELATIONSHIP_FORMS}`,
        });
      }
    }
  });
  return { cards, files, relationships, groups, problems };
}

/** A `files` reject item: the pattern, and the cards it must leave out (`except`). */
export type FilesRef = { files: string; reason: string; index: number; except?: string[]; untouched?: boolean };

/** Why a files reject leaves a card out: an element names it, the plan names it, this call's decide items decided it, except names it, or its file changed since the run (#2670). */
export type FilesSkip = "modelled" | "planned" | "decided" | "staged" | "excepted" | "untouched" | "waiting" | "held";

export type FilesSkipped = Partial<Record<FilesSkip, number>>;

/**
 * The one files reject (#1254, #1394): the cards given (the last run's, or the ones a run's decide
 * items left) in matching files, as card refs (the first reason wins for a card two patterns match),
 * less the cards it must leave out. `skip` says why a card is left out (an element or the plan names
 * it, or this call's decide items decided it); the item's `except` names more. Each left-out card is
 * counted under its reason. A pattern no card is in, or an `except` entry that names none of its
 * cards, is a problem: that item records nothing, so a typo never records the card it meant to keep,
 * and the other items still apply.
 */
export function filesReject(
  cards: readonly UndecidedCard[],
  refs: FilesRef[],
  changesetName: string,
  skip: (card: UndecidedCard) => Exclude<FilesSkip, "excepted" | "untouched"> | null,
  /** Whether an `except` entry names a card this call's decide items already took: satisfied, not a typo (#1692). */
  namesDecided: (entry: string) => boolean = () => false,
  /**
   * Whether a card is a symbol a since run's range did not touch (#1648): the record holds those too,
   * and a files item leaves them alone unless it says `untouched`.
   */
  untouchedCard: (card: UndecidedCard) => boolean = () => false,
  /**
   * The code (`file#symbol` keys) of the staged element an `except` entry names by its id, in the extraction changeset or on the active plan, or null
   * when it names no such element (#1994): the entry is satisfied, and every card of that code is left out.
   */
  elementCode: (entry: string) => string[] | null = () => null
): { refs: Array<{ card: string; reason: string; index: number }>; problems: RejectProblem[]; skipped: Map<number, FilesSkipped>; waiting: Map<number, UndecidedCard[]> } {
  /** Per item, the cards it left out because their files changed since the run was read (#2670). */
  const waiting = new Map<number, UndecidedCard[]>();
  const out = new Map<string, { reason: string; index: number }>();
  const problems: RejectProblem[] = [];
  const skipped = new Map<number, FilesSkipped>();
  for (const ref of refs) {
    const match = filesMatcher(ref.files);
    const hits = cards.filter((c) => {
      const file = normFile(c.file);
      return !!file && match(file);
    });
    if (!hits.length) {
      problems.push({
        index: ref.index,
        item: `files: ${ref.files}`,
        status: "no-match",
        message: cards.length
          ? `no undecided card of '${changesetName}' is in '${ref.files}'`
          : `no cards of '${changesetName}' to reject from: no run in this worktree, and no preview at this commit and range, has shown cards. ` +
            "Run codebase_extract with since (the base commit) and no reject first (or with preview: true and no reject, to see the cards without staging), then reject",
      });
      continue;
    }
    const unmatched = (ref.except ?? []).filter((x) => !cardsNamed(hits, x).length && !namesDecided(x) && !elementCode(x));
    if (unmatched.length) {
      problems.push({
        index: ref.index,
        item: `files: ${ref.files}`,
        status: "no-match",
        message:
          `except names no card in '${ref.files}': ${unmatched.join(", ")}. Nothing was recorded for this item, so no card meant to be kept was taken; ` +
          "send it again with the cardId, symbol or file#symbol the cards list",
      });
      continue;
    }
    const exceptedCode = new Set((ref.except ?? []).flatMap((x) => elementCode(x) ?? []));
    const excepted = new Set([
      ...(ref.except ?? []).flatMap((x) => cardsNamed(hits, x).map((c) => c.cardId)),
      ...hits.filter((c) => exceptedCode.has(decisionKey(normFile(c.file), c.symbol))).map((c) => c.cardId),
    ]);
    const counts: FilesSkipped = {};
    for (const c of hits) {
      const why: FilesSkip | null = excepted.has(c.cardId)
        ? "excepted"
        : !ref.untouched && untouchedCard(c)
          ? "untouched"
          : skip(c);
      if (why) counts[why] = (counts[why] ?? 0) + 1;
      if (why === "waiting") waiting.set(ref.index, [...(waiting.get(ref.index) ?? []), c]);
      else if (why) continue;
      else if (!out.has(c.cardId)) out.set(c.cardId, { reason: ref.reason, index: ref.index });
    }
    if (Object.keys(counts).length) skipped.set(ref.index, counts);
  }
  return { refs: [...out].map(([card, { reason, index }]) => ({ card, reason, index })), problems, skipped, waiting };
}

/** A "not an element" decision for one symbol, as every path that records one writes it. */
export function notElementRecord(
  card: { file: string | null; symbol: string; label?: string; code?: CodeHashes },
  reason: string,
  how: NotElementDecision["how"],
  changeset: { name: string; id?: string | null },
  at: string
): NotElementDecision {
  return {
    file: card.file,
    symbol: card.symbol,
    ...(card.label ? { label: card.label } : {}),
    ...(card.code ? { code: card.code } : {}),
    reason,
    how,
    changeset: changeset.name,
    ...(changeset.id ? { changesetId: changeset.id } : {}),
    at,
  };
}

/**
 * Why a rejected card can't be kept as a rule, so it is recorded in this checkout instead (#1332):
 * a decision record's card (rules decide code symbols; decision records are planned apart), or a card
 * with no file (a rule on its symbol alone would hide that symbol in every file). Null when it can.
 */
export function unkeepable(card: { file: string | null; label?: string }): string | null {
  if (card.label === "ADR") return "a decision record's card: a kept rule covers code symbols; a decision record is modelled apart, from what it states";
  if (!card.file) return "it has no file, and a rule on its symbol alone would match that symbol in every file";
  return null;
}

/** The `file#symbol` keys ({@link decisionKey}) the live elements of a graph name: code an element models. */
export function modelledKeys(graph: ChangesetGraph, into = new Set<string>()): Set<string> {
  for (const e of graph.elements.values()) {
    if (e.status === "deleted") continue;
    for (const l of e.sourceReference?.locations ?? []) if (l.symbol) into.add(decisionKey(normFile(l.file), l.symbol));
  }
  return into;
}

/**
 * The code a plan's elements name, by {@link decisionKey}, with the planned element's id: the
 * source references of the elements it adds or updates.
 */
export function plannedKeys(plan: Changeset | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of (plan?.changes ?? []) as StagedChange[]) {
    if ((c.type !== "add" && c.type !== "update") || !c.after) continue;
    const after = c.after as Record<string, unknown>;
    const id = typeof after.path === "string" && after.path ? after.path : c.elementId;
    for (const l of stagedSourceReference(after)?.locations ?? []) {
      if (!l.symbol || !l.file) continue;
      const key = decisionKey(normFile(l.file), l.symbol);
      if (!out.has(key)) out.set(key, id);
    }
  }
  return out;
}

/** A regular expression that matches exactly this text. */
export function exactly(text: string): string {
  return `^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

/**
 * The relationships a reject names, each one extraction staged into this changeset (staged now or
 * unstaged since), one the changeset or the base model has, or one a decision already names; the
 * others are problems, so a mistyped one records nothing. Ends are resolved through the graph (a
 * UUID becomes its dotted id), so the decision is keyed as runs and unstaging key it.
 */
export function relationshipsToReject(
  refs: Array<{ relationship: RelationshipRef; reason: string; index: number }>,
  stored: StoredCards | null,
  changeset: Changeset | null,
  graph: ChangesetGraph,
  decisions: Decisions,
  changesetName: string
): { found: Array<RelationshipRef & { key: string; reason: string; index: number }>; problems: RejectProblem[] } {
  const known = new Set([
    ...(stored?.stagedRelationships ?? []).map((k) => {
      const [source, predicate, target] = k.split("::");
      return source && predicate && target ? relationshipKey(resolvedTriple({ source, predicate, target }, graph)) : k;
    }),
    ...stagedRelationshipAdds(changeset, graph),
    // What the last run suggested: rejecting one is the agent's decision that it is not in the code.
    ...(stored?.suggestedLinks ?? []).map((l) => {
      const [source, predicate, target] = l.key.split("::");
      return source && predicate && target ? relationshipKey(resolvedTriple({ source, predicate, target }, graph)) : l.key;
    }),
  ]);
  for (const t of changeset?.unstaged ?? []) {
    if (t.change.type !== "relationship-add") continue;
    const triple = stagedRelationshipTriple(t.change as StagedChange);
    if (triple) known.add(relationshipKey(resolvedTriple(triple, graph)));
  }
  const found: Array<RelationshipRef & { key: string; reason: string; index: number }> = [];
  const problems: RejectProblem[] = [];
  for (const { relationship: given, reason, index } of refs) {
    const r = resolvedTriple(given, graph);
    const key = relationshipKey(r);
    // A link between two elements the model has is a decision the agent can record as wrong even when no run
    // staged or suggested it: codebase_verify lists tests links the code shows only by inference (#2178).
    const bothEnds = !!graph.getElement(r.source) && !!graph.getElement(r.target);
    if (known.has(key) || bothEnds || graph.getRelationship(r.source, r.predicate, r.target) || decisions.notRelationships[key]) {
      found.push({ source: r.source, predicate: r.predicate, target: r.target, key, reason, index });
    } else {
      problems.push({
        index,
        item: `relationship: ${key}`,
        status: "unknown",
        message: `not a relationship '${changesetName}' stages or staged, nor one between two elements the model has`,
      });
    }
  }
  return { found, problems };
}

/**
 * The live relationships with `predicate` whose source element names code in `files` (a path or
 * glob): a file's test links as a group (#1412).
 */
export function relationshipsInFiles(graph: ChangesetGraph, files: string, predicate: string): RelationshipRef[] {
  const match = filesMatcher(files);
  const out: RelationshipRef[] = [];
  for (const r of graph.relationships()) {
    // Links the base model already has (wired by hand, or landed) are not extraction's to reject as a group.
    if (r.predicate !== predicate || r.status === "deleted" || r.status === "unchanged") continue;
    const source = graph.getElement(r.source);
    const hit = (source?.sourceReference?.locations ?? []).some((l) => typeof l.file === "string" && match(normFile(l.file) ?? ""));
    if (hit) out.push({ source: r.source, predicate: r.predicate, target: r.target });
  }
  return out;
}

/**
 * The recorded not-an-element decisions as `list: "notElements"` lists them: all of them, or those `files` names (#2473): a file, folder or
 * glob of the decided code, or one symbol as file#symbol.
 */
export function notElementItems(decisions: Pick<Decisions, "notElements">, files?: readonly string[]) {
  const items = Object.entries(decisions.notElements).map(([key, d]) => ({ key, symbol: d.symbol, file: d.file, how: d.how, reason: d.reason }));
  return files ? items.filter(namedBy(files)) : items;
}

/** Whether a list row is one `files` names: a file, folder or glob of its code, or one symbol of it as file#symbol. */
export function namedBy(files: readonly string[]): (row: { key?: string; symbol: string; file: string | null }) => boolean {
  // A file#symbol entry names its record by the record's own key (a route's is normalized).
  const keys = files.map((entry) => {
    const hash = entry.indexOf("#");
    return hash < 0 ? entry : decisionKey(entry.slice(0, hash), entry.slice(hash + 1));
  });
  const inFiles = files.map((entry) => filesMatcher(entry));
  return (row) => keys.includes(row.key ?? decisionKey(row.file, row.symbol)) || (!!row.file && inFiles.some((matches) => matches(row.file!)));
}

/** What a `notElements` list narrowed by `files` says it left out. */
export function notElementsNarrowed(decisions: Pick<Decisions, "notElements">, files: readonly string[], matched: number) {
  const recordedInAll = Object.keys(decisions.notElements).length;
  return {
    files,
    recordedInAll,
    ...(matched || !recordedInAll
      ? {}
      : { matchedNothing: `No recorded decision is of these files: ${recordedInAll} are recorded in all (list: "notElements" without files lists them). files takes a file, folder, glob or file#symbol.` }),
  };
}

/** The recorded not-a-relationship decisions as `list: "notRelationships"` lists them. */
export function notRelationshipItems(decisions: Pick<Decisions, "notRelationships">) {
  return Object.entries(decisions.notRelationships).map(([key, d]) => ({ key, source: d.source, predicate: d.predicate, target: d.target, how: d.how, reason: d.reason, changeset: d.changeset, at: d.at }));
}

export function notRelationshipsResult(
  decisions: Decisions,
  skipped: number,
  recorded: Array<RelationshipRef & { how: NotRelationshipDecision["how"] }>,
  cleared: number,
  _listLimit = MAX_LISTED,
  verbose?: boolean
) {
  const total = Object.keys(decisions.notRelationships).length;
  if (!total && !skipped && !recorded.length && !cleared) return {};
  return {
    notRelationships: {
      total,
      skipped,
      ...(recorded.length ? { recorded: recordedSummary(recorded, verbose) } : {}),
      ...(cleared ? { cleared } : {}),
      note: 'Relationships decided not to be in the code (rejected, or unstaged after this tool staged them). Runs don\'t stage them; clearRejected with source::predicate::target forgets one. list: "notRelationships" lists them with their reasons.',
    },
  };
}
