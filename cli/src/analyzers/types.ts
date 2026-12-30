/**
 * Shared types for analyzer adapters
 *
 * These types define the contract between:
 * - The analyzer backend implementations
 * - The registry and commands
 * - The mapping loader
 */

import type { AtBaseMark } from "./difference-at-base.js";
import type { SourceReference } from "../types/source-reference.js";
import type { Model } from "../core/model.js";

/**
 * Binary detection result - whether an analyzer is installed and functional
 * Discriminated union on `installed` field to make binary_path required when installed
 */
export type DetectionResult =
  | {
      installed: true;
      binary_path: string;
      version?: string;
      mcp_registered?: boolean;
      contract_ok?: boolean;
    }
  | {
      installed: false;
      binary_path?: never;
      version?: never;
      mcp_registered?: never;
      contract_ok?: never;
      /** Why a binary that was found could not be used (e.g. its initialize handshake failed). */
      error?: string;
    };

/**
 * Information about an available analyzer
 * Used in discovery results to report analyzer availability and installation status
 */
export interface AvailableAnalyzer {
  name: string;
  display_name: string;
  description: string;
  homepage: string;
  installed: boolean;
  /** Why a binary that was found could not be used, when installed is false. */
  error?: string;
}

/**
 * Result of analyzer discovery
 * Lists all available analyzers and their installation status
 */
export interface DiscoveryResult {
  found: AvailableAnalyzer[];
  installed_count: number;
  selected?: string | null;
}

/**
 * Confidence level for mappings and detections
 */
export type ConfidenceLevel = "high" | "medium" | "low";

/**
 * Valid HTTP methods - single source of truth for both type and runtime validation
 */
/** Layers `verify` can check (layer-verify.ts beyond api). Others are reported as having no verification. */
export const VERIFIABLE_LAYERS: readonly string[] = Object.freeze(["api", "data-store", "technology", "testing"]);

export const VALID_HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
  "TRACE",
  "CONNECT",
] as const;

/**
 * Heuristic parameters - shape depends on heuristic type
 * Known parameter types:
 * - min_fan_in: { threshold: number }
 * - directory_match: { patterns: string[] }
 * - naming_patterns: { service_suffixes: string[] }
 * - class_is_service: { threshold: number }
 * - service_class_naming: { service_method_prefixes: string[] }
 * - is_entry_point: { entry_point_patterns: string[] }
 * - datastore_detection: { patterns: string[], naming_indicators: string[] }
 * - handles_route: (no parameters required)
 */
export interface HeuristicParameters {
  threshold?: number;
  patterns?: string[];
  service_suffixes?: string[];
  service_method_prefixes?: string[];
  entry_point_patterns?: string[];
  naming_indicators?: string[];
  [key: string]: unknown;
}

// TODO: MappingConditions currently remain untyped as Record<string, unknown> because the
// mapping schema defines conditions as a flexible object without known fields. If specific
// condition properties are identified in future mapping iterations, define them here.

/**
 * HTTP method type derived from VALID_HTTP_METHODS constant
 */
export type HttpMethod = (typeof VALID_HTTP_METHODS)[number];

/**
 * An API endpoint candidate discovered from code analysis
 * Maps to `dr add api operation` command arguments
 *
 * These 13 fields directly support the downstream extraction workflow:
 * - Layer: api
 * - Element type: operation
 * - Name: constructed from suggested_name
 * - ID fragment: suggested_id_fragment (kebab-case for element ID)
 * - HTTP method/path: required for OpenAPI compliance
 * - Source information: for traceability and provenance
 */
export interface EndpointCandidate {
  /** Relative path from project root */
  source_file: string;
  /** Confidence in the detection (high, medium, low) */
  confidence: ConfidenceLevel;
  /** Suggested DR layer for this endpoint (must be "api") */
  suggested_layer: "api";
  /** Suggested element type for this endpoint (must be "operation") */
  suggested_element_type: "operation";
  /** Suggested kebab-case name for the endpoint */
  suggested_name: string;
  /** Suggested kebab-case ID fragment for constructing element ID */
  suggested_id_fragment: string;
  /** HTTP method (GET, POST, PUT, DELETE, etc.) - REQUIRED */
  http_method: HttpMethod;
  /** HTTP path or resource identifier - REQUIRED */
  http_path: string;
  /** Qualified name of the handler/implementation */
  handler_qualified_name: string;
  /** Source symbol or identifier where handler is defined */
  source_symbol: string;
  /** Starting line number of handler in source file */
  source_start_line: number;
  /** Ending line number of handler in source file */
  source_end_line: number;
  /** Source reference linking this endpoint to its implementation */
  source_reference: SourceReference;
}

/**
 * Index metadata - tracks when a project was indexed and freshness
 */
export interface IndexMeta {
  git_head: string;
  timestamp: string;
  node_count: number;
  edge_count: number;
  /**
   * The analyzer version that built the index (`0.12.1`). An index built by another version is
   * stale: an analyzer upgrade can change the graph's format or qualified names. Absent in
   * metadata written before DR recorded it, and when the version could not be read.
   */
  analyzer_version?: string;
  /**
   * Where the binary that built the index is, so a later mismatch can name both sides (#2688).
   * Written with analyzer_version; absent in metadata written before DR recorded it.
   */
  analyzer_path?: string;
  /**
   * True when the counts came from another process's index run that this run waited for, and a
   * run of its own could not follow it: the commit and time that run read the code at are unknown,
   * so the index is never fresh (#1345).
   */
  joined?: boolean;
}

/** A symbol a git range changed, as the analyzer's index places it (CBM `detect_changes` seeds). */
export interface ChangedSymbol {
  /** Full qualified name, with the analyzer's project prefix. */
  qualifiedName: string;
  label: string;
  /** Relative to the codebase root. */
  file: string;
  startLine?: number;
  endLine?: number;
  /** Why the analyzer counts it changed: `hunk` (a changed line is inside it), `whole_file`, ... */
  reason: string;
}

/** A symbol that calls changed code, though its own code didn't change (CBM `detect_changes` impacted). */
export interface ImpactedSymbol {
  qualifiedName: string;
  label: string;
  /** Relative to the codebase root; empty when the analyzer gives none. */
  file: string;
  /** Hops from the changed symbol: 1 is a direct caller. */
  hop: number;
  /** The symbol it reaches the change through (the changed symbol, or the caller one hop nearer). */
  viaQualifiedName?: string;
  /** The edge it reaches it by (`CALLS`). */
  viaEdge?: string;
}

/**
 * What a git range changed, as the analyzer sees it: the changed symbols and their callers.
 * It says what changed, not whether the index is fresh.
 */
export interface DetectedChanges {
  /** The commit the analyzer diffed from: the merge base of `since` and HEAD. */
  mergeBase: string;
  /** Files the range changed, relative to the codebase root (committed, uncommitted and untracked). */
  changedFiles: string[];
  seeds: ChangedSymbol[];
  impacted: ImpactedSymbol[];
}

/**
 * Result of an index operation
 * Contains counts and metadata from indexing.
 * Failures are signaled by throwing CLIError, not by success: false.
 */
export interface IndexResult {
  git_head: string;
  timestamp: string;
  node_count: number;
  edge_count: number;
}

/**
 * Where an analyzer status was read: set by `dr analyzer status`, so a status that says
 * "not indexed" names the project root and index file it looked at (#1156).
 */
export interface AnalyzerStatusLocation {
  /** The DR project root whose `.dr/analyzers/` was read */
  project_root?: string;
  /** The index-meta.json whose presence means the project is indexed */
  index_meta_path?: string;
}

/**
 * Current status of an analyzer for a project
 * Discriminated union on `indexed` field to enforce index_meta presence when indexed: true
 */
export type AnalyzerStatus = AnalyzerStatusLocation & {
  /** Why the status isn't fresh when the record of the index alone would say it is (#2812) */
  reason?: string;
} & (
    | {
        detected: DetectionResult;
        indexed: true;
        index_meta: IndexMeta;
        fresh: boolean;
        last_indexed?: string;
      }
    | {
        detected: DetectionResult;
        indexed: false;
        index_meta?: never;
        fresh: boolean;
        last_indexed?: string;
      }
  );

/**
 * Session state - tracks which analyzer is currently active
 */
export interface SessionState {
  active_analyzer: string;
  selected_at: string;
}

/**
 * Mapping for a single CBM node label to DR element type
 * Matches the structure in cbm.json nodes_by_label
 */
export interface AnalyzerNodeMapping {
  cbm_label: string;
  dr_layer: string;
  dr_element_type: string;
  confidence: ConfidenceLevel;
  description: string;
  source_reference: {
    provenance: string;
    file: {
      from: string;
    };
    symbol?: {
      from: string;
    };
  };
  dr_element_fields?: Record<
    string,
    {
      name_template?: string;
      template?: string;
      id_source?: string;
      id_transform?: string;
    }
  >;
  verify_role?: string;
  attribute_mappings?: Array<{
    from: string;
    dr_attribute: string;
  }>;
  dr_element_type_promoted?: string;
  promotion_heuristics?: string[];
  evidence_fields?: Record<string, { from: string }>;
  conditions?: Record<string, unknown>;
}

/**
 * Mapping for a single CBM edge type to DR relationship
 * Matches the structure in cbm.json edges_by_type
 */
export interface AnalyzerEdgeMapping {
  cbm_edge: string;
  dr_relationship: string | null;
  confidence: ConfidenceLevel;
  description: string;
  usage: string;
  dr_scope?: string;
  direction?: string;
  /** "invert" when the DR relationship runs opposite to the CBM edge (HANDLES) */
  directionality_transform?: "invert" | "bidirectional" | "symmetric" | null;
  confidence_from_property?: string;
  dr_pattern?: string;
  implementation_note?: string;
  conditions?: Record<string, unknown>;
}

/**
 * Single heuristic rule from the mapping
 */
export interface AnalyzerHeuristic {
  name: string;
  description: string;
  applies_to?: string[];
  parameters?: HeuristicParameters;
  rule?: string;
  confidence_adjustment?: number;
  conditions?: Record<string, unknown>;
}

/**
 * Confidence rubric - threshold ranges for confidence levels
 */
export interface ConfidenceRubric {
  high: {
    min: number;
    max: number;
    description: string;
  };
  medium: {
    min: number;
    max: number;
    description: string;
  };
  low: {
    min: number;
    max: number;
    description: string;
  };
}

/**
 * Filtering rule to exclude mappings
 */
export interface FilteringRule {
  name: string;
  description: string;
  filter_type: string;
  threshold?: number;
  pattern?: string;
  enabled: boolean;
}

/**
 * A service candidate discovered from code analysis
 * Maps to `dr add application service` or similar command arguments
 */
export interface ServiceCandidate {
  /** Suggested DR layer for this service (always "application") */
  suggested_layer: "application";
  /** Suggested element type for this service */
  suggested_element_type: "applicationservice" | "applicationcomponent";
  /** Suggested kebab-case ID fragment for constructing element ID */
  suggested_id_fragment: string;
  /** Suggested name for the service */
  suggested_name: string;
  /** Relative path from project root */
  source_file: string;
  /** Source symbol or identifier where service is defined */
  source_symbol: string;
  /** Fully qualified name of the service */
  qualified_name: string;
  /** List of heuristics that qualified this as a service candidate */
  qualifying_heuristics: string[];
  /** Confidence in the detection (medium or low only) */
  confidence: "medium" | "low";
  /** Number of incoming calls/references */
  fan_in: number;
  /** Number of outgoing calls/references */
  fan_out: number;
}

/**
 * A datastore candidate inferred from code analysis
 */
export interface DatastoreCandidate {
  /** Suggested DR layer for this datastore (always "data-store") */
  suggested_layer: "data-store";
  /** Suggested name for the datastore */
  suggested_name: string;
  /** Array of evidence sources for this datastore inference */
  inferred_from: Array<{
    /** Relative path from project root */
    source_file: string;
    /** Pattern used to match imports (e.g., "mongodb", "pg") */
    import_pattern: string;
    /** Array of function/method call patterns that suggest datastore usage */
    function_patterns: string[];
  }>;
  /** Confidence in the detection (always "low") */
  confidence: "low";
  /** Additional notes about the inference */
  notes: string;
}

/**
 * A node in the call graph
 */
export interface CallGraphNode {
  /** Fully qualified name of the node */
  qualified_name: string;
  /** Relative path from project root */
  source_file: string;
  /** Source symbol or identifier */
  source_symbol: string;
  /** Depth in the call graph (0 = root node) */
  depth: number;
  /** Type of edge (CALLS, HTTP_CALLS, HANDLES) */
  edge_type: "CALLS" | "HTTP_CALLS" | "HANDLES";
}

/**
 * Options for the verify operation
 */
export interface VerifyOptions {
  /** Array of layer names to verify (empty = verify all layers) */
  layers?: string[];
  /** Whether to use changeset view if active (default: true) */
  changesetAware?: boolean;
  /** Optional path to custom ignore file */
  ignoreFilePath?: string;
  /** The model the analyzer has already read for this call, as `Model.load(projectRoot)` reads it, for the engine to use. */
  model?: Model;
}

/**
 * Entry for a matched route/element in verify report
 */
export interface MatchedEntry {
  /** Identifier for the matched entry */
  id: string;
  /** Type of the entry (e.g., "operation") */
  type: string;
  /** Source file where this entry is located */
  source_file: string;
  /** Source symbol */
  source_symbol: string;
  /** Set when it matched a route an API description (an OpenAPI file) declares, not one code here serves. */
  declared_in?: string;
  /** The element's dotted id (`api.operation.get-users`) and name, when the model gives them. */
  path?: string;
  name?: string;
}

/**
 * Entry for routes found in graph but not in model
 */
export interface GraphOnlyEntry {
  /** Identifier for the entry */
  id: string;
  /** HTTP method (GET, POST, etc.) */
  http_method?: string;
  /** HTTP path */
  http_path?: string;
  /** Source file where this route is located */
  source_file: string;
  /** Source symbol */
  source_symbol: string;
  /** Set when the route is declared in an API description (an OpenAPI file), not served by code here. */
  declared_in?: string;
}

/**
 * Entry for elements in model but not found in graph
 */
export interface ModelOnlyEntry {
  /** Identifier for the model element */
  id: string;
  /** Type of the element (e.g., "operation") */
  type: string;
  /** Source file referenced in the model */
  source_file: string;
  /** Source symbol referenced in the model */
  source_symbol: string;
  /** Why it counts as in the model only (its file is gone, its API description no longer declares it). */
  reason?: string;
  /** The element's dotted id (`api.operation.get-users`) and name, when the model gives them. */
  path?: string;
  name?: string;
}

/**
 * Entry for matches that were ignored by rules
 */
export interface IgnoredEntry {
  /** Identifier for the ignored entry */
  id: string;
  /** Type of the entry (route or element) */
  entry_type: "route" | "element";
  /** Reason for ignoring */
  reason: string;
}

/**
 * An API operation the model sources to a file the analyzer didn't index or parsed only in part:
 * a parse gap, not drift.
 */
export interface NotIndexedEntry extends ModelOnlyEntry {
  /** Why the file isn't (fully) in the graph. */
  reason: string;
}

/** One element in a layer's check (codebase_verify beyond the API layer). */
export interface LayerVerifyEntry extends Partial<AtBaseMark> {
  /** The model element's id; for in_graph_only, the id extraction would give it. */
  id: string;
  /** `layer.type`: the model's type, or for in_graph_only the type a Tier 0 rule suggests (`suggested_by`): a suggestion, never a decision. */
  type: string;
  name: string;
  /** Files the code declares it in (matched, in_graph_only) or the model sources it to. */
  files: string[];
  symbol?: string;
  /** For matched: the type a Tier 0 rule suggests (`suggested_by`), when it differs from the model's. Evidence, not drift. */
  code_type?: string;
  /** For suggested_to_check and a matched entry with `code_type`: the rule that suggested the type. Read the code, then decide. */
  suggested_by?: string;
  /** For suggested_to_check and a matched entry with `code_type`: the suggestion, its source and how confident the rule is. */
  suggestion?: { as: string; rule: string; source: string; confidence: string };
  /** For in_model_only, not_indexed and ignored: why. */
  reason?: string;
  /**
   * For a test sketch in_model_only: the tests in its file no element names that are probably it
   * renamed (the one matcher's renamedTitleCandidates, as codebase_extract's candidate delete has them
   * in renamedTo, #2057). Evidence: update the sketch's source symbol if it is one, rather than delete it.
   */
  renamed_to?: Array<{ file: string; symbol: string; why: "near" | "only-unpaired" }>;
  /** With codebase_verify's `since`: a file the entry is in changed (or was deleted) in the range. Evidence of what the range touched. */
  in_range?: true;
}

export interface LayerVerifyRelationship extends Partial<AtBaseMark> {
  source: string;
  predicate: string;
  target: string;
  /** The code-graph edge it comes from, for matched and in_graph_only. */
  edge?: string;
  /** For tests_to_check: why the code graph can't confirm it. For accepted_gaps: the gap's reason. */
  reason?: string;
  /** For accepted_gaps: who decided the connection is absent, when, and in which changeset. */
  gap?: { decidedBy: string; decidedAt: string; changeset: string };
}

export type LayerVerifyBucket = "matched" | "in_graph_only" | "in_model_only" | "not_indexed" | "ignored" | "suggested_to_check";

/**
 * What a layer's check can say. A layer with anything left uncompared is never `in_step` (#2633): a
 * layer none of whose elements could be compared, with nothing found in the code either, was not
 * checked, and one only some of whose elements were compared is at most partial.
 *
 * - `in_step`: every element was compared, at least one, and nothing is in the code only or the model only;
 * - `partial`: nothing differs among what was compared, and some was not compared (elements under
 *   `not_checked` or `not_indexed`, or code entries held out for a stale index), however much;
 * - `drifted`: something is in the code only or in the model only (the buckets say what);
 * - `not_checked`: nothing could be compared (`status_text` and `not_checked` say why, and what
 *   would make it checkable).
 */
export type LayerVerifyStatus = "in_step" | "partial" | "drifted" | "not_checked";

/** Model elements a check could not compare with the code, for one reason. */
export interface NotCheckedGroup {
  /** Why they could not be checked. */
  reason: string;
  /** What would make them checkable, when something would. */
  to_check?: string;
  count: number;
  /**
   * Their ids. The report holds every one; codebase_verify returns them a page at a time (the
   * group's `count` is always all of them).
   */
  ids: string[];
  /**
   * For duplicate test case sketches: a sketch's id to the id of the sketch that already pairs its
   * case. Holds only ids in `ids`, so it is paged with them.
   */
  duplicate_of?: Record<string, string>;
}

/** How much of a layer a check covered. */
export interface LayerVerifyCoverage {
  /** Model elements of the types the check covers. */
  model_elements: number;
  /** Of those, compared with the code: matched, or in the model only. */
  checked: number;
  /** Of those, not compared: no source reference, a file the check doesn't read, a file not indexed. */
  not_checked: number;
  /** What the check found in the code: matched, or in the code only (ignored entries left out). */
  code_entries: number;
}

/** One layer's verification, in the API check's buckets plus not_indexed. */
export interface LayerVerifyReport {
  layer: string;
  /** Checked and in step, partly checked with no differences, drifted, or not checked. */
  status: LayerVerifyStatus;
  /** The status in a sentence: what was compared, what differs, and what was not checked and why. */
  status_text: string;
  coverage: LayerVerifyCoverage;
  /** The model elements that could not be compared, by reason. Absent when every one was. */
  not_checked?: NotCheckedGroup[];
  /** What the check compares. */
  checks: string;
  /** `ignored` (what .dr-verify-ignore.yaml covers) is present only when a rule covered something. */
  buckets: Record<Exclude<LayerVerifyBucket, "ignored" | "suggested_to_check">, LayerVerifyEntry[]> & {
    ignored?: LayerVerifyEntry[];
    /**
     * Symbols in the code that a Tier 0 rule or the node mapping suggests are elements the model has
     * no element for (#1579): the rule's suggestion, never the agent's decision, so never a gap or
     * drift and never counted against the status. Each carries `suggested_by` and `suggestion`. Absent when none.
     */
    suggested_to_check?: LayerVerifyEntry[];
  };
  /** For the testing layer: the matched test cases' tests relationships. */
  relationships?: {
    matched: LayerVerifyRelationship[];
    in_graph_only: LayerVerifyRelationship[];
    /**
     * The model's tests links the code graph can't confirm. Not drift and never accepted away: for
     * the agent to check (see `tests_to_check_note`). They don't count against the layer's status.
     */
    tests_to_check: LayerVerifyRelationship[];
    /**
     * Links the code graph shows only by inference (the test file's name, or calls through a symbol a decision
     * rejected). For the agent to check: not drift, and not counted against the layer's status (#2178).
     */
    inferred_to_check?: LayerVerifyRelationship[];
    /**
     * Links the code shows that an accepted gap on the test case says are absent (#1469). Listed
     * with the gap's reason so the agent can see its earlier decision; not a difference to resolve.
     */
    accepted_gaps?: LayerVerifyRelationship[];
    /**
     * Links the code shows that a kept relationship rule or a recorded rejection leaves out, each with why (#2821).
     * The agent's earlier decision, listed so it can be re-read; not a difference.
     */
    ignored?: LayerVerifyRelationship[];
  };
  /** What checking `relationships.tests_to_check` means. Present when that list is not empty. */
  tests_to_check_note?: string;
  /** What checking `relationships.inferred_to_check` means. Present when that list is not empty. */
  inferred_to_check_note?: string;
  summary: {
    matched_count: number;
    /** In the code, not the model. */
    gap_count: number;
    /** In the model, not found in the code: drift. */
    drift_count: number;
    /** In the model, sourced to files the analyzer didn't (fully) index: not drift. */
    not_indexed_count: number;
    /** Elements of the checked types with no source file: nothing to compare. */
    elements_without_source_ref: number;
    /** Elements of the checked types sourced to files this check doesn't read, or that extraction can't produce. */
    elements_not_checked: number;
    /** In the code only or the model only, but covered by .dr-verify-ignore.yaml. */
    ignored_count?: number;
    /** Symbols a rule suggests are elements the model lacks: for the agent to check, not a gap (see `buckets.suggested_to_check`). */
    suggested_to_check_count?: number;
    relationships?: { matched_count: number; gap_count: number; drift_count: number; tests_to_check_count?: number; inferred_to_check_count?: number; ignored_count?: number };
  };
}

/**
 * Summary statistics for verify report
 */
export interface VerifySummary {
  /** Number of routes matched to model elements */
  matched_count: number;
  /** Number of routes found in graph only (gaps in model) */
  gap_count: number;
  /** Number of elements found in model only (drift from model) */
  drift_count: number;
  /** Number of entries ignored by rules */
  ignored_count: number;
  /** Total graph entries analyzed */
  total_graph_entries: number;
  /** Total elements in the API layer (all elements, regardless of source attribution) */
  total_model_entries: number;
  /** Elements excluded from drift detection because they have no source_reference.
   *  These are documentation-only elements with no code linkage. */
  elements_without_source_ref: number;
  /**
   * Operations with a source reference that still could not be compared: sourced to a file the
   * analyzer reads no route from (a document that is not an API description, a code file whose
   * routes it can't read). Not drift, and not missing source data.
   */
  elements_not_checked?: number;
  /** Operations sourced to files the analyzer didn't index or parsed only in part (not drift). */
  not_indexed_count?: number;
}

/**
 * Changeset context information in verify report
 * Discriminated union to prevent impossible states like active_changeset: "cs-1" with verified_against: "base_model"
 */
export type VerifyChangesetContext =
  | {
      /** ID of the active changeset */
      active_changeset: string;
      /** Report was verified against changeset view */
      verified_against: "changeset_view";
    }
  | {
      /** No active changeset */
      active_changeset: null;
      /** Report was verified against base model */
      verified_against: "base_model";
    };

/**
 * Buckets of categorized entries from verify operation
 */
export interface VerifyBuckets {
  /** Routes matched to model elements */
  matched: MatchedEntry[];
  /** Routes found in graph only */
  in_graph_only: GraphOnlyEntry[];
  /** Elements in model only */
  in_model_only: ModelOnlyEntry[];
  /** Entries ignored by rules */
  ignored: IgnoredEntry[];
  /** Operations sourced to files the analyzer didn't index or parsed only in part: not drift. */
  not_indexed?: NotIndexedEntry[];
  /** Operations that could not be compared with the code, by reason: not drift, and not in step. */
  not_checked?: NotCheckedGroup[];
}

/**
 * Detailed verification report for a project
 *
 * This is a public API contract consumed by the dr MCP codebase_verify tool and /dr-extract.
 * Treat as stable from issue #654 forward.
 */
export interface VerifyReport {
  /** ISO 8601 timestamp when report was generated */
  generated_at: string;
  /** Absolute path to the project root */
  project_root: string;
  /** Name of the analyzer used */
  analyzer: string;
  /** ISO 8601 timestamp when analyzer was indexed */
  analyzer_indexed_at: string;
  /** Changeset context information */
  changeset_context: VerifyChangesetContext;
  /** The layers compared with the code: a layer whose check failed, or whose status is `not_checked`, is not among them. */
  layers_verified: string[];
  /** Buckets of categorized entries */
  buckets: VerifyBuckets;
  /** Summary statistics */
  summary: VerifySummary;
  /** Actionable hints for resolving gaps or drift, present when issues are detected */
  hints?: string[];
  /**
   * Every verified layer in the same buckets plus not_indexed, the API layer's included (the
   * top-level buckets and summary stay the API layer's).
   */
  layers?: LayerVerifyReport[];
  /** Requested layers whose check failed, with why; the others' results stand. */
  layers_not_verified?: Array<{ layer: string; reason: string }>;
  /** The recorded rejections this report applied, and where they were read from. */
  rejections?: VerifyRejections;
  /** The project's kept extraction rules this report applied (documentation-robotics/extraction-rules.yaml). */
  rules?: VerifyRules;
}

/**
 * The project's kept extraction rules, as a verification applied them (#1414): committed with the
 * model, so every checkout applies the same ones, as codebase_extract does.
 */
export interface VerifyRules {
  /** The rules file, relative to the project root. */
  file: string;
  /** Rules read from it. */
  read: number;
  /** Per verified layer, how many entries a rule kept out of "in the code only" (listed under that layer's `ignored`). */
  applied: Record<string, number>;
  /** Set when the file exists and could not be used: no rule was applied. */
  error?: string;
  /** What this means for the reader, in a sentence. */
  note: string;
}

/**
 * The "not an element" decisions codebase_extract recorded, as a verification used them. They live
 * under `.dr/`, which git ignores: two checkouts of one commit can hold different decisions and so
 * give different results, and this says which a report had.
 */
export interface VerifyRejections {
  /** The decisions file, relative to the project root. */
  file: string;
  /** Whether the file exists in this checkout. */
  found: boolean;
  /** Decisions read: symbols recorded as not elements, and relationships recorded as not relationships. */
  recorded: { elements: number; relationships: number };
  /** Per verified layer, how many entries a recorded rejection kept out of "in the code only" (they are listed under that layer's `ignored`). */
  applied: Record<string, number>;
  /** Set when the file exists and could not be read: no rejection was applied. */
  error?: string;
  /** What this means for the reader, in a sentence. */
  note: string;
}
