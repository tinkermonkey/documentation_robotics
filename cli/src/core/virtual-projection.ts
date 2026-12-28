/**
 * VirtualProjectionEngine - Computes merged model views by applying staged changes.
 *
 * Creates virtual (temporary) projections of the base model with staged changes applied,
 * without modifying or persisting the base model. Enables safe preview and validation
 * of changes before commit. Includes projection caching with TTL-based expiration.
 *
 * Staging changes are applied in sequence order to compute accurate merged views.
 */

import type { Model } from "./model.js";
import type { Layer } from "./layer.js";
import type { Element } from "./element.js";
import type { ElementMetadata } from "../types/index.js";
import { readStagedSourceReference, stagedSourceReference } from "./staged-source-reference.js";
import type { AcceptedGap } from "./accepted-gaps.js";
import type { Manifest } from "./manifest.js";
import type { Relationships } from "./relationships.js";
import { Layer as LayerClass } from "./layer.js";
import { Element as ElementClass } from "./element.js";
import type { StagedChange, Change } from "./changeset.js";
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

/** What an update's `before` snapshot had that its `after` leaves out (an element's `toJSON` omits empties). */
function removedFields(before: Record<string, unknown> | undefined, after: Record<string, unknown>) {
  const gone = (field: string) => !!before?.[field] && after[field] === undefined;
  const kept = (after.attributes ?? {}) as Record<string, unknown>;
  return {
    description: gone("description"),
    acceptedGaps: gone("accepted_gaps"),
    attributes: Object.keys((before?.attributes ?? {}) as Record<string, unknown>).filter((key) => !(key in kept)),
  };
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
   * Project a single element by applying staged changes to it.
   * Merges the element's base state with staged changes to compute its projected state.
   *
   * @param baseModel - The base model to project from
   * @param changesetId - ID of the changeset containing staged changes
   * @param elementId - ID of the element to project
   * @returns Projected element with staged changes applied, or null if element is deleted
   * @throws Error if changeset not found
   *
   * @remarks
   * If multiple changes exist for the element, the last change determines final state.
   * For 'delete' operations, returns null.
   * For 'add' operations without base element, creates new element from staged data.
   * For 'update' operations, merges staged changes with base element attributes.
   */
  async projectElement(
    baseModel: Model,
    changesetId: string,
    elementId: string
  ): Promise<Element | null> {
    const changeset = await this.stagingAreaManager.load(changesetId);
    if (!changeset) {
      throw new Error(`Changeset '${changesetId}' not found`);
    }

    // Find all changes for this element across all layers
    const elementChanges = changeset.changes.filter(
      (c: Change) => c.elementId === elementId
    ) as StagedChange[];

    if (elementChanges.length === 0) {
      // No changes, return base element if it exists
      return baseModel.getElementById(elementId) || null;
    }

    // Get the last change to determine the element's final state
    const lastChange = elementChanges[elementChanges.length - 1];

    if (lastChange.type === "delete") {
      return null;
    }

    // For add or update, construct the projected element
    const baseElement = baseModel.getElementById(elementId);
    const projectedData = lastChange.after || {};

    if (baseElement) {
      // Create a new element with projected data merged with base
      const projectedAttributes =
        typeof projectedData.attributes === "object" ? projectedData.attributes : {};

      const mergedData = {
        id: baseElement.id,
        path: baseElement.path,
        spec_node_id: baseElement.spec_node_id,
        type: typeof projectedData.type === "string" ? projectedData.type : baseElement.type,
        layer_id: baseElement.layer_id,
        name: typeof projectedData.name === "string" ? projectedData.name : baseElement.name,
        description:
          typeof projectedData.description === "string"
            ? projectedData.description
            : baseElement.description,
        attributes: {
          ...baseElement.attributes,
          ...projectedAttributes,
        },
        references: Array.isArray(projectedData.references)
          ? projectedData.references
          : baseElement.references,
        relationships: Array.isArray(projectedData.relationships)
          ? projectedData.relationships
          : baseElement.relationships,
        source_reference: (() => {
          const staged = readStagedSourceReference(projectedData);
          return staged.present ? staged.value : baseElement.source_reference;
        })(),
        accepted_gaps: stagedAcceptedGaps(projectedData, baseElement.accepted_gaps),
        metadata: baseElement.metadata,
      };

      return new ElementClass(mergedData);
    } else if (lastChange.type === "add") {
      // New element being added
      return new ElementClass({
        id: (lastChange.after?.id as string) || elementId,
        path: (lastChange.after?.path as string) || elementId,
        spec_node_id: (lastChange.after?.spec_node_id as string) || "",
        type: (projectedData.type as string) || "unknown",
        layer_id: lastChange.layerName,
        name: (projectedData.name as string) || elementId,
        description: (projectedData.description as string) || "",
        attributes: (typeof projectedData.attributes === "object"
          ? projectedData.attributes
          : {}) as Record<string, unknown>,
        references: Array.isArray(projectedData.references) ? projectedData.references : [],
        relationships: Array.isArray(projectedData.relationships)
          ? projectedData.relationships
          : [],
        source_reference: stagedSourceReference(projectedData),
        accepted_gaps: stagedAcceptedGaps(projectedData, undefined),
        metadata: projectedData.metadata as ElementMetadata | undefined,
        layer: lastChange.layerName,
      });
    }

    return null;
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
  async projectLayer(baseModel: Model, changesetId: string, layerName: string): Promise<Layer> {
    // Check cache first
    const cacheKey = `${changesetId}:${layerName}`;
    const cached = this.projectionCache.cache.get(cacheKey);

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
    const changeset = await this.stagingAreaManager.load(changesetId);
    if (!changeset) {
      throw new Error(`Changeset '${changesetId}' not found`);
    }

    // The changesets this one depends on apply first, as if landed (#1292); each in its own
    // sequence order, since their numbers are not comparable with this one's.
    const { chain } = await loadDependencyChain(this.stagingAreaManager, changeset);
    const layerChanges = [...chain, changeset].flatMap((source) =>
      withSequenceNumbers(source.changes)
        .filter((c: StagedChange) => c.layerName === layerName)
        .sort((a: StagedChange, b: StagedChange) => a.sequenceNumber - b.sequenceNumber)
    );

    // Apply changes in sequence order
    for (const change of layerChanges) {
      switch (change.type) {
        case "add":
          if (change.after) {
            const newElement = new ElementClass({
              id: (change.after.id as string) || change.elementId,
              path: (change.after.path as string) || change.elementId,
              spec_node_id: (change.after.spec_node_id as string) || "",
              type: (change.after.type as string) || "unknown",
              layer_id: layerName,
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
              layer: layerName,
            });
            projectedLayer.addElement(newElement);
          }
          break;

        case "update":
          if (change.after) {
            // Get the existing element to preserve all state
            const existing = projectedLayer.getElement(change.elementId);
            if (existing) {
              // Create updated element with merged attributes
              const afterAttributes =
                typeof change.after.attributes === "object" ? change.after.attributes : {};

              const mergedAttributes: Record<string, unknown> = {
                ...existing.attributes,
                ...afterAttributes,
              };
              // The snapshot is the whole element: what `before` had and it leaves out, the update
              // removed. The merge above would otherwise keep the base's (#2442).
              const removed = removedFields(change.before, change.after);
              for (const key of removed.attributes) delete mergedAttributes[key];

              const updatedElement = new ElementClass({
                id: existing.id,
                path: existing.path,
                spec_node_id: existing.spec_node_id,
                layer_id: existing.layer_id,
                type: typeof change.after.type === "string" ? change.after.type : existing.type,
                name: typeof change.after.name === "string" ? change.after.name : existing.name,
                description:
                  typeof change.after.description === "string"
                    ? change.after.description
                    : removed.description
                      ? undefined
                      : existing.description,
                attributes: mergedAttributes,
                references: Array.isArray(change.after.references)
                  ? change.after.references
                  : existing.references,
                relationships: Array.isArray(change.after.relationships)
                  ? change.after.relationships
                  : existing.relationships,
                layer: layerName,
                source_reference: (() => {
                  const staged = readStagedSourceReference(change.after);
                  return staged.present ? staged.value : existing.source_reference;
                })(),
                accepted_gaps: removed.acceptedGaps
                  ? undefined
                  : stagedAcceptedGaps(change.after, existing.accepted_gaps),
                metadata: existing.metadata,
              });

              projectedLayer.updateElement(updatedElement);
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
  async projectModel(baseModel: Model, changesetId: string): Promise<ProjectedModel> {
    const changeset = await this.stagingAreaManager.load(changesetId);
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
      const projectedLayer = await this.projectLayer(baseModel, changesetId, layerName);
      projectedLayers.set(layerName, projectedLayer);
    }

    // Create projected model with isProjection flag
    const projectedModel: ProjectedModel = {
      manifest: baseModel.manifest,
      layers: projectedLayers,
      relationships: baseModel.relationships,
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
