/**
 * What codebase_extract keeps between calls: each changeset's record of its run (the cards, what it staged), the cards
 * that wait for a changeset, and the decisions file ("not an element", "not a relationship"), with the readers and
 * writers of each and what a landed changeset's unstages record in it.
 */

import { readDecisionsText, writeDecisionsText } from "../../core/extraction-decisions.js";
import { readExtractionSummary, writeExtractionSummary } from "../../core/extraction-summary.js";
import { projectRulesPath } from "../../analyzers/project-rules.js";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type IncrementalBasis } from "./codebase-extract-incremental.js";
import { type CodeHashes } from "../../analyzers/cards/code-hash.js";
import { decisionKey, type UndecidedCard } from "../../analyzers/extraction-plan.js";
import { namesCode } from "./codebase-extract-decide.js";
import { Changeset, type ChangeOrigin, type StagedChange } from "../../core/changeset.js";
import { StagedChangesetStorage } from "../../core/staged-changeset-storage.js";
import type { SourceReference } from "../../types/source-reference.js";
import { normFile } from "../../analyzers/triage.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { stagedRelationshipTriple } from "../../core/relationship-staging.js";
import type { Model } from "../../core/model.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { type ChangesetPurpose } from "../../core/changeset-purpose.js";
import { atomicWrite } from "../../utils/file-io.js";

export const MAX_LISTED = 100;

/** What a run was limited to (codebase-extract-limit.ts). */
export interface LimitedTo {
  /** The `files` entries asked for, normalized and sorted: what another call names to go on with the run. */
  asked: string[];
  /** The changed and deleted files of the range they name (a rename with both its paths), sorted. */
  files: string[];
  /** How many changed and deleted files of the range they leave out. */
  leftOut: number;
}

/**
 * The last run on a changeset: its undecided cards, for paging, the arguments and model they came
 * from, and the changeset that was active before the first run.
 */
export interface StoredCards {
  /** A preview's record only: what the preview call named, and whether it decided, so a read of it can say so (#2826). */
  previewOf?: { changeset?: string; since?: string; layers?: string[]; files?: string[]; forAdded?: true; decided?: true };
  /** The saved run (codebase-extract-run.ts) its cards came from: what a decision is planned from, without reading the code again (#2670). */
  run?: string;
  changesetId: string;
  changesetName: string;
  /** The default names this record had before it was renamed for what it was read at (#2774): a call naming one reaches it. */
  formerNames?: string[];
  gitHead: string;
  since: string | null;
  /** With `since`: the merge base of `since` and HEAD the run read from, so a later verify can say the record's base moved (#2090). */
  base?: string;
  layers: string[] | null;
  /** A run limited to some of its range's files (`files` with `since`, #2444): absent for a run of the whole range. */
  limitedTo?: LimitedTo;
  /** The base model's manifest timestamp when the cards were read. */
  baseModified?: string;
  /** A since run: what its cards were read with, so a later run of the range can carry them for files the commits since left alone (#2565). */
  basis?: IncrementalBasis;
  /** The plan a since run was compared with: the one it named, or the one in force then. */
  previousActive?: { id: string; name: string } | null;
  /** The purpose the run declared, and for a verification record the plan it verifies (core/changeset-purpose.ts). */
  purpose?: ChangesetPurpose;
  verifies?: string;
  /** Source files with uncommitted changes when the run read the code (#1330): what it modelled may exist in no commit. */
  uncommitted?: Record<string, string | null>;
  createdAt: string;
  cards: UndecidedCard[];
  /** The elements extraction staged into this changeset, by the symbol they came from. */
  staged?: StagedBySymbol[];
  /**
   * Cards earlier runs returned that are no longer undecided (the agent modelled them), so a
   * `reject` can still name them by cardId, e.g. after unstaging the element it added for one.
   */
  earlierCards?: EarlierCard[];
  /**
   * A run that staged nothing and so made no changeset (`changesetId` is empty): its cards, kept
   * in {@link PENDING_FILE} for paging and `reject`, and adopted by the changeset of that name
   * once it exists.
   */
  pending?: true;
  /**
   * Updates extraction itself staged into this changeset, with the fields it changed (an update
   * folded into an add this changeset stages included), accumulated across runs. An entry goes
   * when its change is unstaged or the element is rejected.
   */
  updated?: Array<{
    id: string;
    fields: string[];
    /**
     * The value extraction wrote for each field, keyed as in `fields`: a top-level field by its
     * on-disk name (`description`, `name`, `source_reference`), an attribute as
     * `attributes.<key>` (`attributes.http_path`). The latest run's value wins.
     */
    values?: Record<string, unknown>;
  }>;
  /** Ids extraction listed as candidate deletes for this changeset, accumulated across runs. */
  candidateDeletes?: string[];
  /** The relationships the last run suggested (`source::predicate::target`), none staged: the agent decides them. */
  suggestedLinks?: Array<{ key: string; files?: string[] }>;
  /** The deletions the last run suggested and nobody accepted (ids): the agent decides them. */
  suggestedDeletes?: string[];
  /** A since run whose changed lines were known: the default pile is the cards the range changed. */
  rangeOnly?: boolean;
  /**
   * The last run's lists in full, by the name `list` reads them under (candidateDeletes, updated,
   * retyped, impacted, sharedHelpers, planCoverage, unwiredTests, ruleDecided:<rule>, ...), so a
   * list the response shortened is still reachable.
   */
  lists?: Record<string, unknown[]>;
  /**
   * The relationships extraction staged into this changeset (`source::predicate::target`), while
   * they are staged. One that goes while both its ends stay was unstaged: a not-a-relationship
   * decision ({@link NotRelationshipDecision}).
   */
  stagedRelationships?: string[];
  /** Elements the run is unstaging: written before it does, so a run cut off half way isn't read as the agent unstaging them. */
  leaving?: string[];
}

/** A card of an earlier run, as the card was (older records kept only the identifying fields). */
export type EarlierCard = Pick<UndecidedCard, "cardId" | "file" | "symbol" | "label" | "qualifiedName"> & Partial<UndecidedCard>;

export interface StagedBySymbol {
  id: string;
  file: string | null;
  symbol: string;
  label: string;
  /** The element name it was staged with. */
  name?: string;
  /** The attributes it was staged with, when it had any. */
  attributes?: Record<string, unknown>;
  /** Attributes whose staged value is a placeholder extraction made up, not read from the code (changeset_verify doesn't compare them). */
  defaulted?: string[];
  /**
   * Who decided it: the origin of the add extraction staged (Tier 0's rule, or Tier 1's decision
   * with its model and probabilities), or `agent` for a card the agent staged. Absent in older records.
   */
  origin?: ChangeOrigin;
  /** What the symbol's code hashed to when it was last decided: a later run compares it (#2454). Absent in older records and for code no run read. */
  code?: CodeHashes;
  /** With no `code`: the commit the record was at when a run last read the symbol, kept while later runs don't read it. */
  readAt?: string;
}

/** An element's name and attributes for its {@link StagedBySymbol} entry. */
export function stagedAs(name: string | undefined, attributes: Record<string, unknown> | undefined): Pick<StagedBySymbol, "name" | "attributes"> {
  return { ...(name ? { name } : {}), ...(attributes && Object.keys(attributes).length ? { attributes: structuredClone(attributes) } : {}) };
}

/** Descriptions extraction wrote from docstrings, by element id (see PlanOptions.extractedDescriptions). */
export const DESCRIPTIONS_FILE = "descriptions.json";

/** "Not an element" decisions, by {@link decisionKey}. */
export const DECISIONS_FILE = "decisions.json";

export interface NotElementDecision {
  file: string | null;
  symbol: string;
  label?: string;
  /** What the symbol's code hashed to when it was decided: when it changes, the card is offered again (#2454). Absent in older records and for code no run read. */
  code?: CodeHashes;
  /** With no `code`: as {@link StagedBySymbol.readAt}. */
  readAt?: string;
  reason: string;
  /** `rejected`: the agent passed it in `reject`. `unstaged`: extraction staged it and it was unstaged. */
  how: "rejected" | "unstaged";
  changeset: string;
  /**
   * The changeset it came from. An `unstaged` decision lasts while that changeset is staged or
   * landed (landing it without the element confirms the unstage); discarding it drops the
   * decision. A `rejected` one lasts until cleared. Keyed by file and symbol, not element id, so a
   * renamed element doesn't orphan it.
   */
  changesetId?: string;
  at: string;
}

/** A relationship that is not in the code, by {@link relationshipKey}. */
export interface NotRelationshipDecision {
  source: string;
  predicate: string;
  target: string;
  reason: string;
  /** `rejected`: the agent passed it in `reject`. `unstaged`: extraction staged it and it was unstaged. */
  how: "rejected" | "unstaged";
  changeset: string;
  /**
   * The changeset it came from. An `unstaged` decision lasts while that changeset is staged or
   * landed (landing it without the relationship confirms the unstage); discarding it drops the
   * decision. A `rejected` one lasts until cleared.
   */
  changesetId?: string;
  at: string;
}

export interface DecisionsFile {
  version: 1;
  notElements: Record<string, NotElementDecision>;
  /** Absent in files written before relationships could be decided. */
  notRelationships?: Record<string, NotRelationshipDecision>;
}

/** A relationship's key, as extraction stages it (the staged change's elementId). */
export function relationshipKey(r: { source: string; predicate: string; target: string }): string {
  return `${r.source}::${r.predicate}::${r.target}`;
}

/** The last preview's cards and lists, read by a later call with preview: true and view or list. */
export const PREVIEW_FILE = "preview.json";

/** The cards of the last run that staged nothing, so made no changeset ({@link StoredCards.pending}). */
export const PENDING_FILE = "pending.json";

/**
 * The record of the last run that staged nothing and left nothing to wait for (no cards, links, updates or content changes), so made
 * no changeset and has no waiting cards (#2054): `view` and `list` read it, and answer that run's empty lists, instead of being refused.
 * It is replaced by the next run and never adopted by a changeset.
 */
export const LAST_RUN_FILE = "last-run.json";

/**
 * The cards the answers of a run listed one by one, kept across its re-runs: what a decide item may cover without `confirm` (#1941, #2617).
 * The answer that groups a pile, or answers compactly, lists none and leaves the record as it was, so an agent that has only read
 * groups confirms what it sweeps, and one that read a page keeps it.
 */
export const SHOWN_FILE = "shown.json";

export const KEEP_FILES = new Set([DESCRIPTIONS_FILE, DECISIONS_FILE, PENDING_FILE, LAST_RUN_FILE, PREVIEW_FILE, SHOWN_FILE]);

export function extractDir(projectRoot: string): string {
  return path.join(projectRoot, ".dr", "analyzers", "extract");
}

/**
 * Writes a changeset's extraction record (`.dr/`, ignored by git) and, beside the changeset itself,
 * the small summary of it that travels with the changeset (core/extraction-summary.ts, #1431). `ran`: the record is a
 * run's own, whose cards and lists say what became of the range's files (#2695).
 */
export async function writeCardsRecord(projectRoot: string, changesetId: string, record: StoredCards, options: Parameters<typeof writeExtractionSummary>[2] = {}): Promise<void> {
  await atomicWrite(cardsPath(projectRoot, changesetId), JSON.stringify(record));
  await writeExtractionSummary(projectRoot, record, options);
}

/**
 * The symbols the landed as-built records add or left undecided (#2695), each {@link decisionKey} with the spellings the
 * records give it: what drift can list, so what a kept `reject` may write a rule for when the code is gone.
 */
export async function symbolsOfLandedRecords(projectRoot: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const add = (file: string, symbol: string): void => {
    const key = decisionKey(file, symbol);
    (out.get(key) ?? out.set(key, []).get(key)!).push(symbol);
  };
  const { changesets } = await new StagedChangesetStorage(projectRoot).listWithProblems();
  for (const record of changesets) {
    if (record.status !== "recorded" || !record.id) continue;
    for (const change of record.changes) {
      if (change.type !== "add") continue;
      const source = (change.after as { source_reference?: SourceReference } | undefined)?.source_reference;
      for (const { file, symbol } of source?.locations ?? []) if (symbol) add(normFile(file), symbol);
    }
    for (const { file, symbols } of (await readExtractionSummary(projectRoot, record.id))?.files?.undecided ?? []) {
      for (const symbol of symbols) add(file, symbol);
    }
  }
  return out;
}

export function cardsPath(projectRoot: string, changesetId: string): string {
  return path.join(extractDir(projectRoot), `${changesetId.replace(/[^\w.-]/g, "_")}.json`);
}

export function emptyChangeset(): Changeset {
  const now = new Date().toISOString();
  return new Changeset({ id: "extract-preview", name: "extract", created: now, modified: now, status: "staged", baseSnapshot: "", changes: [] });
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

/** The decisions as read: both kinds present. */
export type Decisions = DecisionsFile & { notRelationships: Record<string, NotRelationshipDecision> };

export async function readDecisions(projectRoot: string): Promise<Decisions> {
  const { text } = await readDecisionsText(projectRoot);
  let stored: DecisionsFile | null = null;
  try {
    stored = text === null ? null : (JSON.parse(text) as DecisionsFile);
  } catch {
    stored = null;
  }
  return {
    version: 1,
    notElements: stored?.notElements && typeof stored.notElements === "object" ? stored.notElements : {},
    notRelationships: stored?.notRelationships && typeof stored.notRelationships === "object" ? stored.notRelationships : {},
  };
}

export async function writeDecisions(projectRoot: string, decisions: DecisionsFile): Promise<void> {
  const { notRelationships, ...rest } = decisions;
  const out: DecisionsFile = { ...rest, ...(notRelationships && Object.keys(notRelationships).length ? { notRelationships } : {}) };
  await writeDecisionsText(projectRoot, JSON.stringify(out, null, 2));
}

/**
 * Drops `unstaged` relationship decisions whose end is known to be gone: their changeset landed (so
 * both ends were in the base model then, as recording requires them live), and an end is now in
 * neither the base model (as on disk now: the caller passes loadModel's, reread after a landing
 * made outside this process) nor any staged changeset's adds (one may stage it again). A `rejected`
 * decision is never dropped: it lasts until clearRejected. Nor is one whose changeset is still
 * staged (an end unstaged and staged again keeps it) or a cross-model end (`@model/…`). Returns how
 * many went.
 */
export async function pruneOrphanedRelationshipDecisions(
  decisions: Decisions,
  model: Model,
  changesets: () => Promise<Changeset[]>,
  landedIds: Set<string | undefined>
): Promise<number> {
  const candidates = Object.entries(decisions.notRelationships).filter(
    ([, d]) => d.how === "unstaged" && !!d.changesetId && landedIds.has(d.changesetId)
  );
  if (!candidates.length) return 0;
  const known = new Set<string>();
  const base = await ChangesetGraph.build(model, emptyChangeset());
  for (const e of base.elements.values()) {
    known.add(e.id);
    if (e.uuid) known.add(e.uuid);
  }
  for (const c of await changesets()) {
    if (c.status !== "staged") continue;
    for (const change of c.changes ?? []) {
      if (change.type !== "add" && change.type !== "update") continue;
      known.add(change.elementId);
      for (const field of ["path", "id"] as const) {
        const value = change.after?.[field];
        if (typeof value === "string" && value) known.add(value);
      }
    }
  }
  const gone = (id: string) => !id.startsWith("@") && !known.has(id);
  let dropped = 0;
  for (const [key, d] of candidates) {
    if (gone(d.source) || gone(d.target)) {
      delete decisions.notRelationships[key];
      dropped++;
    }
  }
  return dropped;
}

/**
 * Relationships extraction staged into a changeset (its record's `stagedRelationships`) that the
 * changeset no longer stages: unstaged, or (when an end is gone with them) dropped with an element.
 * Returns the ones still staged and those unstaged while both ends are elements: a not-a-relationship
 * decision each. `live` says whether an element id is in the model as the changeset leaves it.
 */
export function unstagedRelationships(
  record: StoredCards | null,
  changeset: Changeset | null,
  live: (id: string) => boolean
): { still: string[]; unstaged: Array<{ source: string; predicate: string; target: string; key: string }> } {
  const still: string[] = [];
  const unstaged: Array<{ source: string; predicate: string; target: string; key: string }> = [];
  if (!record?.stagedRelationships?.length || !changeset) return { still, unstaged };
  const staged = stagedRelationshipAdds(changeset);
  for (const key of record.stagedRelationships) {
    if (staged.has(key)) {
      still.push(key);
      continue;
    }
    const [source, predicate, target] = key.split("::");
    if (source && predicate && target && live(source) && live(target)) unstaged.push({ source, predicate, target, key });
  }
  return { still, unstaged };
}

/**
 * Elements extraction staged into a changeset (its record's `staged`) that the changeset no longer
 * adds, while neither the element nor any element naming its symbol is in the model as the
 * changeset leaves it: unstaged. `liveKey` says whether an element names a {@link decisionKey}.
 */
export function unstagedElements(
  record: StoredCards | null,
  changeset: Changeset | null,
  live: (id: string) => boolean,
  liveKey: (key: string) => boolean
): StagedBySymbol[] {
  if (!record?.staged?.length || !changeset) return [];
  const added = new Set<string>();
  for (const c of changeset.changes ?? []) {
    if (c.type !== "add") continue;
    added.add(c.elementId);
    const p = c.after?.path;
    if (typeof p === "string" && p) added.add(p);
  }
  return record.staged.filter((st) => !added.has(st.id) && !live(st.id) && !liveKey(decisionKey(st.file, st.symbol)));
}

/**
 * Records, as `unstaged` decisions, the elements and relationships extraction staged into a
 * changeset that landed without them (an unstage with no run between it and the landing). Runs
 * before the landed changeset's record is pruned; the record loses its `staged` and
 * `stagedRelationships` once read, so a decision cleared later isn't recorded again. Returns what
 * it recorded.
 */
export async function recordLandedUnstages(
  projectRoot: string,
  manager: StagingAreaManager,
  decisions: Decisions,
  live: (id: string) => boolean,
  liveKey: (key: string) => boolean
): Promise<{
  elements: Array<{ symbol: string; file: string | null; how: "unstaged" }>;
  relationships: Array<{ source: string; predicate: string; target: string; how: "unstaged" }>;
}> {
  const recorded: Array<{ source: string; predicate: string; target: string; how: "unstaged" }> = [];
  const recordedElements: Array<{ symbol: string; file: string | null; how: "unstaged" }> = [];
  const result = { elements: recordedElements, relationships: recorded };
  let entries: string[];
  try {
    entries = await readdir(extractDir(projectRoot));
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json") || KEEP_FILES.has(entry)) continue;
    const file = path.join(extractDir(projectRoot), entry);
    const record = await readJson<StoredCards>(file);
    if (!record || !record.changesetId || record.pending) continue;
    if (!record.stagedRelationships?.length && !record.staged?.length) continue;
    const landed = await manager.load(record.changesetId);
    if (landed?.status !== "committed") continue;
    for (const st of unstagedElements(record, landed, live, liveKey)) {
      const key = decisionKey(st.file, st.symbol);
      if (decisions.notElements[key]) continue;
      decisions.notElements[key] = {
        file: st.file,
        symbol: st.symbol,
        ...(st.label ? { label: st.label } : {}),
        ...(st.code ? { code: st.code } : {}),
        reason: `${st.id} was staged by codebase_extract, unstaged, and '${landed.name}' landed without it`,
        how: "unstaged",
        changeset: landed.name,
        changesetId: landed.id!,
        at: new Date().toISOString(),
      };
      recordedElements.push({ symbol: st.symbol, file: st.file, how: "unstaged" });
    }
    for (const r of unstagedRelationships(record, landed, live).unstaged) {
      if (decisions.notRelationships[r.key]) continue;
      decisions.notRelationships[r.key] = {
        source: r.source,
        predicate: r.predicate,
        target: r.target,
        reason: `staged by codebase_extract, unstaged, and '${landed.name}' landed without it`,
        how: "unstaged",
        changeset: landed.name,
        changesetId: landed.id!,
        at: new Date().toISOString(),
      };
      recorded.push({ source: r.source, predicate: r.predicate, target: r.target, how: "unstaged" });
    }
    const { stagedRelationships: _read, staged: _readElements, ...rest } = record;
    await writeFile(file, JSON.stringify(rest), "utf-8");
  }
  return result;
}

/**
 * Drop decisions: all, or the element decisions whose key, symbol or file#symbol is listed (a route under any spelling of
 * its parameters, #2930) and the
 * relationship decisions whose source::predicate::target is. Returns how many of each.
 */
export function clearDecisions(decisions: Decisions, which: true | string[]): { elements: number; relationships: number } {
  let elements = 0;
  for (const [key, d] of Object.entries(decisions.notElements)) {
    if (which === true || which.some((w) => w === key || namesCode({ file: d.file, symbol: d.symbol }, w))) {
      delete decisions.notElements[key];
      elements++;
    }
  }
  let relationships = 0;
  for (const key of Object.keys(decisions.notRelationships)) {
    if (which === true || which.includes(key)) {
      delete decisions.notRelationships[key];
      relationships++;
    }
  }
  return { elements, relationships };
}

export type RelationshipRef = { source: string; predicate: string; target: string };

/** A relationship with both ends as the graph names them (a UUID becomes its dotted id). */
export function resolvedTriple(r: RelationshipRef, graph?: ChangesetGraph | null): RelationshipRef {
  return graph ? { source: graph.resolve(r.source), predicate: r.predicate, target: graph.resolve(r.target) } : r;
}

/** The relationship adds a changeset stages, by {@link relationshipKey}, ends resolved through `graph` when given. */
export function stagedRelationshipAdds(changeset: Changeset | null, graph?: ChangesetGraph | null): Set<string> {
  const keys = new Set<string>();
  for (const c of (changeset?.changes ?? []) as StagedChange[]) {
    if (c.type !== "relationship-add") continue;
    const triple = stagedRelationshipTriple(c);
    if (triple) keys.add(relationshipKey(resolvedTriple(triple, graph)));
  }
  return keys;
}

/** The arguments of the run call that reads the code as it is now (#2538): the run's changeset, since and layers, written as a call takes them. */
export function runCallArgs(run: { changeset?: string; since?: string | null; layers?: string[] | null; files?: string[]; forAdded?: boolean }): string {
  return [
    ...(run.changeset ? [`changeset: "${run.changeset}"`] : []),
    ...(run.since ? [`since: "${run.since}"`] : []),
    ...(run.layers?.length ? [`layers: ${JSON.stringify(run.layers)}`] : []),
    ...(run.files?.length ? [`files: ${JSON.stringify(run.files)}`] : []),
    ...(run.forAdded ? ["forAdded: true"] : []),
  ].join(", ");
}

/** The elements the changeset added and no longer does, which the base model does not have either. */
export function unstagedIds(changeset: Changeset | null | undefined, model: Model): ReadonlySet<string> {
  const added = new Set((changeset?.changes ?? []).filter((c) => c.type === "add").map((c) => c.elementId));
  const gone = (changeset?.unstaged ?? []).filter((t) => !t.rewritten && t.change.type === "add").map((t) => t.change.elementId);
  return new Set(gone.filter((id) => !added.has(id) && !model.getElementById(id)));
}

/** Notes the decisions and rules files as they are; the function it answers with puts them back. */
export async function markRecords(projectRoot: string): Promise<() => Promise<void>> {
  const files = [(await readDecisionsText(projectRoot)).file, projectRulesPath(projectRoot)];
  const read = (file: string) =>
    readFile(file, "utf-8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
  const was = await Promise.all(files.map(read));
  return async () => {
    for (const [i, file] of files.entries()) {
      if ((await read(file)) === was[i]) continue;
      if (was[i] === null) await rm(file, { force: true });
      else await writeFile(file, was[i]!, "utf-8");
    }
  };
}
