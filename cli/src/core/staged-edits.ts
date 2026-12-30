/**
 * Edits to a staged changeset made ahead of a write: elements unstaged with their links, or pointed at code under a new name.
 */

import type { ChangesetGraph } from "./changeset-graph.js";
import { Changeset, type StagedChange } from "./changeset.js";
import { stagedRelationshipChangesAtEnds, stagedRelationshipTriple } from "./relationship-staging.js";
import { setStagedSourceReference, stagedSourceReference } from "./staged-source-reference.js";

type Unnumbered = Omit<StagedChange, "sequenceNumber">;
type Rewrite = { elementId: string; change: Unnumbered };

const samePath = (a: string | null | undefined, b: string | null | undefined) => plainPath(a) === plainPath(b);
const plainPath = (file: string | null | undefined) => (file ? file.replace(/\\/g, "/").replace(/^\.\//, "") : null);

/**
 * Edits to a staged changeset, made on a copy so the run plans over them, and written with the run's own changes in one write
 * ({@link StagedEdits.with}), so neither is staged without the other.
 */
export class StagedEdits {
  /** The changeset as the edits leave it. */
  readonly changeset: Changeset;
  private readonly removals = new Set<StagedChange>();
  private readonly rewrites = new Map<string, Unnumbered>();
  private readonly adds = new Map<string, Unnumbered>();

  constructor(
    original: Changeset,
    private readonly graph: ChangesetGraph
  ) {
    this.changeset = new Changeset(structuredClone(original.toJSON()));
  }

  get any(): boolean {
    return this.removals.size + this.rewrites.size + this.adds.size > 0;
  }

  /** Notes the edits so far. The function it answers with puts them back, undoing those made since. */
  mark(): () => void {
    const [changes, removals, rewrites, adds] = [[...this.changeset.changes], [...this.removals], [...this.rewrites], [...this.adds]];
    return () => {
      this.changeset.changes = changes;
      for (const held of [this.removals, this.rewrites, this.adds]) held.clear();
      for (const change of removals) this.removals.add(change);
      for (const [id, change] of rewrites) this.rewrites.set(id, change);
      for (const [id, change] of adds) this.adds.set(id, change);
    };
  }

  /** Unstages an element's add with the links staged at it. Answers the links that went, as source::predicate::target. */
  drop(id: string): string[] {
    const add = this.addOf(id);
    if (!add) return [];
    const links = this.linksAt(id);
    for (const c of [add, ...links]) this.remove(c);
    return links.map((l) => l.elementId);
  }

  /** The element no longer names this code: the location goes when it names other code too, else the element. */
  detach(id: string, file: string | null, symbol: string): { links: string[]; element: "kept" | "dropped" } {
    const add = this.addOf(id);
    const ref = stagedSourceReference(add?.after as Record<string, unknown> | undefined);
    const rest = (ref?.locations ?? []).filter((l) => !(samePath(l.file, file) && l.symbol === symbol));
    if (!add || !ref || !rest.length) return { links: this.drop(id), element: "dropped" };
    const after = structuredClone(add.after) as Record<string, unknown>;
    setStagedSourceReference(after, { ...ref, locations: rest } as typeof ref);
    this.rewrite(add, after);
    return { links: [], element: "kept" };
  }

  /** Sets attributes of a staged element, beside the ones it has. */
  setAttributes(id: string, attributes: Record<string, unknown>): void {
    const add = this.addOf(id);
    if (!add) return;
    const after = structuredClone(add.after) as Record<string, unknown>;
    after.attributes = { ...(after.attributes as Record<string, unknown> | undefined), ...attributes };
    this.rewrite(add, after);
  }

  /** Points an element at the new place of its code, under a new id and name when `to` gives them, its links with it. */
  follow(id: string, from: { file: string | null; symbol: string }, to: { file: string; symbol: string; id?: string; name?: string }): void {
    const add = this.addOf(id);
    if (!add) return;
    const after = structuredClone(add.after) as Record<string, unknown>;
    const ref = stagedSourceReference(after);
    if (ref) {
      const locations = (ref.locations ?? []).map((l) => (samePath(l.file, from.file) && l.symbol === from.symbol ? { ...l, file: to.file, symbol: to.symbol } : l));
      setStagedSourceReference(after, { ...ref, locations } as typeof ref);
    }
    if (to.name) after.name = to.name;
    if (!to.id || to.id === id) {
      this.rewrite(add, after);
      return;
    }
    after.path = to.id;
    const links = this.linksAt(id);
    for (const c of [add, ...links]) this.remove(c);
    this.add({ ...unnumbered(add), elementId: to.id, after });
    const moved = (end: string) => (this.graph.resolve(end) === id ? to.id! : end);
    for (const link of links) {
      const triple = stagedRelationshipTriple(link)!;
      const [source, target] = [moved(triple.source), moved(triple.target)];
      this.add({ ...unnumbered(link), elementId: `${source}::${triple.predicate}::${target}`, after: { ...(link.after as Record<string, unknown>), source, target } });
    }
  }

  /** The arguments of one `stageMany` that writes these edits with a run's own changes over them. */
  with(changes: readonly Unnumbered[], rewrites: readonly Rewrite[]): { changes: Unnumbered[]; rewrites: Rewrite[]; removals: StagedChange[] } {
    const adds = new Map(this.adds);
    const over = new Map(this.rewrites);
    // The run planned over the edits, so its rewrite of an element they touched holds theirs.
    for (const r of rewrites) (adds.has(r.elementId) ? adds : over).set(r.elementId, r.change);
    return { changes: [...adds.values(), ...changes], rewrites: [...over].map(([elementId, change]) => ({ elementId, change })), removals: [...this.removals] };
  }

  private addOf(id: string): StagedChange | undefined {
    return (this.changeset.changes as StagedChange[]).find((c) => c.type === "add" && (c.elementId === id || (c.after as { path?: string } | undefined)?.path === id));
  }

  private linksAt(id: string): StagedChange[] {
    const at = [...stagedRelationshipChangesAtEnds(this.graph, this.changeset, { source: id }), ...stagedRelationshipChangesAtEnds(this.graph, this.changeset, { target: id })];
    return [...new Set(at)].filter((c) => c.type === "relationship-add");
  }

  private remove(change: StagedChange): void {
    this.changeset.changes = this.changeset.changes.filter((c) => c !== change);
    this.rewrites.delete(change.elementId);
    if (!this.adds.delete(change.elementId)) this.removals.add(change);
  }

  private add(change: Unnumbered): void {
    this.adds.set(change.elementId, change);
    this.changeset.changes.push(change as StagedChange);
  }

  private rewrite(existing: StagedChange, after: Record<string, unknown>): void {
    const change: Unnumbered = { ...unnumbered(existing), after };
    (this.adds.has(existing.elementId) ? this.adds : this.rewrites).set(existing.elementId, change);
    const at = (this.changeset.changes as StagedChange[]).indexOf(existing);
    this.changeset.changes[at] = { ...existing, after } as StagedChange;
  }
}

function unnumbered(change: StagedChange): Unnumbered {
  const { sequenceNumber: _number, ...rest } = change;
  return rest;
}
