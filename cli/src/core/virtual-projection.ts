/**
 * VirtualProjectionEngine - Computes merged model views by applying staged changes.
 *
 * Creates virtual (temporary) projections of the base model with staged changes applied,
 * without modifying or persisting the base model. Enables safe preview and validation
 * of changes before commit. Includes projection caching with TTL-based expiration.
 *
 * Staging changes are applied in sequence order to compute accurate merged views.
 */

import { applyLinkChanges, endReader, type LinkedModel } from "./link-ends.js";
import { planLinks } from "./link-plan.js";
import type { Model } from "./model.js";
import type { Layer } from "./layer.js";
import type { Element } from "./element.js";
import type { ElementMetadata } from "../types/index.js";
import { stagedSourceReference } from "./staged-source-reference.js";
import { landedId, mergeStagedChange, movedFrom, stagedPlan } from "./landing-merge.js";
import { foldStackedUpdates } from "./staged-snapshot-fold.js";
import type { AcceptedGap } from "./accepted-gaps.js";
import type { Manifest } from "./manifest.js";
import { Relationships } from "./relationships.js";
import { Layer as LayerClass } from "./layer.js";
import { Element as ElementClass } from "./element.js";
import type { Changeset, StagedChange, Change } from "./changeset.js";
import { withSequenceNumbers } from "./changeset.js";
import { StagedChangesetStorage } from "./staged-changeset-storage.js";
import { loadDependencyChain } from "./changeset-dependencies.js";

/**
 * A staged snapshot's accepted gaps: its own list when it has one (an empty list clears them),
 * else what the element already has.
 */
function stagedAcceptedGaps(
  snapshot: Record<string, unknown> | undefined,
  existing: AcceptedGap[] | undefined
): AcceptedGap[] | undefined {
  if (snapshot && Array.isArray(snapshot.accepted_gaps)) return snapshot.accepted_gaps as AcceptedGap[];
  return existing;
}

/**
 * An element with a staged update applied: the element its landing would leave (`mergeStagedChange`), so
 * the view shows what lands (#2732). Its path and metadata stay the element's own.
 */
function updatedElement(existing: Element, change: Pick<Change, "before" | "after" | "madeOn">): Element {
  const { record } = mergeStagedChange(change, existing.toJSON() as unknown as Record<string, unknown>);
  return new ElementClass({
    ...(record as unknown as ConstructorParameters<typeof ElementClass>[0]),
    path: existing.path,
    layer_id: existing.layer_id,
    metadata: existing.metadata,
  });
}

/**
 * Projected model with isProjection flag to prevent accidental saves.
 * This marker interface ensures that projected models are recognized as temporary
 * and cannot be persisted to disk without explicit commit of the underlying changeset.
 */
export interface ProjectedModel {
  manifest: Manifest;
  layers: Map<string, Layer>;
  relationships: Relationships;
  loadedLayerFilter?: string[];
  isProjection: true; // Always true; marks this as a temporary virtual projection
}

/**
 * Model diff categorizing changeset changes by type.
 * Separates staged changes into additions (new elements), modifications (updated attributes),
 * and deletions (removed elements). Used for preview and diff display operations.
 */
export interface ModelDiff {
  additions: Array<{
    elementId: string;
    layerName: string;
    data: Record<string, unknown>; // Complete element state (from change.after)
  }>;
  modifications: Array<{
    elementId: string;
    layerName: string;
    before: Record<string, unknown>; // Previous state (from change.before)
    after: Record<string, unknown>; // New state (from change.after)
  }>;
  deletions: Array<{
    elementId: string;
    layerName: string;
    data: Record<string, unknown>; // Element state before deletion (from change.before)
  }>;
}

/**
 * Single cached layer projection.
 * Stores the computed projected layer and timestamp for cache expiration.
 */
/** What changesets come to, by their ids. */
export type EffectiveChanges = Map<string, StagedChange[]>;

interface CacheEntry {
  layer: Layer;
  computedAt: string; // ISO timestamp for age calculation
}

/**
 * Cache hit/miss metrics for monitoring cache performance.
 * Tracks successful cache hits, misses, and invalidations per changeset.
 */
interface CacheMetrics {
  hits: number; // Number of successful cache hits
  misses: number; // Number of cache misses (required computation)
  invalidations: number; // Number of invalidation operations
  lastInvalidation?: string; // ISO timestamp of last invalidation
}

/**
 * Projection cache for storing computed layer projections.
 * Uses TTL-based expiration to prevent stale projections.
 * Entries are lazily removed when expired on access or during periodic cleanup.
 */
interface ProjectionCache {
  cache: Map<string, CacheEntry>; // Key format: `${changesetId}:${layerName}`
  metrics: Map<string, CacheMetrics>; // Cache metrics keyed by changesetId
  maxAge: number; // Cache entry TTL in milliseconds (5 minutes default)
  lastCleanup: number; // Timestamp of last cleanup to limit cleanup frequency
}

/**
 * VirtualProjectionEngine - Computes merged model views without persisting.
 * Applies staged changes to a cloned base model to compute projections.
 * Uses caching with TTL-based expiration to optimize repeated projections.
 */
export class VirtualProjectionEngine {
  private stagingAreaManager: StagedChangesetStorage;
  private projectionCache: ProjectionCache;

  /**
   * Create a new projection engine.
   *
   * @param rootPath - Root path to the model (used by StagedChangesetStorage)
   */
  constructor(rootPath: string) {
    this.stagingAreaManager = new StagedChangesetStorage(rootPath);
    this.projectionCache = {
      cache: new Map(),
      metrics: new Map(),
      maxAge: 5 * 60 * 1000, // 5-minute TTL for cached projections
      lastCleanup: Date.now(),
    };
  }

  /**
   * One element as the changeset leaves it: read from its layer's projection, so both agree.
   *
   * @returns The projected element, or null when the changeset deletes it or nothing has it
   * @throws Error if changeset not found
   */
  async projectElement(baseModel: Model, changesetId: string, elementId: string): Promise<Element | null> {
    const changeset = await this.stagingAreaManager.load(changesetId);
    if (!changeset) {
      throw new Error(`Changeset '${changesetId}' not found`);
    }
    const layerName = changeset.changes.find((c: Change) => c.elementId === elementId)?.layerName;
    if (!layerName) return baseModel.getElementById(elementId) || null;
    return (await this.projectLayer(baseModel, changesetId, layerName)).getElement(elementId) ?? null;
  }

  /**
   * Project a layer by applying staged changes to a clone of the base layer.
   * Checks cache first; computes and caches result if not found or expired.
   *
   * @param baseModel - The base model to project from
   * @param changesetId - ID of the changeset containing staged changes
   * @param layerName - Name of the layer to project
   * @returns Projected layer with staged changes applied
   * @throws Error if changeset or base layer not found
   *
   * @remarks
   * Computation process:
   * 1. Check projection cache (returns if found and not expired)
   * 2. Clone base layer to avoid mutations
   * 3. Load staged changes filtered to this layer
   * 4. Apply changes in sequence number order (add/update/delete)
   * 5. Cache result with timestamp for TTL tracking
   * 6. Trigger periodic cache cleanup
   */
  async projectLayer(baseModel: Model, changesetId: string, layerName: string, asLanding?: Changeset): Promise<Layer> {
    // Check cache first. A projection of a changeset that is not the stored one is never cached.
    const cacheKey = `${changesetId}:${layerName}`;
    const cached = asLanding ? undefined : this.projectionCache.cache.get(cacheKey);

    if (cached) {
      const age = Date.now() - new Date(cached.computedAt).getTime();
      if (age < this.projectionCache.maxAge) {
        // Record cache hit
        this.recordCacheHit(changesetId);
        return cached.layer;
      } else {
        // Invalidate expired entry
        this.projectionCache.cache.delete(cacheKey);
      }
    }

    // Record cache miss
    this.recordCacheMiss(changesetId);

    // Load the committed base layer — must use getBaseLayer() (not getLayer()) to avoid
    // infinite recursion: getLayer() calls projectLayer(), which would call getLayer() again.
    const baseLayer = await baseModel.getBaseLayer(layerName);
    const projectedLayer = baseLayer
      ? this.cloneLayer(baseLayer)
      : new LayerClass(layerName);

    // Load staged changes for this layer
    const changeset = asLanding ?? (await this.stagingAreaManager.load(changesetId));
    if (!changeset) {
      throw new Error(`Changeset '${changesetId}' not found`);
    }

    // The changesets this one depends on apply first, as if landed (#1292).
    const { chain } = await loadDependencyChain(this.stagingAreaManager, changeset);
    this.applyChanges(projectedLayer, layerName, [...chain, changeset]);

    if (asLanding) return projectedLayer;

    // Cache the result
    const cacheEntry: CacheEntry = {
      layer: projectedLayer,
      computedAt: new Date().toISOString(),
    };
    this.projectionCache.cache.set(cacheKey, cacheEntry);

    // Periodic cleanup of expired entries
    this.cleanupExpiredCache();

    return projectedLayer;
  }

  /**
   * A layer as the changesets `changeset` depends on leave it, without its own changes: the base its
   * landing will meet (#2732). The base layer itself when it depends on none that is staged.
   */
  async projectDependencies(baseModel: Model, changeset: Changeset, layerName: string): Promise<Layer | undefined> {
    const baseLayer = await baseModel.getBaseLayer(layerName);
    const { chain } = await loadDependencyChain(this.stagingAreaManager, changeset);
    if (chain.length === 0) return baseLayer;
    const layer = baseLayer ? this.cloneLayer(baseLayer) : new LayerClass(layerName);
    this.applyChanges(layer, layerName, chain);
    return layer;
  }

  /**
   * What a changeset comes to over the base its landing will meet, links included (link-plan.ts). `known` keeps what each
   * comes to through one reading of a chain, where each depends on those before it.
   */
  async effectiveChanges(baseModel: Model, changeset: Changeset, known: EffectiveChanges = new Map()): Promise<StagedChange[]> {
    const changes = withSequenceNumbers(changeset.changes).sort((a: StagedChange, b: StagedChange) => a.sequenceNumber - b.sequenceNumber);
    if (changeset.status !== "staged" || typeof baseModel.getBaseRelationships !== "function") return changes;
    const before = changeset.id ? known.get(changeset.id) : undefined;
    if (before) return before;
    const effective = (await planLinks(await this.landingBase(baseModel, changeset, known), stagedPlan(baseModel.rootPath, { ...changeset, changes }))).effective as StagedChange[];
    if (changeset.id) known.set(changeset.id, effective);
    return effective;
  }

  /** The base `changeset`'s landing will meet, links included: the model with the changesets it depends on landed. */
  async landingBase(baseModel: Model, changeset: Changeset, known: EffectiveChanges = new Map()): Promise<Omit<LinkedModel, "getBaseLayer"> & { plannedBefore: Changeset["changes"][]; getBaseLayer(name: string): Promise<Layer | undefined> }> {
    const { chain } = await loadDependencyChain(this.stagingAreaManager, changeset);
    const inOrder: Change[] = [];
    for (const c of chain) inOrder.push(...(await this.effectiveChanges(baseModel, c, known)));
    const base = typeof baseModel.getBaseRelationships === "function" ? baseModel.getBaseRelationships() : baseModel.relationships.getAll();
    const links = inOrder.length > 0 ? applyLinkChanges(base, inOrder, await endReader(baseModel, base)) : base;
    return {
      ...(typeof baseModel.getLayerNames === "function" ? { getLayerNames: () => [...new Set([...baseModel.getLayerNames(), ...inOrder.map((c) => c.layerName)])] } : {}),
      plannedBefore: chain.map((c) => c.changes),
      getBaseLayer: (name) => this.projectDependencies(baseModel, changeset, name),
      getBaseRelationships: () => links,
    };
  }

  /** Applies the changesets' staged element changes to `projectedLayer`, each in its own sequence order (their numbers are not comparable). */
  private applyChanges(projectedLayer: Layer, layerName: string, changesets: Changeset[]): void {
    for (const source of changesets) {
      const own = withSequenceNumbers(source.changes)
        .filter((c: StagedChange) => c.layerName === layerName)
        .sort((a: StagedChange, b: StagedChange) => a.sequenceNumber - b.sequenceNumber);
      this.applyPlan(projectedLayer, foldStackedUpdates(own));
    }
  }

  /** Applies one changeset's element changes, in sequence order. */
  private applyPlan(projectedLayer: Layer, plan: StagedChange[]): void {
    const taken = new Map<string, [string, ...string[]]>();
    for (const change of plan) {
      switch (change.type) {
        case "add":
          // An element already there stands: the landing skips the add (`already-in-base`).
          if (change.after && !projectedLayer.getElement((change.after.path as string) || change.elementId)) {
            const newElement = new ElementClass({
              id: (change.after.id as string) || change.elementId,
              path: (change.after.path as string) || change.elementId,
              spec_node_id: (change.after.spec_node_id as string) || "",
              type: (change.after.type as string) || "unknown",
              layer_id: projectedLayer.name,
              name: (change.after.name as string) || change.elementId,
              description: (change.after.description as string) || "",
              attributes: (typeof change.after.attributes === "object"
                ? change.after.attributes
                : {}) as Record<string, unknown>,
              references: Array.isArray(change.after.references) ? change.after.references : [],
              relationships: Array.isArray(change.after.relationships)
                ? change.after.relationships
                : [],
              source_reference: stagedSourceReference(change.after),
              accepted_gaps: stagedAcceptedGaps(change.after, undefined),
              metadata: change.after.metadata as ElementMetadata | undefined,
              layer: projectedLayer.name,
            });
            projectedLayer.addElement(newElement);
            if (movedFrom(change)?.id) taken.set(newElement.path, [landedId(movedFrom(change)!, newElement.path), newElement.id]);
          }
          break;

        case "update":
          if (change.after) {
            // Get the existing element to preserve all state
            const existing = projectedLayer.getElement(change.elementId);
            if (existing) {
              const updated = updatedElement(existing, change);
              projectedLayer.updateElement(updated);
              if (updated.id !== existing.id) taken.set(existing.path, [updated.id]);
            }
          }
          break;

        case "delete":
          const existingForDelete = projectedLayer.getElement(change.elementId);
          if (existingForDelete) {
            projectedLayer.deleteElement(existingForDelete.path || existingForDelete.id);
          }
          break;

        case "relationship-add":
        case "relationship-delete":
          // Relationship changes are handled at the model level (model.relationships),
          // not the layer level. Skip here; no layer mutation needed.
          break;
      }
    }
    for (const [id, path] of projectedLayer.settleStoredIds(taken)) {
      // The first plan to give an id up has it from the base, whose relationships are the ones to read by it.
      if (!projectedLayer.givenUpIds.has(id)) projectedLayer.givenUpIds.set(id, path);
    }
  }

  /**
   * Project entire model by applying staged changes to all layers.
   * Creates a complete projected model view that includes both changed and unchanged layers.
   *
   * @param baseModel - The base model to project from
   * @param changesetId - ID of the changeset containing staged changes
   * @returns ProjectedModel with isProjection=true flag (prevents accidental saves)
   * @throws Error if changeset not found
   *
   * @remarks
   * Projection includes:
   * - All layers mentioned in changeset changes
   * - All layers from base model (to have complete model state)
   * - Base model's manifest (unchanged)
   * Returned model has isProjection=true to prevent accidental persistence.
   */
  async projectModel(baseModel: Model, changesetId: string, asLanding?: Changeset): Promise<ProjectedModel> {
    const changeset = asLanding ?? (await this.stagingAreaManager.load(changesetId));
    if (!changeset) {
      throw new Error(`Changeset '${changesetId}' not found`);
    }

    const projectedLayers = new Map<string, Layer>();

    // Project all layers mentioned in the changeset
    const layerNames = new Set<string>();
    for (const change of changeset.changes) {
      layerNames.add(change.layerName);
    }

    // Also include all base layers to get complete model
    for (const baseLayerName of baseModel.getLayerNames()) {
      layerNames.add(baseLayerName);
    }

    // Project each layer
    for (const layerName of layerNames) {
      const projectedLayer = await this.projectLayer(baseModel, changesetId, layerName, asLanding);
      projectedLayers.set(layerName, projectedLayer);
    }

    // A relationship that names an element by the stored id it gives up names it by path, as after the landing (#2775).
    const moved = new Map([...projectedLayers.values()].flatMap((layer) => [...layer.givenUpIds]));
    let relationships = baseModel.relationships;
    if (moved.size > 0) {
      relationships = Relationships.fromArray(relationships.getAll());
      relationships.renameEnds(moved);
    }

    // Create projected model with isProjection flag
    const projectedModel: ProjectedModel = {
      manifest: baseModel.manifest,
      layers: projectedLayers,
      relationships,
      loadedLayerFilter: baseModel.loadedLayerFilter,
      isProjection: true,
    };

    return projectedModel;
  }

  /**
   * Compute diff by categorizing changeset changes by type.
   * Extracts the staged changes and organizes them into additions, modifications, and deletions.
   *
   * @param _baseModel - The base model (unused; included for interface compatibility)
   * @param changesetId - ID of the changeset to compute diff for
   * @returns ModelDiff with changes categorized by type
   * @throws Error if changeset not found
   *
   * @remarks
   * Diff is computed directly from changeset changes; does not perform deep comparison.
   * Each change's before/after snapshots are included for detailed display.
   */
  async computeDiff(_baseModel: Model, changesetId: string): Promise<ModelDiff> {
    const changeset = await this.stagingAreaManager.load(changesetId);
    if (!changeset) {
      throw new Error(`Changeset '${changesetId}' not found`);
    }

    const changes = changeset.changes as StagedChange[];

    return {
      additions: changes
        .filter((c: StagedChange) => c.type === "add")
        .map((c: StagedChange) => ({
          elementId: c.elementId,
          layerName: c.layerName,
          data: c.after || {},
        })),

      modifications: changes
        .filter((c: StagedChange) => c.type === "update")
        .map((c: StagedChange) => ({
          elementId: c.elementId,
          layerName: c.layerName,
          before: c.before || {},
          after: c.after || {},
        })),

      deletions: changes
        .filter((c: StagedChange) => c.type === "delete")
        .map((c: StagedChange) => ({
          elementId: c.elementId,
          layerName: c.layerName,
          data: c.before || {},
        })),
    };
  }

  /**
   * Get affected layers for an element in a changeset.
   * Returns all layers that have cached projections and contain changes for the element.
   *
   * @param changesetId - ID of the changeset
   * @param elementId - ID of the element being unstaged
   * @returns Set of affected layer names
   *
   * @remarks
   * When unstaging an element, only the layers where that element was modified
   * need cache invalidation. This enables granular invalidation instead of
   * invalidating the entire changeset cache.
   */
  private async getAffectedLayers(changesetId: string, elementId: string): Promise<Set<string>> {
    const affectedLayers = new Set<string>();

    try {
      const changeset = await this.stagingAreaManager.load(changesetId);
      if (!changeset) {
        return affectedLayers;
      }

      // Find all layers that have changes for this element
      for (const change of changeset.changes) {
        if (change.elementId === elementId) {
          affectedLayers.add(change.layerName);
        }
      }
    } catch {
      // If changeset can't be loaded, return empty set (no invalidation needed)
      // This handles the case where changeset is deleted or corrupted
    }

    return affectedLayers;
  }

  /**
   * Record a cache hit for metrics tracking.
   *
   * @param changesetId - ID of the changeset
   */
  private recordCacheHit(changesetId: string): void {
    const metrics = this.projectionCache.metrics.get(changesetId) || {
      hits: 0,
      misses: 0,
      invalidations: 0,
    };
    metrics.hits++;
    this.projectionCache.metrics.set(changesetId, metrics);
  }

  /**
   * Record a cache miss for metrics tracking.
   *
   * @param changesetId - ID of the changeset
   */
  private recordCacheMiss(changesetId: string): void {
    const metrics = this.projectionCache.metrics.get(changesetId) || {
      hits: 0,
      misses: 0,
      invalidations: 0,
    };
    metrics.misses++;
    this.projectionCache.metrics.set(changesetId, metrics);
  }

  /**
   * Record a cache invalidation for metrics tracking.
   *
   * @param changesetId - ID of the changeset
   */
  private recordInvalidation(changesetId: string): void {
    const metrics = this.projectionCache.metrics.get(changesetId) || {
      hits: 0,
      misses: 0,
      invalidations: 0,
    };
    metrics.invalidations++;
    metrics.lastInvalidation = new Date().toISOString();
    this.projectionCache.metrics.set(changesetId, metrics);
  }

  /**
   * Get cache metrics for a changeset (for monitoring and debugging).
   *
   * @param changesetId - ID of the changeset
   * @returns Cache metrics or undefined if no metrics exist
   */
  getCacheMetrics(changesetId: string): CacheMetrics | undefined {
    return this.projectionCache.metrics.get(changesetId);
  }

  /**
   * Drops the cached projections of the other changesets (of `layerName`, or all layers): one that
   * depends on `changesetId` (#1292) shows what it stages, and which changesets that is, is not
   * known here. They are recomputed on the next read.
   */
  private invalidateOthers(changesetId: string, layerName?: string): void {
    for (const key of [...this.projectionCache.cache.keys()]) {
      if (key.startsWith(`${changesetId}:`)) continue;
      if (!layerName || key.endsWith(`:${layerName}`)) this.projectionCache.cache.delete(key);
    }
  }

  /**
   * Invalidate projection cache when changes are staged.
   * Removes cached projections to ensure fresh computation next time.
   *
   * @param changesetId - ID of the changeset being modified
   * @param layerName - Optional: specific layer to invalidate (all if omitted)
   *
   * @remarks
   * If layerName is provided, only that layer's projection is invalidated.
   * Otherwise, all projections for the changeset are invalidated.
   */
  invalidateOnStage(changesetId: string, layerName?: string): void {
    this.invalidateOthers(changesetId, layerName);
    if (layerName) {
      // Invalidate specific layer projection
      const cacheKey = `${changesetId}:${layerName}`;
      this.projectionCache.cache.delete(cacheKey);
      this.recordInvalidation(changesetId);
    } else {
      // Invalidate all projections for this changeset
      for (const key of this.projectionCache.cache.keys()) {
        if (key.startsWith(`${changesetId}:`)) {
          this.projectionCache.cache.delete(key);
        }
      }
      this.recordInvalidation(changesetId);
    }
  }

  /**
   * Invalidate projection cache when changes are unstaged.
   * Uses layer-specific invalidation for the affected element's layers.
   *
   * @param changesetId - ID of the changeset being modified
   * @param elementId - Optional: ID of element being unstaged (enables granular invalidation)
   *
   * @remarks
   * If elementId is provided, only the layers containing that element are invalidated.
   * This is more efficient than invalidating the entire changeset cache when
   * unstaging elements from a multi-layer changeset.
   * If elementId is omitted, invalidates all projections for the changeset.
   */
  async invalidateOnUnstage(changesetId: string, elementId?: string): Promise<void> {
    this.invalidateOthers(changesetId);
    if (elementId) {
      // Layer-specific invalidation: only invalidate affected layers
      const affectedLayers = await this.getAffectedLayers(changesetId, elementId);
      for (const layerName of affectedLayers) {
        const cacheKey = `${changesetId}:${layerName}`;
        this.projectionCache.cache.delete(cacheKey);
      }
      if (affectedLayers.size > 0) {
        this.recordInvalidation(changesetId);
      }
    } else {
      // Full invalidation: clear all projections for this changeset
      for (const key of this.projectionCache.cache.keys()) {
        if (key.startsWith(`${changesetId}:`)) {
          this.projectionCache.cache.delete(key);
        }
      }
      this.recordInvalidation(changesetId);
    }
  }

  /**
   * Invalidate all projections for a changeset when it's discarded.
   * Clears all cached projections for this changeset to free memory.
   *
   * @param changesetId - ID of the changeset being discarded
   */
  invalidateOnDiscard(changesetId: string): void {
    this.invalidateOthers(changesetId);
    for (const key of this.projectionCache.cache.keys()) {
      if (key.startsWith(`${changesetId}:`)) {
        this.projectionCache.cache.delete(key);
      }
    }
  }

  /**
   * Clone a layer to create an independent copy.
   * Shallow clones all elements and metadata to avoid mutations.
   * Cloned layer is marked clean to prevent unintended saves.
   *
   * @param layer - The layer to clone
   * @returns New layer with cloned elements and metadata
   *
   * @remarks
   * Cloning strategy:
   * 1. Create new Layer with same name
   * 2. Clone each element: shallow copy attributes object and array references
   * 3. Copy layer metadata if present
   * 4. Mark cloned layer as clean to prevent automatic saves
   * This ensures changes to projection don't affect base layer.
   * Note: Shallow cloning is sufficient since attributes are read-only in projections.
   */
  private cloneLayer(layer: Layer): Layer {
    const cloned = new LayerClass(layer.name);

    // Clone all elements (shallow copy - read-only in projection)
    for (const element of layer.listElements()) {
      const elementClone = new ElementClass({
        id: element.id,
        path: element.path,
        spec_node_id: element.spec_node_id,
        type: element.type,
        layer_id: element.layer_id,
        name: element.name,
        description: element.description,
        attributes: { ...element.attributes },
        references: [...(element.references || [])],
        relationships: [...(element.relationships || [])],
        layer: element.layer,
        source_reference: element.source_reference,
        accepted_gaps: element.accepted_gaps,
        metadata: element.metadata,
      });
      cloned.addElement(elementClone);
    }

    // Preserve layer metadata if present
    if (layer.metadata) {
      cloned.metadata = { ...layer.metadata };
    }

    // Mark as clean to prevent projection from being saved
    cloned.markClean();
    return cloned;
  }

  /**
   * Clean up expired cache entries periodically (every 60 seconds).
   * Removes entries that exceed the maxAge TTL.
   * Runs at most once per minute to limit overhead.
   *
   * @remarks
   * Cleanup is triggered after each projection computation.
   * Early exit if last cleanup was less than 60 seconds ago.
   * Entries are marked for deletion based on age calculation from computedAt timestamp.
   */
  private cleanupExpiredCache(): void {
    const now = Date.now();

    // Limit cleanup frequency to at most every 60 seconds
    if (now - this.projectionCache.lastCleanup < 60 * 1000) {
      return;
    }

    // Remove entries that have exceeded their TTL
    for (const [key, entry] of this.projectionCache.cache.entries()) {
      const age = now - new Date(entry.computedAt).getTime();
      if (age >= this.projectionCache.maxAge) {
        this.projectionCache.cache.delete(key);
      }
    }

    this.projectionCache.lastCleanup = now;
  }
}
