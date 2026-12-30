/**
 * ChangesetGraph — the model as a changeset would leave it, elements and relationships both.
 *
 * The per-layer projection (`VirtualProjectionEngine`) merges staged element changes but keeps the
 * base model's relationships, so a traversal over it cannot see the connections a change adds or
 * removes. This view applies every staged change, relationship changes included, in sequence order,
 * and keeps a status on each element and relationship so callers can tell what the change touches.
 *
 * It reads the base model through `getBaseLayer()` and `getBaseRelationships()`, so it works for
 * any changeset (active or not) and is never affected by the model's own active-changeset
 * projection.
 */

import { createHash } from "node:crypto";
import type { Model } from "./model.js";
import type { Changeset, StagedChange, UnstagedChange } from "./changeset.js";
import { compactChange, nextSequenceNumber, sequenceOf } from "./changeset.js";
import type { SourceReference } from "../types/source-reference.js";
import { readStagedSourceReference, stagedSourceReference } from "./staged-source-reference.js";
import { readAcceptedGaps, type AcceptedGap } from "./accepted-gaps.js";
import { sameField } from "./field-values.js";
import { fieldsOf, mergeStagedChange, takeFields, takerOf } from "./landing-merge.js";
import { foldStackedUpdates } from "./staged-snapshot-fold.js";
import { sameStoredId } from "../utils/id-generator.js";
import { ElementsById, type LinkEnds, linkEnds, linkKeys, madeOnEnds } from "./link-ends.js";
import { loadDependencyChain, type MissingDependency } from "./changeset-dependencies.js";
import { StagedChangesetStorage } from "./staged-changeset-storage.js";

export type ChangeStatus = "added" | "updated" | "deleted" | "unchanged";

export interface GraphElement {
  /** Dotted path (`layer.type.name`), the id relationships and changes use. */
  id: string;
  uuid?: string;
  layer: string;
  type: string;
  name: string;
  description?: string;
  attributes: Record<string, unknown>;
  sourceReference?: SourceReference;
  /** Connections deliberately absent (the element's `accepted_gaps`), as the projection leaves them. */
  acceptedGaps?: AcceptedGap[];
  status: ChangeStatus;
  /** Element state before the change, for updated and deleted elements. */
  before?: Record<string, unknown>;
  /**
   * The changeset stages an add of this element, but the base model already has it (e.g. an as-built
   * changeset that created it was committed after the plan was staged). Commit skips such an add, so
   * the element keeps its base content and status; it is reported apart from the changeset's adds.
   */
  alreadyInBase?: true;
}

export interface GraphRelationship {
  source: string;
  predicate: string;
  target: string;
  layer: string;
  targetLayer?: string;
  properties?: Record<string, unknown>;
  status: Exclude<ChangeStatus, "updated">;
  /** Endpoints as the relationship row names them (a UUID or a path), when they differ from the resolved ones. */
  raw?: { source: string; target: string };
  /** The changeset stages an add of this relationship, but the base model already has it. */
  alreadyInBase?: true;
}

export interface Neighbor {
  relationship: GraphRelationship;
  /** "out" when the element is the relationship's source, "in" when it is the target. */
  direction: "out" | "in";
  other: string;
}

/**
 * A changeset's changes in sequence order, each with its sequence number (its index when the change
 * carries none).
 */
export function sequencedChanges(changeset: Changeset): Array<{ change: StagedChange; sequence: number }> {
  return (changeset.changes as StagedChange[])
    .map((change, index) => ({ change, sequence: sequenceOf(change, index) }))
    .sort((a, b) => a.sequence - b.sequence);
}

/**
 * The changes that made up the plan at `revision`, in sequence order: the staged changes numbered
 * at or below it, plus the unstaged ones (tombstones) that were staged by then and unstaged after.
 * Without a revision, the changes staged now.
 */
export function changesAtRevision(
  changeset: Changeset,
  revision?: number
): Array<{ change: StagedChange; sequence: number; unstagedAt?: number }> {
  const live = sequencedChanges(changeset);
  if (revision === undefined) return live;
  // Each sequence number at or below the revision, as it stood then: the staged change, unless a
  // tombstone says it was unstaged or rewritten after the revision; then the tombstone's version.
  const bySequence = new Map<number, { change: StagedChange; sequence: number; unstagedAt?: number }>();
  for (const entry of live) if (entry.sequence <= revision) bySequence.set(entry.sequence, entry);
  for (const t of tombstonesLiveAt(changeset, revision)) {
    bySequence.set(t.sequence, {
      change: { ...t.change, sequenceNumber: t.sequence } as StagedChange,
      sequence: t.sequence,
      ...(t.rewritten ? {} : { unstagedAt: t.removedAt }),
    });
  }
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

/**
 * For each sequence number at or below `revision` that was unstaged or rewritten after it, the
 * tombstone holding the version it had at `revision`: the earliest one removed after it.
 */
function tombstonesLiveAt(changeset: Changeset, revision: number): UnstagedChange[] {
  const earliest = new Map<number, UnstagedChange>();
  for (const t of changeset.unstaged ?? []) {
    if (t.sequence > revision || t.removedAt <= revision) continue;
    const kept = earliest.get(t.sequence);
    if (!kept || t.removedAt < kept.removedAt) earliest.set(t.sequence, t);
  }
  return [...earliest.values()].sort((a, b) => a.sequence - b.sequence);
}

/**
 * Tombstones of changes that were staged at `revision` and have been unstaged (not merely
 * rewritten) since: for each such sequence number, its unstage tombstone. A change rewritten and
 * then unstaged has both; the unstage one is reported.
 */
export function unstagedSince(changeset: Changeset, revision: number): UnstagedChange[] {
  const live = new Set(sequencedChanges(changeset).map(({ sequence }) => sequence));
  const result: UnstagedChange[] = [];
  for (const { sequence } of tombstonesLiveAt(changeset, revision)) {
    if (live.has(sequence)) continue;
    const unstage = (changeset.unstaged ?? [])
      .filter((t) => t.sequence === sequence && !t.rewritten && t.removedAt > revision)
      .sort((x, y) => y.removedAt - x.removedAt)[0];
    if (unstage) result.push(unstage);
  }
  return result;
}

/**
 * The changeset's revision: the last sequence number it has used, a stage or an unstage (each
 * takes one), or -1 when nothing was ever staged. For a changeset never unstaged from, its last
 * change's number.
 */
export function changesetRevision(changeset: Changeset): number {
  return nextSequenceNumber(changeset) - 1;
}

/**
 * A token naming the plan at a revision, not just its number: `<revision>:<hash>`, where the hash
 * covers every change that made up the plan at `throughSequence` (now, by default): its type,
 * element, timestamp and content, unstaged changes included while they were staged. An update can
 * rewrite a staged change in place, so the plan behind a revision number can change; the token
 * then differs. Nothing is stored for it: the token is recomputed from what is staged and the
 * unstage tombstones.
 */
export function changesetRevisionToken(changeset: Changeset, throughSequence?: number): string {
  const revision = throughSequence ?? changesetRevision(changeset);
  const hash = createHash("sha256");
  for (const { change, sequence } of changesAtRevision(changeset, revision)) {
    const compact = compactChange(change);
    hash.update(
      JSON.stringify([
        sequence,
        compact.type,
        compact.elementId,
        compact.timestamp ?? null,
        compact.before ?? null,
        compact.after ?? null,
        // Only when there is one, so the token of a changeset without it is what it was.
        ...(compact.madeOn ? [compact.madeOn] : []),
      ])
    );
    hash.update("\n");
  }
  return `${revision}:${hash.digest("hex").slice(0, 12)}`;
}

/** Splits a revision token into its revision and hash, or returns undefined when it is not one. */
export function parseRevisionToken(token: string): { revision: number; hash: string } | undefined {
  const match = /^(-1|\d+):([0-9a-f]+)$/.exec(token);
  return match ? { revision: Number(match[1]), hash: match[2] } : undefined;
}

/** Relationship key used by staged changes: `source::predicate::target`. */
export function relationshipKey(rel: { source: string; predicate: string; target: string }): string {
  return `${rel.source}::${rel.predicate}::${rel.target}`;
}

export class ChangesetGraph {
  readonly elements = new Map<string, GraphElement>();
  /** The whole record each element was read from, for a staged update to be merged onto. */
  private readonly records = new Map<string, Record<string, unknown>>();
  private readonly relationshipsByKey = new Map<string, GraphRelationship>();
  /** UUID → dotted path, so relationship rows that name elements by UUID still resolve. */
  private readonly uuidToPath = new Map<string, string>();
  private adjacency: Map<string, Neighbor[]> | null = null;
  /** The base's record of each element, by path and stored id, for {@link ends}. */
  private readonly baseRecords = new Map<string, Record<string, unknown>>();
  /** Which element is at each id as the changes leave it. */
  private readonly ends = new ElementsById((id) => this.baseRecords.get(id));
  /** The deletion each deleted link was last staged with, and the deleted link one added for another element covers (#2866). */
  private readonly deletedBy = new Map<string, StagedChange>();
  private readonly covered = new Map<string, GraphRelationship>();
  /** The stored ids of the elements at a base link's ends, in the base. */
  private readonly baseEnds = new WeakMap<GraphRelationship, Record<"source" | "target", unknown>>();
  /** The base's links by the elements at their ends, for {@link baseRowsOf}. */
  private baseLinks: Map<string, GraphRelationship> | undefined;
  /** The staged changes this projection applied, in sequence order. */
  private appliedChanges: StagedChange[] = [];
  /** Elements the changeset adds and then deletes (see `netZeroElements`). */
  private readonly addedThenDeleted = new Set<string>();
  private _revision = -1;
  /**
   * Elements a changeset this one depends on adds or updates (#1292): the base model does not have
   * them, or not as they are here yet, so a comparison with the base must not read them as removed
   * or changed.
   */
  readonly dependencyElementIds = new Set<string>();
  /** Dependencies that could not be applied (discarded or gone), so the projection lacks what they staged. */
  missingDependencies: MissingDependency[] = [];

  private constructor(readonly changeset: Changeset) {}

  /** The revision this projection shows (see `changesetRevision`); -1 when nothing was staged by then. */
  get revision(): number {
    return this._revision;
  }

  /**
   * Builds the projected graph of `changeset` over the base model. With `throughSequence`, the plan
   * as it stood at that revision, over today's base: the changes numbered at most that, including
   * ones unstaged since (rebuilt from their tombstones).
   */
  static async build(
    model: Model,
    changeset: Changeset,
    options: { throughSequence?: number } = {}
  ): Promise<ChangesetGraph> {
    const graph = new ChangesetGraph(changeset);

    for (const layerName of model.getLayerNames()) {
      const layer = await model.getBaseLayer(layerName);
      if (!layer) continue;
      for (const element of layer.listElements()) {
        const record = element.toJSON() as unknown as Record<string, unknown>;
        graph.putElement(fromRecord(record, layerName, "unchanged"), record);
        for (const id of [record.path, record.id]) if (typeof id === "string") graph.baseRecords.set(id, record);
      }
    }

    // The committed relationships: a model loaded with this changeset active has already merged
    // its staged relationship changes into `model.relationships`, and they are applied below.
    const baseRelationships =
      typeof model.getBaseRelationships === "function"
        ? model.getBaseRelationships()
        : model.relationships.getAll();
    for (const rel of baseRelationships) {
      const resolved = {
        source: graph.resolve(rel.source),
        predicate: rel.predicate,
        target: graph.resolve(rel.target),
      };
      const link: GraphRelationship = {
        ...resolved,
        layer: rel.layer,
        ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
        ...(rel.properties ? { properties: rel.properties } : {}),
        status: "unchanged",
        ...(resolved.source !== rel.source || resolved.target !== rel.target
          ? { raw: { source: rel.source, target: rel.target } }
          : {}),
      };
      graph.relationshipsByKey.set(relationshipKey(resolved), link);
      graph.baseEnds.set(link, { source: graph.baseRecords.get(resolved.source)?.id, target: graph.baseRecords.get(resolved.target)?.id });
    }

    // What the changesets this one depends on stage counts as landed (#1292): applied first, then
    // settled to unchanged, so this changeset's own changes read against them, not as a copy.
    if (changeset.dependsOn?.length && changeset.status === "staged") {
      const { chain, missing } = await loadDependencyChain(new StagedChangesetStorage(model.rootPath), changeset);
      graph.missingDependencies = missing;
      for (const dependency of chain) {
        const plan = foldStackedUpdates(sequencedChanges(dependency).map((s) => s.change));
        for (const change of plan) graph.apply(change);
        // Each lands before the next, which then skips an add of an element that is there.
        graph.settleDependencies();
      }
    }

    // Up to a revision, changes unstaged after it count again (from their tombstones).
    const through = options.throughSequence;
    const applied = changesAtRevision(changeset, through);
    graph.appliedChanges = applied.map(({ change }) => change);
    const current = changesetRevision(changeset);
    graph._revision = through === undefined ? current : Math.min(through, current);
    for (const change of foldStackedUpdates(graph.appliedChanges)) {
      graph.apply(change);
    }

    return graph;
  }

  /** Treats everything applied so far as landed: deletes are carried out, adds and updates become base. */
  private settleDependencies(): void {
    for (const [id, element] of [...this.elements]) {
      // A dependency's redundant add is the dependency's, not this changeset's.
      delete element.alreadyInBase;
      if (element.status === "deleted") {
        this.elements.delete(id);
        continue;
      }
      if (element.status === "added" || element.status === "updated") {
        this.dependencyElementIds.add(id);
        element.status = "unchanged";
        delete element.before;
      }
    }
    for (const [key, rel] of [...this.relationshipsByKey]) {
      delete rel.alreadyInBase;
      if (rel.status === "deleted") this.relationshipsByKey.delete(key);
      else {
        rel.status = "unchanged";
        if (!this.baseEnds.has(rel)) this.baseEnds.set(rel, { source: this.ends.at(rel.source)?.id, target: this.ends.at(rel.target)?.id });
      }
    }
    // A pair a dependency staged is the dependency's, not this changeset's to unstage (#2278).
    this.addedThenDeleted.clear();
    this.deletedBy.clear();
    this.covered.clear();
  }

  /** Maps a UUID to its dotted path; returns any other identifier unchanged. */
  resolve(id: string): string {
    return this.uuidToPath.get(id) ?? id;
  }

  getElement(id: string): GraphElement | undefined {
    return this.elements.get(this.resolve(id));
  }

  /** An element's stored record as the changeset leaves it (the shape of its `toJSON`). */
  getRecord(id: string): Record<string, unknown> | undefined {
    return this.records.get(this.resolve(id));
  }

  /** The elements at a link's ends in the projection, as a staged link records them. */
  linkEnds(link: { source: string; target: string }): LinkEnds {
    const [source, target] = [this.ends.endAt(link.source), this.ends.endAt(link.target)];
    return { ...(source ? { source } : {}), ...(target ? { target } : {}) };
  }

  /**
   * Whether a link of the base is of another element than the one the changeset has at its end: made at a dotted id
   * the changeset gave to another. It is no link of that one's (#2866).
   */
  isOfAnother(rel: GraphRelationship): boolean {
    const own = this.baseEnds.get(rel);
    return !!own && (["source", "target"] as const).some((end) => {
      const now = this.ends.at(rel[end]);
      return !!own[end] && !!now && !sameStoredId(now.id, own[end], rel[end]) && !sameStoredId(String(own[end]), now.id, rel[end]);
    });
  }

  /** The base's rows of the link a staged change is of, by its elements, wherever the base has them now (#2866). */
  baseRowsOf(change: StagedChange): GraphRelationship[] {
    if (!this.baseLinks) {
      this.baseLinks = new Map();
      for (const rel of [...this.relationshipsByKey.values(), ...this.covered.values()]) {
        const own = this.baseEnds.get(rel);
        if (own) this.baseLinks.set(`${own.source}\u0000${rel.predicate}\u0000${own.target}`, rel);
      }
    }
    return linkKeys(change).flatMap((key) => this.baseLinks!.get(key) ?? []);
  }

  /** Every relationship in the projection, including the ones the changeset deletes. */
  relationships(): GraphRelationship[] {
    return [...this.relationshipsByKey.values()];
  }

  /** Whether the projection holds a relationship that is not deleted. */
  hasLiveRelationship(source: string, predicate: string, target: string): boolean {
    const rel = this.relationshipsByKey.get(
      relationshipKey({ source: this.resolve(source), predicate, target: this.resolve(target) })
    );
    return !!rel && rel.status !== "deleted";
  }

  getRelationship(source: string, predicate: string, target: string): GraphRelationship | undefined {
    return this.relationshipsByKey.get(
      relationshipKey({ source: this.resolve(source), predicate, target: this.resolve(target) })
    );
  }

  /** Elements the changeset adds, updates or deletes, in the order of their first change. */
  changedElements(): GraphElement[] {
    const seen = new Set<string>();
    const result: GraphElement[] = [];
    for (const change of this.appliedChanges) {
      if (change.type.startsWith("relationship-")) continue;
      const element = this.getElement(change.elementId);
      if (!element || element.status === "unchanged" || seen.has(element.id)) continue;
      seen.add(element.id);
      result.push(element);
    }
    return result;
  }

  /** Relationships the changeset adds or deletes. */
  changedRelationships(): GraphRelationship[] {
    return this.relationships().filter((rel) => rel.status !== "unchanged");
  }

  /**
   * Elements the changeset stages both an add and a delete of, with nothing left of them (#2278): the two
   * cancel, so the projection holds no trace of the element and no count includes it. A delete of a staged
   * add unstages it since 0.21.0 (#2046), so this is what a changeset staged before that, or by another path,
   * still holds. An element added again after the delete is an add, not a pair.
   */
  netZeroElements(): string[] {
    return [...this.addedThenDeleted].filter((id) => !this.elements.has(id));
  }

  /**
   * Staged adds the base model already has: elements and relationships the changeset adds whose id
   * (or source, predicate and target) now exists in the base. They are not counted as adds, since
   * commit skips them; a later staged update or delete of the same element still applies.
   */
  alreadyInBase(): { elements: GraphElement[]; relationships: GraphRelationship[] } {
    return {
      elements: [...this.elements.values()].filter((e) => e.alreadyInBase && e.status !== "deleted"),
      relationships: this.relationships().filter((r) => r.alreadyInBase && r.status === "unchanged"),
    };
  }

  /** Relationships touching an element, with the element's side of each. */
  neighbors(id: string, options: { includeDeleted?: boolean } = {}): Neighbor[] {
    const all = this.getAdjacency().get(this.resolve(id)) ?? [];
    return options.includeDeleted ? all : all.filter((n) => n.relationship.status !== "deleted");
  }

  private getAdjacency(): Map<string, Neighbor[]> {
    if (this.adjacency) return this.adjacency;
    const adjacency = new Map<string, Neighbor[]>();
    const push = (id: string, neighbor: Neighbor) => {
      const list = adjacency.get(id);
      if (list) list.push(neighbor);
      else adjacency.set(id, [neighbor]);
    };
    for (const rel of this.relationshipsByKey.values()) {
      push(rel.source, { relationship: rel, direction: "out", other: rel.target });
      if (rel.target !== rel.source) {
        push(rel.target, { relationship: rel, direction: "in", other: rel.source });
      }
    }
    this.adjacency = adjacency;
    return adjacency;
  }

  private putElement(element: GraphElement, record: Record<string, unknown>): void {
    this.elements.set(element.id, element);
    this.records.set(element.id, record);
    // The first to have it, the base's: an element that takes another's id has its own at two (#2775).
    if (element.uuid && element.uuid !== element.id && !this.uuidToPath.has(element.uuid)) {
      this.uuidToPath.set(element.uuid, element.id);
    }
  }

  /**
   * A committed changeset's changes are already in the base model, so a base element or
   * relationship matching one of its adds is that add, not an earlier copy of it.
   */
  private isCommitted(): boolean {
    return this.changeset.status === "committed";
  }

  private apply(change: StagedChange): void {
    this.ends.apply(change);
    switch (change.type) {
      case "add": {
        if (!change.after) return;
        const element = fromRecord(change.after, change.layerName, "added", change.elementId);
        const existing = this.getElement(element.id);
        if (existing && existing.status === "unchanged" && !this.isCommitted()) {
          // The base already has it: commit would skip this add, so the base element stands.
          // (A committed changeset's adds are in the base because it landed them; they stay adds.)
          existing.alreadyInBase = true;
          return;
        }
        this.putElement(element, change.after);
        return;
      }
      case "update": {
        if (!change.after) return;
        const existing = this.getElement(change.elementId);
        const status: ChangeStatus = existing?.status === "added" ? "added" : "updated";
        const now = existing && this.records.get(existing.id);
        // The element its landing would leave, so the plan shows what lands (#2732). A committed
        // changeset's update is in the base already: it shows what it landed.
        const merge = now && !this.isCommitted() ? mergeStagedChange(change, now) : undefined;
        const record = merge?.record ?? change.after;
        const element = fromRecord(record, change.layerName, status, change.elementId);
        element.before = existing?.before ?? change.before;
        if (merge && existing?.status === "unchanged" && element.before) {
          // A field the plan did not change is the base's before it too, so it is not shown as the plan's change.
          element.before = takeFields(element.before, fieldsOf(now!), merge.base);
        } else if (!merge && existing && !takerOf(change) && !readStagedSourceReference(change.after).present) {
          // A snapshot that says nothing about the source reference keeps the element's, as landing it does (#2335).
          element.sourceReference = existing.sourceReference;
          if (existing.status === "unchanged" && existing.sourceReference && element.before) {
            element.before = { ...element.before, source_reference: existing.sourceReference };
          }
        }
        this.putElement(element, record);
        return;
      }
      case "delete": {
        const existing = this.getElement(change.elementId);
        if (!existing) return;
        if (existing.status === "added") {
          this.elements.delete(existing.id);
          this.addedThenDeleted.add(existing.id);
        } else {
          existing.before = existing.before ?? change.before;
          existing.status = "deleted";
        }
        return;
      }
      case "relationship-add": {
        const data = change.after as Partial<GraphRelationship> | undefined;
        if (!data?.source || !data.target || !data.predicate) return;
        const rel = {
          source: this.resolve(data.source),
          predicate: data.predicate,
          target: this.resolve(data.target),
        };
        const key = relationshipKey(rel);
        const existing = this.relationshipsByKey.get(key);
        const others = existing?.status === "unchanged" && !this.isCommitted() && this.isOfAnother(existing);
        if (existing && existing.status === "unchanged" && !this.isCommitted() && !others) {
          // The base already has it (a staged add made before it was committed there).
          existing.alreadyInBase = true;
          return;
        }
        // Of another element than the one whose link this changeset deleted here: a link of its own (#2866).
        const deletion = existing?.status === "deleted" ? this.deletedBy.get(key) : undefined;
        // So is one made again with other properties than it had.
        const another = others || (!!deletion && (!madeOnEnds(deletion, linkEnds(change), rel) || !sameField(data.properties, existing?.properties)));
        if (another) this.covered.set(key, existing!);
        this.relationshipsByKey.set(key, {
          ...rel,
          layer: data.layer ?? change.layerName,
          ...(data.targetLayer ? { targetLayer: data.targetLayer } : {}),
          ...(data.properties ? { properties: data.properties } : {}),
          // Re-adding a relationship this changeset deleted restores it. A committed changeset's add
          // is in the base because the changeset landed it, so it stays an add.
          status: existing?.status === "deleted" && !another ? "unchanged" : "added",
          ...(existing?.raw && !another ? { raw: existing.raw } : {}),
        });
        return;
      }
      case "relationship-delete": {
        const data = (change.before ?? change.after) as Partial<GraphRelationship> | undefined;
        const [source, predicate, target] = data?.source
          ? [data.source, data.predicate, data.target]
          : change.elementId.split("::");
        if (!source || !predicate || !target) return;
        const key = relationshipKey({
          source: this.resolve(source),
          predicate,
          target: this.resolve(target),
        });
        const existing = this.relationshipsByKey.get(key);
        if (!existing) return;
        if (existing.status === "added") {
          const covered = this.covered.get(key);
          if (covered) this.relationshipsByKey.set(key, covered);
          else this.relationshipsByKey.delete(key);
        } else {
          existing.status = "deleted";
          this.deletedBy.set(key, change);
        }
        return;
      }
    }
  }
}

/**
 * A stored element record (an element's toJSON, or a staged change's `before` or `after`) as a
 * graph element, so its content can be compared with a base element's.
 */
export function elementFromRecord(
  record: Record<string, unknown>,
  layerName: string,
  fallbackId?: string
): GraphElement {
  return fromRecord(record, layerName, "unchanged", fallbackId);
}

function fromRecord(
  record: Record<string, unknown>,
  layerName: string,
  status: ChangeStatus,
  fallbackId?: string
): GraphElement {
  const str = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;
  const id = str(record.path) ?? fallbackId ?? str(record.id) ?? "";
  const gaps = readAcceptedGaps(record.accepted_gaps);
  return {
    id,
    uuid: str(record.id),
    layer: str(record.layer_id) ?? str(record.layer) ?? layerName,
    type: str(record.type) ?? "",
    name: str(record.name) ?? id,
    description: str(record.description),
    attributes: (record.attributes as Record<string, unknown> | undefined) ?? {},
    sourceReference: stagedSourceReference(record),
    ...(gaps.length > 0 ? { acceptedGaps: gaps } : {}),
    status,
  };
}
