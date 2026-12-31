/**
 * AnalyzerBackend interface
 *
 * Contract for all analyzer implementations. Each backend handles:
 * - Detection of analyzer binaries and MCP registration
 * - Project indexing and freshness tracking
 * - Querying the analyzer for specific evidence (endpoints, services, etc.)
 *
 * This is a pure TypeScript interface (not an abstract class) because
 * each analyzer has wholly different detection and protocol logic.
 */

import type {
  AnalyzerStatus,
  DetectionResult,
  DetectedChanges,
  EndpointCandidate,
  IndexResult,
  ServiceCandidate,
  DatastoreCandidate,
  CallGraphNode,
  VerifyOptions,
  VerifyReport,
} from "./types.js";
import type { ClassifyOptions, ClassifyReport } from "./cards/classify.js";
import type { ExtractOptions, ExtractionGraph } from "./cards/extract.js";

/**
 * Optional codebase root configuration for analyzer operations
 *
 * Used to distinguish 'where model metadata lives' (projectRoot)
 * from 'where source code lives' (codebaseRoot). When codebaseRoot
 * is omitted, implementations default to projectRoot.
 */
export interface AnalyzerCodebaseOptions {
  /**
   * Absolute path to the codebase root for code analysis operations
   * (e.g., indexing, git operations, CBM queries). When omitted,
   * defaults to projectRoot.
   */
  codebaseRoot?: string;
}

import type { CallPathPair, SymbolLines } from "./call-path.js";
import type { CardGraph } from "./cards/types.js";

export interface AnalyzerBackend {
  /**
   * Unique identifier for this analyzer
   */
  readonly name: string;

  /**
   * Human-readable display name for this analyzer
   */
  readonly displayName: string;

  /**
   * Check if the analyzer is installed and functional
   *
   * @param projectRoot Optional absolute path to the project root (for MCP registration check)
   * @returns Detection result with binary path, version, and MCP registration status
   */
  detect(projectRoot?: string): Promise<DetectionResult>;

  /**
   * Get the current status of the analyzer for a project
   *
   * @param projectRoot Absolute path to the project root
   * @param options Optional codebase configuration
   * @returns Current status including detection, index state, and freshness
   */
  status(projectRoot: string, options?: AnalyzerCodebaseOptions): Promise<AnalyzerStatus>;

  /**
   * Whether the analyzer still holds an index of the codebase: DR's metadata records that a run indexed
   * it, not that the analyzer still has it (#2812). One cheap call. Optional.
   *
   * @throws CLIError when the analyzer is not installed or does not answer
   */
  holdsIndex?(projectRoot: string, options?: AnalyzerCodebaseOptions): Promise<boolean>;

  /**
   * Index a project or update the index
   *
   * @param projectRoot Absolute path to the project root
   * @param options Optional configuration (force flag, how long to wait for the analyzer's
   *   index call in milliseconds, and codebase options)
   * @returns Index result with counts and metadata
   */
  index(
    projectRoot: string,
    options?: { force?: boolean; timeoutMs?: number } & AnalyzerCodebaseOptions
  ): Promise<IndexResult>;

  /**
   * Query for API endpoints/routes in the indexed project
   *
   * @param projectRoot Absolute path to the project root
   * @param options Optional codebase configuration
   * @returns Array of endpoint candidates with confidence and source info
   */
  endpoints(projectRoot: string, options?: AnalyzerCodebaseOptions): Promise<EndpointCandidate[]>;

  /**
   * Execute a raw query against the analyzer's graph
   *
   * The query format is analyzer-specific (Cypher for CBM, GraphQL for others, etc.)
   * The backend interprets the language based on its capabilities.
   *
   * @param projectRoot Absolute path to the project root
   * @param rawQuery Query string in the analyzer's native language
   * @param options Optional codebase configuration
   * @returns Query results (structure depends on analyzer)
   */
  query(projectRoot: string, rawQuery: string, options?: AnalyzerCodebaseOptions): Promise<unknown>;

  /**
   * Query for services/components in the indexed project
   *
   * @param projectRoot Absolute path to the project root
   * @param options Optional codebase configuration
   * @returns Array of service candidates with confidence and heuristic evidence
   */
  services(projectRoot: string, options?: AnalyzerCodebaseOptions): Promise<ServiceCandidate[]>;

  /**
   * Query for datastores/databases inferred from code analysis
   *
   * @param projectRoot Absolute path to the project root
   * @param options Optional codebase configuration
   * @returns Array of datastore candidates with inference evidence
   */
  datastores(projectRoot: string, options?: AnalyzerCodebaseOptions): Promise<DatastoreCandidate[]>;

  /**
   * Query for callers of a specific function or symbol
   *
   * @param projectRoot Absolute path to the project root
   * @param symbol Fully qualified symbol name to find callers of
   * @param depth Maximum depth for call graph traversal (default: 3, max: 10)
   * @param options Optional codebase configuration
   * @returns Array of call graph nodes representing callers
   */
  callers(
    projectRoot: string,
    symbol: string,
    depth?: number,
    options?: AnalyzerCodebaseOptions
  ): Promise<CallGraphNode[]>;

  /**
   * Query for callees of a specific function or symbol
   *
   * @param projectRoot Absolute path to the project root
   * @param symbol Fully qualified symbol name to find callees of
   * @param depth Maximum depth for call graph traversal (default: 3, max: 10)
   * @param options Optional codebase configuration
   * @returns Array of call graph nodes representing callees
   */
  callees(
    projectRoot: string,
    symbol: string,
    depth?: number,
    options?: AnalyzerCodebaseOptions
  ): Promise<CallGraphNode[]>;

  /**
   * Verify that graph-discovered routes align with model endpoints
   *
   * Compares routes found by analyzer with API operations defined in the model,
   * producing buckets of matched, in_graph_only, in_model_only, and ignored entries.
   *
   * @param projectRoot Absolute path to the project root
   * @param options Verification options (layer filtering, changeset awareness, ignore file, codebase root)
   * @returns Detailed verification report with buckets and summary statistics
   */
  verify(projectRoot: string, options: VerifyOptions & AnalyzerCodebaseOptions): Promise<VerifyReport>;

  /**
   * Tier-0 classification: build a card for each candidate symbol and apply the analyzer's
   * Tier-0 rules (no model calls). Optional; analyzers without rules don't implement it.
   *
   * @param projectRoot Absolute path to the project root
   * @param options Label, file and limit filters, and the codebase root
   * @returns Per-symbol outcomes and a summary
   * @throws CLIError if the project is not indexed
   */
  classify?(projectRoot: string, options?: ClassifyOptions & AnalyzerCodebaseOptions): Promise<ClassifyReport>;

  /**
   * Read what extraction needs (`codebase_extract`): a card and Tier-0 outcome for each candidate
   * symbol in scope, the mapped edges touching them, and the symbols of the files asked about.
   * Read-only, no model calls. Optional; analyzers without Tier-0 rules don't implement it.
   *
   * @throws CLIError if the project is not indexed
   */
  extract?(projectRoot: string, options?: ExtractOptions & AnalyzerCodebaseOptions): Promise<ExtractionGraph>;

  /**
   * Runs `read` over the code graph (read-only) and returns its result (changeset_verify against the
   * code, #1465). Optional.
   *
   * @throws CLIError if the project is not indexed
   */
  withCodeGraph?<T>(projectRoot: string, read: (graph: CardGraph) => Promise<T>, options?: AnalyzerCodebaseOptions): Promise<T>;

  /**
   * For each pair of code symbols, a path of calls between them in the code graph (`file#symbol` per
   * step), or null when none is found within a few hops (changeset_verify, #1464). Optional.
   *
   * @throws CLIError if the project is not indexed
   */
  callPaths?(
    projectRoot: string,
    pairs: ReadonlyArray<CallPathPair>,
    options?: AnalyzerCodebaseOptions
  ): Promise<Array<string[] | null>>;

  /**
   * Optional: the routes the code serves or a description declares, each a file and its `METHOD /path`, read as
   * verify() reads them (#2930). Throws when the project is not indexed.
   */
  codeRoutes?(projectRoot: string, options?: AnalyzerCodebaseOptions): Promise<Array<{ file: string; symbol: string }>>;

  /**
   * The symbols the code graph holds in each of some files, with their lines (changeset_verify places a lead
   * against the lines a range changed, #2605). A file the graph has nothing for maps to an empty list. Optional.
   *
   * @throws CLIError if the project is not indexed
   */
  symbolLines?(projectRoot: string, files: ReadonlyArray<string>, options?: AnalyzerCodebaseOptions): Promise<Map<string, SymbolLines[]>>;

  /**
   * What a git range changed, from the index: the symbols it changed and their callers
   * (`codebase_extract` with `since`). It answers what changed, not whether the index is fresh.
   * Optional; without it extraction maps the range's changed lines to cards itself.
   *
   * @throws CLIError when the analyzer can't answer (not indexed, unknown ref, no such tool)
   */
  detectChanges?(projectRoot: string, options: { since: string; timeoutMs?: number } & AnalyzerCodebaseOptions): Promise<DetectedChanges>;
}
