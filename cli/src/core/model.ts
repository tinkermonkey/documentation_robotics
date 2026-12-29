import type { Changeset } from "./changeset.js";
import { Layer } from "./layer.js";
import { Manifest, mergeChangesetHistory, readChangesetHistoryEntry } from "./manifest.js";
import { Element } from "./element.js";
import { GraphModel, type GraphEdge } from "./graph-model.js";
import { VirtualProjectionEngine } from "./virtual-projection.js";
import { StagedChangesetStorage } from "./staged-changeset-storage.js";
import { readActiveMarker } from "./active-changeset-marker.js";
import { Relationships, type Relationship } from "./relationships.js";
import { CANONICAL_LAYER_NAMES } from "./layers.js";
import { ensureDir, fileExists, writeFile } from "../utils/file-io.js";
import { getCliBundledSpecVersion, getCliVersion } from "../utils/spec-version.js";
import { startSpan, endSpan, startActiveSpan } from "../telemetry/index.js";
import { findProjectRoot } from "../utils/project-paths.js";
import { getCodebasePath } from "../utils/globals.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../utils/errors.js";
import { assertBaseModelWritable } from "./changeset-only-guard.js";
import { assertRunningCodeInstalled } from "../utils/running-code.js";
import { trackModelWrite } from "./model-write-tracker.js";
import { stringifyDrYaml } from "./dr-yaml.js";
import { layerFileText } from "./layer-file-text.js";
import { relationshipsFileText } from "./relationships-file.js";
import { getNodeType } from "../generated/node-types.js";
import type { SpecNodeId } from "../generated/node-types.js";
import type { ChangesetHistoryEntry, ManifestData, ModelOptions, ReconciledStamp } from "../types/index.js";
import { readReconciledStamp } from "./reconciliation.js";
import { landingFileNames, readLandings, writeLanding } from "./landings.js";
import { loadDependencyChain, changesWithDependencies } from "./changeset-dependencies.js";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/**
 * The `changeset_history` value of the manifest on disk, or undefined when there is no manifest
 * yet or it cannot be parsed (the save then writes the history in memory).
 */
async function readChangesetHistoryOnDisk(
  manifestPath: string,
  parse: (text: string) => unknown
): Promise<unknown> {
  let text: string;
  try {
    text = await fs.readFile(manifestPath, "utf-8");
  } catch {
    return undefined;
  }
  try {
    const parsed = parse(text) as { changeset_history?: unknown } | null;
    return parsed?.changeset_history;
  } catch {
    return undefined;
  }
}

/**
 * Whether two YAML texts hold the same data, whatever their layout: line folding, quoting,
 * comments, and the order of a mapping's keys. Key order is not data here on purpose. The model
 * reads elements and their attributes by name, and the writer emits an element's own fields in a
 * fixed order, so a file that differs from what the writer would produce only in the order of its
 * keys (elements in the file, or the keys inside `attributes`) loads to the same model and is left
 * as it is. The order of a list's items is data and does count. Text that doesn't parse is never
 * the same, so the writer replaces it.
 */
export function sameYamlData(a: string, b: string, parse: (text: string) => unknown): boolean {
  if (a === b) return true;
  try {
    return isDeepStrictEqual(parse(a), parse(b));
  } catch {
    return false;
  }
}

/** A file of a layer folder, relative to the model folder, for messages */
function filePath(layerPath: string, file: string): string {
  return `${path.basename(layerPath)}/${file}`;
}

/** A model file name: YAML by its extension, whatever its letter case (`goal.yaml`, `GOAL.YML`) */
export const YAML_FILE = /\.ya?ml$/i;

/**
 * What loading made of one YAML file in a layer folder, which decides what a later save of the
 * layer may do to it.
 *
 * - `loaded`: it parsed to a mapping whose every entry became an element. A save may replace or
 *   remove it, as long as its text is still what was loaded.
 * - `failed`: it did not parse. Its elements were never loaded, so writing over it or removing it
 *   would lose them.
 * - `partial`: it parsed, but holds something that is not an element (a plain value, a list).
 *   That part was never loaded either. A file with no YAML document (empty, whitespace or only
 *   comments) is `loaded` with no elements; a comment-only one is marked `commentsOnly`.
 */
export interface LayerFileRecord {
  state: "loaded" | "failed" | "partial";
  /** The file's text when it was loaded */
  text: string;
  /**
   * The file held no YAML document but comments (it parsed to nothing). A save may write the
   * type's elements into it, losing the comments, and says so; it doesn't remove such a file.
   */
  commentsOnly?: boolean;
}

/**
 * A layer save refused because writing a file would lose content the model never loaded. Its
 * message names the file and why; its suggestions say what to do with that file.
 */
export class LayerFileConflictError extends CLIError {
  constructor(message: string, file: string) {
    super(message, ErrorCategory.USER, [
      `Move what is not a model element out of ${file}, or fix it so it parses, then retry`,
      `Or delete ${file} if nothing in it is needed`,
    ]);
    this.name = "LayerFileConflictError";
  }
}

/**
 * What a layer save does to the YAML files already in its folder, given the names it will write.
 *
 * A file whose name differs from a wanted name only in letter case (`Goal.yaml` for `goal.yaml`)
 * is the same file as the wanted one on a case-insensitive filesystem (macOS, Windows), where
 * unlinking it as "stale" after the write would delete the data just written. So such a file is
 * renamed to the wanted name before anything is written, and is never stale. When the folder also
 * holds the exactly named file, the filesystem tells the two apart and the variant is an ordinary
 * stale file.
 *
 * @param existing - the YAML file names in the layer folder
 * @param wanted - the file names the save will write
 * @returns `renames`: [from, to] pairs to apply first; `stale`: files to remove after the writes
 */
export function planLayerFiles(
  existing: string[],
  wanted: string[]
): { renames: Array<[string, string]>; stale: string[] } {
  const present = new Set(existing);
  const wantedNames = new Set(wanted);
  const wantedByLowerCase = new Map(wanted.map((name) => [name.toLowerCase(), name]));
  const renames: Array<[string, string]> = [];
  const claimed = new Set<string>();
  const stale: string[] = [];
  for (const name of existing) {
    if (wantedNames.has(name)) continue;
    const target = wantedByLowerCase.get(name.toLowerCase());
    if (target !== undefined && !present.has(target) && !claimed.has(target)) {
      renames.push([name, target]);
      claimed.add(target);
    } else {
      stale.push(name);
    }
  }
  return { renames, stale };
}

/**
 * Derive a deterministic UUID from a path string using SHA-256.
 * Produces a stable UUID4-like value so migration doesn't regenerate UUIDs on every load.
 */
function deterministicUUID(path: string): string {
  const hash = crypto.createHash("sha256").update(path).digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "4" + hash.slice(13, 16), // version 4 marker
    ((parseInt(hash.slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + hash.slice(18, 20), // variant
    hash.slice(20, 32),
  ].join("-");
}

/**
 * Convert a PascalCase title to snake_case.
 * Handles acronyms correctly: "UXApplication" → "ux_application", "OpenAPIDocument" → "open_api_document".
 */
function titleToSnakeCase(title: string): string {
  return title
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2") // "APIDoc" → "API_Doc"
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")       // "appComponent" → "app_Component"
    .toLowerCase();
}

/**
 * Derive a snake_case file stem for a given element type.
 * Uses the spec node title for accurate word boundaries (e.g., "InputSpacePartition" → "input_space_partition").
 * Falls back to the raw type string when the title is unavailable.
 */
export function typeToSnakeStem(specNodeId: string | undefined, type: string): string {
  if (specNodeId) {
    const nodeType = getNodeType(specNodeId as SpecNodeId);
    if (nodeType?.title) {
      return titleToSnakeCase(nodeType.title);
    }
  }
  return type;
}

/**
 * Graph-internal bookkeeping keys that `layer.ts`'s node<->Element conversion stuffs into the
 * same flat `attributes`/`properties` bag the underlying graph structure uses for everything
 * (it has no separate channel for them) — `__references__`/`__relationships__`/`__semanticId__`
 * mirror `element.references`/`element.relationships`/`element.semanticId`, which are real,
 * separately-typed fields on `Element` and get serialized to their own place (references
 * inline, relationships to relationships.yaml, semanticId isn't persisted at all — it only
 * exists to resolve legacy-format elements during a single load). These must never reach the
 * persisted YAML's `attributes` object.
 *
 * Double-underscore-prefixed specifically so a schema author would have to go out of their way
 * to collide with one — confirmed zero of the 191 node schemas declare an attribute with any of
 * these names. Contrast with the *type-blind* set this replaced, which also unconditionally
 * stripped plain `"source"`/`"x-source-reference"` — both of which ARE legitimate, sometimes-
 * required domain attributes on 41 node schemas across 8 layers (e.g.
 * security.accesscondition.source), and neither of which is ever actually used as internal
 * bookkeeping anywhere in this codebase. That collision silently destroyed real data on every
 * save for any element of one of those 41 types, without ever failing validation (validation
 * runs on the in-memory element, before this stripping) — see CHANGELOG for the incident this
 * fixes.
 *
 * `__semanticId__` is listed here purely as defense-in-depth, not as the primary guard: it can
 * only ever reach `attributes` via `GraphModel.fromElement()` aliasing `properties` and
 * `attributes` to the same object, which `layer.ts`'s bookkeeping-key injection would then
 * mutate through. That aliasing is fixed at the source in graph-model.ts (`properties` is now
 * always an independent copy), so `__semanticId__` should never actually arrive here — but
 * listing it means a regression of that aliasing fix fails safe instead of silently reopening
 * the same leak `__semanticId__` briefly caused.
 */
const ALWAYS_INTERNAL_ATTRIBUTE_KEYS = new Set(["__references__", "__relationships__", "__semanticId__"]);

/**
 * Whether `key` should survive persistence in `specNodeId`'s `attributes`.
 *
 * Only ever strips the two confirmed-always-internal keys above, and even then only when the
 * node type's OWN schema doesn't declare that name as a real attribute — so if some future
 * schema ever legitimately needs an attribute literally called `__references__` (unlikely, but
 * the whole point of this function is to not have to trust "unlikely" again), it still survives.
 * Nothing else is ever stripped: the class of bug this fixes was a hardcoded, type-blind
 * reserved-word blocklist making that same "trust the list, not the schema" mistake for
 * `source`/`x-source-reference`. Consulting the schema instead of a fixed string list is what
 * keeps this from silently recurring for some other attribute name in the future.
 */
function isPersistableAttribute(specNodeId: string | undefined, key: string): boolean {
  if (!ALWAYS_INTERNAL_ATTRIBUTE_KEYS.has(key)) return true;
  if (!specNodeId) return false;
  const nodeType = getNodeType(specNodeId as SpecNodeId);
  if (!nodeType) return false;
  return nodeType.requiredAttributes.includes(key) || nodeType.optionalAttributes.includes(key);
}

// Fallback for runtime environments where TELEMETRY_ENABLED is not defined by esbuild
declare const TELEMETRY_ENABLED: boolean | undefined;
const isTelemetryEnabled = typeof TELEMETRY_ENABLED !== "undefined" ? TELEMETRY_ENABLED : false;

/**
 * Model class representing the complete architecture model
 * Uses GraphModel internally for graph-based storage
 */
export class Model {
  rootPath: string;
  codebaseRoot: string;
  manifest: Manifest;
  graph: GraphModel;
  layers: Map<string, Layer>;
  relationships: Relationships;
  lazyLoad: boolean;
  loadedLayerFilter?: string[];
  private loadedLayers: Set<string>;
  private virtualProjectionEngine?: VirtualProjectionEngine;
  /** ID of the currently active changeset, or null if none is active. Set during load(). */
  private _activeChangesetId: string | null = null;
  /** The changeset a write names, on the view asChangeset() makes for it; null on every other model. */
  private _namedChangeset: { id: string; name: string } | null = null;
  /** Layer names that exist only in staged changes (not yet committed to base model). */
  private _stagedLayerNames: Set<string> = new Set();
  /**
   * relationships.yaml as committed, captured at load time before the active changeset's staged
   * relationship changes are merged into `relationships`. Null when no changeset was active.
   */
  private _baseRelationships: Relationship[] | null = null;
  /**
   * Per loaded layer, what loading made of each YAML file in its folder (LayerFileRecord). A save
   * reads it to decide which files it may replace or remove; a layer with no entry was not loaded
   * from disk.
   */
  private layerFiles: Map<string, Map<string, LayerFileRecord>> = new Map();
  /** Layer files that did not parse when loaded, by absolute path, with the parser's message (#2240). */
  private unparsed: Map<string, string> = new Map();
  /**
   * While a landing writes (StagingAreaManager.commit), every file and folder the saves create
   * where nothing was, as absolute paths: what the landing's rollback removes, and nothing else.
   */
  createdPaths?: Set<string>;

  constructor(rootPath: string, manifest: Manifest, options: ModelOptions = {}) {
    this.rootPath = rootPath;
    this.codebaseRoot = options.codebaseRoot ?? rootPath;
    this.manifest = manifest;
    this.graph = new GraphModel();
    this.layers = new Map();
    this.relationships = new Relationships();
    this.lazyLoad = options.lazyLoad ?? false;
    this.loadedLayerFilter = options.layers;
    this.loadedLayers = new Set();
  }

  /**
   * Get the committed base layer (no staging projection).
   * Used internally by VirtualProjectionEngine and commit() to access the raw base model
   * without triggering infinite recursion or double-projection.
   */
  async getBaseLayer(name: string): Promise<Layer | undefined> {
    if (this.lazyLoad && !this.loadedLayers.has(name)) {
      await this.loadLayer(name);
    }
    return this.layers.get(name);
  }

  /**
   * Get a layer, transparently merging staged changes when an active changeset exists.
   * Falls back to the committed base layer if no changeset is active or projection fails.
   */
  async getLayer(name: string): Promise<Layer | undefined> {
    if (this.lazyLoad && !this.loadedLayers.has(name)) {
      await this.loadLayer(name);
    }

    // If an active changeset is present, return a projected (base + staged) layer
    if (this._activeChangesetId) {
      try {
        return await this.getVirtualProjectionEngine().projectLayer(
          this,
          this._activeChangesetId,
          name
        );
      } catch (err) {
        // Only fall back to base layer if the changeset is missing/corrupted
        const errorMessage = err instanceof Error ? err.message : String(err);
        const isChangesetNotFound =
          errorMessage.includes("Changeset") && errorMessage.includes("not found");
        const isCorrupted = errorMessage.includes("corrupted");

        if (isChangesetNotFound || isCorrupted) {
          // Expected case: changeset missing or corrupted, safe to fall back to base
          return this.layers.get(name);
        }

        // Unexpected error: projection engine bug (TypeError, ReferenceError, etc.)
        // Re-throw so caller sees the actual problem
        throw err;
      }
    }

    return this.layers.get(name);
  }

  /**
   * The committed model as a read view, whatever changeset is active (#2069, #2164): `getLayer`
   * answers the base layer, `getLayerNames` the committed layers, `relationships` the committed
   * relationships, and `getActiveChangesetId` null. The layers are the loaded ones, shared with
   * this model, not copied; the view is read-only, as a projection is: nothing saves it.
   * Without an active changeset the model is its own base and is returned as it is.
   */
  asBase(): Model {
    if (!this._activeChangesetId) return this;
    // A layer-narrowed validation spreads the view, so it needs the manifest and rootPath as fields of its own.
    return this.committedView();
  }

  /**
   * Projects a staged changeset onto this model: `getLayer` answers its layers as the changeset (and
   * those it depends on) leaves them, and `relationships` holds what they stage. The committed
   * layers and relationships stay readable (getBaseLayer, getBaseRelationships).
   */
  private async projectChangeset(changeset: Changeset, storage: StagedChangesetStorage): Promise<void> {
    this._activeChangesetId = changeset.id;
    // Keep the committed relationships before the active changeset's are merged in
    // below, for views that apply a changeset themselves (ChangesetGraph).
    this._baseRelationships = this.relationships.getAll();
    // What a changeset it depends on stages shows here too, as if landed (#1292).
    const { chain } = await loadDependencyChain(storage, changeset);
    for (const change of changesWithDependencies(chain, changeset)) {
      // Track layer names for getLayerNames()
      if (
        change.type === "add" ||
        change.type === "update" ||
        change.type === "delete"
      ) {
        this._stagedLayerNames.add(change.layerName);
      }

      // Inject staged relationship-adds into this.relationships so that
      // read commands (list, show, export) transparently see staged relationships.
      if (change.type === "relationship-add" && change.after) {
        const rel = change.after as {
          source: string;
          target: string;
          predicate: string;
          layer: string;
          targetLayer?: string;
          category?: "structural" | "behavioral";
          properties?: Record<string, unknown>;
        };
        // Only inject if not already in relationships.yaml (prevents duplicates
        // if the marker is stale after a partial commit or manual edit).
        const alreadyPresent = this.relationships.find(
          rel.source,
          rel.target,
          rel.predicate
        );
        if (alreadyPresent.length === 0) {
          this.relationships.add({
            source: rel.source,
            target: rel.target,
            predicate: rel.predicate,
            layer: rel.layer,
            ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
            category: rel.category ?? "structural",
            ...(rel.properties ? { properties: rel.properties } : {}),
          });
        }
      }

      // Remove staged relationship-deletes from this.relationships so that
      // read commands see the relationship as already deleted.
      if (change.type === "relationship-delete" && change.before) {
        const rel = change.before as {
          source: string;
          target: string;
          predicate?: string;
        };
        this.relationships.delete(rel.source, rel.target, rel.predicate);
      }
    }
  }

  /** A shallow copy of this model with no changeset projected. It keeps the prototype, and its data fields are its own. */
  private committedView(): Model {
    const view = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as Model;
    view._activeChangesetId = null;
    view._namedChangeset = null;
    view._stagedLayerNames = new Set();
    view.relationships = new Relationships(this.getBaseRelationships());
    view._baseRelationships = null;
    return view;
  }

  /**
   * The model as `changeset` leaves it, whatever changeset is active (#2249): a write that names its
   * changeset reads and validates against this, and StagingAreaManager.getWriteTarget sends what is
   * written through it to that changeset. A view for one call: its projection is its own, so it is
   * read from what is on disk now and two calls naming different changesets share nothing.
   */
  async asChangeset(changeset: Changeset): Promise<Model> {
    const view = this.committedView();
    view.layers = new Map(this.layers);
    view.virtualProjectionEngine = undefined;
    view._namedChangeset = { id: changeset.id, name: changeset.name };
    await view.projectChangeset(changeset, new StagedChangesetStorage(this.rootPath));
    return view;
  }

  /** The changeset a write through this model names (see {@link asChangeset}); null when writes go to the active one. */
  getNamedChangeset(): { id: string; name: string } | null {
    return this._namedChangeset;
  }

  /**
   * Get an element by ID across all layers
   * Supports both UUID and semantic ID (layer.type.kebab-name) lookup
   */
  getElementById(id: string): Element | undefined {
    for (const layer of this.layers.values()) {
      const element = layer.getElement(id);
      if (element) {
        return element;
      }
    }
    return undefined;
  }

  /**
   * Get virtual projection engine (lazily initialized)
   */
  getVirtualProjectionEngine(): VirtualProjectionEngine {
    if (!this.virtualProjectionEngine) {
      this.virtualProjectionEngine = new VirtualProjectionEngine(this.rootPath);
    }
    return this.virtualProjectionEngine;
  }

  /**
   * Returns the active changeset ID, or null if no changeset is active.
   * Used by commands that need to project the full model (e.g. validate).
   */
  getActiveChangesetId(): string | null {
    return this._activeChangesetId;
  }

  /**
   * The committed relationships, without the active changeset's staged additions and removals
   * that load() merges into `relationships` for read commands. Equal to `relationships.getAll()`
   * when no changeset was active at load time.
   */
  getBaseRelationships(): Relationship[] {
    return this._baseRelationships ? [...this._baseRelationships] : this.relationships.getAll();
  }

  /**
   * Load a layer from disk (model/XX_layername/*.yaml files)
   */
  async loadLayer(name: string): Promise<void> {
    await startActiveSpan("layer.load", async (layerSpan) => {
      const fs = await import("fs/promises");
      const yaml = await import("yaml");

      let layerPath: string | null = null;

      // Auto-discover by scanning directory with naming convention
      // Support both standard structure (rootPath/documentation-robotics/model) and non-standard (rootPath directly)
      let modelDir = `${this.rootPath}/documentation-robotics/model`;

      try {
        const entries = await fs.readdir(modelDir, { withFileTypes: true });
        const layerDir = entries.find(
          (e) =>
            e.isDirectory() && e.name.match(/^\d{2}_/) && e.name.replace(/^\d{2}_/, "") === name
        );

        if (layerDir) {
          layerPath = `${modelDir}/${layerDir.name}`;
        }
      } catch (err) {
        // Only ignore ENOENT (directory not found) — re-throw permission/I/O errors
        const isNotFoundError = (err as any)?.code === "ENOENT";
        if (!isNotFoundError) {
          throw err;
        }
        // Standard structure doesn't exist, try non-standard structure (rootPath directly)
        try {
          const entries = await fs.readdir(this.rootPath, { withFileTypes: true });
          const layerDir = entries.find(
            (e) =>
              e.isDirectory() && e.name.match(/^\d{2}_/) && e.name.replace(/^\d{2}_/, "") === name
          );

          if (layerDir) {
            layerPath = `${this.rootPath}/${layerDir.name}`;
          }
        } catch (err) {
          // Only ignore ENOENT (directory not found) — re-throw permission/I/O errors
          const isNotFoundError = (err as any)?.code === "ENOENT";
          if (!isNotFoundError) {
            throw err;
          }
          // Neither structure found
        }
      }

      if (!layerPath) {
        return; // Layer directory not found
      }

      const layer = new Layer(name, this.graph);
      let parseErrorCount = 0;
      const fileRecords = new Map<string, LayerFileRecord>();

      // Load all YAML files in the layer directory (any letter case of the extension), in name order:
      // readdir's order depends on the filesystem, and a layer's elements are listed in load order.
      const files = (await fs.readdir(layerPath)).sort();
      for (const file of files) {
        if (YAML_FILE.test(file)) {
          const filePath = `${layerPath}/${file}`;
          this.unparsed.delete(path.resolve(filePath));
          let yamlContent = "";
          try {
            yamlContent = await fs.readFile(filePath, "utf-8");
            const elements = yaml.parse(yamlContent);
            // Anything in the file that does not become an element makes it partial
            // No document at all (empty, whitespace, comments): nothing to lose but comments
            const noDocument = elements === null || elements === undefined;
            let complete = noDocument || (typeof elements === "object" && !Array.isArray(elements));

            // Add each element from the YAML file
            if (elements && typeof elements === "object") {
              for (const [key, element] of Object.entries(elements)) {
                if (!element || typeof element !== "object" || Array.isArray(element)) {
                  complete = false;
                }
                if (element && typeof element === "object") {
                  const el: any = element;

                  // Derive id, path, and type using the 3-case migration logic:
                  // Case 1: element already has both id (UUID) and path → use as-is
                  // Case 2: element.id looks like a slug (layer.type.name) → move to path, generate UUID
                  // Case 3: element has UUID id but no path → derive path from layer_id.type.kebab(name)
                  const isSlugPattern = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/.test(el.id || "");
                  const isUUIDPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(el.id || "");

                  let elementId: string;
                  let elementPath: string;
                  let extractedType: string | undefined = undefined;

                  if (el.path && isUUIDPattern) {
                    // Case 1: already has both path and UUID id
                    elementId = el.id;
                    elementPath = el.path;
                    const pathParts = el.path.split(".");
                    if (pathParts.length >= 3) extractedType = pathParts[1];
                  } else if (el.path && !isUUIDPattern) {
                    // Has a path but id is not a UUID — migrate id to deterministic UUID
                    elementPath = el.path;
                    elementId = deterministicUUID(el.path);
                    const pathParts = el.path.split(".");
                    if (pathParts.length >= 3) extractedType = pathParts[1];
                  } else if (isSlugPattern) {
                    // Case 2: slug-looking id → move to path, generate deterministic UUID
                    elementPath = el.id;
                    elementId = deterministicUUID(el.id);
                    const parts = el.id.split(".");
                    if (parts.length >= 3) extractedType = parts[1];
                  } else if (isUUIDPattern) {
                    // Case 3: UUID id, no path → derive path
                    elementId = el.id;
                    const layerId = el.layer_id || name;
                    const rawType = el.type || "";
                    const rawName = el.name || key;
                    const kebabName = rawName.toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
                    elementPath = `${layerId}.${rawType}.${kebabName}`;
                    extractedType = rawType || undefined;
                  } else {
                    // Fallback: derive a path from available data, generate deterministic UUID
                    const layerId = el.layer_id || name;
                    const rawType = el.type || (typeof el.id === "string" && el.id.includes(".") ? el.id.split(".")[1] : "") || "";
                    const rawName = el.name || key;
                    const kebabName = rawName.toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
                    elementPath = `${layerId}.${rawType || "element"}.${kebabName}`;
                    elementId = deterministicUUID(elementPath);
                    if (rawType) extractedType = rawType;
                    else if (typeof el.id === "string" && el.id.includes(".")) {
                      const parts = el.id.split(".");
                      if (parts.length >= 3) extractedType = parts[1];
                    }
                  }

                  const elementName = el.name || key;
                  const elementType = el.type || extractedType;
                  const layerId = el.layer_id || name;

                  const newElement = new Element({
                    id: elementId,
                    path: elementPath,
                    spec_node_id: el.spec_node_id,
                    layer_id: layerId,
                    attributes: el.attributes,
                    source_reference: el.source_reference,
                    accepted_gaps: el.accepted_gaps,
                    metadata: el.metadata,
                    name: elementName,
                    type: elementType,
                    description: el.description || "",
                    relationships: el.relationships || [],
                    references: el.references || [],
                    layer: layerId,
                  } as any);
                  layer.addElement(newElement);
                }
              }
            }
            fileRecords.set(file, {
              state: complete ? "loaded" : "partial",
              text: yamlContent,
              ...(noDocument && /^\s*#/m.test(yamlContent) ? { commentsOnly: true } : {}),
            });
          } catch (fileError) {
            // Log YAML parsing errors but continue loading other files
            const errorMsg = fileError instanceof Error ? fileError.message : String(fileError);
            console.error(`Warning: Failed to parse ${filePath}: ${errorMsg}`);
            this.unparsed.set(path.resolve(filePath), errorMsg);
            parseErrorCount++;
            fileRecords.set(file, { state: "failed", text: yamlContent });
            // Continue with next file
          }
        }
      }
      this.layerFiles.set(name, fileRecords);

      // If we had parse errors, add a note to the layer
      if (parseErrorCount > 0) {
        console.error(
          `Warning: Layer '${name}' loaded with ${parseErrorCount} YAML parse error(s)`
        );
      }

      this.layers.set(name, layer);
      this.loadedLayers.add(name);

      layerSpan.setAttribute("layer.element_count", layer.elements.size);
    }, { "layer.name": name });
  }

  /**
   * Add a layer to the model
   */
  addLayer(layer: Layer): void {
    // If the layer has elements in its isolated graph, migrate them to the model's graph
    if (layer.graph.getNodeCount() > 0) {
      for (const node of layer.graph.nodes.values()) {
        this.graph.addNode(node);
      }
      for (const edge of layer.graph.edges.values()) {
        this.graph.addEdge(edge);
      }
    }
    // Ensure layer uses the model's graph for future operations
    layer.graph = this.graph;
    this.layers.set(layer.name, layer);
    this.loadedLayers.add(layer.name);
  }

  /**
   * Get all layer names, including layers that exist only in staged changes.
   * When an active changeset introduces elements for a layer with no committed data,
   * that layer name is included so findElementLayer() and other callers can discover it.
   */
  getLayerNames(): string[] {
    const base = Array.from(this.layers.keys());
    if (this._stagedLayerNames.size === 0) {
      return base;
    }
    // Include staged-only layers (layers that have staged elements but no committed elements)
    const staged = Array.from(this._stagedLayerNames).filter((l) => !this.layers.has(l));
    return [...base, ...staged];
  }

  /**
   * Stops projecting `changesetId` once it is no longer active (StagingAreaManager.commit calls
   * this after landing it). The base layers and relationships already hold what it staged.
   */
  noteChangesetDeactivated(changesetId: string): void {
    if (this._activeChangesetId !== changesetId) return;
    this._activeChangesetId = null;
    this._baseRelationships = null;
    this._stagedLayerNames.clear();
  }

  /**
   * Records that the active changeset now stages an element change in `layerName`, so
   * getLayerNames() (and findElementLayer()) discover a layer the base model does not have without
   * a reload. StagingAreaManager calls this when it stages into this model's active changeset.
   */
  noteStagedLayer(changesetId: string, layerName: string): void {
    if (this._activeChangesetId && this._activeChangesetId === changesetId && layerName) {
      this._stagedLayerNames.add(layerName);
    }
  }

  /**
   * Save a layer to disk (model/XX_layername/*.yaml)
   */
  /**
   * Notes, for a landing that records them (`createdPaths`), that the write about to happen
   * creates `target`: nothing is there yet, asked of the filesystem, so on a filesystem that
   * ignores letter case `goal.yaml` exists when `Goal.yaml` does.
   */
  private async noteCreation(target: string): Promise<void> {
    if (this.createdPaths && !(await fileExists(target))) this.createdPaths.add(path.resolve(target));
  }

  async saveLayer(name: string): Promise<void> {
    return trackModelWrite(this.rootPath, this, () => this.writeLayer(name));
  }

  private async writeLayer(name: string): Promise<void> {
    assertBaseModelWritable();
    await assertRunningCodeInstalled();
    const layer = this.layers.get(name);
    if (!layer) {
      throw new Error(`Layer ${name} not found`);
    }

    const fs = await import("fs/promises");
    const yaml = await import("yaml");

    let layerPath: string | null = null;

    // Discover by scanning directory (support both standard and non-standard structures)
    const modelDir = `${this.rootPath}/documentation-robotics/model`;

    try {
      const entries = await fs.readdir(modelDir, { withFileTypes: true });
      const layerDir = entries.find(
        (e) =>
          e.isDirectory() && e.name.match(/^\d{2}_/) && e.name.replace(/^\d{2}_/, "") === name
      );

      if (layerDir) {
        layerPath = `${modelDir}/${layerDir.name}`;
      }
    } catch (err) {
      // Only ignore ENOENT (directory not found) — re-throw permission/I/O errors
      const isNotFoundError = (err as any)?.code === "ENOENT";
      if (!isNotFoundError) {
        throw err;
      }
      // Standard structure doesn't exist, try non-standard structure (rootPath directly)
      try {
        const entries = await fs.readdir(this.rootPath, { withFileTypes: true });
        const layerDir = entries.find(
          (e) =>
            e.isDirectory() && e.name.match(/^\d{2}_/) && e.name.replace(/^\d{2}_/, "") === name
        );

        if (layerDir) {
          layerPath = `${this.rootPath}/${layerDir.name}`;
        }
      } catch (err) {
        // Only ignore ENOENT (directory not found) — re-throw permission/I/O errors
        const isNotFoundError = (err as any)?.code === "ENOENT";
        if (!isNotFoundError) {
          throw err;
        }
        // Neither structure found
      }
    }

    // If still not found, create using default format
    if (!layerPath) {
      // Find the order number for this layer
      // Handle layer names with or without numeric prefix (e.g., "motivation" or "01-motivation")
      const layerNameWithoutPrefix = name.replace(/^\d{2}-/, "");
      const index = CANONICAL_LAYER_NAMES.indexOf(layerNameWithoutPrefix as typeof CANONICAL_LAYER_NAMES[number]);
      if (index >= 0) {
        const orderNum = String(index + 1).padStart(2, "0");
        layerPath = `${this.rootPath}/documentation-robotics/model/${orderNum}_${layerNameWithoutPrefix}`;
        await this.noteCreation(layerPath);
        await ensureDir(layerPath);
      } else {
        throw new Error(`Unknown layer ${name} and no path configured in manifest`);
      }
    }

    // What is on disk now. A file whose data would not change keeps its bytes (#1246): loading
    // leaves every layer dirty, and a rewrite in dr's layout of a file prettier or a person laid
    // out differently shows up as a diff with no data change.
    const existingFiles = new Map<string, string>();
    try {
      for (const file of await fs.readdir(layerPath)) {
        if (YAML_FILE.test(file)) {
          existingFiles.set(file, await fs.readFile(`${layerPath}/${file}`, "utf-8"));
        }
      }
    } catch (err) {
      // Only ignore "directory not found" errors — re-throw permission/I/O errors
      const isNotFoundError = (err as any)?.code === "ENOENT";
      if (!isNotFoundError) {
        throw new Error(
          `Failed to read existing YAML files: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // Group elements by type, computing the snake_case file stem from the spec node title
    const elementsByType = new Map<string, { stem: string; elements: Element[] }>();
    for (const element of layer.elements.values()) {
      const typeKey = element.type;
      if (!elementsByType.has(typeKey)) {
        const stem = typeToSnakeStem(element.spec_node_id, element.type);
        elementsByType.set(typeKey, { stem, elements: [] });
      }
      elementsByType.get(typeKey)!.elements.push(element);
    }

    // Each type's elements as the text of its own YAML file. Nothing on disk changes until every
    // file's text exists.
    const outputs = new Map<string, string>();
    for (const [, { stem, elements }] of elementsByType) {
      const filename = `${stem}.yaml`;

      // Convert elements to spec-node format YAML
      const yamlData: any = {};
      for (const element of elements) {
        const json = element.toJSON();

        // Clean attributes: remove graph-internal keys that should not be persisted — see
        // isPersistableAttribute's own doc for why this checks the schema rather than a
        // hardcoded name list.
        const cleanAttrs = json.attributes
          ? Object.fromEntries(
              Object.entries(json.attributes).filter(([k]) =>
                isPersistableAttribute(json.spec_node_id, k)
              )
            )
          : undefined;

        // Use path as YAML key (human-readable); fall back to id for elements without path
        const key = element.path || element.id;
        yamlData[key] = {
          id: json.id,
          path: json.path,
          spec_node_id: json.spec_node_id,
          type: json.type,
          layer_id: json.layer_id,
          name: json.name,
          ...(json.description && { description: json.description }),
          ...(cleanAttrs && Object.keys(cleanAttrs).length > 0 && { attributes: cleanAttrs }),
          ...(json.source_reference && { source_reference: json.source_reference }),
          ...(json.accepted_gaps && json.accepted_gaps.length > 0 && { accepted_gaps: json.accepted_gaps }),
          ...(json.metadata && { metadata: json.metadata }),
          ...(json.references && json.references.length > 0 && { references: json.references }),
          // Relationships are now stored in centralized relationships.yaml, not inline
        };
      }

      // Per entry over what is on disk (a case variant of the name is the same file where letter
      // case doesn't matter): in id order, changing only the entries that changed (#2286, #2118)
      const onDisk =
        existingFiles.get(filename) ??
        [...existingFiles].find(([file]) => file.toLowerCase() === filename.toLowerCase())?.[1];
      outputs.set(filename, layerFileText(onDisk, yamlData, filename));
    }

    // A file named like a wanted one but for letter case is renamed to it first: on a
    // case-insensitive filesystem it is the same file, and removing it as stale after the write
    // would delete what was just written (planLayerFiles).
    const { renames, stale } = planLayerFiles([...existingFiles.keys()], [...outputs.keys()]);

    // Which files this save may replace or remove: only one whose every entry loading made an
    // element of, still as it was loaded. Anything else holds data the model doesn't have (a file
    // that didn't parse, a plain value or comment-only file, a file added or edited since the
    // load), and replacing or removing it would lose that data. A layer not loaded from disk (a new
    // model's, an imported one) has no records and keeps the earlier behaviour: its files are
    // written over, and none is removed.
    const records = this.layerFiles.get(name);
    const why = (file: string): string | null => {
      const record = records?.get(file);
      if (!record) return "dr did not read it when it loaded the model (added since?)";
      if (record.state === "failed") return "it did not parse when the model was loaded, so its elements were never read";
      if (record.state === "partial") return "it holds content that is not a model element, which the model never loaded";
      const now = existingFiles.get(file);
      // Changed since the load (a migration may rewrite a file itself): still safe when every
      // entry it holds now is an element this model holds
      if (record.text !== now && !holdsOnlyLayerElements(now)) return "it changed on disk since the model was loaded";
      return null;
    };
    function holdsOnlyLayerElements(text: string | undefined): boolean {
      if (text === undefined) return false;
      let doc: unknown;
      try {
        doc = yaml.parse(text);
      } catch {
        return false;
      }
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
      const held = new Set<string>();
      for (const element of layer!.elements.values()) {
        held.add(element.id);
        if (element.path) held.add(element.path);
      }
      return Object.entries(doc as Record<string, unknown>).every(([key, value]) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return false;
        const { id, path: elementPath } = value as { id?: unknown; path?: unknown };
        return [elementPath, id, key].some((candidate) => typeof candidate === "string" && held.has(candidate));
      });
    }
    if (records) {
      // A file the save would overwrite (by its exact name, or by letter case on macOS and Windows)
      const overwritten = [
        ...[...outputs.keys()].filter((file) => existingFiles.has(file)),
        ...renames.map(([from]) => from),
      ];
      for (const file of overwritten) {
        const reason = why(file);
        // An exact-name file that changed since the load is written over, as dr always has; one
        // that holds what the model never loaded is not
        if (reason && !(reason.startsWith("it changed") && outputs.has(file))) {
          throw new LayerFileConflictError(
            `Not saving layer '${name}': writing ${filePath(layerPath, file)} would lose data, because ${reason}.`,
            filePath(layerPath, file)
          );
        }
      }
    }

    for (const [from, to] of renames) {
      // Where letter case matters, the new name is a new file
      await this.noteCreation(`${layerPath}/${to}`);
      await fs.rename(`${layerPath}/${from}`, `${layerPath}/${to}`);
      existingFiles.set(to, existingFiles.get(from)!);
      existingFiles.delete(from);
    }

    for (const [filename, text] of outputs) {
      const onDisk = existingFiles.get(filename);
      if (onDisk !== undefined && sameYamlData(onDisk, text, yaml.parse)) {
        continue;
      }
      if (onDisk === undefined) await this.noteCreation(`${layerPath}/${filename}`);
      await writeFile(`${layerPath}/${filename}`, text);
    }

    // Remove the files of types the layer no longer has, so no stale file outlives a deletion,
    // but only files whose every element the model loaded (and now writes elsewhere or deleted).
    // None of them is a file just written: a case variant of a written name was renamed above,
    // unless the folder also listed the exact name, which only a case-sensitive filesystem allows.
    for (const file of stale) {
      const reason = records
        ? why(file) ?? (records.get(file)?.commentsOnly ? "it holds only comments, which the model does not keep" : null)
        : "the layer was not loaded from disk";
      if (reason) {
        console.warn(`Warning: kept ${filePath(layerPath, file)}: ${reason}.`);
        continue;
      }
      await fs.unlink(`${layerPath}/${file}`);
    }

    // What is on disk now is what this model holds
    const after = new Map<string, LayerFileRecord>();
    for (const [file, record] of records ?? []) {
      if (!stale.includes(file) || why(file) !== null) after.set(file, record);
    }
    for (const [from] of renames) after.delete(from);
    for (const [filename, text] of outputs) {
      const onDisk = existingFiles.get(filename);
      after.set(filename, {
        state: "loaded",
        text: onDisk !== undefined && sameYamlData(onDisk, text, yaml.parse) ? onDisk : text,
      });
    }
    this.layerFiles.set(name, after);

    layer.markClean();
  }

  /**
   * Save model (saves all dirty layers and manifest)
   */
  async save(): Promise<void> {
    await this.saveDirtyLayers();
    await this.saveManifest();
  }

  /**
   * Save all dirty layers to disk
   */
  async saveDirtyLayers(): Promise<void> {
    // Count dirty layers before operation
    let dirtyLayerCount = 0;
    for (const layer of this.layers.values()) {
      if (layer.isDirty()) {
        dirtyLayerCount++;
      }
    }

    const span = isTelemetryEnabled
      ? startSpan("model.save", {
          "model.path": this.rootPath,
          "model.dirty_layer_count": dirtyLayerCount,
        })
      : null;

    try {
      for (const layer of this.layers.values()) {
        if (layer.isDirty()) {
          await this.saveLayer(layer.name);
        }
      }
    } finally {
      if (isTelemetryEnabled) {
        endSpan(span);
      }
    }
  }

  /**
   * Save the manifest to disk (documentation-robotics/model/manifest.yaml). `moveHistory` is the
   * manifest upgrade's: it moves the history an older dr wrote there into landing files.
   */
  async saveManifest(options: { moveHistory?: boolean } = {}): Promise<void> {
    return trackModelWrite(this.rootPath, this, () => this.writeManifest(options.moveHistory === true));
  }

  private async writeManifest(moveHistory: boolean): Promise<void> {
    assertBaseModelWritable();
    await assertRunningCodeInstalled();
    this.manifest.updateModified();
    const yaml = await import("yaml");
    const manifestPath = `${this.rootPath}/documentation-robotics/model/manifest.yaml`;

    // Convert to YAML format
    const yamlData: any = {
      version: this.manifest.version,
      schema: "documentation-robotics-v1",
      cli_version: getCliVersion(),
      // A version Model.load assumed for a manifest without one is not stamped by a save
      spec_version: this.manifest.specVersionAssumed ? undefined : this.manifest.specVersion,
      created: this.manifest.created,
      project: {
        name: this.manifest.name,
        description: this.manifest.description,
        version: this.manifest.version,
      },
      documentation: ".dr/README.md",
      layers: {},
    };

    // Generate layer structure from current model state
    for (let i = 0; i < CANONICAL_LAYER_NAMES.length; i++) {
      const layerName = CANONICAL_LAYER_NAMES[i];
      const orderNum = String(i + 1).padStart(2, "0");

      yamlData.layers[layerName] = {
        order: i + 1,
        name: layerName.charAt(0).toUpperCase() + layerName.slice(1).replace("-", " "),
        path: `documentation-robotics/model/${orderNum}_${layerName}/`,
        enabled: true,
      };
    }

    if (this.manifest.codebase_path) {
      yamlData.codebase_path = this.manifest.codebase_path;
    }

    // The history is one file per landing (core/landings.ts), not a list in this shared file:
    // two branches that each land a changeset then merge without a conflict here (#1619). History an
    // older dr left in the manifest stays there until the upgrade moves it: moving it on any save
    // wrote a landing file for every old landing, which no commit of the save's own files held
    // (#2324). So a save writes a file only for an entry the manifest doesn't list.
    const listed = await readChangesetHistoryOnDisk(manifestPath, yaml.parse);
    const onDisk = mergeChangesetHistory(listed, this.manifest.changeset_history ?? []);
    this.manifest.changeset_history = onDisk.readable;
    // readable is what the manifest lists, then what it doesn't
    const unlisted = onDisk.readable.slice(mergeChangesetHistory(listed, []).readable.length);
    const reconciled = this.manifest.reconciled;
    await ensureDir(`${this.rootPath}/documentation-robotics/model`);
    const existingLandings = await landingFileNames(this.rootPath);
    for (const entry of moveHistory ? onDisk.readable : unlisted) {
      const carries =
        reconciled !== undefined && entry.action === "committed" && entry.name === reconciled.changeset && entry.committed_at === reconciled.landed_at;
      await writeLanding(this.rootPath, entry, carries ? reconciled : undefined, this.createdPaths, existingLandings);
    }
    // Moved, only the entries this CLI cannot read stay, as written
    const stays: unknown[] = moveHistory
      ? onDisk.entries.filter((raw) => readChangesetHistoryEntry(raw) === null)
      : Array.isArray(listed) ? listed : [];
    if (stays.length > 0) {
      yamlData.changeset_history = stays;
    }

    if (this.manifest.models && Object.keys(this.manifest.models).length > 0) {
      yamlData.models = this.manifest.models;
    }

    // A stamp no landing file carries stays in the manifest, as it always was
    if (reconciled && !(await this.reconciledOnDisk(reconciled))) {
      yamlData.reconciled = reconciled;
    }

    await ensureDir(`${this.rootPath}/documentation-robotics/model`);
    await writeFile(manifestPath, stringifyDrYaml(yamlData));
  }

  /**
   * The layer files that did not parse when they were loaded (#2240), relative to the project root,
   * with the parser's message: their elements are not in the model. Empty when every file parsed.
   */
  unparsedLayerFiles(): Array<{ file: string; error: string }> {
    return [...this.unparsed]
      .map(([file, error]) => ({ file: path.relative(this.rootPath, file), error }))
      .sort((a, b) => a.file.localeCompare(b.file));
  }

  /** Whether a landing file already carries this stamp (the stamp then needs no place in the manifest). */
  private async reconciledOnDisk(stamp: ReconciledStamp): Promise<boolean> {
    const landings = await readLandings(this.rootPath);
    return landings.some((l) => l.reconciled?.changeset_id === stamp.changeset_id);
  }

  /**
   * Load relationships from relationships.yaml
   */
  async loadRelationships(): Promise<void> {
    const fs = await import("fs/promises");
    const yaml = await import("yaml");
    const relationshipsPath = `${this.rootPath}/documentation-robotics/model/relationships.yaml`;

    let data: any;
    try {
      const yamlContent = await fs.readFile(relationshipsPath, "utf-8");
      data = yaml.parse(yamlContent);
    } catch (err) {
      // If file doesn't exist, that's okay - start with empty relationships
      if ((err as any).code !== "ENOENT") {
        // But if it's a different error (YAML parse, permission denied, etc), throw it
        // so the caller knows about the issue
        throw new Error(
          `Failed to load relationships.yaml: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      // ENOENT: file doesn't exist, return with empty relationships
      return;
    }

    // Validate that parsed content is an array
    // Treat null (from comment-only files) as an empty array
    if (data === null) {
      data = [];
    }

    if (!Array.isArray(data)) {
      const typeLabel = typeof data;
      console.warn(
        `Warning: relationships.yaml contains non-array content (received ${typeLabel}). Expected an array of relationships. Skipping relationship loading.`
      );
      return;
    }

    this.relationships = Relationships.fromArray(data);
    // Sync relationships to graph as a secondary in-memory index.
    // addEdge() may throw if nodes from other layers haven't been loaded yet;
    // failures are silently skipped — this.relationships holds the primary data.
    for (let i = 0; i < data.length; i++) {
      const rel = data[i];
      const edge: GraphEdge = {
        id: `rel-${i}-${crypto.randomBytes(4).toString("hex")}`,
        source: rel.source,
        destination: rel.target,
        predicate: rel.predicate,
        properties: rel.properties,
        category: rel.category,
      };
      try {
        this.graph.addEdge(edge);
      } catch {
        // Silently skip edges whose nodes haven't been loaded yet.
        // The primary relationship data lives in this.relationships; the graph
        // is a secondary index. Cross-layer relationships referencing nodes from
        // unloaded layers are expected during partial model construction.
      }
    }
  }

  /**
   * Save relationships to relationships.yaml
   *
   * @param options.preserveHeader - Keep the file's existing leading comment block
   *   (minus any `# Last updated:` line, which is no longer written) instead of writing the standard header.
   */
  async saveRelationships(options: { preserveHeader?: boolean } = {}): Promise<void> {
    return trackModelWrite(this.rootPath, this, () => this.writeRelationships(options));
  }

  private async writeRelationships(options: { preserveHeader?: boolean }): Promise<void> {
    assertBaseModelWritable();
    await assertRunningCodeInstalled();
    const fs = await import("fs/promises");
    const relationshipsPath = `${this.rootPath}/documentation-robotics/model/relationships.yaml`;

    await ensureDir(`${this.rootPath}/documentation-robotics/model`);

    const data = this.relationships.toArray();

    let existingHeader: string | undefined;
    if (options.preserveHeader) {
      try {
        const { extractRelationshipsHeader } = await import("./relationship-prune.js");
        existingHeader = extractRelationshipsHeader(await fs.readFile(relationshipsPath, "utf-8"));
      } catch {
        // Missing or unreadable file: fall back to the standard header
      }
    }
    const yamlContent = relationshipsFileText(data, existingHeader);

    await this.noteCreation(relationshipsPath);
    await fs.writeFile(relationshipsPath, yamlContent, "utf-8");
    this.relationships.markClean();
  }

  /**
   * Auto-resolve codebaseRoot from farm manifest if inside a farm
   *
   * @param modelRoot - The model's project root (documentation_robotics parent)
   * @returns Resolved codebase root path, or null if not in farm or resolution fails
   */
  private static async resolveFarmCodebaseRoot(modelRoot: string): Promise<string | null> {
    const { findFarmRoot } = await import("../utils/project-paths.js");
    const { FarmManifest } = await import("./farm-manifest.js");

    // Find farm root (may return null if not in a farm)
    const farmRoot = await findFarmRoot(modelRoot);
    if (!farmRoot) {
      return null;
    }

    // Load farm manifest
    const farmYamlPath = path.join(farmRoot, "farm.yaml");
    let manifest: any;
    try {
      manifest = await FarmManifest.load(farmYamlPath);
    } catch (error) {
      // Re-throw meaningful errors (YAML parse, permission errors, etc.)
      // Only return null if the farm setup is genuinely not present
      const errorMsg = getErrorMessage(error);
      if (errorMsg.includes("ENOENT") || errorMsg.includes("not found")) {
        return null; // Farm not found - expected case, not an error
      }
      throw new Error(`Failed to load farm manifest at ${farmYamlPath}: ${errorMsg}`);
    }

    // Find the model folder name relative to farm root
    const modelName = path.basename(modelRoot);

    // Look for a project where model matches our model's basename
    for (const project of manifest.getAllProjects()) {
      if (path.basename(project.model) === modelName) {
        // Found matching project, resolve codebase path
        const codebaseFullPath = path.resolve(farmRoot, project.repository);
        return codebaseFullPath;
      }
    }

    return null; // No matching project found in farm - not an error
  }

  /**
   * Walk upward from startPath looking for documentation-robotics/model/manifest.yaml,
   * stopping at the nearest .git directory (repo boundary) so this can never cross into
   * an unrelated parent project or a sibling farm/detached model directory.
   *
   * @param startPath - Directory to start the walk from
   * @returns Manifest path if found within the repo boundary, or null
   */
  private static async findManifestUpwardBounded(startPath: string): Promise<string | null> {
    let currentPath = startPath;

    while (true) {
      const candidateManifestPath = path.join(currentPath, "documentation-robotics", "model", "manifest.yaml");
      try {
        await fs.access(candidateManifestPath);
        return candidateManifestPath;
      } catch (err) {
        // Only ignore ENOENT (file not found) — re-throw permission/I/O errors
        const isNotFoundError = (err as any)?.code === "ENOENT";
        if (!isNotFoundError) {
          throw err;
        }
        // Not found at this level, keep looking
      }

      // Stop once we've checked the repo root (marked by .git) - never walk past it
      try {
        await fs.access(path.join(currentPath, ".git"));
        return null;
      } catch (err) {
        // Only ignore ENOENT (directory not found) — re-throw permission/I/O errors
        const isNotFoundError = (err as any)?.code === "ENOENT";
        if (!isNotFoundError) {
          throw err;
        }
        // Not a repo boundary, continue upward
      }

      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) {
        return null; // Reached filesystem root
      }
      currentPath = parentPath;
    }
  }

  /**
   * Resolve model paths (private helper)
   *
   * @param startPath - Starting path for search
   * @returns Project root and manifest path
   */
  private static async resolveModelPaths(startPath?: string): Promise<{
    projectRoot: string;
    manifestPath: string;
  }> {
    // Highest priority: explicit startPath parameter (used in concurrent contexts to avoid env var mutations)
    if (startPath) {
      const resolvedPath = path.resolve(startPath);
      let manifestPath: string;

      if (resolvedPath.endsWith("manifest.yaml")) {
        manifestPath = resolvedPath;
      } else if (resolvedPath.endsWith("model")) {
        manifestPath = path.join(resolvedPath, "manifest.yaml");
      } else {
        manifestPath = path.join(resolvedPath, "documentation-robotics", "model", "manifest.yaml");
      }

      try {
        await fs.access(manifestPath);

        // Determine projectRoot: flexible approach for both standard and non-standard structures
        let projectRoot: string;
        const manifestParentDir = path.dirname(manifestPath);

        // First, try assuming the standard structure (manifest 3 levels deep)
        const standardProjectRoot = path.dirname(path.dirname(path.dirname(manifestPath)));
        const standardDocRobotsPath = path.join(standardProjectRoot, "documentation-robotics", "model");

        try {
          await fs.access(standardDocRobotsPath);
          projectRoot = standardProjectRoot;
        } catch (err) {
          // Only ignore ENOENT (path not found) — re-throw permission/I/O errors
          const isNotFoundError = (err as any)?.code === "ENOENT";
          if (!isNotFoundError) {
            throw err;
          }
          // Not in standard structure, use manifest's parent directory as project root
          projectRoot = manifestParentDir;
        }

        return { projectRoot, manifestPath: path.normalize(manifestPath) };
      } catch (err) {
        // Only wrap ENOENT errors as "not found" — re-throw permission/I/O errors
        const isNotFoundError = (err as any)?.code === "ENOENT";
        if (!isNotFoundError) {
          throw err;
        }

        // A folder that is not there holds nothing: walking up from it would load the parent
        // project's model for a removed worktree or a mistyped path (#2312).
        try {
          await fs.access(resolvedPath);
        } catch (accessError) {
          if ((accessError as NodeJS.ErrnoException).code !== "ENOENT") throw accessError;
          throw new Error(`Model not found: ${startPath} does not exist`);
        }

        // startPath itself doesn't directly contain the manifest (e.g. it's a
        // subdirectory of the repo, like cli/ within the repo root). Fall back to a
        // bounded upward walk stopping at the nearest .git boundary. This never crosses
        // into a sibling farm/detached model directory since those are siblings of the
        // codebase, not ancestors, so they can't be reached by walking upward.
        const fallbackManifestPath = await Model.findManifestUpwardBounded(resolvedPath);
        if (fallbackManifestPath) {
          const fallbackProjectRoot = path.dirname(path.dirname(path.dirname(fallbackManifestPath)));
          return { projectRoot: fallbackProjectRoot, manifestPath: path.normalize(fallbackManifestPath) };
        }

        throw new Error(`Model not found at ${startPath}`);
      }
    }

    // Secondary priority: optional override via env var
    if (process.env.DR_MODEL_PATH) {
      const envPath = path.resolve(process.env.DR_MODEL_PATH);
      let manifestPath: string;

      if (envPath.endsWith("manifest.yaml")) {
        manifestPath = envPath;
      } else if (envPath.endsWith("model")) {
        manifestPath = path.join(envPath, "manifest.yaml");
      } else {
        manifestPath = path.join(envPath, "documentation-robotics", "model", "manifest.yaml");
      }

      try {
        await fs.access(manifestPath);

        // Determine projectRoot: flexible approach for both standard and non-standard structures
        let projectRoot: string;
        const manifestParentDir = path.dirname(manifestPath);

        // First, try assuming the standard structure (manifest 3 levels deep)
        const standardProjectRoot = path.dirname(path.dirname(path.dirname(manifestPath)));
        const standardDocRobotsPath = path.join(standardProjectRoot, "documentation-robotics", "model");

        try {
          await fs.access(standardDocRobotsPath);
          projectRoot = standardProjectRoot;
        } catch (err) {
          // Only ignore ENOENT (path not found) — re-throw permission/I/O errors
          const isNotFoundError = (err as any)?.code === "ENOENT";
          if (!isNotFoundError) {
            throw err;
          }
          // Not in standard structure, use manifest's parent directory as project root
          projectRoot = manifestParentDir;
        }

        return { projectRoot, manifestPath: path.normalize(manifestPath) };
      } catch (err) {
        // Only wrap ENOENT errors as "not found" — re-throw permission/I/O errors
        const isNotFoundError = (err as any)?.code === "ENOENT";
        if (!isNotFoundError) {
          throw err;
        }
        throw new Error(`Model not found at DR_MODEL_PATH: ${process.env.DR_MODEL_PATH}`);
      }
    }

    // Fallback: use findProjectRoot to locate documentation_robotics/ folder
    const searchPath = process.cwd();
    const projectRoot = await findProjectRoot(searchPath);

    if (!projectRoot) {
      throw new Error(
        "No DR project found. Could not find documentation_robotics/ folder.\n" +
          'Run "dr init" to create a new project, or navigate to a directory containing a DR project.'
      );
    }

    const manifestPath = path.join(projectRoot, "documentation-robotics", "model", "manifest.yaml");

    try {
      await fs.access(manifestPath);
      return { projectRoot, manifestPath };
    } catch {
      throw new Error(
        `Found documentation_robotics/ at ${projectRoot} but no model found. ` +
          `Expected: ${manifestPath}\n` +
          `Run "dr init" to create a model.`
      );
    }
  }

  /**
   * Validate that the manifest's models field is a plain object.
   *
   * @param models - The raw value from manifest YAML
   * @returns Validation result with valid flag and error message if invalid
   */
  static validateModelsField(models: unknown): { valid: boolean; error?: string } {
    // Check if models is null or undefined (this shouldn't happen since we check before calling)
    if (models === null || models === undefined) {
      return { valid: true };
    }

    // Check if models is a plain object (not an array, string, or other primitive)
    if (typeof models !== "object" || Array.isArray(models)) {
      return {
        valid: false,
        error:
          `Invalid manifest 'models' field: expected an object with model names as keys ` +
          `(e.g., { "auth-service": { } }), but got ${Array.isArray(models) ? "an array" : `a ${typeof models}`}. ` +
          `This often happens when YAML syntax is incorrect, like writing 'models: auth-service' ` +
          `instead of 'models: { auth-service: {} }' or 'models:\\n  auth-service: {}'.`,
      };
    }

    // Validate that it's a plain object (not a class instance)
    if (Object.getPrototypeOf(models) !== Object.prototype) {
      return {
        valid: false,
        error:
          `Invalid manifest 'models' field: expected a plain object, but got an instance of ${
            (models as any).constructor?.name || "unknown"
          }. ` +
          `Please ensure 'models' is a simple YAML object mapping model names to declarations.`,
      };
    }

    return { valid: true };
  }

  /**
   * Load a model from disk
   *
   * Expected structure:
   * <project-root>/
   * └── documentation_robotics/
   *     └── model/
   *         └── manifest.yaml
   *
   * @param startPath - Starting path for project search (defaults to process.cwd())
   * @param options - Model loading options
   * @returns Loaded Model instance
   */
  static async load(startPath?: string, options: ModelOptions = {}): Promise<Model> {
    return startActiveSpan("model.load", async (span) => {
      // Resolve project root and manifest path
      const { projectRoot, manifestPath } = await Model.resolveModelPaths(startPath);

      const yaml = await import("yaml");

      // Load manifest from resolved path
      const yamlContent = await fs.readFile(manifestPath, "utf-8");
      const manifestYaml = yaml.parse(yamlContent);

      const landings = await readLandings(projectRoot);

      // Convert manifest to internal format
      const manifestData: any = {
        name: manifestYaml.project?.name || "Unnamed Model",
        description: manifestYaml.project?.description || "",
        version: manifestYaml.project?.version || manifestYaml.version || "0.1.0",
        cliVersion: manifestYaml.cli_version,
        specVersion: manifestYaml.spec_version || "0.6.0",
        // Nothing declared: checks against it warn rather than refuse (declared-spec.ts)
        ...(manifestYaml.spec_version ? {} : { specVersionAssumed: true }),
        created: manifestYaml.created || new Date().toISOString(),
        // The manifest no longer stamps every save (#1619): a model is as modified as its latest
        // landing, or the `updated` an older manifest still holds
        modified: manifestYaml.updated || landings.at(-1)?.entry.committed_at || manifestYaml.created || new Date().toISOString(),
      };

      // Load external model declarations if present
      if (manifestYaml.models) {
        const modelsValidation = Model.validateModelsField(manifestYaml.models);
        if (!modelsValidation.valid) {
          throw new Error(modelsValidation.error);
        }
        manifestData.models = manifestYaml.models;
      }

      // Load codebase_path if present
      if (manifestYaml.codebase_path) {
        manifestData.codebase_path = manifestYaml.codebase_path;
      }

      // Changeset history: the landing files (core/landings.ts) after the entries an older
      // manifest still lists, read by this CLI (saveManifest keeps the others on disk)
      const legacyHistory: ChangesetHistoryEntry[] = Array.isArray(manifestYaml.changeset_history)
        ? manifestYaml.changeset_history
            .map(readChangesetHistoryEntry)
            .filter((entry: ChangesetHistoryEntry | null): entry is ChangesetHistoryEntry => entry !== null)
        : [];
      manifestData.changeset_history = mergeChangesetHistory(
        legacyHistory,
        landings.map((l) => l.entry)
      ).readable;

      // The last as-built landing, kept across saves (see core/reconciliation.ts): the latest
      // landing file that carries one, else the stamp an older manifest holds
      const reconciled =
        landings.map((l) => l.reconciled).filter((r): r is ReconciledStamp => r !== undefined).at(-1) ??
        readReconciledStamp(manifestYaml.reconciled);
      if (reconciled) {
        manifestData.reconciled = reconciled;
      }

      const manifest = new Manifest(manifestData);

      // Resolve codebaseRoot with priority: options > CLI flag > manifest > farm > default
      let codebaseRoot = projectRoot;
      if (options.codebaseRoot) {
        codebaseRoot = options.codebaseRoot;
      } else {
        const globalCodebasePath = getCodebasePath();
        if (globalCodebasePath) {
          codebaseRoot = path.resolve(globalCodebasePath);
        } else if (manifest.codebase_path) {
          codebaseRoot = path.resolve(projectRoot, manifest.codebase_path);
        } else {
          // Try to auto-resolve from farm manifest if inside a farm
          const farmCodebaseRoot = await Model.resolveFarmCodebaseRoot(projectRoot);
          if (farmCodebaseRoot) {
            codebaseRoot = farmCodebaseRoot;
          }
        }
      }

      const model = new Model(projectRoot, manifest, { ...options, codebaseRoot });

      // Load all available layers if lazyLoad is false
      if (!options.lazyLoad) {
        try {
          // If manifest has layer definitions, use those
          if (manifestYaml.layers) {
            for (const layerName of Object.keys(manifestYaml.layers)) {
              const layerConfig = manifestYaml.layers[layerName];
              if (layerConfig.enabled !== false) {
                if (!options.layers || options.layers.includes(layerName)) {
                  await model.loadLayer(layerName);
                }
              }
            }
          } else {
            // Otherwise scan for layer directories
            const modelDir = manifestPath.replace("/manifest.yaml", "");
            const entries = await fs.readdir(modelDir, { withFileTypes: true });

            for (const entry of entries) {
              if (entry.isDirectory() && entry.name.match(/^\d{2}_/)) {
                const layerName = entry.name.replace(/^\d{2}_/, "");
                if (!options.layers || options.layers.includes(layerName)) {
                  await model.loadLayer(layerName);
                }
              }
            }
          }
        } catch (e) {
          // Check if this is a "directory not found" error (expected case)
          const isNotFoundError = (e as any)?.code === "ENOENT";
          if (!isNotFoundError) {
            // Re-throw non-ENOENT errors: permission errors, YAML parsing failures, I/O errors, etc.
            throw new Error(
              `Failed to load layers: ${e instanceof Error ? e.message : String(e)}`
            );
          }
          // ENOENT is expected if layer directory doesn't exist yet, so just continue
        }
      }

      // Load relationships from relationships.yaml
      await model.loadRelationships();

      // Check for active changeset and pre-load staged metadata for transparent projection.
      // This enables getLayer() to return projected views and getLayerNames() to include
      // layers that exist only in staged changes.
      try {
        const activeId = await readActiveMarker(projectRoot);
        if (activeId) {
          const storage = new StagedChangesetStorage(projectRoot);
          try {
            const changeset = await storage.load(activeId);
            // The marker counts only while it names a staged changeset (as
            // StagingAreaManager.getActive reads it). One that outlived its changeset (committed,
            // discarded or deleted since) is no active changeset: projecting it would send a
            // base write into a projected copy of the layer, which is saved nowhere (#1218).
            if (changeset && changeset.status === "staged") {
              await model.projectChangeset(changeset, storage);
            }
          } catch (err) {
            // Changeset loading or processing failed — re-throw with context
            const errorMessage = err instanceof Error ? err.message : String(err);
            throw new Error(
              `Failed to load active changeset '${activeId}': ${errorMessage}`,
              { cause: err }
            );
          }
        }
      } catch (err) {
        // Only ignore ENOENT (a changeset file that isn't there). No marker reads as null above.
        const isNotFoundError = (err as any)?.code === "ENOENT";
        if (!isNotFoundError) {
          // Re-throw permission/I/O errors and changeset loading errors
          throw err;
        }
        // No active changeset file — proceed with base model only
        model._activeChangesetId = null;
      }

      // Count total entities across all layers
      let entityCount = 0;
      for (const layer of model.layers.values()) {
        entityCount += layer.elements.size;
      }

      span.setAttribute("model.entity_count", entityCount);
      span.setAttribute("model.layer_count", model.layers.size);

      return model;
    }, {
      "model.path": startPath || process.cwd(),
      "model.type": "dr",
    });
  }

  /**
   * Initialize a new model in a directory
   */
  static async init(
    rootPath: string,
    manifestData: ManifestData,
    options: ModelOptions = {}
  ): Promise<Model> {

    // Create model directory structure
    await ensureDir(`${rootPath}/documentation-robotics/model`);

    for (let i = 0; i < CANONICAL_LAYER_NAMES.length; i++) {
      const orderNum = String(i + 1).padStart(2, "0");
      const layerName = CANONICAL_LAYER_NAMES[i];
      await ensureDir(`${rootPath}/documentation-robotics/model/${orderNum}_${layerName}`);
    }

    // A model this CLI creates is on its spec unless the caller says otherwise. With no spec_version
    // it would be read back as 0.6.0 and checked against that spec (#1411).
    const manifest = new Manifest({ ...manifestData, specVersion: manifestData.specVersion ?? getCliBundledSpecVersion() });

    // Resolve codebaseRoot with priority: options > CLI flag > manifest > default
    let codebaseRoot = rootPath;
    if (options.codebaseRoot) {
      codebaseRoot = options.codebaseRoot;
    } else {
      const globalCodebasePath = getCodebasePath();
      if (globalCodebasePath) {
        codebaseRoot = path.resolve(globalCodebasePath);
      } else if (manifest.codebase_path) {
        codebaseRoot = path.resolve(rootPath, manifest.codebase_path);
      }
    }

    const model = new Model(rootPath, manifest, { ...options, codebaseRoot });

    await model.saveManifest();

    // Initialize relationships.yaml with empty array
    const relationshipsPath = `${rootPath}/documentation-robotics/model/relationships.yaml`;
    const yamlContent = relationshipsFileText([]);
    await writeFile(relationshipsPath, yamlContent);

    return model;
  }

  /**
   * Graph-based API methods for querying the model
   * These methods delegate to the underlying GraphModel for efficient queries
   */

  /**
   * Get a node by its UUID
   */
  getNode(id: string) {
    return this.graph.getNode(id);
  }

  /**
   * Get all nodes in a specific layer
   */
  getNodesByLayer(layerId: string) {
    return this.graph.getNodesByLayer(layerId);
  }

  /**
   * Get all nodes of a specific type
   */
  getNodesByType(type: string) {
    return this.graph.getNodesByType(type);
  }

  /**
   * Get all edges (relationships) in the model
   */
  getAllEdges() {
    return this.graph.getAllEdges();
  }

  /**
   * Get edges originating from a specific node
   */
  getEdgesFrom(nodeId: string, predicate?: string) {
    return this.graph.getEdgesFrom(nodeId, predicate);
  }

  /**
   * Get edges terminating at a specific node
   */
  getEdgesTo(nodeId: string, predicate?: string) {
    return this.graph.getEdgesTo(nodeId, predicate);
  }

  /**
   * Get edges between two specific nodes
   */
  getEdgesBetween(sourceId: string, destinationId: string, predicate?: string) {
    return this.graph.getEdgesBetween(sourceId, destinationId, predicate);
  }

  /**
   * Traverse the graph starting from a node, following a specific predicate
   */
  async traverse(startNodeId: string, predicate: string, maxDepth: number = 10) {
    return this.graph.traverse(startNodeId, predicate, maxDepth);
  }

  /**
   * Create a backup of the current model state
   * Used for rollback support in migration operations
   *
   * @param label Descriptive label for the backup (e.g., "pre-migration")
   * @returns Path to the backup directory
   */
  async createBackup(label: string): Promise<string> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = path.join(this.rootPath, ".dr-backups", `${label}-${timestamp}`);

    // Create backup directory
    await ensureDir(backupDir);

    // Backup layers directory
    const layersSource = path.join(this.rootPath, "documentation-robotics", "model");
    const layersBackup = path.join(backupDir, "layers");
    if (await this.directoryExists(layersSource)) {
      await this.copyDirectory(layersSource, layersBackup);
    }

    // Backup manifest
    const manifestSource = path.join(this.rootPath, "documentation-robotics", "model", "manifest.yaml");
    const manifestBackup = path.join(backupDir, "manifest.yaml");
    if (await this.fileExists(manifestSource)) {
      await fs.copyFile(manifestSource, manifestBackup);
    }

    return backupDir;
  }

  /**
   * Restore model from a backup directory
   * Used for rollback after failed migrations
   *
   * @param backupPath Path to the backup directory
   */
  async restoreFromBackup(backupPath: string): Promise<void> {
    // Restore layers
    const layersBackup = path.join(backupPath, "layers");
    const layersTarget = path.join(this.rootPath, "documentation-robotics", "model");
    if (await this.directoryExists(layersBackup)) {
      await this.copyDirectory(layersBackup, layersTarget);
    }

    // Restore manifest
    const manifestBackup = path.join(backupPath, "manifest.yaml");
    const manifestTarget = path.join(this.rootPath, "documentation-robotics", "model", "manifest.yaml");
    if (await this.fileExists(manifestBackup)) {
      await fs.copyFile(manifestBackup, manifestTarget);
    }

    // Reload model to refresh in-memory state
    const reloadedModel = await Model.load(this.rootPath, { lazyLoad: this.lazyLoad });
    this.layers = reloadedModel.layers;
    this.manifest = reloadedModel.manifest;
    this.graph = reloadedModel.graph;
    this.relationships = reloadedModel.relationships;
  }

  /**
   * Save dirty layers with atomic write semantics
   * Writes to temporary file first, then renames on success to ensure data safety
   *
   * @throws Error if atomic write fails
   */
  async saveDirtyLayersAtomic(): Promise<void> {
    return trackModelWrite(this.rootPath, this, () => this.writeDirtyLayersAtomic());
  }

  private async writeDirtyLayersAtomic(): Promise<void> {
    assertBaseModelWritable();
    await assertRunningCodeInstalled();
    // First, save all layers to temporary files
    const tempLayerWrites: Array<{ layer: Layer; tempPath: string }> = [];

    try {
      for (const layer of this.layers.values()) {
        if (layer.isDirty()) {
          const layerPath = path.join(
            this.rootPath,
            "documentation-robotics",
            "model",
            `${layer.name}_layer`
          );

          const tempPath = `${layerPath}.tmp`;
          await ensureDir(tempPath);

          // Write layer elements to temp directory
          for (const element of layer.elements.values()) {
            const elementPath = path.join(tempPath, `${element.path || element.id}.json`);
            const content = JSON.stringify(element.toJSON(), null, 2);
            await writeFile(elementPath, content);
          }

          tempLayerWrites.push({ layer, tempPath });
        }
      }

      // All temp writes succeeded, now commit by renaming
      for (const { layer, tempPath } of tempLayerWrites) {
        const layerPath = path.join(
          this.rootPath,
          "documentation-robotics",
          "model",
          `${layer.name}_layer`
        );

        // Remove old directory and rename temp to actual
        if (await this.directoryExists(layerPath)) {
          await fs.rm(layerPath, { recursive: true, force: true });
        }
        await fs.rename(tempPath, layerPath);
      }
    } catch (error) {
      // Cleanup any temp directories on failure
      for (const { tempPath } of tempLayerWrites) {
        if (await this.directoryExists(tempPath)) {
          await fs.rm(tempPath, { recursive: true, force: true });
        }
      }
      throw error;
    }
  }

  /**
   * Helper: Check if file exists
   */
  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Helper: Check if directory exists
   */
  private async directoryExists(dirPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(dirPath);
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Helper: Recursively copy directory
   */
  private async copyDirectory(src: string, dest: string): Promise<void> {
    await ensureDir(dest);
    const entries = await fs.readdir(src, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        await this.copyDirectory(srcPath, destPath);
      } else {
        await fs.copyFile(srcPath, destPath);
      }
    }
  }
}
