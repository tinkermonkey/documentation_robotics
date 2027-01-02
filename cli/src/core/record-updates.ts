/**
 * The updates an as-built record holds, as the calls that make the plan say the same (#2704).
 * changeset_adopt_unplanned takes them; what it can't take, or would have to overwrite the plan to
 * take, it names with the call that does. Pure: nothing is written here.
 *
 * Field by field: the fields a record update changed (its `before` against its `after`) that the plan
 * doesn't already have. A field the plan itself changed from the base is the plan's: it is named,
 * never overwritten.
 */

import type { StagedChange } from "./changeset.js";
import type { ChangesetGraph, GraphElement } from "./changeset-graph.js";
import { sameField } from "./field-values.js";
import { fieldsOf } from "./landing-merge.js";
import { readStagedSourceReference } from "./staged-source-reference.js";
import { acceptedGapKey, readAcceptedGaps, type AcceptedGap } from "./accepted-gaps.js";
import type { SourceReference } from "../types/source-reference.js";

/** A tool call that settles something the adoption did not take. */
export interface RemedyCall {
  tool: string;
  arguments: Record<string, unknown>;
}

export interface NotTaken {
  /** The element or link, and what about it. */
  what: string;
  why: string;
  /** The calls that take it anyway (or show it), in order. */
  calls: RemedyCall[];
}

/** One element's update to take: the model_update items that do it, in order. */
export interface RecordUpdate {
  id: string;
  layer: string;
  type: string;
  /** The element's source file, for the `files` filter. */
  file?: string;
  /** The fields the items set. */
  fields: string[];
  items: Array<Record<string, unknown> & { id: string }>;
}

export interface RecordUpdates {
  updates: RecordUpdate[];
  notTaken: Array<NotTaken & { id: string; layer: string; type: string; file?: string }>;
}

/** Fields that go with another, or that the element's id and spec say for themselves. */
const FOLLOWS = new Set(["id", "path", "spec_node_id", "layer_id"]);

const SOURCE = "source_reference";

/** The element as the plan leaves it, in the record shape a staged snapshot has. */
function plannedRecord(element: GraphElement): Record<string, unknown> {
  return {
    name: element.name,
    type: element.type,
    ...(element.description ? { description: element.description } : {}),
    attributes: element.attributes,
    ...(element.sourceReference ? { [SOURCE]: element.sourceReference } : {}),
    ...(element.acceptedGaps ? { accepted_gaps: element.acceptedGaps } : {}),
  };
}

/** The fields model_update and the gap tools can write: any other field is shown, not taken. */
const settable = (field: string) => ["name", "type", "description", SOURCE, "accepted_gaps"].includes(field) || field.startsWith("attributes.");

/** The model_update arguments that give an element these source locations, in place of `current`: the first item replaces, the rest add. */
function sourceItems(
  id: string,
  reference: SourceReference | undefined,
  current: SourceReference | undefined
): Array<Record<string, unknown> & { id: string }> {
  const [first, ...more] = reference?.locations ?? [];
  if (!reference || !first) return [{ id, clearSourceReference: true }];
  const { url, commit } = reference.repository ?? {};
  return [
    // A file the element already references keeps its symbols and repository when sourceFile names it again
    // (#2567), which would leave a symbol the build removed: clear first.
    ...(current?.locations?.some((location) => location.file === first.file) ? [{ id, clearSourceReference: true }] : []),
    {
      id,
      sourceFile: first.file,
      ...(first.symbol ? { sourceSymbol: first.symbol } : {}),
      sourceProvenance: reference.provenance,
      ...(url && commit ? { sourceRepoRemote: url, sourceRepoCommit: commit } : {}),
    },
    ...more.map((location) => ({
      id,
      addSourceLocation: { file: location.file, ...(location.symbol ? { symbol: location.symbol } : {}) },
    })),
  ];
}

/**
 * The gap_accept and gap_reopen calls for what the record did to the element's accepted gaps (`from`
 * to `to`) that the plan's (`planned`) don't have yet. A gap only the plan accepted is left alone.
 */
function gapCalls(id: string, from: AcceptedGap[], to: AcceptedGap[], planned: AcceptedGap[]): RemedyCall[] {
  const named = (gap: AcceptedGap) => ({ element: id, direction: gap.direction, predicate: gap.predicate, otherType: gap.other_spec_node_id });
  const byKey = (gaps: AcceptedGap[]) => new Map(gaps.map((gap) => [acceptedGapKey(gap), gap]));
  const [had, has, held] = [byKey(from), byKey(to), byKey(planned)];
  return [
    ...to
      .filter((gap) => !sameField(had.get(acceptedGapKey(gap)), gap) && !sameField(held.get(acceptedGapKey(gap)), gap))
      .map((gap) => ({
        tool: "gap_accept",
        arguments: {
          ...named(gap),
          reason: gap.reason,
          decidedBy: gap.decided_by,
          ...(gap.disposition ? { disposition: gap.disposition } : {}),
        },
      })),
    ...from
      .filter((gap) => !has.has(acceptedGapKey(gap)) && held.has(acceptedGapKey(gap)))
      .map((gap) => ({ tool: "gap_reopen", arguments: named(gap) })),
  ];
}

/** Each element the record updates, with the snapshot it found and the one its updates leave. */
function updatedElements(changes: ReadonlyArray<StagedChange>) {
  const addedOrDeleted = new Set(changes.filter((c) => c.type === "add" || c.type === "delete").map((c) => c.elementId));
  const updates = new Map<string, { layer: string; before: Record<string, unknown>; after: Record<string, unknown> }>();
  for (const change of [...changes].sort((a, b) => a.sequenceNumber - b.sequenceNumber)) {
    if (change.type !== "update" || !change.before || !change.after || addedOrDeleted.has(change.elementId)) continue;
    const earlier = updates.get(change.elementId);
    const before = (earlier?.before ?? change.before) as Record<string, unknown>;
    const after = { ...(change.after as Record<string, unknown>) };
    // A snapshot that says nothing about the source reference keeps the one before it.
    if (!readStagedSourceReference(after).present) {
      after[SOURCE] = readStagedSourceReference(earlier?.after ?? before).value ?? null;
    }
    updates.set(change.elementId, { layer: change.layerName, before, after });
  }
  return updates;
}

/**
 * What the record's updates (`record`, the as-built changeset's changes) ask of the plan, read
 * through `plan`, the plan's projection. `recordName` names the record for the call that shows a
 * change nothing else can make.
 */
export function recordUpdates(record: ReadonlyArray<StagedChange>, plan: ChangesetGraph, recordName: string): RecordUpdates {
  const result: RecordUpdates = { updates: [], notTaken: [] };
  for (const [elementId, { layer, before, after }] of updatedElements(record)) {
    const element = plan.getElement(elementId);
    const was = fieldsOf(before);
    const built = fieldsOf(after);
    const changed = [...new Set([...was.keys(), ...built.keys()])]
      .filter((field) => !FOLLOWS.has(field) && !sameField(was.get(field), built.get(field)))
      .sort();
    if (changed.length === 0) continue;
    const id = element?.id ?? elementId;
    const type = element?.type ?? String(after.type ?? "");
    const file = element?.sourceReference?.locations?.[0]?.file ?? readStagedSourceReference(after).value?.locations?.[0]?.file;
    const about = { id, layer, type, ...(file ? { file } : {}) };
    const show: RemedyCall = { tool: "changeset_show", arguments: { changeset: recordName, detail: "full", layers: [layer] } };
    if (!element || element.status === "deleted") {
      result.notTaken.push({
        ...about,
        what: `${id}: ${changed.join(", ")}`,
        why: element ? "the plan deletes the element" : "the plan's model has no such element",
        calls: [show],
      });
      continue;
    }

    const now = fieldsOf(plannedRecord(element));
    const found = element.before ? fieldsOf(element.before) : undefined;
    const differing = changed.filter((field) => !settable(field) || !sameField(now.get(field), built.get(field)));
    // The plan's own: the element is one it adds, or a field its update changes from the base.
    const own = (field: string) =>
      element.status === "added" || (element.status === "updated" && !sameField(found?.get(field), now.get(field)));

    const attributePatch: Record<string, unknown> = {};
    const item: Record<string, unknown> & { id: string } = { id };
    const taken: string[] = [];
    let source: Array<Record<string, unknown> & { id: string }> = [];
    let retype: string | undefined;
    for (const field of differing) {
      const value = built.get(field);
      if (field === "accepted_gaps") {
        const calls = gapCalls(id, readAcceptedGaps(was.get(field)), readAcceptedGaps(value), element.acceptedGaps ?? []);
        if (calls.length > 0) result.notTaken.push({ ...about, what: `${id}: accepted_gaps`, why: "a gap is your decision: send it if you agree", calls });
        continue;
      }
      if (!settable(field)) {
        result.notTaken.push({ ...about, what: `${id}: ${field}`, why: "model_update can't set it: read it in the record", calls: [show] });
        continue;
      }
      const set: Array<Record<string, unknown> & { id: string }> = field === SOURCE
        ? sourceItems(id, value as SourceReference | undefined, element.sourceReference)
        : field.startsWith("attributes.")
          ? [{ id, attributePatch: { [field.slice("attributes.".length)]: value ?? null } }]
          : [{ id, [field]: value ?? "" }];
      if (own(field)) {
        result.notTaken.push({
          ...about,
          what: `${id}: ${field}`,
          why:
            "the plan has its own value: these calls replace it with the built one" +
            (field === SOURCE ? " (changeset_adopt_source_references copies references too)" : ""),
          calls: set.map((args) => ({ tool: "model_update", arguments: args })),
        });
        continue;
      }
      taken.push(field);
      if (field === SOURCE) source = set;
      else if (field === "type") retype = String(value);
      else if (field.startsWith("attributes.")) attributePatch[field.slice("attributes.".length)] = value ?? null;
      else item[field] = value ?? "";
    }
    if (taken.length === 0) continue;
    if (Object.keys(attributePatch).length > 0) item.attributePatch = attributePatch;
    const [firstSource, ...moreSources] = source;
    Object.assign(item, firstSource);
    const items = [...(Object.keys(item).length > 1 ? [item] : []), ...moreSources];
    // Last: a type change moves the id.
    if (retype) items.push({ id, type: retype });
    result.updates.push({ ...about, fields: taken, items });
  }
  return result;
}
