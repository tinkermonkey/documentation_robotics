/**
 * MutationHandler - Unified mutation execution strategy
 *
 * Eliminates duplicate code paths by centralizing all element mutations.
 * Ensures consistency between staging and base model operations through
 * a single execution path that supports both.
 *
 * This fixes data corruption risk from divergent code paths in add/update/delete commands.
 */

import { LayerFileConflictError, Model } from "./model.js";
import { Element, stampUpdatedMetadata } from "./element.js";
import { elementIdentifiers } from "./relationships.js";
import { carriedLinks, endReader, linkEnds, type Row, rowsOfLink } from "./link-ends.js";
import { ChangesetGraph } from "./changeset-graph.js";
import { madeInBase, stagedAddKeysOf, stagedRelationshipTriple } from "./relationship-staging.js";
import { StagingAreaManager } from "./staging-area.js";
import { CLIError } from "../utils/errors.js";
import { ChangesetOnlyError } from "./changeset-only-guard.js";
import { RunningCodeChangedError } from "../utils/running-code.js";
import { trackModelWrite } from "./model-write-tracker.js";
import { getErrorMessage } from "../utils/errors.js";
import type { Changeset, StagedChange } from "./changeset.js";
import { changedFields } from "./changeset-summary.js";
import { asItLands, asStaged, madeAgain, rebaseRestated, takeFields, withUsableBefore, type RebasedField, takerOf } from "./landing-merge.js";
import { foldIntoSnapshot, foldStacked, type SnapshotUpdate } from "./staged-snapshot-fold.js";

export type MutationType = "add" | "update" | "delete";

export interface MutationContext {
  model: Model;
  elementId: string;
  layerName: string;
  element?: Element;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface MutationStep {
  execute: (context: MutationContext) => void | Promise<void>;
  stageable: boolean; // Can this step be executed in staging?
  description: string;
}

/**
 * Unified mutation executor
 *
 * Single point of mutation execution that:
 * 1. Builds complete before/after states
 * 2. Validates mutations
 * 3. Executes consistently for both staging and base model
 * 4. Handles all persistence atomically
 * 5. Tracks changes in legacy changeset context
 */
export class MutationHandler {
  private context: MutationContext;
  private steps: MutationStep[] = [];
  private stagingManager: StagingAreaManager;
  private changedFields: string[] = [];
  private rebasedFields: RebasedField[] = [];
  private foldedIntoAdd = false;
  private foldedIntoUpdate = false;
  private unstagedAdd = false;
  private target: Changeset | null = null;

  constructor(model: Model, elementId: string, layerName: string) {
    this.context = { model, elementId, layerName };
    this.stagingManager = new StagingAreaManager(model.rootPath, model);
  }

  /**
   * Set the element being mutated
   */
  setElement(element: Element): this {
    this.context.element = element;
    return this;
  }

  /**
   * Add a mutation step
   */
  addStep(step: MutationStep): this {
    this.steps.push(step);
    return this;
  }

  /**
   * Get before state (snapshot before mutations)
   */
  getBeforeState(): Record<string, unknown> | undefined {
    return this.context.before;
  }

  /**
   * Get after state (result of mutations)
   */
  getAfterState(): Record<string, unknown> | undefined {
    return this.context.after;
  }

  /**
   * Get staging manager for accessing changeset information
   */
  getStagingManager(): StagingAreaManager {
    return this.stagingManager;
  }

  /** The changeset the last mutation staged into; null when it wrote the base model, or before one runs. */
  stagedInto(): Changeset | null {
    return this.target;
  }

  /**
   * The fields the last executeUpdate changed (`attributes.x` for attribute keys), sorted.
   * Empty before an update runs or when it changed nothing.
   */
  getChangedFields(): string[] {
    return this.changedFields;
  }

  /** Whether the last executeUpdate rewrote the changeset's staged add of the element in place. */
  wasFoldedIntoAdd(): boolean {
    return this.foldedIntoAdd;
  }

  /** The conflicting fields the last executeUpdate answered: their base value is now the staged update's `before`. */
  getRebasedFields(): RebasedField[] {
    return this.rebasedFields;
  }

  /**
   * The fields `restated` names that the active changeset's staged update of `element` and the base
   * both changed, so sending one again settles it (#2711), even at the value the plan already has.
   */
  async restatedConflicts(
    element: Element,
    restated: (field: string) => boolean,
    /** A batch passes one read of the write target, shared by the updates that write nothing. */
    writeTarget: () => Promise<Changeset | null> = () => this.stagingManager.getWriteTarget()
  ): Promise<string[]> {
    const changeset = await writeTarget();
    if (!changeset || changeset.status !== "staged") return [];
    const updates = await this.stagedUpdatesToFoldInto(changeset, element);
    if (updates.length === 0 || updates.some((c) => takerOf(c))) return [];
    const { before, after: earlier } = foldStacked(updates);
    const sent = element.toJSON() as unknown as Record<string, unknown>;
    return (await this.rebase(changeset, before, earlier, { before: sent, after: sent }, restated)).rebased.map(({ field }) => field);
  }

  /** `before` with the fields this call decided against the base set to the base's (rebaseRestated). */
  private async rebase(
    changeset: Changeset,
    before: Record<string, unknown>,
    earlier: Record<string, unknown>,
    call: { before: Record<string, unknown>; after: Record<string, unknown> },
    restated: (field: string) => boolean = () => false
  ) {
    const base = await this.landingElement(changeset);
    if (!base) return { before, set: new Map<string, unknown>(), rebased: [] as RebasedField[] };
    return rebaseRestated(before, earlier, call, base, restated);
  }

  /** The element as the landing will meet it: in the base with the changesets this one depends on landed first. */
  private async landingElement(changeset: Changeset): Promise<Record<string, unknown> | undefined> {
    return (await this.landingLayer(changeset))?.getElement(this.context.elementId)?.toJSON() as Record<string, unknown> | undefined;
  }

  private landingLayer(changeset: Changeset) {
    const { model, layerName } = this.context;
    return model.getVirtualProjectionEngine().projectDependencies(model, changeset, layerName);
  }

  /** Whether the last executeDelete took the changeset's own add of the element out instead of staging a delete (#2046). */
  wasUnstagedAdd(): boolean {
    return this.unstagedAdd;
  }

  /** Whether the last executeUpdate rewrote the changeset's earlier staged update of the base element in place. */
  wasFoldedIntoUpdate(): boolean {
    return this.foldedIntoUpdate;
  }

  /**
   * The active changeset's add of this element, when an update should be folded into it: the
   * add is the element's only staged element change (an update staged after it by an earlier
   * build keeps the old append behaviour, so it is not overridden), and the base model does not
   * already hold the element (commit skips such an add; a staged update still applies).
   */
  private async stagedAddToFoldInto(changeset: Changeset, element: Element): Promise<StagedChange | null> {
    const ids = new Set(elementIdentifiers(element, this.context.elementId));
    const own = (changeset.changes as StagedChange[]).filter(
      (c) => !c.type.startsWith("relationship-") && ids.has(c.elementId)
    );
    if (own.length !== 1 || own[0].type !== "add" || !own[0].after) return null;
    const baseLayer = await this.context.model.getBaseLayer(this.context.layerName);
    if ([...ids].some((id) => baseLayer?.getElement(id))) return null;
    return own[0];
  }

  /**
   * The changeset's staged updates of a base element, when this update repeats them: one is rewritten
   * (its `before` kept, the base element's) rather than a second one stacked, so one element is one
   * staged update (#2053). Several, stacked by an older version, are folded into one by the storage as
   * it stages this one (#2319). Empty when the element has no staged change, an add (see
   * {@link stagedAddToFoldInto}) or a delete. In staged order; a first one with no usable `before` has the base's (#2765),
   * and one that gave the id to another element is an edit once the base has that element (#2775).
   */
  private async stagedUpdatesToFoldInto(changeset: Changeset, element: Element): Promise<Array<StagedChange & SnapshotUpdate>> {
    const ids = new Set(elementIdentifiers(element, this.context.elementId));
    const own = (changeset.changes as StagedChange[]).filter(
      (c) => !c.type.startsWith("relationship-") && ids.has(c.elementId)
    );
    if (own.length === 0 || !own.every((c) => c.type === "update" && c.after)) return [];
    const [first, ...rest] = [...own].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    const layer = await this.landingLayer(changeset);
    const base = layer?.getElement(this.context.elementId)?.toJSON() as Record<string, unknown> | undefined;
    const usable = asItLands(withUsableBefore(first, base, rest), base);
    if (!usable.before) return [];
    const found = usable.before;
    // Made again in the base since: the plan now edits the one there, and the time of this edit no longer says so (#2775).
    if (base && !takerOf(usable) && base.id !== found.id && !layer!.getElement(String(found.id)) && madeAgain(usable, found, base)) {
      return [{ ...usable, before: { ...found, id: base.id }, after: { ...usable.after!, id: base.id } }, ...rest] as Array<StagedChange & SnapshotUpdate>;
    }
    return [usable, ...rest] as Array<StagedChange & SnapshotUpdate>;
  }

  /**
   * Compute before and after states
   *
   * For add: before is undefined, after is the new element state
   * For update: before is original state, after is modified state
   * For delete: before is original state, after is undefined
   */
  async computeStates(element: Element): Promise<void> {
    this.context.element = element;
    this.context.before = element.toJSON() as unknown as Record<string, unknown>;
    this.context.after = { ...this.context.before };
  }

  /**
   * Execute mutation for add operation
   */
  async executeAdd(
    element: Element,
    mutator: (elem: Element) => void | Promise<void>
  ): Promise<void> {
    // For add, before is undefined, after is the new element
    this.context.element = element;
    this.context.before = undefined;

    // Check if we're in staging mode
    const activeChangeset = (this.target = await this.stagingManager.getWriteTarget());
    if (activeChangeset && activeChangeset.status === "staged") {
      // Staging path: capture after state and stage
      this.context.after = element.toJSON() as unknown as Record<string, unknown>;

      await this.stagingManager.stage(activeChangeset.id, {
        type: "add",
        elementId: this.context.elementId,
        layerName: this.context.layerName,
        after: this.context.after,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Base model path: add element and persist
    await mutator(element);
    this.context.after = element.toJSON() as unknown as Record<string, unknown>;

    // Persist to base model
    await this._persistChanges("add");
  }

  /**
   * Execute mutation for update operation
   */
  async executeUpdate(
    element: Element,
    mutator: (elem: Element, after: Record<string, unknown>) => Promise<void>,
    /** The fields this update sends (`landing-merge.ts` field names): a conflict on one of them is settled by it. */
    options: { restated?: (field: string) => boolean } = {}
  ): Promise<void> {
    // Compute before and after states
    this.context.element = element;
    this.context.before = element.toJSON() as unknown as Record<string, unknown>;
    this.context.after = { ...this.context.before };

    // Check if we're in staging mode
    const activeChangeset = (this.target = await this.stagingManager.getWriteTarget());
    if (activeChangeset && activeChangeset.status === "staged") {
      // Staging path: apply mutations to after state, then stage
      await mutator(element, this.context.after);
      this.changedFields = changedFields(this.context.before, this.context.after);

      // An element this changeset adds: rewrite the add's snapshot rather than stacking an update.
      const add = await this.stagedAddToFoldInto(activeChangeset, element);
      if (add) {
        await this.stagingManager.restage(activeChangeset.id, add.elementId, {
          type: "add",
          elementId: add.elementId,
          layerName: add.layerName,
          ...(add.before !== undefined ? { before: add.before } : {}),
          after: foldIntoSnapshot(add.after!, this.context.before, this.context.after),
          timestamp: new Date().toISOString(),
        });
        this.foldedIntoAdd = true;
        return;
      }

      // An element this changeset already updates: rewrite that update, so the plan names the element once.
      // Only what this update changed goes in: the element is the projected one, which also has the base's
      // newer values for fields the plan never changed (#2732).
      const stacked = await this.stagedUpdatesToFoldInto(activeChangeset, element);
      const earlier = stacked.length === 1 ? stacked[0] : undefined;
      if (earlier) {
        const after = foldIntoSnapshot(earlier.after, this.context.before, this.context.after);
        const call = { before: this.context.before, after: this.context.after };
        // An update that replaces the element lands whole: there is nothing of the base's to decide against (#2775).
        const { before, set, rebased } = takerOf(earlier)
          ? { before: earlier.before, set: new Map<string, unknown>(), rebased: [] }
          : await this.rebase(activeChangeset, earlier.before, earlier.after, call, options.restated);
        await this.stagingManager.restage(activeChangeset.id, earlier.elementId, {
          type: "update",
          elementId: earlier.elementId,
          layerName: earlier.layerName,
          ...asStaged(this.asHeld(activeChangeset, earlier), earlier, { before, after: takeFields(after, set, [...set.keys()]) }),
          timestamp: new Date().toISOString(),
        });
        this.rebasedFields = rebased;
        this.foldedIntoUpdate = true;
        return;
      }

      await this.stagingManager.stage(activeChangeset.id, {
        type: "update",
        elementId: this.context.elementId,
        layerName: this.context.layerName,
        before: this.context.before,
        after: this.context.after,
        timestamp: new Date().toISOString(),
      });
      this.foldedIntoUpdate = stacked.length > 1;
      // Several updates stacked by an older version are one now: settle its conflicts in a second
      // write, after the first, so a failure between them leaves the conflict rather than a silent overwrite.
      if (stacked.length > 1) {
        await this.rebaseFolded(activeChangeset, stacked, { before: this.context.before, after: this.context.after }, options.restated);
      }
      return;
    }

    // Base model path: apply mutations atomically
    await this._executeBasePath(mutator);
  }

  /** One of {@link stagedUpdatesToFoldInto} as the changeset holds it. */
  private asHeld(changeset: Changeset, update: StagedChange): StagedChange {
    return (changeset.changes as StagedChange[]).find((c) => c.sequenceNumber === update.sequenceNumber) ?? update;
  }

  private async rebaseFolded(
    changeset: Changeset,
    stacked: Array<StagedChange & SnapshotUpdate>,
    call: { before: Record<string, unknown>; after: Record<string, unknown> },
    restated?: (field: string) => boolean
  ): Promise<void> {
    const { elementId } = stacked[0];
    if (stacked.some((c) => takerOf(c))) return;
    const earlier = foldStacked(stacked);
    const folded = (await this.stagingManager.load(changeset.id))?.changes.find(
      (c) => c.type === "update" && c.elementId === elementId
    ) as StagedChange | undefined;
    if (!folded?.before || !folded.after) return;
    const { before, set, rebased } = await this.rebase(changeset, earlier.before, earlier.after, call, restated);
    if (before === earlier.before) return;
    const { sequenceNumber: _sequence, ...change } = folded;
    await this.stagingManager.restage(changeset.id, elementId, {
      ...change,
      ...asStaged(folded, stacked[0], { before, after: takeFields(folded.after, set, [...set.keys()]) }),
      timestamp: new Date().toISOString(),
    });
    this.rebasedFields = rebased;
  }

  /**
   * Execute mutation for delete operation
   */
  async executeDelete(element: Element): Promise<void> {
    // For delete, before is the current state, after is undefined
    this.context.element = element;
    this.context.before = element.toJSON() as unknown as Record<string, unknown>;
    this.context.after = undefined;

    // Every identifier relationships.yaml may use for this element: UUID id, dotted
    // path, and whatever the caller addressed it by.
    const identifiers = elementIdentifiers(element, this.context.elementId);

    // Check if we're in staging mode
    const activeChangeset = (this.target = await this.stagingManager.getWriteTarget());
    if (activeChangeset && activeChangeset.status === "staged") {
      // An element this changeset itself adds was never in the model: deleting it takes the add
      // (and the relationship adds naming it) out of the changeset, in one write, instead of
      // staging a delete over them (#2046).
      const addKeys = stagedAddKeysOf(activeChangeset, identifiers);
      if (addKeys.length > 0) {
        await this.stagingManager.stageMany(activeChangeset.id!, [], [], addKeys);
        this.unstagedAdd = true;
        return;
      }

      // Staging path: stage the deletion, then stage the removal of every
      // relationship that names the element so the commit leaves no dangling rows
      // (and so commit validation does not reject the changeset for them).
      const timestamp = new Date().toISOString();
      const changes: Array<Omit<StagedChange, "sequenceNumber">> = [
        { type: "delete", elementId: this.context.elementId, layerName: this.context.layerName, before: this.context.before, timestamp },
      ];

      const ids = new Set(identifiers);
      // A cascade delete stages one handler per element; a row between two deleted
      // elements must not be staged for removal twice.
      // One removed at this id and then added for the element that took it is there to remove (#2866). Where a rename
      // brought it, its add is taken off: a removal beside it would be left once the id's own element is back. An older
      // version's add doesn't say whose it is, and is left as that version leaves it.
      const alreadyStaged = new Set<string>();
      const brought: StagedChange[] = [];
      const own: StagedChange[] = [];
      /** The base's own rows of links a rename brought too: a removal names the row as the base has it. */
      const inBase = new Map<string, Row>();
      const removed: StagedChange[] = [];
      let outdated = false;
      for (const change of activeChangeset.changes as StagedChange[]) {
        if (change.type === "relationship-delete") {
          alreadyStaged.add(change.elementId);
          removed.push(change);
        } else if (change.type === "relationship-add" && change.madeOn) {
          const { source, target } = linkEnds(change);
          const [from, , to] = change.elementId.split("::");
          if ((ids.has(from) && source?.path) || (ids.has(to) && target?.path)) brought.push(change);
          else {
            alreadyStaged.delete(change.elementId);
            if (ids.has(from) || ids.has(to)) own.push(change);
          }
          const isMovedAway = (end: typeof source, id: string) => !!end?.id && end.id === element.id && !end.path && !ids.has(id);
          outdated ||= isMovedAway(source, from) || isMovedAway(target, to);
        }
      }
      const gone = new Set<StagedChange>(brought);
      if (brought.length + own.length > 0) {
        const base = await this.context.model.getVirtualProjectionEngine().landingBase(this.context.model, activeChangeset);
        const rows = base.getBaseRelationships?.() ?? [];
        const pathOf = await endReader(base, [...rows, ...removed.flatMap((change) => stagedRelationshipTriple(change) ?? [])]);
        for (const change of brought) {
          const [source, predicate, target] = change.elementId.split("::");
          const theirs = rowsOfLink(rows, { source, predicate, target }, pathOf)[0];
          if (theirs) inBase.set(change.elementId, theirs);
          else alreadyStaged.add(change.elementId);
        }
        // The removal a link of the plan's was made over is this delete's now: staged after it, with the add taken off, so
        // that unstaging the delete brings back what the plan found. Not one that is half of a move: it goes with its add.
        const placeOf = (change: StagedChange) => {
          const { source, predicate, target } = stagedRelationshipTriple(change) ?? { source: "", target: "" };
          return `${pathOf(source)}::${predicate}::${pathOf(target)}`;
        };
        const removedAt = new Map<string, StagedChange[]>();
        for (const change of removed) removedAt.set(placeOf(change), [...(removedAt.get(placeOf(change)) ?? []), change]);
        const moves = [...brought, ...own].some((add) => removedAt.has(placeOf(add))) ? carriedLinks(activeChangeset.changes as StagedChange[]) : new Map<StagedChange, StagedChange>();
        for (const add of [...brought, ...own]) {
          for (const removal of (removedAt.get(placeOf(add)) ?? []).filter((change) => !moves.has(change) && !gone.has(change))) {
            const { sequenceNumber: _sequence, ...again } = removal;
            gone.add(removal).add(add);
            alreadyStaged.add(add.elementId);
            changes.push({ ...again, timestamp });
          }
        }
      }
      const dangling = this.context.model.relationships
        .getAll()
        .filter((rel) => ids.has(rel.source) || ids.has(rel.target))
        .filter((rel) => !alreadyStaged.has(`${rel.source}::${rel.predicate}::${rel.target}`));
      for (const shown of dangling) {
        alreadyStaged.add(`${shown.source}::${shown.predicate}::${shown.target}`);
        const rel = { ...shown, ...inBase.get(`${shown.source}::${shown.predicate}::${shown.target}`) };
        changes.push({
          type: "relationship-delete",
          elementId: `${rel.source}::${rel.predicate}::${rel.target}`,
          layerName: rel.layer,
          before: {
            source: rel.source,
            target: rel.target,
            predicate: rel.predicate,
            layer: rel.layer,
            ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
            ...(rel.properties ? { properties: rel.properties } : {}),
          },
          timestamp,
        });
      }
      // What the plan staged of these links where the element was before the base moved it has nothing left to do.
      if (outdated) {
        const graph = await ChangesetGraph.build(this.context.model, activeChangeset);
        const inBaseToo = madeInBase(graph, activeChangeset);
        for (const { source, predicate, target } of dangling) {
          const rel = graph.getRelationship(source, predicate, target);
          if (rel) for (const change of inBaseToo(rel).staged) gone.add(change);
        }
      }
      await this.stagingManager.stageMany(activeChangeset.id, changes, [], [...gone]);
      return;
    }

    // Base model path: delete from model
    const layer = (await this.context.model.getLayer(this.context.layerName))!;
    const deleted = layer.deleteElement(element.path || element.id);

    if (!deleted) {
      throw new CLIError(`Failed to delete element ${this.context.elementId}`, 1, [
        "Element may have already been deleted",
      ]);
    }

    // Delete relationships that name the element by UUID or by path
    this.context.model.relationships.deleteForElement(identifiers);

    // Track and save atomically
    await this._persistChanges("delete");
  }

  /**
   * Execute all registered steps and persist
   */
  async execute(
    mutator: (elem: Element, after: Record<string, unknown>) => Promise<void>,
    type: "add" | "update" | "delete"
  ): Promise<void> {
    if (!this.context.element) {
      throw new CLIError("Element not set on MutationHandler", 1);
    }

    // Check if we're in staging mode
    const activeChangeset = (this.target = await this.stagingManager.getWriteTarget());
    if (activeChangeset && activeChangeset.status === "staged") {
      // Staging path: build after state and stage
      if (this.context.before === undefined && type !== "add") {
        this.context.before = this.context.element.toJSON() as unknown as Record<string, unknown>;
      }

      this.context.after =
        type === "delete"
          ? undefined
          : {
              ...(this.context.before ||
                (this.context.element.toJSON() as unknown as Record<string, unknown>)),
            };

      if (type !== "delete" && this.context.after) {
        await mutator(this.context.element, this.context.after);
      }

      await this.stagingManager.stage(activeChangeset.id, {
        type,
        elementId: this.context.elementId,
        layerName: this.context.layerName,
        ...(this.context.before !== undefined && { before: this.context.before }),
        ...(this.context.after !== undefined && { after: this.context.after }),
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Base model path: execute and persist atomically
    await this._executeBasePath(mutator, type);
  }

  /**
   * Base model path: execute mutations and persist atomically
   */
  private async _executeBasePath(
    mutator: (elem: Element, after: Record<string, unknown>) => Promise<void>,
    type?: string
  ): Promise<void> {
    if (!this.context.element) {
      throw new CLIError("Element not set", 1);
    }

    // Initialize before state if not already set
    if (this.context.before === undefined) {
      this.context.before = this.context.element.toJSON() as unknown as Record<string, unknown>;
    }

    // Initialize after state if not already set
    if (this.context.after === undefined) {
      this.context.after = { ...this.context.before };
    }

    // Apply mutations to element AND after state together
    // This ensures they stay in sync
    await mutator(this.context.element, this.context.after);
    this.changedFields = changedFields(this.context.before, this.context.after);

    // An update that changed something records it on the element, as a landing does (#2238). The
    // fields it reports are read first: the stamp is the record, not one of the changes.
    if (type === undefined && this.changedFields.length > 0) {
      this.context.element.metadata = stampUpdatedMetadata(this.context.element.getMetadata());
      this.context.after.metadata = this.context.element.metadata;
      // The mutator wrote the element through to its layer already: write the stamp through too
      (await this.context.model.getLayer(this.context.layerName))?.updateElement(this.context.element);
    }

    // Persist changes to disk
    await this._persistChanges(type);
  }

  /**
   * Persist changes to disk
   *
   * Performs sequential writes to layer, relationships, and manifest files.
   * If any write fails, subsequent writes are skipped via error propagation.
   * Note: Not truly atomic—if a write succeeds then a later write fails,
   * earlier writes remain on disk. Use within transaction-like contexts only.
   */
  private async _persistChanges(type?: string): Promise<void> {
    const model = this.context.model;
    // This is the base-model path. A model that is projecting a changeset hands out projected
    // copies of its layers, so the mutation just made is in a copy and saving the base layer would
    // store nothing (#1218). It happens when the model was loaded while a changeset was active and
    // that changeset has since stopped being staged.
    const projecting = model.getActiveChangesetId();
    if (projecting) {
      throw new CLIError(
        `The change was not saved: the model was loaded with changeset '${projecting}' active, and that changeset is no longer staged`,
        1,
        ["Run the command again: the model is read afresh, without that changeset"]
      );
    }
    try {
      // One tracked write across the three files, so a reader in this process waits for all of them.
      await trackModelWrite(model.rootPath, model, async () => {
        // Save layer
        await model.saveLayer(this.context.layerName);

        // Save relationships if modified (for deletes)
        if (type === "delete" && model.relationships.isDirty()) {
          await model.saveRelationships();
        }

        // Save manifest
        await model.saveManifest();
      });
    } catch (error) {
      // A changeset-only refusal is not a disk failure: keep it recognisable for callers.
      if (error instanceof ChangesetOnlyError) throw error;
      // A save refused to keep a layer file's content: its own message and suggestions say what to do
      if (error instanceof LayerFileConflictError) throw error;
      // A DR process on old code refusing the write: its own message names the process and the restart, not the disk (#2365)
      if (error instanceof RunningCodeChangedError) throw error;
      throw new CLIError(
        `Failed to persist changes: ${getErrorMessage(error)}`,
        1,
        ["Check that the model directory is writable", "Verify the model is not corrupted"]
      );
    }
  }
}
