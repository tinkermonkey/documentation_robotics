/**
 * A compact view of a changeset's staged changes: one entry per change with its operation and what
 * it names, and for updates the fields it changed, without the before/after snapshots.
 *
 * Used by the MCP `changeset_show` tool's `detail: "summary"` mode, where an agent iterating on a
 * plan wants to see the plan's shape each pass without paying for every element snapshot.
 * See docs/CHANGE_MODELING.md ("Iterating on a plan").
 */

import { originLabel, type Change, type StagedChange } from "./changeset.js";
import { stagedRelationshipTriple } from "./relationship-staging.js";
import { takerOf } from "./landing-merge.js";

export type ChangeOperation = Change["type"];

export interface ChangeSummaryEntry {
  sequence: number;
  operation: ChangeOperation;
  layer: string;
  /** Element changes: the element's id. */
  elementId?: string;
  /** Element changes: the element's type (from its snapshot). */
  elementType?: string;
  /** Updates: the fields that differ between before and after (`name`, `attributes.summary`, ...). */
  changedFields?: string[];
  /** An update that gives the element's id to another element, replacing the one there (`takerOf`). */
  replacesElement?: true;
  /** Relationship changes: the relationship's ends and predicate. */
  source?: string;
  predicate?: string;
  target?: string;
  /** Who decided it, in one line (`tier1 clef p=0.82/0.71`, `tier0 node-mapping:Route`): changes codebase_extract staged only. */
  origin?: string;
}

/**
 * What a changeset changes, counted once each: one per element and per link, however many entries it
 * has staged. A changeset staged by an older version can hold several updates of one element; the
 * last one takes effect, so it is one update here (#2319).
 */
export interface StagedCounts {
  /** Distinct elements and links, by what the plan does to each in the end. */
  byOperation: Record<ChangeOperation, number>;
  /** Distinct elements and links. */
  total: number;
  /** Staged entries: more than `total` only when one element or link has several. */
  stagedEntries: number;
}

export interface ChangesetSummary {
  /**
   * Distinct elements and links by operation ({@link StagedCounts}). `stagedEntries` is there only when
   * the changeset holds more staged entries than that. `updatedElements` equals `update`; it is what
   * changeset_brief counts as `elementsUpdated`.
   */
  totals: Record<ChangeOperation, number> & { total: number; updatedElements: number; stagedEntries?: number };
  changes: ChangeSummaryEntry[];
}

/** What a change is about: its element, or its link's two ends and predicate. */
function subjectOf(change: Change | StagedChange): string {
  if (change.type !== "relationship-add" && change.type !== "relationship-delete") return `element ${change.elementId}`;
  const triple = stagedRelationshipTriple(change as StagedChange);
  return `link ${triple ? `${triple.source} ${triple.predicate} ${triple.target}` : change.elementId}`;
}

/**
 * Counts `changes` once per element and per link. A subject's operation is what its entries come to
 * in order: a delete when the last one deletes it, else an add when one of them adds it, else an update.
 */
export function countStagedChanges(changes: ReadonlyArray<Change | StagedChange>): StagedCounts {
  const ordered = changes
    .map((change, index) => ({ change, sequence: (change as StagedChange).sequenceNumber ?? index }))
    .sort((a, b) => a.sequence - b.sequence);
  const operations = new Map<string, ChangeOperation>();
  for (const { change } of ordered) {
    const key = subjectOf(change);
    const earlier = operations.get(key);
    operations.set(key, earlier === "add" && change.type === "update" ? "add" : change.type);
  }
  const byOperation = {} as Record<ChangeOperation, number>;
  for (const operation of operations.values()) byOperation[operation] = (byOperation[operation] ?? 0) + 1;
  return { byOperation, total: operations.size, stagedEntries: changes.length };
}

/** Snapshot keys that name the same field. The legacy camelCase key is reported as `source_reference`. */
const FIELD_ALIASES: Record<string, string> = { sourceReference: "source_reference" };

/** Keys whose nested keys are reported one level down (`attributes.summary`). */
const NESTED_FIELDS = new Set(["attributes", "metadata"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Stable JSON for comparing snapshot values regardless of key order. */
function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** `null` and absent both mean "not set" in a snapshot (a cleared source reference is written as null). */
function isUnset(value: unknown): boolean {
  return value === undefined || value === null;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (isUnset(a) && isUnset(b)) return true;
  return canonical(a) === canonical(b);
}

function normalizeSnapshot(snapshot: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!snapshot) return out;
  for (const [key, value] of Object.entries(snapshot)) {
    const name = FIELD_ALIASES[key] ?? key;
    // The legacy key carries the intended value; it wins over a stale snake_case copy.
    if (name !== key || !(name in out)) out[name] = value;
  }
  return out;
}

/**
 * The fields an update changes: top-level snapshot keys whose values differ, with `attributes`
 * and `metadata` broken down by key. Sorted for a stable result.
 */
export function changedFields(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined
): string[] {
  const a = normalizeSnapshot(before);
  const b = normalizeSnapshot(after);
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (sameValue(a[key], b[key])) continue;
    if (NESTED_FIELDS.has(key) && (isRecord(a[key]) || isUnset(a[key])) && (isRecord(b[key]) || isUnset(b[key]))) {
      const inner = { before: (a[key] ?? {}) as Record<string, unknown>, after: (b[key] ?? {}) as Record<string, unknown> };
      for (const sub of new Set([...Object.keys(inner.before), ...Object.keys(inner.after)])) {
        if (!sameValue(inner.before[sub], inner.after[sub])) fields.push(`${key}.${sub}`);
      }
      continue;
    }
    fields.push(key);
  }
  return fields.sort();
}

function elementType(change: Change): string | undefined {
  const snapshot = (change.after ?? change.before) as Record<string, unknown> | undefined;
  const type = snapshot?.type;
  return typeof type === "string" ? type : undefined;
}

export function summarizeChange(change: Change | StagedChange, index: number): ChangeSummaryEntry {
  const sequence = (change as StagedChange).sequenceNumber ?? index;
  const base = {
    sequence,
    operation: change.type,
    layer: change.layerName,
    ...(change.origin ? { origin: originLabel(change.origin) } : {}),
  };
  if (change.type === "relationship-add" || change.type === "relationship-delete") {
    const triple = stagedRelationshipTriple(change as StagedChange);
    // A malformed row still gets an entry, named by its key, rather than vanishing from the view.
    return triple ? { ...base, ...triple } : { ...base, elementId: change.elementId };
  }
  const entry: ChangeSummaryEntry = { ...base, elementId: change.elementId };
  const type = elementType(change);
  if (type) entry.elementType = type;
  if (change.type === "update") {
    entry.changedFields = changedFields(
      change.before as Record<string, unknown> | undefined,
      change.after as Record<string, unknown> | undefined
    );
    if (takerOf(change)) entry.replacesElement = true;
  }
  return entry;
}

/**
 * One change as one line, the compact form of changeset_show and changeset_unstage:
 * `#12 add application.applicationservice.orders`, `#13 update api.operation.list (attributes.summary)`,
 * `#14 relationship-add a --serves--> b`, with `[tier1 clef p=0.82/0.71]` when codebase_extract
 * decided it. The sequence is left out when `sequence: false` (a change no longer in the changeset).
 */
export function changeLine(
  change: Change | StagedChange | ChangeSummaryEntry,
  index = 0,
  options: { sequence?: boolean } = {}
): string {
  const entry = "operation" in change ? change : summarizeChange(change, index);
  const what =
    entry.source !== undefined
      ? `${entry.source} --${entry.predicate}--> ${entry.target}`
      : `${entry.elementId ?? "?"}${entry.changedFields?.length ? ` (${entry.changedFields.join(", ")})` : ""}${entry.replacesElement ? " (another element takes this id)" : ""}`;
  const head = options.sequence === false ? entry.operation : `#${entry.sequence} ${entry.operation}`;
  return `${head} ${what}${entry.origin ? ` [${entry.origin}]` : ""}`;
}

export function summarizeChangeset(changes: ReadonlyArray<Change | StagedChange>): ChangesetSummary {
  const counts = countStagedChanges(changes);
  const byOperation = Object.assign(
    { add: 0, update: 0, delete: 0, "relationship-add": 0, "relationship-delete": 0 },
    counts.byOperation
  );
  const totals: ChangesetSummary["totals"] = {
    ...byOperation,
    total: counts.total,
    updatedElements: byOperation.update,
    ...(counts.stagedEntries > counts.total ? { stagedEntries: counts.stagedEntries } : {}),
  };
  const entries = changes.map((change, index) => summarizeChange(change, index));
  entries.sort((x, y) => x.sequence - y.sequence);
  return { totals, changes: entries };
}
