/**
 * Migration Registry - Manages version-based model migrations
 *
 * Handles sequential migrations from one spec version to another,
 * supporting the evolution of the architecture model specification.
 */

import type { Model } from "./model.js";
import { getErrorMessage } from "../utils/errors.js";
import { writeFile } from "../utils/file-io.js";
import { layerFileText } from "./layer-file-text.js";
import { applyCatalogMigrations } from "./catalog-migration.js";
import { migrateInterface, type InterfaceMigration } from "./interface-protocol.js";
import { migrateRenamedValues, summarizeRenamedValues } from "./attribute-value-migration.js";

/**
 * Represents a single version migration
 */
export interface Migration {
  fromVersion: string;
  toVersion: string;
  description: string;
  /** True when the step runs the catalog migration (element type renames, relationship rewrites) */
  rewritesCatalog?: boolean;
  /**
   * True when the step only stamps the version: it writes nothing in the model but spec_version in
   * manifest.yaml (an additive spec change). A path of such steps is a manifest-only migration (#1435).
   */
  stampsOnly?: boolean;
  apply: (model: Model) => Promise<MigrationResult>;
}

/**
 * What a migration changes in a model: only the spec version in manifest.yaml, or model files too.
 */
export type MigrationKind = "manifest-only" | "model";

/**
 * Result of applying a migration
 */
export interface MigrationResult {
  migrationsApplied: number;
  filesModified: number;
  description: string;
  error?: string;
  details?: Record<string, unknown>;
}

/**
 * Migration Registry managing all available migrations
 */
export class MigrationRegistry {
  private migrations: Migration[] = [];

  constructor() {
    this.registerMigrations();
  }

  /**
   * Register all available migrations
   */
  private registerMigrations(): void {
    // Migration from v0.5.0 to v0.6.0: Relationship Taxonomy
    this.migrations.push({
      fromVersion: "0.5.0",
      toVersion: "0.6.0",
      stampsOnly: true,
      description: "Relationship Taxonomy (Spec v0.6.0)",
      apply: async () => {
        // This migration is opt-in - the new relationship taxonomy
        // is fully backward compatible with existing models
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description: "Spec version updated to 0.6.0 (Relationship Taxonomy now available)",
        };
      },
    });

    // Migration from v0.6.0 to v0.7.0: Layer Schema Relationship Metadata
    this.migrations.push({
      fromVersion: "0.6.0",
      toVersion: "0.7.0",
      stampsOnly: true,
      description: "Layer Schema Relationship Metadata (Spec v0.7.0)",
      apply: async () => {
        // This migration updates layer schemas with relationship metadata sections
        // - All 12 layer schemas now include layerMetadata, intraLayerRelationships, crossLayerRelationships
        // - Deprecated link-registry.json (removed in v0.8.0)
        // - Terminology change: "cross-layer links" → "cross-layer relationships"
        // Fully backward compatible - existing models continue to work
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description:
            "Spec version updated to 0.7.0 (Layer schemas now include relationship metadata sections)",
        };
      },
    });

    // Migration from v0.7.0 to v0.7.1: Source Code Reference Infrastructure
    this.migrations.push({
      fromVersion: "0.7.0",
      toVersion: "0.7.1",
      stampsOnly: true,
      description: "Source Code Reference Infrastructure (Spec v0.7.1)",
      apply: async () => {
        // This migration adds source code reference infrastructure
        // - Common schema definitions in spec/schemas/common/
        // - Source references integrated across 10 layers
        // - Backward compatible - existing models continue to work
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description: "Spec version updated to 0.7.1 (Source Code Reference Infrastructure)",
        };
      },
    });

    // Migration from v0.7.1 to v0.8.0: JSON Schema-Only Spec Architecture
    this.migrations.push({
      fromVersion: "0.7.1",
      toVersion: "0.8.0",
      stampsOnly: true,
      description: "JSON Schema-Only Spec Architecture (Spec v0.8.0)",
      apply: async () => {
        // Spec architecture refactored to JSON Schema-only model:
        // - Node type definitions moved to spec/schemas/nodes/{layer}/*.node.schema.json
        // - Relationship definitions moved to spec/schemas/relationships/{layer}/*.relationship.schema.json
        // - Predicates relocated to spec/schemas/base/predicates.json
        // This is a spec architecture change only - model data files are fully backward compatible
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description: "Spec version updated to 0.8.0 (JSON Schema-Only Spec Architecture)",
        };
      },
    });

    // Migration from v0.8.0 to v0.8.1: Expanded Relationship Coverage and Node Improvements
    this.migrations.push({
      fromVersion: "0.8.0",
      toVersion: "0.8.1",
      stampsOnly: true,
      description: "Expanded Relationship Coverage and Node Improvements (Spec v0.8.1)",
      apply: async () => {
        // Spec enhancements only - no model data format changes:
        // - 733 new relationship schemas added across all 12 layers
        // - Node type descriptions improved for all 12 layers
        // - Enum-masquerader node types consolidated into parent attributes
        // - Existing models continue to work without modification
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description: "Spec version updated to 0.8.1 (Expanded Relationship Coverage and Node Improvements)",
        };
      },
    });

    // Migration from v0.8.1 to v0.8.2: UUID/Path identifier separation
    this.migrations.push({
      fromVersion: "0.8.1",
      toVersion: "0.8.2",
      stampsOnly: true,
      description: "UUID/Path identifier separation (Spec v0.8.2)",
      apply: async () => {
        // The path field is now required on all spec nodes (spec-node.schema.json).
        // Existing elements are migrated automatically on load in model.ts (loadLayer):
        // - Elements with slug-format id: slug moved to path, deterministic UUID assigned to id
        // - Elements with UUID id but no path: path derived from layer_id.type.kebab(name)
        // No manual data file changes needed; migration runs transparently on next load/save.
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description: "Spec version updated to 0.8.2 (UUID/Path identifier separation)",
        };
      },
    });

    // Migration from v0.8.2 to v0.8.3: Inter-layer Relationship Schemas and APM Node Types
    this.migrations.push({
      fromVersion: "0.8.2",
      toVersion: "0.8.3",
      stampsOnly: true,
      description: "Inter-layer Relationship Schemas and APM Node Types (Spec v0.8.3)",
      apply: async () => {
        // Major expansion of inter-layer relationship coverage and APM layer:
        // - 495 new inter-layer relationship schemas across all 12 layers
        // - Total relationship count increased from 969 to 1,447
        // - 2 new APM node types: apm.alert and apm.dashboard
        // - Backward compatible - existing models continue to work without modification
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description: "Spec version updated to 0.8.3 (Inter-layer Relationship Schemas and APM Node Types)",
        };
      },
    });

    // Migration from v0.8.3 to v0.8.4: Analyzer Infrastructure (CBM Mapping)
    this.migrations.push({
      fromVersion: "0.8.3",
      toVersion: "0.8.4",
      stampsOnly: true,
      description: "Analyzer Infrastructure (Spec v0.8.4)",
      apply: async () => {
        // Introduces spec/analyzers/ with codebase-memory (CBM) mapping:
        // - New analyzer adapter foundation and full analyzer subcommands
        // - dr analyzer verify with changeset awareness
        // - Claude Code integration commands (/dr-verify, /dr-map, dr-extractor)
        // - No model data format changes; existing models are fully compatible
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description: "Spec version updated to 0.8.4 (Analyzer Infrastructure)",
        };
      },
    });

    // Migration from v0.8.4 to v0.9.0: Product Layer Introduction
    this.migrations.push({
      fromVersion: "0.8.4",
      toVersion: "0.9.0",
      description: "Product Layer Introduction (Spec v0.9.0)",
      apply: async (model: Model) => {
        const fs = await import("fs/promises");
        const pathModule = await import("path");

        const modelDir = `${model.rootPath}/documentation-robotics/model`;
        let filesModified = 0;

        try {
          // Verify model directory exists
          await fs.access(modelDir);
        } catch (error) {
          const err = error as { code?: string };
          // ENOENT means the directory doesn't exist - nothing to migrate
          if (err.code === "ENOENT") {
            return {
              migrationsApplied: 1,
              filesModified: 0,
              description:
                "Spec version updated to 0.9.0 (Product layer introduced; no model directories to migrate)",
            };
          }
          // Re-throw other errors (e.g., EACCES for permission denied)
          throw error;
        }

        // Rename existing layer directories: shift from 03-12 to 04-13
        // Must do this in reverse order (12→13, 11→12, ..., 03→04) to avoid conflicts
        const renameMap = [
          ["12_testing", "13_testing"],
          ["11_apm", "12_apm"],
          ["10_navigation", "11_navigation"],
          ["09_ux", "10_ux"],
          ["08_data-store", "09_data-store"],
          ["07_data-model", "08_data-model"],
          ["06_api", "07_api"],
          ["05_technology", "06_technology"],
          ["04_application", "05_application"],
          ["03_security", "04_security"],
        ];

        const renameErrors: string[] = [];

        for (const [oldName, newName] of renameMap) {
          const oldPath = pathModule.join(modelDir, oldName);
          const newPath = pathModule.join(modelDir, newName);

          try {
            await fs.rename(oldPath, newPath);
            filesModified++;
          } catch (error) {
            const err = error as { code?: string };
            // ENOENT is expected when a directory hasn't been created yet
            if (err.code === "ENOENT") {
              continue;
            }
            // Track non-ENOENT errors to report them in the result
            renameErrors.push(
              `Failed to rename ${oldName} to ${newName}: ${getErrorMessage(error)}`
            );
          }
        }

        // If there were any rename failures, include them in the error field
        if (renameErrors.length > 0) {
          return {
            migrationsApplied: 1,
            filesModified,
            description:
              "Spec version updated to 0.9.0 (Product layer introduced at layer 3; Security through Testing shifted from layers 3–12 to 4–13)",
            error: renameErrors.join("; "),
          };
        }

        // Create new product layer directory (it will be empty for now)
        // recursive: true handles EEXIST, so no catch needed
        const productPath = pathModule.join(modelDir, "03_product");
        await fs.mkdir(productPath, { recursive: true });

        return {
          migrationsApplied: 1,
          filesModified,
          description:
            "Spec version updated to 0.9.0 (Product layer introduced at layer 3; Security through Testing shifted from layers 3–12 to 4–13)",
        };
      },
    });

    // Migration from v0.9.0 to v0.10.0: objectschema.required type change and relationship catalog rewrites
    this.migrations.push({
      fromVersion: "0.9.0",
      toVersion: "0.10.0",
      description:
        "Data Model objectschema.required type change, element type renames and relationship catalog rewrites (Spec v0.10.0)",
      rewritesCatalog: true,
      apply: async (model: Model) => {
        const required = await migrateObjectSchemaRequired(model);

        // Element type renames, then relationship rewrites in relationships.yaml and in staged
        // changesets: shared with `dr upgrade` on a model already at the current version
        const catalog = await applyCatalogMigrations(model);
        const errors = [...required.errors, ...catalog.errors];

        return {
          migrationsApplied: 1,
          filesModified: required.filesModified + catalog.filesModified,
          description: `Spec version updated to 0.10.0 (objectschema.required converted from string to array; ${catalog.summaries.join("; ")})`,
          ...(errors.length > 0 && { error: errors.join("; ") }),
          details: catalog.details,
        };
      },
    });

    // Migration from v0.10.0 to v0.11.0: the layer rules pass retired relationship types and
    // predicates; CLI 0.2.0 stamped models 0.10.0 with the catalog from before it
    this.migrations.push({
      fromVersion: "0.10.0",
      toVersion: "0.11.0",
      description: "Relationship catalog rewrites from the layer rules pass (Spec v0.11.0)",
      rewritesCatalog: true,
      apply: async (model: Model) => {
        const catalog = await applyCatalogMigrations(model);
        return {
          migrationsApplied: 1,
          filesModified: catalog.filesModified,
          description: `Spec version updated to 0.11.0 (${catalog.summaries.join("; ")})`,
          ...(catalog.errors.length > 0 && { error: catalog.errors.join("; ") }),
          details: catalog.details,
        };
      },
    });

    // Migration from v0.11.0 to v0.12.0: twelve test links added to the testing layer
    this.migrations.push({
      fromVersion: "0.11.0",
      toVersion: "0.12.0",
      description: "Twelve test links in the testing layer (Spec v0.12.0)",
      rewritesCatalog: true,
      apply: async (model: Model) => {
        // The twelve test links are additive (a test case tests an object schema, access pattern,
        // application component and nine more; a coverage target covers a library component). The
        // catalog step still runs, so a model coming from 0.11.0 also gets the catalog changes made
        // since (attributes the spec retired, #1091) in one upgrade; it changes nothing otherwise.
        const catalog = await applyCatalogMigrations(model);
        return {
          migrationsApplied: 1,
          filesModified: catalog.filesModified,
          description: `Spec version updated to 0.12.0 (twelve test links in the testing layer; ${catalog.summaries.join("; ")})`,
          ...(catalog.errors.length > 0 && { error: catalog.errors.join("; ") }),
          details: catalog.details,
        };
      },
    });

    // Migration from v0.12.0 to v0.13.0: testing catalog cleanup, accepted gaps, new triples
    this.migrations.push({
      fromVersion: "0.12.0",
      toVersion: "0.13.0",
      description:
        "Testing catalog cleanup, accepted gaps and new test and serves links (Spec v0.13.0)",
      rewritesCatalog: true,
      apply: async (model: Model) => {
        // The new triples and the optional `accepted_gaps` base-node field are additive. The
        // attributes #1091 retired (testcasesketch.inputSelections, inputspacepartition.fieldRef)
        // left the spec after 0.12.0 shipped, so a model CLI 0.4.0 stamped 0.12.0 can still carry
        // them: the catalog step runs again here. It is idempotent, so a model whose 0.11.0 -> 0.12.0
        // step already removed them is unchanged.
        const catalog = await applyCatalogMigrations(model);
        return {
          migrationsApplied: 1,
          filesModified: catalog.filesModified,
          description: `Spec version updated to 0.13.0 (testing catalog cleanup, accepted gaps; ${catalog.summaries.join("; ")})`,
          ...(catalog.errors.length > 0 && { error: catalog.errors.join("; ") }),
          details: catalog.details,
        };
      },
    });

    // Migration from v0.13.0 to v0.14.0: the Message type, schema access and the restored
    // database and view links
    this.migrations.push({
      fromVersion: "0.13.0",
      toVersion: "0.14.0",
      description:
        "Message type, declared-shape links, and the database and view links restored (Spec v0.14.0)",
      rewritesCatalog: true,
      apply: async (model: Model) => {
        // The new node type (application.message) and the thirteen new relationship types are
        // additive, and the reworded definitions change no id. The catalog step still runs: three
        // links spec 0.11.0 removed now have a replacement (database serves component or service
        // becomes component or service accesses database; view serves service becomes service
        // serves view, #1164), so a model that still holds one has it rewritten with its ends
        // swapped instead of keeping a relationship the catalog no longer has. It is idempotent,
        // so a model with none of them is unchanged.
        const catalog = await applyCatalogMigrations(model);
        return {
          migrationsApplied: 1,
          filesModified: catalog.filesModified,
          description: `Spec version updated to 0.14.0 (Message type, declared-shape links, restored database and view links; ${catalog.summaries.join("; ")})`,
          ...(catalog.errors.length > 0 && { error: catalog.errors.join("; ") }),
          details: catalog.details,
        };
      },
    });

    // Migration from v0.14.0 to v0.15.0: heimdall pilot and user-level DR spec gaps
    this.migrations.push({
      fromVersion: "0.14.0",
      toVersion: "0.15.0",
      stampsOnly: true,
      description: "Design tokens, new softwareType and FILE_STORE values, and additive links (Spec v0.15.0)",
      apply: async () => {
        // Additive only: one new node type (ux.designtoken), thirteen new relationship types, new
        // enum values (softwareType, database paradigm) and thirteen APM attributes no longer
        // required. Nothing is renamed or removed and nothing becomes required, so existing models
        // are valid as they are and the step only stamps the version.
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description:
            "Spec version updated to 0.15.0 (design tokens, new softwareType and FILE_STORE values, additive links)",
        };
      },
    });

    // Migration from v0.15.0 to v0.16.0: coverage of functions, and the application interface's
    // interfaceType and open protocol (Context Studio 9217c1d4 and 43f52ae5)
    this.migrations.push({
      fromVersion: "0.15.0",
      toVersion: "0.16.0",
      description:
        "Coverage targets cover application functions; application interfaces gain interfaceType and an open protocol (Spec v0.16.0)",
      apply: async (model: Model) => {
        // `testcoveragetarget covers applicationfunction` and the optional interfaceType are
        // additive, and protocol's closed list and required flag are gone, so every 0.15.0 model is
        // valid as it is. The reshape's DR-side follow-up rewrites the values the spec now writes
        // another way: protocol REST and HTTPS become HTTP (or MCP, GraphQL or gRPC where the name
        // or description plainly says so, reported for a person to check), and a protocol that says
        // the kind of channel sets interfaceType. HTTP, HTTPS and REST don't, so those are listed for
        // review with the type left empty (see interface-protocol.ts). An interfaceType already set
        // is kept.
        const result = await migrateInterfaceProtocols(model);
        return {
          migrationsApplied: 1,
          filesModified: result.filesModified,
          description: `Spec version updated to 0.16.0 (coverage of application functions; ${summarizeInterfaceChanges(result.changes)})`,
          ...(result.errors.length > 0 && { error: result.errors.join("; ") }),
          details: {
            applicationInterfacesChanged: result.elementIds,
            applicationInterfaces: result.changes.map(({ id, writes, check }) => ({ id, writes, ...(check ? { check } : {}) })),
          },
        };
      },
    });

    // Migration from v0.16.0 to v0.17.0: UI-component links in the ux layer, anchoring links to
    // motivation, and an optional coverage-gap attribute (Context Studio 4caa31c2, c735a1a9,
    // 39e95bb6, 566cf720, 69d781f5, 4adb47b4, 6bf85a7b, e03c9c04, a40a7f89)
    this.migrations.push({
      fromVersion: "0.16.0",
      toVersion: "0.17.0",
      stampsOnly: true,
      description:
        "UI-component links in the ux layer, links anchoring milestones, components and technology to motivation, and an optional coverage-gap attribute (Spec v0.17.0)",
      apply: async () => {
        // Additive only: twelve new relationship types, testing.coveragegap affectedRequirements
        // no longer required, and reworded descriptions. Nothing is renamed or removed and nothing
        // becomes required, so every 0.16.0 model is valid as it is and the step only stamps the
        // version.
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description:
            "Spec version updated to 0.17.0 (UI-component links in the ux layer, links to motivation, optional coverage-gap affectedRequirements)",
        };
      },
    });

    // Migration from v0.17.0 to v0.18.0: spec mappings, new relationship types and the AsyncAPI
    // document and channel in the api layer, values that stop being required, wider enums
    // (Context Studio eb33a4aa, ee7ecad5, f243a214, ed030a37, 45d8bb82, c30f4c90, eb917ddd, c04e6a72,
    // a92dc36e, 54b5c5e8, 34964d5e, b1571a42, 31f05f78, c5c9aeeb, 8e49243f)
    this.migrations.push({
      fromVersion: "0.17.0",
      toVersion: "0.18.0",
      stampsOnly: true,
      description:
        "Spec mappings, api.asyncapidocument and api.channel, new relationship types, a runnable-unit component type, and values that are no longer required (Spec v0.18.0)",
      apply: async () => {
        // Additive only: new node and relationship types, wider enums, an optional route path, and
        // required values (role level, session timeout, OTel dropped-attribute counts) relaxed to
        // optional. Nothing is renamed or removed and nothing becomes required, so every 0.17.0
        // model is valid as it is and the step only stamps the version.
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description:
            "Spec version updated to 0.18.0 (api.asyncapidocument and api.channel, new relationship types, runnable-unit components, optional role and session values)",
        };
      },
    });

    // Migration from v0.18.0 to v0.19.0: the technology.node deployment attributes and nesting, and
    // nodeType named by role (Context Studio c3a0378d, ee9f1502, b38e5e3c, 4e48e387, 437c1939, bbeb3639)
    this.migrations.push({
      fromVersion: "0.18.0",
      toVersion: "0.19.0",
      description:
        "technology.node describes a deployment (environment, zone, instanceCount, nesting), nodeType kubernetes-cluster becomes cluster, and accepted gaps can be flagged (Spec v0.19.0)",
      apply: async (model: Model) => {
        // Everything is additive (composes between nodes, three optional attributes, the optional
        // disposition on accepted gaps, two new nodeType values) except one value: nodeType
        // `kubernetes-cluster` is now `cluster`, a one-to-one rename made on elements and staged
        // changesets.
        const renamed = await migrateRenamedValues(model);
        return {
          migrationsApplied: 1,
          filesModified: renamed.layersModified + renamed.changesetsModified,
          description: `Spec version updated to 0.19.0 (technology.node describes a deployment; ${
            renamed.changes.length > 0 ? `values renamed: ${summarizeRenamedValues(renamed.changes)}` : "no renamed values to rewrite"
          })`,
          ...(renamed.errors.length > 0 && { error: renamed.errors.join("; ") }),
          details: { renamedValues: renamed.changes },
        };
      },
    });

    // Migration from v0.19.0 to v0.20.0: motivation.pattern, obligation and satisfies links on
    // requirements and constraints, runtime-host and artifact-host node types, and a few links
    // between technology, ux and api (Context Studio f8f93de0, f226b999, 6bbe57e1, c30a50a5,
    // 761c7018, 2efb6420)
    this.migrations.push({
      fromVersion: "0.19.0",
      toVersion: "0.20.0",
      stampsOnly: true,
      description:
        "motivation.pattern, an optional obligation on requirements and constraints with satisfies links, runtime-host and artifact-host node types, and node serves ux.uxapplication (Spec v0.20.0)",
      apply: async () => {
        // Additive only: one new node type, two new nodeType values, an optional obligation, new
        // relationship types, and a c4-deployment mapping that places a ux.uxapplication. Nothing
        // is renamed or removed and nothing becomes required, so every 0.19.0 model is valid as
        // it is and the step only stamps the version.
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description:
            "Spec version updated to 0.20.0 (motivation.pattern, obligation and satisfies links, runtime-host and artifact-host node types, node serves ux.uxapplication)",
        };
      },
    });

    // Migration from v0.20.0 to v0.21.0: technology.artifact realizes ux.uxapplication (Context
    // Studio b624df13)
    this.migrations.push({
      fromVersion: "0.20.0",
      toVersion: "0.21.0",
      stampsOnly: true,
      description: "technology.artifact realizes ux.uxapplication (Spec v0.21.0)",
      apply: async () => {
        // Additive only: one new relationship type. Nothing is renamed or removed and nothing
        // becomes required, so every 0.20.0 model is valid as it is and the step only stamps the
        // version.
        return {
          migrationsApplied: 1,
          filesModified: 0,
          description:
            "Spec version updated to 0.21.0 (technology.artifact realizes ux.uxapplication)",
        };
      },
    });
  }

  /**
   * What migrating a model from one version to another changes: "manifest-only" when every step
   * on the path only stamps the version, so nothing in the model changes but spec_version in
   * manifest.yaml; "model" when a step may change model files (the upgrade's preview names them).
   * Null when no migration leads there (#1435).
   */
  migrationKind(fromVersion: string, toVersion?: string): MigrationKind | null {
    const path = this.getMigrationPath(fromVersion, toVersion);
    if (path.length === 0 || path[path.length - 1].toVersion !== (toVersion || this.getLatestVersion())) return null;
    return path.every((step) => step.stampsOnly) ? "manifest-only" : "model";
  }

  /**
   * Get the latest available specification version
   */
  getLatestVersion(): string {
    if (this.migrations.length === 0) {
      return "0.7.0";
    }

    // Return the highest toVersion from all migrations using proper version comparison
    const versions = this.migrations.map((m) => m.toVersion);
    return versions.reduce((max, current) => {
      return this.compareVersions(current, max) > 0 ? current : max;
    });
  }

  /**
   * Get the sequence of migrations needed from one version to another
   */
  getMigrationPath(fromVersion: string, toVersion?: string): Migration[] {
    const targetVersion = toVersion || this.getLatestVersion();

    if (this.compareVersions(fromVersion, targetVersion) >= 0) {
      return [];
    }

    const path: Migration[] = [];
    let current = fromVersion;

    // Sort migrations by fromVersion
    const sortedMigrations = [...this.migrations].sort((a, b) =>
      this.compareVersions(a.fromVersion, b.fromVersion)
    );

    for (const migration of sortedMigrations) {
      // Check if this migration is in our path
      if (
        this.compareVersions(current, migration.fromVersion) >= 0 &&
        this.compareVersions(current, migration.toVersion) < 0 &&
        this.compareVersions(migration.toVersion, targetVersion) <= 0
      ) {
        path.push(migration);
        current = migration.toVersion;
      }
    }

    return path;
  }

  /**
   * Check if a model requires migration
   */
  requiresMigration(currentVersion: string): boolean {
    const path = this.getMigrationPath(currentVersion);
    return path.length > 0;
  }

  /**
   * Apply all migrations in sequence
   */
  async applyMigrations(
    model: Model,
    options: {
      fromVersion: string;
      toVersion?: string;
      dryRun?: boolean;
      validate?: boolean;
    }
  ): Promise<ApplyMigrationsResult> {
    const path = this.getMigrationPath(options.fromVersion, options.toVersion);
    const targetVersion = options.toVersion || this.getLatestVersion();

    if (path.length === 0) {
      return {
        applied: [],
        currentVersion: options.fromVersion,
        targetVersion,
        totalChanges: 0,
      };
    }

    const results: ApplyMigrationsResult = {
      applied: [],
      currentVersion: options.fromVersion,
      targetVersion,
      totalChanges: 0,
    };

    for (const migration of path) {
      if (!options.dryRun) {
        try {
          const result = await migration.apply(model);

          results.applied.push({
            from: migration.fromVersion,
            to: migration.toVersion,
            description: migration.description,
            changes: result,
          });

          results.totalChanges += result.migrationsApplied;

          // Only update model's spec version if migration succeeded (no error field)
          if (!result.error) {
            model.manifest.specVersion = migration.toVersion;
            model.manifest.specVersionAssumed = false;
          } else {
            // If migration has errors, throw to prevent partial success state
            throw new Error(result.error);
          }
        } catch (error) {
          throw new Error(
            `Migration ${migration.fromVersion} → ${migration.toVersion} failed: ${
              getErrorMessage(error)
            }`
          );
        }
      } else {
        // Dry run - just record what would happen
        results.applied.push({
          from: migration.fromVersion,
          to: migration.toVersion,
          description: migration.description,
          dryRun: true,
        });
      }
    }

    return results;
  }

  /**
   * Get a summary of migrations that would be applied
   */
  getMigrationSummary(
    fromVersion: string,
    toVersion?: string
  ): {
    currentVersion: string;
    targetVersion: string;
    migrationsNeeded: number;
    migrations: Array<{
      from: string;
      to: string;
      description: string;
      rewritesCatalog?: boolean;
    }>;
  } {
    const path = this.getMigrationPath(fromVersion, toVersion);
    const targetVersion = toVersion || this.getLatestVersion();

    return {
      currentVersion: fromVersion,
      targetVersion,
      migrationsNeeded: path.length,
      migrations: path.map((m) => ({
        from: m.fromVersion,
        to: m.toVersion,
        description: m.description,
        ...(m.rewritesCatalog ? { rewritesCatalog: true } : {}),
      })),
    };
  }

  /**
   * Compare two version strings
   * Returns: -1 if a < b, 0 if a == b, 1 if a > b
   */
  private compareVersions(a: string, b: string): number {
    const aParts = a.split(".").map(Number);
    const bParts = b.split(".").map(Number);

    const maxLength = Math.max(aParts.length, bParts.length);

    for (let i = 0; i < maxLength; i++) {
      const aPart = aParts[i] || 0;
      const bPart = bParts[i] || 0;

      if (aPart < bPart) return -1;
      if (aPart > bPart) return 1;
    }

    return 0;
  }
}

/**
 * Result of applying multiple migrations
 */
export interface ApplyMigrationsResult {
  applied: Array<{
    from: string;
    to: string;
    description: string;
    changes?: MigrationResult;
    dryRun?: boolean;
  }>;
  currentVersion: string;
  targetVersion: string;
  totalChanges: number;
}

/**
 * Spec v0.10.0: data-model.objectschema `required` changed from a comma-separated string to an
 * array of property names. Converts every string value in 08_data-model/*.yaml, and in the
 * data-model layer when the model has it loaded: `dr upgrade` saves the loaded layers after
 * migrating, which would otherwise write the old strings back over the converted files.
 */
async function migrateObjectSchemaRequired(
  model: Model
): Promise<{ filesModified: number; errors: string[] }> {
  const result = await migrateObjectSchemaRequiredFiles(model);
  migrateLoadedObjectSchemaRequired(model);
  return result;
}

/** A comma-separated `required` string as an array of property names; null for any other value */
function requiredAsArray(required: unknown): string[] | null {
  if (!required || typeof required !== "string") {
    return null;
  }
  return required
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function migrateLoadedObjectSchemaRequired(model: Model): void {
  // The committed layer: getLayer() would merge in an active changeset's staged changes
  const layer = model.layers.get("data-model");
  if (!layer) {
    return;
  }
  for (const element of layer.listElements()) {
    if (element.spec_node_id !== "data-model.objectschema") {
      continue;
    }
    const required = requiredAsArray(element.attributes.required);
    if (required) {
      element.attributes = { ...element.attributes, required };
      layer.updateElement(element);
    }
  }
}

async function migrateObjectSchemaRequiredFiles(
  model: Model
): Promise<{ filesModified: number; errors: string[] }> {
  const fs = await import("fs/promises");
  const pathModule = await import("path");
  const YAML = await import("yaml");

  const dataModelDir = pathModule.join(model.rootPath, "documentation-robotics/model/08_data-model");
  let filesModified = 0;

  try {
    await fs.access(dataModelDir);
  } catch (error) {
    // ENOENT means the directory doesn't exist - nothing to migrate
    if ((error as { code?: string }).code === "ENOENT") {
      return { filesModified: 0, errors: [] };
    }
    throw error;
  }

  const files = await fs.readdir(dataModelDir);
  const errors: string[] = [];

  for (const file of files) {
    if (!file.endsWith(".yaml") && !file.endsWith(".yml")) {
      continue;
    }

    const filePath = pathModule.join(dataModelDir, file);
    try {
      const content = await fs.readFile(filePath, "utf-8");
      let modified = false;
      const doc = YAML.parse(content);

      if (!doc || typeof doc !== "object") {
        continue;
      }

      for (const [, element] of Object.entries(doc)) {
        if (
          !element ||
          typeof element !== "object" ||
          (element as Record<string, unknown>).spec_node_id !== "data-model.objectschema"
        ) {
          continue;
        }

        const attributes = (element as Record<string, unknown>).attributes as
          | Record<string, unknown>
          | undefined;

        if (attributes && typeof attributes === "object") {
          const required = requiredAsArray(attributes.required);
          if (required) {
            attributes.required = required;
            modified = true;
          }
        }
      }

      if (modified) {
        await writeFile(filePath, layerFileText(content, doc, filePath));
        filesModified++;
      }
    } catch (error) {
      errors.push(`Failed to migrate ${file}: ${getErrorMessage(error)}`);
    }
  }

  return { filesModified, errors };
}

/**
 * One application interface the 0.16.0 migration changes (or, in a preview, would change) or leaves
 * for review, with the values it writes.
 */
export interface InterfaceChange {
  id: string;
  /** The attribute values written, as `protocol: REST -> HTTP, interfaceType: api`; `nothing` when none is. */
  writes: string;
  /** What for a person to check: an interfaceType left empty, a protocol read from words. */
  check?: string;
  migration: InterfaceMigration;
}

function describeInterfaceChange(id: string, migration: InterfaceMigration): InterfaceChange {
  const writes =
    [
      ...(migration.protocolChanged ? [`protocol: ${migration.protocolChanged.from} -> ${migration.protocolChanged.to}`] : []),
      ...(migration.interfaceTypeSet ? [`interfaceType: ${migration.interfaceTypeSet}`] : []),
      ...(migration.emptyInterfaceTypeRemoved ? ["empty interfaceType removed"] : []),
    ].join(", ") || "nothing";
  const check = [
    ...(migration.protocolReadFrom ? [`protocol read from words, not from the old value (${migration.protocolReadFrom})`] : []),
    ...(migration.interfaceTypeForReview ? ["interfaceType left empty for review"] : []),
  ].join("; ");
  return { id, writes, ...(check ? { check } : {}), migration };
}

/** One changed or for-review application interface, as the upgrade report lists it */
export function interfaceChangeLine(change: Pick<InterfaceChange, "id" | "writes" | "check">): string {
  return `${change.id}: ${change.writes}${change.check ? ` (check: ${change.check})` : ""}`;
}

/** Whether the migration writes the element, rather than only listing it for review. */
function writesInterface(migration: InterfaceMigration): boolean {
  return Boolean(migration.protocolChanged || migration.interfaceTypeSet || migration.emptyInterfaceTypeRemoved);
}

/** What the migration says it did, claiming only what each change wrote. */
export function summarizeInterfaceChanges(changes: InterfaceChange[], verb: "wrote" | "would write" = "wrote"): string {
  if (changes.length === 0) return "no application interface needed a change";
  const written = changes.filter((c) => writesInterface(c.migration)).length;
  const typed = changes.filter((c) => c.migration.interfaceTypeSet).length;
  const rewritten = changes.filter((c) => c.migration.protocolChanged && !c.migration.protocolReadFrom).length;
  const read = changes.filter((c) => c.migration.protocolReadFrom).length;
  const review = changes.filter((c) => c.migration.interfaceTypeForReview).length;
  const emptied = changes.filter((c) => c.migration.emptyInterfaceTypeRemoved).length;
  return [
    written === 0
      ? `no application interface ${verb === "wrote" ? "changed" : "to change"}`
      : `${written} application interface(s) ${verb === "wrote" ? "changed" : "to change"}: ${verb} interfaceType on ${typed}, ` +
        `HTTP for REST or HTTPS on ${rewritten}, a protocol read from the name or description on ${read}` +
        (read > 0 ? " (check those)" : "") +
        (emptied > 0 ? `, empty interfaceType removed on ${emptied}` : ""),
    ...(review > 0
      ? [
          `${review} left without an interfaceType for review, since HTTP, HTTPS and REST don't say it: read the code and ` +
            "set api, message-channel, in-process, command-line, user-interface or file-exchange",
        ]
      : []),
  ].join("; ");
}

/**
 * Spec v0.16.0: rewrites each application interface's protocol and interfaceType as
 * migrateInterface says, in 05_application/*.yaml and in the application layer when the
 * model has it loaded (`dr upgrade` saves the loaded layers after migrating, which would otherwise
 * write the old values back over the rewritten files). `changes` also holds the interfaces only
 * listed for review, which are not written; elementIds and elementsChanged count the written ones.
 * With dryRun nothing is written or changed.
 */
export async function migrateInterfaceProtocols(
  model: Model,
  options: { dryRun?: boolean } = {}
): Promise<{ filesModified: number; elementsChanged: number; elementIds: string[]; changes: InterfaceChange[]; errors: string[] }> {
  const fs = await import("fs/promises");
  const pathModule = await import("path");
  const YAML = await import("yaml");

  const changes = new Map<string, InterfaceChange>();
  const errors: string[] = [];
  let filesModified = 0;

  const applicationDir = pathModule.join(model.rootPath, "documentation-robotics/model/05_application");
  let files: string[] = [];
  try {
    files = await fs.readdir(applicationDir);
  } catch (error) {
    // No application layer folder: nothing on disk to migrate
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }

  for (const file of files) {
    if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
    const filePath = pathModule.join(applicationDir, file);
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const doc = YAML.parse(content);
      if (!doc || typeof doc !== "object") continue;
      let modified = false;
      for (const [key, element] of Object.entries(doc)) {
        const record = element as Record<string, unknown> | null;
        if (!record || typeof record !== "object" || record.spec_node_id !== "application.applicationinterface") continue;
        const attributes = record.attributes;
        if (!attributes || typeof attributes !== "object") continue;
        const migration = migrateInterface(record as { name?: unknown; description?: unknown }, attributes as Record<string, unknown>);
        if (!migration) continue;
        const id = typeof record.path === "string" ? record.path : key;
        changes.set(id, describeInterfaceChange(id, migration));
        if (!writesInterface(migration)) continue;
        record.attributes = migration.attributes;
        modified = true;
      }
      if (modified && !options.dryRun) {
        await writeFile(filePath, layerFileText(content, doc, filePath));
        filesModified++;
      }
    } catch (error) {
      errors.push(`Failed to migrate ${file}: ${getErrorMessage(error)}`);
    }
  }

  // The committed layer: getLayer() would merge in an active changeset's staged changes
  const layer = model.layers.get("application");
  if (layer) {
    for (const element of layer.listElements()) {
      if (element.spec_node_id !== "application.applicationinterface") continue;
      const migration = migrateInterface(element as { name?: unknown; description?: unknown }, element.attributes ?? {});
      if (!migration) continue;
      const id = element.path || element.id;
      if (!changes.has(id)) changes.set(id, describeInterfaceChange(id, migration));
      if (options.dryRun || !writesInterface(migration)) continue;
      element.attributes = migration.attributes;
      layer.updateElement(element);
    }
  }

  const sorted = [...changes.values()].sort((a, b) => a.id.localeCompare(b.id));
  const elementIds = sorted.filter((c) => writesInterface(c.migration)).map((c) => c.id);
  return { filesModified, elementsChanged: elementIds.length, elementIds, changes: sorted, errors };
}
