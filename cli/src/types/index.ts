/**
 * Core type definitions for Documentation Robotics CLI
 */

// Import source reference types for use in Element interface
import type { SourceReference } from "./source-reference.js";
import type { AcceptedGap } from "../core/accepted-gaps.js";

// Export source reference types
export type {
  ProvenanceType,
  SourceLocation,
  RepositoryContext,
  SourceReference,
} from "./source-reference.js";

// Export farm-related types
export type {
  FarmProject,
  FarmManifestData,
} from "../core/farm-manifest.js";

/**
 * Reference across layers
 */
export interface Reference {
  source: string; // Element ID
  target: string; // Element ID
  type: string; // Reference type
  description?: string;
}

/**
 * Intra-layer or cross-layer relationship
 */
export interface Relationship {
  source: string;
  target: string;
  predicate: string; // e.g., "depends-on", "implements"
  layer?: string; // Source element's layer ID
  targetLayer?: string; // Destination element's layer ID; present only for cross-layer relationships
  properties?: Record<string, unknown>;
  category?: "structural" | "behavioral"; // Relationship classification
}

/**
 * Element metadata for lifecycle and version tracking
 *
 * Note: created_at and updated_at should be treated as immutable after element initialization.
 * For safe external access with immutability guarantees, use Element.getMetadata() which
 * returns a defensive copy protecting against external mutations.
 */
export interface ElementMetadata {
  created_at?: string; // ISO 8601 timestamp (immutable after initialization)
  updated_at?: string; // ISO 8601 timestamp (immutable after initialization)
  created_by?: string;
  version?: number;
}

/**
 * Element representation
 *
 * Aligned with spec-node.schema.json structure for direct validation
 */
export interface Element {
  // Spec-node aligned fields (required in new format)
  id?: string; // UUIDv4 (e.g., "550e8400-e29b-41d4-a716-446655440000")
  path?: string; // Human-readable path: {layer}.{type}.{kebab-name} (e.g., "motivation.goal.increase-revenue")
  spec_node_id: string; // Reference to spec node type (e.g., "motivation.goal")
  type: string; // Denormalized node type (e.g., "goal", "endpoint")
  layer_id: string; // Denormalized layer ID (e.g., "motivation", "api")
  name: string;

  // Spec-node aligned optional fields
  description?: string;
  attributes?: Record<string, unknown>; // Type-specific properties
  source_reference?: SourceReference; // Provenance tracking
  accepted_gaps?: AcceptedGap[]; // Connections deliberately absent (#1026)
  metadata?: ElementMetadata; // Lifecycle tracking

  // Relationship tracking
  references?: Reference[];
  relationships?: Relationship[];

  // Internal tracking (unchanged)
  layer?: string;
  filePath?: string;
  rawData?: any;
}

/**
 * Layer container
 */
export interface LayerData {
  elements: Element[];
  metadata?: {
    layer: string;
    version: string;
  };
}

/**
 * Changeset application history entry
 * Records when changesets were committed or discarded in the model
 */
export interface ChangesetHistoryEntry {
  /** Name of the changeset that was committed or discarded */
  name: string;
  /** ISO 8601 timestamp when the action occurred */
  committed_at: string;
  /** Type of action performed */
  action: "committed" | "discarded";
}

/**
 * The last landing that reconciled the model with the code: an as-built changeset (a bootstrap,
 * or a keep-as-built catch-up) staged by codebase_extract. Written to manifest.yaml as `reconciled`
 * by StagingAreaManager.commit; project_status counts code drift from the git commit that brought
 * it in. Landing a plan doesn't write it. See cli/src/core/reconciliation.ts.
 */
export interface ReconciledStamp {
  /** The landed changeset's name. */
  changeset: string;
  /** Its id: unique per landing, so the commit that brought the stamp in can be found in git. */
  changeset_id: string;
  /** ISO 8601 time of the landing. */
  landed_at: string;
  /**
   * A commit the base branch keeps, for the drift check in CI (#2079): the code commit the extraction
   * read (else HEAD when it landed), or the commit the branch left the base at when the base doesn't have it.
   */
  code_commit?: string;
  /** The commit the extraction read, when `code_commit` is the base commit instead (#2079): project_status counts drift from it. */
  read_commit?: string;
}

/**
 * External model declaration in manifest
 * Declares a model that this model may reference via qualified paths (e.g., @model-name/...)
 */
export interface ExternalModelDeclaration {
  /** Optional git repository URL for documentation */
  url?: string;
  /** Optional informational role (e.g., "shared") - not interpreted by CLI */
  role?: string;
}

/**
 * Manifest metadata
 */
export interface ManifestData {
  name: string;
  version: string;
  description?: string;
  author?: string;
  created?: string;
  modified?: string;
  cliVersion?: string;
  specVersion?: string;
  /**
   * True when the manifest on disk has no spec_version and specVersion is the 0.6.0 Model.load
   * assumes for it. Never written: a save keeps the manifest without spec_version.
   */
  specVersionAssumed?: boolean;
  /** Changeset history for the model */
  changeset_history?: ChangesetHistoryEntry[];
  /** External model declarations: model name to declaration metadata */
  models?: Record<string, ExternalModelDeclaration>;
  /** Relative path to the codebase root (for detached models). Resolved relative to model root. */
  codebase_path?: string;
  /** The last as-built landing, which reconciled the model with the code. */
  reconciled?: ReconciledStamp;
}

/**
 * Model options for customization
 */
export interface ModelOptions {
  enableCache?: boolean;
  lazyLoad?: boolean;
  referenceRegistry?: unknown; // Will be properly typed when implemented
  layers?: string[]; // If set, only these layers are loaded (selective loading)
  codebaseRoot?: string; // If set, points to the codebase directory (for detached models)
}

/**
 * JSON Schema property definition
 * Represents a single property in a JSON Schema object
 */
export interface JsonSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  [key: string]: unknown;
}

/**
 * Tool parameter definition for Claude AI tools
 * Describes a single input parameter for a tool
 */
export interface ToolParameter {
  type: string;
  description: string;
  enum?: string[];
  items?: { type: string };
  [key: string]: unknown;
}

/**
 * Tool input schema definition
 * Defines the structure of inputs for a Claude AI tool
 */
export interface ToolInputSchema {
  type: "object";
  properties: Record<string, ToolParameter>;
  required: string[];
}

/**
 * Tool definition for Claude AI integration
 * Represents a single tool that Claude can call
 */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: ToolInputSchema;
}

/**
 * Result of executing a tool
 * All tool results are returned as JSON-serializable objects
 */
export interface ToolExecutionResult {
  [key: string]: unknown;
  error?: string;
}

/**
 * SHA256 hash branded type for compile-time safety
 * Prevents accidental misuse of arbitrary strings as cryptographic checksums
 */
export type Sha256Hash = string & { readonly __brand: "Sha256Hash" };

/**
 * Create a Sha256Hash from a hex string
 * This is the only valid way to construct a Sha256Hash value
 *
 * @param hash - The hex string representation of a SHA256 hash
 * @returns A branded Sha256Hash type
 * @throws Error if the hash is not a valid 64-character hex string
 */
export function createSha256Hash(hash: string): Sha256Hash {
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error(`Invalid SHA256 hash format. Expected 64-character hex string, got: ${hash}`);
  }
  return hash as Sha256Hash;
}

/**
 * Backup manifest entry for a single file
 * All properties are readonly to enforce immutability of backup records
 */
export interface BackupManifestFile {
  readonly path: string; // Relative path to the file in the backup directory
  readonly checksum: Sha256Hash; // SHA256 hash of the file contents (branded type)
  readonly size: number; // File size in bytes
}

/**
 * Backup manifest tracking files and creation timestamp
 * Used for backup integrity validation and recovery
 * All properties are readonly to enforce immutability of backup records
 */
export interface BackupManifest {
  readonly files: ReadonlyArray<BackupManifestFile>; // Array of backed up files with metadata
  readonly timestamp: string; // ISO 8601 timestamp when backup was created
}

/**
 * Create and validate a BackupManifest from raw data
 * Validates structure and transforms string checksums to Sha256Hash branded type
 *
 * @param data - Unknown data to validate (typically from JSON parsing)
 * @returns Validated and typed BackupManifest object
 * @throws Error if data doesn't match expected structure or contains invalid checksums
 */
export function createBackupManifest(data: unknown): BackupManifest {
  if (!data || typeof data !== "object") {
    throw new Error("Backup manifest must be an object");
  }

  const obj = data as Record<string, unknown>;

  if (!obj.files || !Array.isArray(obj.files)) {
    throw new Error("Backup manifest must have a files array");
  }

  if (obj.timestamp && typeof obj.timestamp !== "string") {
    throw new Error("Backup manifest timestamp must be a string if provided");
  }

  // Validate ISO 8601 timestamp if provided
  let timestamp: string;
  if (obj.timestamp) {
    const timestampDate = new Date(obj.timestamp as string);
    if (isNaN(timestampDate.getTime())) {
      throw new Error(`Invalid timestamp format: ${obj.timestamp}. Expected ISO 8601 string.`);
    }
    timestamp = obj.timestamp as string;
  } else {
    timestamp = new Date().toISOString();
  }

  // Validate and transform each file entry
  const files: readonly BackupManifestFile[] = obj.files.map((file: unknown, index: number) => {
    if (!file || typeof file !== "object") {
      throw new Error(`Backup manifest file entry ${index} must be an object`);
    }

    const fileObj = file as Record<string, unknown>;

    if (typeof fileObj.path !== "string" || !fileObj.path) {
      throw new Error(`Backup manifest file entry ${index} must have a non-empty path string`);
    }

    if (typeof fileObj.checksum !== "string") {
      throw new Error(`Backup manifest file entry ${index} must have a checksum string`);
    }

    if (typeof fileObj.size !== "number" || fileObj.size < 0) {
      throw new Error(`Backup manifest file entry ${index} must have a non-negative size number`);
    }

    return {
      path: fileObj.path,
      checksum: createSha256Hash(fileObj.checksum),
      size: fileObj.size,
    };
  });

  return {
    files,
    timestamp,
  };
}

/**
 * Verify backup manifest against actual file checksums
 * Checks that all files in the manifest exist and have matching checksums
 *
 * @param manifest - The backup manifest to verify
 * @param readFile - Function to read file contents by path
 * @param fileExists - Function to check if a file exists by path
 * @param backupDir - Base directory path for resolving relative file paths
 * @returns Promise resolving to verification result with detailed error information
 */
export async function verifyBackupIntegrity(
  manifest: BackupManifest,
  readFile: (path: string) => Promise<string>,
  fileExists: (path: string) => Promise<boolean>,
  backupDir: string
): Promise<{
  isValid: boolean;
  filesChecked: number;
  errors: string[];
}> {
  const { createHash } = await import("crypto");
  const path = await import("path");

  const errors: string[] = [];
  let filesChecked = 0;

  try {
    // Verify each file in the manifest
    for (const file of manifest.files) {
      filesChecked++;
      const backupFilePath = path.join(backupDir, file.path);

      // Check file exists
      if (!(await fileExists(backupFilePath))) {
        errors.push(`Missing: ${file.path}`);
        continue;
      }

      try {
        // Read file and verify checksum
        const content = await readFile(backupFilePath);
        const checksum = createHash("sha256").update(content).digest("hex") as Sha256Hash;

        if (checksum !== file.checksum) {
          errors.push(
            `Checksum mismatch: ${file.path} (expected ${file.checksum}, got ${checksum})`
          );
          continue;
        }

        // Verify size matches
        if (content.length !== file.size) {
          errors.push(`Size mismatch: ${file.path} (expected ${file.size}, got ${content.length})`);
        }
      } catch (err) {
        errors.push(
          `Failed to verify: ${file.path} (${err instanceof Error ? err.message : String(err)})`
        );
      }
    }

    return {
      isValid: errors.length === 0,
      filesChecked,
      errors,
    };
  } catch (err) {
    return {
      isValid: false,
      filesChecked,
      errors: [
        ...errors,
        `Integrity verification failed: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
}
