/**
 * Analyzer Commands - CLI surface for analyzer discovery, status, indexing, and querying
 *
 * Implements twelve subcommands:
 * - discover: Scan for installed analyzers and select active analyzer
 * - status: Report analyzer detection and project index state
 * - index: Index the current project with the active analyzer
 * - endpoints: List discovered API endpoints from indexed project
 * - services: Query for services/components in the indexed project
 * - datastores: Query for datastores/databases inferred from code analysis
 * - callers: Query for callers of a specific function or symbol
 * - callees: Query for callees of a specific function or symbol
 * - query: Execute a raw query against the analyzer's graph
 * - verify: Verify that graph-discovered routes align with model endpoints
 * - classify: Tier-0 classification, then Tier 1 when the checkout opted in (no network with --tier0-only)
 * - tier1: the Tier-1 opt-in, spend and cache (analyzer-tier1.ts)
 */

import { Command, Option } from "commander";
import { analyzerChanged } from "../analyzers/version.js";
import { compareSpecVersions } from "../utils/spec-version.js";
import { intro, outro, select, isCancel } from "@clack/prompts";
import ansis from "ansis";
import { promises as fs } from "fs";
import * as path from "path";
import { AnalyzerRegistry } from "../analyzers/registry.js";
import { MappingLoader } from "../analyzers/mapping-loader.js";
import { InitTimeoutConfigError } from "../analyzers/stdio-client.js";
import {
  readSession,
  writeSession,
  writeStatus,
  readIndexMeta,
  indexMetaPath,
} from "../analyzers/session-state.js";
import { CLIError, ModelNotFoundError, ErrorCategory, categorizeError } from "../utils/errors.js";
import { findProjectRoot } from "../utils/project-paths.js";
import { noAnalyzerSelectedStatus, noUsableAnalyzersReport, performDiscover } from "./discover-logic.js";
import {
  analyzerUnavailableError,
  getAnalyzerBackend,
  resolveAnalyzerName,
  splitVerifyLayers,
  indexDoubt,
} from "../analyzers/active-analyzer.js";
import { finishIndexJob, INDEX_JOB_TIMEOUT_MS, markIndexJobPhase } from "../analyzers/index-job.js";
import { fillAfterIndex, tier1FillMarker } from "../analyzers/index-job-fill.js";
import { formatVerifyReport } from "../export/verify-formatters.js";
import { Model } from "../core/model.js";
import type { SessionState, AnalyzerStatus, IndexMeta } from "../analyzers/types.js";
import type { ClassifyReport } from "../analyzers/cards/classify.js";
import { classifyReportWithTier1, preSendNotice, tier1ForClassify, type Tier1ClassifyReport } from "../analyzers/classifier/index.js";
import { bundledSpecVersion, compareSnapshots, readSnapshots, recordSnapshot, snapshotOf, type SuggestionDrift } from "../analyzers/suggestion-drift.js";
import { gitHead } from "../analyzers/cross-model.js";
import { tier1Commands } from "./analyzer-tier1.js";

/**
 * The project's index metadata from `analyzerName`, read from the same file `dr analyzer status`
 * reports. Throws "Project not indexed", naming the project root and that file, when there is none.
 */
async function requireIndexMeta(projectRoot: string, analyzerName: string): Promise<IndexMeta> {
  const meta = await readIndexMeta(projectRoot, analyzerName);
  if (!meta) {
    throw new CLIError(`Project not indexed: ${projectRoot}`, ErrorCategory.USER, [
      `No index metadata at ${indexMetaPath(projectRoot, analyzerName)}`,
      "Run `dr analyzer index` first",
    ]);
  }
  return meta;
}

/**
 * Register all analyzer subcommands
 */
export function analyzerCommands(program: Command): void {
  const analyzer = program.command("analyzer").description("Manage analyzer discovery and indexing");

  /**
   * Discover subcommand - scan for installed analyzers
   *
   * Iterates through all registered analyzers, detects which are installed,
   * and prompts for selection if needed. Persists selection to session.json.
   */
  analyzer
    .command("discover")
    .description("Discover and select an analyzer")
    .option("--json", "Output as JSON")
    .option("--reselect", "Force re-selection even if analyzer already selected")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer discover                    # Scan and select analyzer
  $ dr analyzer discover --reselect         # Force re-selection
  $ dr analyzer discover --json             # Output discovery results as JSON`
    )
    .action(async (options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Resolve project root for consistent session state path
        const projectRoot = (await findProjectRoot()) || process.cwd();

        // Initialize registry
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();

        // Check if session already exists and not reselecting
        if (!options.reselect) {
          const session = await readSession(projectRoot);
          if (session) {
            if (jsonMode) {
              // JSON mode: return discovery results with existing session as selected
              const analyzerNames = await registry.getAnalyzerNames();
              const analyzerOptions: any[] = [];

              for (const name of analyzerNames) {
                try {
                  const backend = await registry.getAnalyzer(name);
                  if (!backend) continue;
                  const detection = await backend.detect();
                  const mapper = await MappingLoader.load(name);
                  const metadata = mapper.getAnalyzerMetadata();
                  analyzerOptions.push({ backend, detection, metadata });
                } catch (error) {
                  // A bad DR_CBM_INIT_TIMEOUT_MS is the user's to fix, not a missing analyzer.
                  if (error instanceof InitTimeoutConfigError) throw error;
                  // Log error but continue discovering other analyzers
                  const errorMsg = error instanceof Error ? error.message : String(error);
                  console.error(`Failed to discover analyzer "${name}": ${errorMsg}`);
                }
              }

              const installed = analyzerOptions.filter((a) => a.detection.installed);
              const discoveryResult: any = {
                found: analyzerOptions.map((a) => ({
                  name: a.backend.name,
                  display_name: a.backend.displayName,
                  description: a.metadata?.description || "",
                  homepage: a.metadata?.homepage || "",
                  installed: a.detection.installed,
                  ...(!a.detection.installed && a.detection.error ? { error: a.detection.error } : {}),
                })),
                installed_count: installed.length,
                selected: session.active_analyzer,
              };

              console.log(JSON.stringify(discoveryResult, null, 2));
              return;
            } else {
              // Text mode: show message and return
              console.log(
                ansis.green(`✓ Using analyzer: ${session.active_analyzer} (use --reselect to change)`)
              );
              return;
            }
          }
        }

        // Run core discover logic
        const discoverResult = await performDiscover(registry, {
          json: jsonMode,
          reselect: options.reselect,
          isTTY: process.stdin.isTTY,
        });

        const { discoveryResult, installed, analyzerOptions, selectedAnalyzer, shouldWriteSession } = discoverResult;

        // JSON output mode
        if (jsonMode) {
          // Only write session if an analyzer was actually selected
          // (selectedAnalyzer is only set if analyzers are installed)
          if (selectedAnalyzer && shouldWriteSession) {
            const state: SessionState = {
              active_analyzer: selectedAnalyzer,
              selected_at: new Date().toISOString(),
            };
            await writeSession(state, projectRoot);
            discoveryResult.selected = selectedAnalyzer;
          }

          console.log(JSON.stringify(discoveryResult, null, 2));
          return;
        }

        // Text output mode - show all analyzers with install status
        if (installed.length === 0) {
          intro(ansis.blue("📊 Analyzer Discovery"));
          console.log("");
          const report = noUsableAnalyzersReport(analyzerOptions);
          console.log(ansis.yellow(report.heading));
          console.log("");

          for (const entry of report.entries) {
            const status = entry.error ? ` ${ansis.red(`could not be started: ${entry.error}`)}` : "";
            console.log(`  ${ansis.bold(entry.name)} ${ansis.dim(`(${entry.homepage})`)}${status}`);
          }

          console.log("");
          for (const hint of report.hints.slice(0, -1)) console.log(ansis.dim(hint));
          outro(ansis.dim(report.hints[report.hints.length - 1]));

          return;
        }

        // Prompt for selection
        intro(ansis.blue("📊 Analyzer Selection"));

        if (process.stdin.isTTY) {
          const selectedName = await select({
            message: "Select an analyzer",
            options: installed.map((a) => ({
              value: a.backend.name,
              label: a.backend.displayName,
              hint: a.metadata?.description || "",
            })),
          });

          if (isCancel(selectedName)) {
            outro(ansis.dim("Cancelled"));
            return;
          }

          // Write session
          const state: SessionState = {
            active_analyzer: selectedName as string,
            selected_at: new Date().toISOString(),
          };
          await writeSession(state, projectRoot);

          outro(
            ansis.green(
              `✓ Selected analyzer: ${selectedName} (saved to .dr/analyzers/session.json)`
            )
          );
        } else {
          // Non-TTY: auto-select first installed analyzer
          if (selectedAnalyzer) {
            const state: SessionState = {
              active_analyzer: selectedAnalyzer,
              selected_at: new Date().toISOString(),
            };
            await writeSession(state, projectRoot);

            console.log(
              ansis.green(`✓ Selected analyzer: ${selectedAnalyzer} (non-interactive mode)`)
            );
            outro(ansis.dim("Saved to .dr/analyzers/session.json"));
          }
        }
      } catch (error) {
        if (error instanceof CLIError) throw error;

        const category = categorizeError(error);
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          category
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Status subcommand - report analyzer detection and project index state
   */
  analyzer
    .command("status")
    .description("Check analyzer detection and project index status")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer status              # Show status of active analyzer
  $ dr analyzer status --name cbm   # Show status of specific analyzer
  $ dr analyzer status --json       # Output as JSON`
    )
    .action(async (options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Resolve project root for consistent session state path
        const projectRoot = (await findProjectRoot()) || process.cwd();

        // Resolve analyzer name
        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            // JSON mode answers the state; text mode says what to run (#2015).
            if (jsonMode) {
              const registry = AnalyzerRegistry.getInstance();
              await registry.initialize();
              const { discoveryResult } = await performDiscover(registry, { json: true, isTTY: false });
              console.log(JSON.stringify(noAnalyzerSelectedStatus(discoveryResult.found), null, 2));
              return;
            }
            throw new CLIError("No analyzer selected. Run `dr analyzer discover` first.", ErrorCategory.USER);
          }
          analyzerName = session.active_analyzer;
        }

        // Get analyzer
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);

        if (!backend) {
          throw new CLIError(
            `Analyzer not found: ${analyzerName}`,
            ErrorCategory.NOT_FOUND,
            ["Check the analyzer name with `dr analyzer discover`"]
          );
        }

        // Get status (use project root from findProjectRoot for backend operations)
        const actualProjectRoot = await findProjectRoot();
        let status: AnalyzerStatus;
        if (actualProjectRoot) {
          // Load model to get codebase root
          const model = await Model.load(actualProjectRoot);
          status = {
            ...(await backend.status(actualProjectRoot, { codebaseRoot: model.codebaseRoot })),
            project_root: actualProjectRoot,
            index_meta_path: indexMetaPath(actualProjectRoot, analyzerName),
          };
          // The record says a run indexed the project, not that the analyzer still has it (#2812)
          // An analyzer that isn't installed can't be asked either, which is not "fresh".
          const doubt = status.indexed
            ? await indexDoubt(backend, actualProjectRoot, { codebaseRoot: model.codebaseRoot })
            : undefined;
          if (doubt) {
            const { index_meta, ...rest } = status as Extract<AnalyzerStatus, { indexed: true }>;
            status =
              doubt.held === false
                ? { ...rest, indexed: false, fresh: false, reason: doubt.reason }
                : { ...rest, index_meta, fresh: false, reason: doubt.reason };
          }
        } else {
          const detected = await backend.detect();
          status = {
            detected,
            indexed: false,
            fresh: false,
          } as AnalyzerStatus;
        }

        // JSON output
        if (jsonMode) {
          console.log(JSON.stringify(status, null, 2));
          if (actualProjectRoot) {
            await writeStatus(status, actualProjectRoot, analyzerName);
          }
          return;
        }

        // Text output
        console.log("");
        console.log(ansis.bold("Analyzer Status"));
        console.log(ansis.dim("─".repeat(40)));

        console.log(
          `Installed: ${status.detected.installed ? ansis.green("✓ Yes") : ansis.red("✗ No")}`
        );

        if (status.detected.binary_path) {
          console.log(`Binary: ${ansis.dim(status.detected.binary_path)}`);
        }

        if (!status.detected.installed && status.detected.error) {
          console.log(`Problem: ${ansis.yellow(status.detected.error)}`);
        }

        if (status.detected.version) {
          console.log(`Version: ${ansis.dim(status.detected.version)}`);
        }

        // Only show MCP and contract info if analyzer is installed
        if (status.detected.installed) {
          console.log(
            `MCP Registered: ${status.detected.mcp_registered ? ansis.green("✓ Yes") : ansis.yellow("✗ No")}`
          );

          console.log(
            `Contract Valid: ${status.detected.contract_ok ? ansis.green("✓ Yes") : ansis.yellow("✗ No")}`
          );
        }

        if (actualProjectRoot) {
          // Name the root and index file, so a status read in another root can't pass for this one
          console.log(`Project root: ${ansis.dim(actualProjectRoot)}`);
          console.log(`Index: ${ansis.dim(indexMetaPath(actualProjectRoot, analyzerName))}`);
          console.log(
            `Indexed: ${status.indexed ? ansis.green("✓ Yes") : ansis.yellow("✗ No")}`
          );

          if (status.indexed) {
            const { analyzer_version: builtBy, analyzer_path: builtAt } = status.index_meta;
            const changed = status.detected.installed && analyzerChanged(status.index_meta, status.detected);
            // Indexing again with an older analyzer than the index's is a downgrade: not to be forced (#2688).
            const older = changed && compareSpecVersions(status.detected.version!, builtBy!) < 0;
            console.log(
              `Fresh: ${status.fresh ? ansis.green("✓ Yes") : ansis.yellow(status.reason || older ? "✗ No" : "✗ No (use --force to reindex)")}`
            );
            if (status.reason) {
              console.log(ansis.yellow(`Why: ${status.reason}`));
            }

            if (status.last_indexed) {
              console.log(`Last indexed: ${ansis.dim(status.last_indexed)}`);
            }
            if (builtBy) {
              console.log(`Indexed with: ${ansis.dim(builtAt ? `${builtBy} (${builtAt})` : builtBy)}`);
            }
            if (changed) {
              console.log(
                ansis.yellow(
                  `This dr runs: ${status.detected.version} (${status.detected.binary_path})` +
                    (older ? ", an older version: indexing would rebuild with it, so check your PATH first" : ", so indexing rebuilds with it")
                )
              );
            }
          } else {
            if (status.reason) {
              console.log(ansis.yellow(`Why: ${status.reason}`));
            }
            console.log(ansis.dim("Run `dr analyzer index` to index the project"));
          }
        }

        console.log("");

        // Write status file
        if (actualProjectRoot) {
          await writeStatus(status, actualProjectRoot, analyzerName);
        }
      } catch (error) {
        if (error instanceof CLIError) throw error;

        const category = categorizeError(error);
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          category
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Index subcommand - index the current project
   */
  analyzer
    .command("index")
    .description("Index the current project with the analyzer")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--force", "Force re-indexing even if index is fresh")
    .addOption(
      new Option("--job <id>", "Record the run in .dr/analyzers/index-job.json (set by codebase_index)").hideHelp()
    )
    .addOption(
      new Option("--no-tier1-fill", "With --job: no Tier-1 cache fill after the index (codebase_index with tier1: false)").hideHelp()
    )
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer index              # Index with active analyzer
  $ dr analyzer index --force      # Force re-index
  $ dr analyzer index --name cbm   # Index with specific analyzer

With codebase-memory-mcp (cbm), each run keeps /documentation-robotics/ and /.dr/ out of the
index through a .cbmignore at the codebase root. With none there, DR writes its own and hides it
from git through the repository's local exclude (.git/info/exclude), so the working tree is
unchanged and there is nothing to commit. A .cbmignore you track is never edited: the run warns
with the lines it lacks (a folder you negate with ! is your choice).`
    )
    .action(async (options) => {
      // Set when codebase_index runs this command in the background: record how the run ends.
      const jobId: string | undefined = options.job;
      let projectRoot: string | null = null;
      try {
        // Find project root - required for indexing
        projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Resolve analyzer name
        const analyzerName = await resolveAnalyzerName(projectRoot, options.name);

        // Get analyzer
        const backend = await getAnalyzerBackend(analyzerName, [
          "Check the analyzer name with `dr analyzer discover`",
        ]);

        // Check if installed
        const detection = await backend.detect();
        if (!detection.installed) {
          throw await analyzerUnavailableError(analyzerName, detection);
        }

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Index the project
        if (jobId) await markIndexJobPhase(projectRoot, jobId, "indexing");
        console.log(`Indexing project with ${analyzerName}...`);
        const result = await backend.index(projectRoot, {
          force: options.force,
          codebaseRoot: model.codebaseRoot,
          // A background run has no caller waiting on it: give a large codebase the time it needs.
          ...(jobId ? { timeoutMs: INDEX_JOB_TIMEOUT_MS } : {}),
        });
        // codebase_index's job, when the checkout opted in to Tier 1, goes on with the cache fill
        // (TIER1_DESIGN.md section 4.4). The record says so in the same write that marks the
        // index done, so no reader sees a done job with no fill while this process goes on to
        // fill (a new run would then start a second, untracked fill).
        const fillMarker =
          jobId && options.tier1Fill !== false && backend.classify ? tier1FillMarker(projectRoot, analyzerName) : null;
        if (jobId) await finishIndexJob(projectRoot, jobId, { result, ...(fillMarker ? { tier1: fillMarker } : {}) });

        console.log(ansis.green(`✓ Indexing complete`));
        console.log(`  Nodes: ${result.node_count}`);
        console.log(`  Edges: ${result.edge_count}`);
        console.log(`  Git HEAD: ${result.git_head}`);

        // codebase_index's job, when the checkout opted in to Tier 1: the cache fill, as the
        // `classifying` phase (TIER1_DESIGN.md section 4.4). The index is done and recorded
        // already; nothing the fill does fails it.
        if (jobId && fillMarker && backend.classify) {
          const classify = backend.classify.bind(backend);
          const root = projectRoot;
          await fillAfterIndex({
            projectRoot: root,
            jobId,
            analyzer: analyzerName,
            ...(model.codebaseRoot ? { codebaseRoot: model.codebaseRoot } : {}),
            classify: () => classify(root, { codebaseRoot: model.codebaseRoot, includeCards: true }),
            marked: true,
            // The job log: provider and model only, never a key or an account id.
            log: (line) => console.log(line),
          });
        }
      } catch (error) {
        if (jobId) {
          await finishIndexJob(projectRoot ?? process.cwd(), jobId, { error: describeJobError(error) }).catch(
            () => undefined
          );
        }
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          ErrorCategory.SYSTEM
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Endpoints subcommand - list API endpoints from indexed project
   */
  analyzer
    .command("endpoints")
    .description("List the API endpoint candidates the analyzer found in the indexed project (suggestions: read the code, then decide)")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer endpoints              # List endpoints from active analyzer
  $ dr analyzer endpoints --json       # Output as JSON
  $ dr analyzer endpoints --name cbm   # List endpoints from specific analyzer`
    )
    .action(async (options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Find project root
        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Resolve analyzer name
        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            throw new CLIError(
              "No analyzer selected. Run `dr analyzer discover` first.",
              ErrorCategory.USER
            );
          }
          analyzerName = session.active_analyzer;
        }

        // Get analyzer
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);

        if (!backend) {
          throw new CLIError(
            `Analyzer not found: ${analyzerName}`,
            ErrorCategory.NOT_FOUND
          );
        }

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Check if project is indexed
        const status = await backend.status(projectRoot, { codebaseRoot: model.codebaseRoot });
        if (!status.indexed) {
          throw new CLIError(`Project not indexed: ${projectRoot}`, ErrorCategory.USER, [
            `No index metadata at ${indexMetaPath(projectRoot, analyzerName)}`,
            "Run `dr analyzer index` to index the project first",
          ]);
        }

        // Query for endpoints
        const endpoints = await backend.endpoints(projectRoot, { codebaseRoot: model.codebaseRoot });

        // JSON output
        if (jsonMode) {
          console.log(JSON.stringify(endpoints, null, 2));
          return;
        }

        // Table output
        if (endpoints.length === 0) {
          console.log(ansis.yellow("No endpoints found"));
          return;
        }

        console.log("");
        console.log(ansis.bold(`API Endpoints (${endpoints.length} found):`));
        console.log(ansis.dim("─".repeat(135)));

        // Print header
        const methodWidth = 8;
        const pathWidth = 20;
        const nameWidth = 18;
        const idFragmentWidth = 18;
        const symbolWidth = 18;
        const confidenceWidth = 12;
        const fileWidth = 25;

        console.log(
          ansis.cyan(
            `${"Method".padEnd(methodWidth)} ${"Path".padEnd(pathWidth)} ${"Name".padEnd(nameWidth)} ${"ID Fragment".padEnd(idFragmentWidth)} ${"Symbol".padEnd(symbolWidth)} ${"Confidence".padEnd(confidenceWidth)} File`
          )
        );
        console.log(ansis.dim("─".repeat(135)));

        // Print each endpoint
        for (const endpoint of endpoints) {
          const method = endpoint.http_method.padEnd(methodWidth);
          const path = endpoint.http_path.substring(0, pathWidth).padEnd(pathWidth);
          const name = endpoint.suggested_name.substring(0, nameWidth).padEnd(nameWidth);
          const idFragment = endpoint.suggested_id_fragment.substring(0, idFragmentWidth).padEnd(idFragmentWidth);
          const symbol = endpoint.source_symbol.substring(0, symbolWidth).padEnd(symbolWidth);
          const confidence = endpoint.confidence.toUpperCase().padEnd(confidenceWidth);
          const file = endpoint.source_file.substring(0, fileWidth);

          console.log(`${method} ${path} ${name} ${idFragment} ${symbol} ${confidence} ${ansis.dim(file)}`);
        }

        console.log(ansis.dim("─".repeat(135)));
        console.log(ansis.dim(`Total: ${endpoints.length} endpoint(s)`));
        console.log(
          ansis.dim(
            "These are candidates from the analyzer's mapping rules; layer, type and confidence are suggestions. Read the code behind each, then decide (codebase_extract)."
          )
        );
        console.log("");
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Services subcommand - query for services/components in indexed project
   */
  analyzer
    .command("services")
    .description("List the service and component candidates the analyzer's mapping rules suggest (suggestions: read the code, then decide)")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--layer <layer>", "Filter by layer (e.g., 'application')")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer services              # List all services
  $ dr analyzer services --layer application
  $ dr analyzer services --json       # Output as JSON`
    )
    .action(async (options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Find project root
        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Resolve analyzer name
        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            throw new CLIError(
              "No analyzer selected. Run `dr analyzer discover` first.",
              ErrorCategory.USER
            );
          }
          analyzerName = session.active_analyzer;
        }

        // Get analyzer
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);

        if (!backend) {
          throw new CLIError(
            `Analyzer not found: ${analyzerName}`,
            ErrorCategory.NOT_FOUND
          );
        }

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Check if project is indexed
        await requireIndexMeta(projectRoot, analyzerName);

        // Query for services
        let services = await backend.services(projectRoot, { codebaseRoot: model.codebaseRoot });

        // Filter by layer if specified
        if (options.layer) {
          services = services.filter(s => s.suggested_layer === options.layer);
        }

        // JSON output
        if (jsonMode) {
          console.log(JSON.stringify(services, null, 2));
          return;
        }

        // Table output
        if (services.length === 0) {
          console.log(ansis.yellow("No services found"));
          return;
        }

        console.log("");
        console.log(ansis.bold(`Services (${services.length} found):`));
        console.log(ansis.dim("─".repeat(120)));

        // Print header
        const nameWidth = 20;
        const layerWidth = 15;
        const typeWidth = 18;
        const symbolWidth = 20;
        const confidenceWidth = 12;
        const fileWidth = 25;

        console.log(
          ansis.cyan(
            `${"Name".padEnd(nameWidth)} ${"Layer".padEnd(layerWidth)} ${"Type".padEnd(typeWidth)} ${"Symbol".padEnd(symbolWidth)} ${"Confidence".padEnd(confidenceWidth)} File`
          )
        );
        console.log(ansis.dim("─".repeat(120)));

        // Print each service
        for (const service of services) {
          const name = service.suggested_name.substring(0, nameWidth).padEnd(nameWidth);
          const layer = service.suggested_layer.substring(0, layerWidth).padEnd(layerWidth);
          const type = service.suggested_element_type.substring(0, typeWidth).padEnd(typeWidth);
          const symbol = service.source_symbol.substring(0, symbolWidth).padEnd(symbolWidth);
          const confidence = service.confidence.toUpperCase().padEnd(confidenceWidth);
          const file = service.source_file.substring(0, fileWidth);

          console.log(`${name} ${layer} ${type} ${symbol} ${confidence} ${ansis.dim(file)}`);
        }

        console.log(ansis.dim("─".repeat(120)));
        console.log(ansis.dim(`Total: ${services.length} service(s)`));
        console.log(
          ansis.dim(
            "These are candidates from the analyzer's mapping rules; layer, type and confidence are suggestions. Read the code behind each, then decide (codebase_extract)."
          )
        );
        console.log("");
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Datastores subcommand - query for datastores/databases inferred from code
   */
  analyzer
    .command("datastores")
    .description("List the datastore candidates the analyzer inferred from imports (suggestions: read the code, then decide)")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer datastores        # List all inferred datastores
  $ dr analyzer datastores --json # Output as JSON`
    )
    .action(async (options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Find project root
        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Resolve analyzer name
        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            throw new CLIError(
              "No analyzer selected. Run `dr analyzer discover` first.",
              ErrorCategory.USER
            );
          }
          analyzerName = session.active_analyzer;
        }

        // Get analyzer
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);

        if (!backend) {
          throw new CLIError(
            `Analyzer not found: ${analyzerName}`,
            ErrorCategory.NOT_FOUND
          );
        }

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Check if project is indexed
        await requireIndexMeta(projectRoot, analyzerName);

        // Query for datastores
        const datastores = await backend.datastores(projectRoot, { codebaseRoot: model.codebaseRoot });

        // JSON output
        if (jsonMode) {
          console.log(JSON.stringify(datastores, null, 2));
          return;
        }

        // Table output
        if (datastores.length === 0) {
          console.log(ansis.yellow("No datastores found"));
          return;
        }

        console.log("");
        console.log(ansis.bold(`Datastores (${datastores.length} found):`));
        console.log(ansis.dim("─".repeat(100)));

        // Print each datastore
        for (const ds of datastores) {
          console.log(`  ${ansis.cyan(ds.suggested_name)}`);
          console.log(`    Inferred from:`);
          for (const evidence of ds.inferred_from) {
            console.log(`      - ${evidence.source_file}: ${evidence.import_pattern}`);
          }
          if (ds.notes) {
            console.log(`    Notes: ${ds.notes}`);
          }
          console.log("");
        }

        console.log(ansis.dim(`Total: ${datastores.length} datastore(s)`));
        console.log(
          ansis.dim(
            "These are candidates from the analyzer's mapping rules; layer, type and confidence are suggestions. Read the code behind each, then decide (codebase_extract)."
          )
        );
        console.log("");
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Callers subcommand - query for callers of a specific symbol
   */
  analyzer
    .command("callers <qualified-name>")
    .description("Query for callers of a specific function or symbol")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--depth <n>", "Maximum depth for call graph traversal (default: 3, max: 10)", "3")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer callers com.example.Service.handleRequest
  $ dr analyzer callers com.example.Service.handleRequest --depth 5
  $ dr analyzer callers com.example.Service.handleRequest --json`
    )
    .action(async (qualifiedName, options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Validate depth
        const depth = parseInt(options.depth, 10);
        if (isNaN(depth) || depth < 1) {
          throw new CLIError(
            "Invalid --depth value: must be a positive integer",
            ErrorCategory.USER
          );
        }

        // Find project root
        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Resolve analyzer name
        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            throw new CLIError(
              "No analyzer selected. Run `dr analyzer discover` first.",
              ErrorCategory.USER
            );
          }
          analyzerName = session.active_analyzer;
        }

        // Get analyzer
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);

        if (!backend) {
          throw new CLIError(
            `Analyzer not found: ${analyzerName}`,
            ErrorCategory.NOT_FOUND
          );
        }

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Check if project is indexed
        await requireIndexMeta(projectRoot, analyzerName);

        // Query for callers
        const callers = await backend.callers(projectRoot, qualifiedName, depth, { codebaseRoot: model.codebaseRoot });

        // JSON output
        if (jsonMode) {
          console.log(JSON.stringify(callers, null, 2));
          return;
        }

        // Table output
        if (callers.length === 0) {
          console.log(ansis.yellow(`No callers found for ${qualifiedName}`));
          return;
        }

        console.log("");
        console.log(ansis.bold(`Callers of ${ansis.cyan(qualifiedName)} (${callers.length} found):`));
        console.log(ansis.dim("─".repeat(100)));

        // Print each caller
        for (const caller of callers) {
          console.log(`  ${ansis.bold(caller.qualified_name)}`);
          console.log(`    File: ${caller.source_file}`);
          console.log(`    Symbol: ${caller.source_symbol}`);
          console.log(`    Depth: ${caller.depth}`);
          console.log(`    Edge: ${caller.edge_type}`);
          console.log("");
        }

        console.log(ansis.dim(`Total: ${callers.length} caller(s)`));
        console.log("");
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Callees subcommand - query for callees of a specific symbol
   */
  analyzer
    .command("callees <qualified-name>")
    .description("Query for callees of a specific function or symbol")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--depth <n>", "Maximum depth for call graph traversal (default: 3, max: 10)", "3")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer callees com.example.Service.handleRequest
  $ dr analyzer callees com.example.Service.handleRequest --depth 5
  $ dr analyzer callees com.example.Service.handleRequest --json`
    )
    .action(async (qualifiedName, options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Validate depth
        const depth = parseInt(options.depth, 10);
        if (isNaN(depth) || depth < 1) {
          throw new CLIError(
            "Invalid --depth value: must be a positive integer",
            ErrorCategory.USER
          );
        }

        // Find project root
        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Resolve analyzer name
        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            throw new CLIError(
              "No analyzer selected. Run `dr analyzer discover` first.",
              ErrorCategory.USER
            );
          }
          analyzerName = session.active_analyzer;
        }

        // Get analyzer
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);

        if (!backend) {
          throw new CLIError(
            `Analyzer not found: ${analyzerName}`,
            ErrorCategory.NOT_FOUND
          );
        }

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Check if project is indexed
        await requireIndexMeta(projectRoot, analyzerName);

        // Query for callees
        const callees = await backend.callees(projectRoot, qualifiedName, depth, { codebaseRoot: model.codebaseRoot });

        // JSON output
        if (jsonMode) {
          console.log(JSON.stringify(callees, null, 2));
          return;
        }

        // Table output
        if (callees.length === 0) {
          console.log(ansis.yellow(`No callees found for ${qualifiedName}`));
          return;
        }

        console.log("");
        console.log(ansis.bold(`Callees of ${ansis.cyan(qualifiedName)} (${callees.length} found):`));
        console.log(ansis.dim("─".repeat(100)));

        // Print each callee
        for (const callee of callees) {
          console.log(`  ${ansis.bold(callee.qualified_name)}`);
          console.log(`    File: ${callee.source_file}`);
          console.log(`    Symbol: ${callee.source_symbol}`);
          console.log(`    Depth: ${callee.depth}`);
          console.log(`    Edge: ${callee.edge_type}`);
          console.log("");
        }

        console.log(ansis.dim(`Total: ${callees.length} callee(s)`));
        console.log("");
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Query subcommand - execute a raw query against the analyzer's graph
   * Documented as an advanced escape hatch for graph queries (not recommended for scripting)
   */
  analyzer
    .command("query <cypher>")
    .description("Execute a raw Cypher query against the analyzer graph (advanced escape hatch)")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--json", "Output as JSON (default format for query results)")
    .addHelpText(
      "before",
      `Advanced Escape Hatch: This command directly executes graph queries without validation or wrapping.
Use for advanced analysis when standard commands don't meet your needs.\n`
    )
    .addHelpText(
      "after",
      `
Query syntax depends on the analyzer backend (e.g., Cypher for graph analyzers).
Results are always output as JSON.

Examples:
  $ dr analyzer query "MATCH (n) RETURN n LIMIT 10"
  $ dr analyzer query "MATCH (n:Service) RETURN n.name"
  $ dr analyzer query "MATCH (n) RETURN n LIMIT 10" --json`
    )
    .action(async (cypher, options) => {
      try {
        // Find project root
        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Resolve analyzer name
        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            throw new CLIError(
              "No analyzer selected. Run `dr analyzer discover` first.",
              ErrorCategory.USER
            );
          }
          analyzerName = session.active_analyzer;
        }

        // Get analyzer
        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);

        if (!backend) {
          throw new CLIError(
            `Analyzer not found: ${analyzerName}`,
            ErrorCategory.NOT_FOUND
          );
        }

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Check if project is indexed
        await requireIndexMeta(projectRoot, analyzerName);

        // Execute query
        const result = await backend.query(projectRoot, cypher, { codebaseRoot: model.codebaseRoot });

        // Output format: JSON is the only reasonable format for arbitrary query results
        // The --json flag is accepted for consistency, but JSON is always the output format
        // (the flag currently has no effect as all query output is JSON)
        if (options.json === false) {
          // Explicit no-op: --json flag or its absence doesn't change behavior
          // Query results are always output as JSON regardless of flag
        }
        console.log(JSON.stringify(result, null, 2));
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Verify subcommand - verify that graph-discovered routes align with model endpoints
   */
  analyzer
    .command("verify")
    .description("Compare graph-discovered routes with model endpoints as evidence (leads to read in the code, not verdicts)")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--layer <layer>", "Layer(s) to verify (can be used multiple times)", (value, previous: string[] | undefined) => {
      return previous ? [...previous, value] : [value];
    })
    .option("--json", "Output as JSON")
    .option("--format <format>", "Output format: text, json, markdown (default: text)")
    .option("--output <path>", "Write report to file")
    .addHelpText(
      "after",
      `
Examples:
  $ dr analyzer verify                       # Verify api layer (default)
  $ dr analyzer verify --layer api           # Explicitly specify api layer
  $ dr analyzer verify --layer technology --layer data-store   # Infrastructure and tables
  $ dr analyzer verify --json                # Output as JSON to stdout
  $ dr analyzer verify --format markdown     # Output as Markdown to stdout
  $ dr analyzer verify --output report.json  # Save report to file (format inferred as JSON)
  $ dr analyzer verify --output report.md    # Save report as Markdown`
    )
    .action(async (options) => {
      // Merge global --json flag if local one isn't set
      const jsonMode = options.json ?? program.opts().json;
      try {
        // Determine output format from --json flag, --format flag, or --output file extension
        let format: "text" | "json" | "markdown" = "text";
        if (jsonMode) {
          // Warn if both --json and --format are provided
          if (options.format) {
            console.warn(ansis.yellow(`⚠ Both --json and --format "${options.format}" were provided. Using --json format (--format is ignored).`));
          }
          format = "json";
        } else if (options.format) {
          const validFormats = ["text", "json", "markdown"];
          if (!validFormats.includes(options.format)) {
            throw new CLIError(
              `Invalid format: "${options.format}". Valid values are: ${validFormats.join(", ")}.`,
              ErrorCategory.USER
            );
          }
          format = options.format as "text" | "json" | "markdown";
        } else if (options.output) {
          const ext = path.extname(options.output).toLowerCase();
          if (ext === ".json") {
            format = "json";
          } else if (ext === ".md") {
            format = "markdown";
          } else if (ext) {
            // Warn if file has unrecognized extension
            console.warn(ansis.yellow(`⚠ Unrecognized file extension "${ext}" in --output. Using text format by default.`));
          }
        }

        // Find project root
        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        // Layers with a check (api, data-store, technology, testing); api by default
        const { verifiable: apiLayers, unsupported: nonApiLayers } = splitVerifyLayers(options.layer);

        // Report layers without a check as not available
        for (const layer of nonApiLayers) {
          console.log(ansis.dim(`No verification available for layer '${layer}'`));
        }

        // If no api layers to verify, exit cleanly
        if (apiLayers.length === 0) {
          return;
        }

        // Resolve analyzer name
        const analyzerName = await resolveAnalyzerName(projectRoot, options.name);

        // Get analyzer
        const backend = await getAnalyzerBackend(analyzerName);

        // Load model to get codebase root
        const model = await Model.load(projectRoot);

        // Check if project is indexed
        await requireIndexMeta(projectRoot, analyzerName);

        // Execute verification with changeset awareness enabled by default
        const report = await backend.verify(projectRoot, {
          layers: apiLayers,
          changesetAware: true,
          codebaseRoot: model.codebaseRoot,
        });

        const formatted = formatVerifyReport(report, { format });

        // Write to file if --output specified
        if (options.output) {
          const outputPath = path.resolve(options.output);
          await fs.writeFile(outputPath, formatted, "utf-8");
          console.log(ansis.green(`✓ Report written to ${outputPath}`));
          return;
        }

        // Print to stdout
        console.log(formatted);
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  /**
   * Classify subcommand - Tier-0 classification of the indexed project's symbols
   */
  analyzer
    .command("classify")
    .description("Classify the indexed project's symbols into model layers and types (Tier 0, then Tier 1 when this checkout opted in)")
    .option("--name <n>", "Analyzer name (defaults to active from session.json)")
    .option("--tier0-only", "Apply only the analyzer's Tier-0 rules: no model calls and no network, whatever tier1.json says")
    .option("--label <labels>", "Comma-separated analyzer labels to classify (default: Class, Interface, Function, Method, Module, Route, every label a rule names, and the JS/TS test labels TestCase and TestSuite)")
    .option("--file <glob>", "Only symbols in files matching this glob")
    .option("--exclude <regex>", "Also leave out files matching this regular expression (build and vendored paths always are)")
    .option("--limit <n>", "Stop after this many symbols")
    .option("--cards", "Include each symbol's full card (source and graph neighbourhood) in JSON output")
    .option("--output <file>", "Write the JSON report to a file")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Tier 0 is the first step of the classification cascade (docs/analyzers/CASCADE_DESIGN.md):
the analyzer's rules suggest a symbol's layer and type, suggest it is not a model element,
or narrow its choices for a later tier. These are suggestions with the rule that made them: the
coding agent reads the code and decides (codebase_extract). Symbols no rule covers are reported as undecided.

When this checkout opted in to Tier 1 (\`dr analyzer tier1 enable\`), the undecided and
narrowed symbols then go to the configured decision model, within the monthly cap, and each
gets a decision and a band (accept, not-element, escalate: suggestions, nothing is applied).
Answers are cached. Without the opt-in the run is Tier 0 and says why Tier 1 is off.
Run output goes under .dr/analyzers/<analyzer>/classify/<run-id>/. Nothing is written to
the model and no changeset is made.

Examples:
  $ dr analyzer classify
  $ dr analyzer classify --tier0-only
  $ dr analyzer classify --tier0-only --json > tier0.json
  $ dr analyzer classify --tier0-only --label Class,Method --file "src/main/**"
  $ dr analyzer classify --tier0-only --cards --output tier0-cards.json`
    )
    .action(async (options) => {
      const jsonMode = options.json ?? program.opts().json;
      try {
        let exclude: RegExp | undefined;
        if (options.exclude !== undefined) {
          try {
            exclude = new RegExp(String(options.exclude));
          } catch (e) {
            throw new CLIError(`Invalid --exclude regular expression: ${e instanceof Error ? e.message : String(e)}`, ErrorCategory.USER);
          }
        }
        let limit: number | undefined;
        if (options.limit !== undefined) {
          limit = Number(options.limit);
          if (!Number.isInteger(limit) || limit < 1) {
            throw new CLIError(`--limit must be a positive integer, got '${options.limit}'`, ErrorCategory.USER);
          }
        }
        const labels = options.label
          ? String(options.label).split(",").map((l: string) => l.trim()).filter(Boolean)
          : undefined;
        if (options.cards && !jsonMode && !options.output) {
          console.error(ansis.yellow("--cards only affects JSON output: add --json or --output <file>"));
        }

        const projectRoot = await findProjectRoot();
        if (!projectRoot) {
          throw new ModelNotFoundError();
        }

        let analyzerName = options.name;
        if (!analyzerName) {
          const session = await readSession(projectRoot);
          if (!session) {
            throw new CLIError("No analyzer selected. Run `dr analyzer discover` first.", ErrorCategory.USER);
          }
          analyzerName = session.active_analyzer;
        }

        const registry = AnalyzerRegistry.getInstance();
        await registry.initialize();
        const backend = await registry.getAnalyzer(analyzerName);
        if (!backend) {
          throw new CLIError(`Analyzer not found: ${analyzerName}`, ErrorCategory.NOT_FOUND);
        }
        if (!backend.classify) {
          throw new CLIError(`The ${analyzerName} analyzer does not support classification`, ErrorCategory.USER);
        }

        await requireIndexMeta(projectRoot, analyzerName);

        const model = await Model.load(projectRoot);
        const showProgress = !jsonMode && !options.output && process.stderr.isTTY;
        const progress = (what: string) =>
          showProgress
            ? (done: number, total: number) => {
                if (done % 50 === 0 || done === total) process.stderr.write(`\r  ${done}/${total} ${what}`);
                if (done === total) process.stderr.write("\n");
              }
            : undefined;
        // Tier 1 only without --tier0-only, and only when this checkout opted in (tier1.json).
        const tier1 = await tier1ForClassify(projectRoot, analyzerName, { tier0Only: !!options.tier0Only, codebaseRoot: model.codebaseRoot });
        const tier0 = await backend.classify(projectRoot, {
          codebaseRoot: model.codebaseRoot,
          labels,
          filePattern: options.file,
          exclude,
          limit,
          // The cards: Tier 1 reads them, and a full run's snapshot hashes them (stripped below unless --cards).
          includeCards: true,
          onProgress: progress("symbols"),
        });
        const full = !labels && options.file === undefined && !exclude && limit === undefined;
        // The snapshot of what the cascade suggested, for the comparison `dr farm sync` and codebase_verify report.
        let drift: SuggestionDrift | undefined;
        let snapshotNote: string | undefined;
        if (full) {
          try {
            const { snapshots } = await readSnapshots(projectRoot, analyzerName, 1);
            const snap = snapshotOf(tier0, { commit: gitHead(model.codebaseRoot), specVersion: await bundledSpecVersion() });
            await recordSnapshot(projectRoot, snap);
            const last = snapshots[0];
            if (last && last.project === snap.project) drift = compareSnapshots(last, snap);
          } catch (e) {
            snapshotNote = `The suggestions were not recorded for comparison: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
        const lean = (r: ClassifyReport): ClassifyReport => (options.cards ? r : { ...r, results: r.results.map(({ card: _card, ...rest }) => rest) });
        const report: ClassifyReport | Tier1ClassifyReport = !tier1
          ? lean(tier0)
          : tier1.state === "ready"
            ? await classifyReportWithTier1(tier0, tier1, {
                projectRoot,
                full,
                includeCards: !!options.cards,
                onBeforeSend: (cards) => process.stderr.write(`${preSendNotice(tier1, cards)}\n`),
                onProgress: progress("Tier-1 cards"),
              })
            : { ...lean(tier0), mode: "tier0", tier1: tier1.block };

        if (options.output) {
          const outputPath = path.resolve(options.output);
          await fs.writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", "utf-8");
          if (!jsonMode) console.log(ansis.green(`✓ Report written to ${outputPath}`));
        }
        if (jsonMode) {
          console.log(JSON.stringify({ ...report, ...(drift ? { suggestion_drift: drift } : {}), ...(snapshotNote ? { snapshot_note: snapshotNote } : {}) }, null, 2));
          return;
        }

        const { summary } = report;
        const pct = (n: number) => (summary.cards ? `${((100 * n) / summary.cards).toFixed(0)}%` : "0%");
        console.log("");
        console.log(ansis.bold(`Tier-0 classification: ${summary.cards} symbols, ${report.rules} rules`));
        console.log(ansis.dim("─".repeat(60)));
        console.log(`  ${ansis.green("decided")}    ${String(summary.decided).padStart(6)}  ${pct(summary.decided)}`);
        console.log(`  ${ansis.yellow("rejected")}   ${String(summary.rejected).padStart(6)}  ${pct(summary.rejected)}  (not model elements)`);
        console.log(`  ${ansis.cyan("narrowed")}   ${String(summary.narrowed).padStart(6)}  ${pct(summary.narrowed)}  (choices restricted for Tier 1)`);
        console.log(`  ${ansis.dim("undecided")}  ${String(summary.undecided).padStart(6)}  ${pct(summary.undecided)}`);
        if (summary.no_source) {
          console.log(ansis.yellow(`  ${summary.no_source} symbol(s) had no source, so rules that read the declaration could not apply`));
        }
        const targets = Object.entries(summary.by_target).sort((a, b) => b[1] - a[1]);
        if (targets.length) {
          console.log("");
          console.log(ansis.bold("Decided, by type:"));
          for (const [target, n] of targets) console.log(`  ${target.padEnd(40)} ${String(n).padStart(6)}`);
        }
        const rules = Object.entries(summary.by_rule).sort((a, b) => b[1] - a[1]);
        if (rules.length) {
          console.log("");
          console.log(ansis.bold("Matches, by rule:"));
          for (const [rule, n] of rules) console.log(`  ${rule.padEnd(40)} ${String(n).padStart(6)}`);
        }
        console.log(ansis.dim("─".repeat(60)));
        if ("tier1" in report) printTier1Block(report);
        if (drift) printDrift(drift);
        if (snapshotNote) console.log(ansis.yellow(snapshotNote));
        console.log(ansis.dim("Per-symbol outcomes: --json or --output <file>"));
        console.log("");
      } catch (error) {
        if (error instanceof CLIError || error instanceof ModelNotFoundError) throw error;
        const cliError = new CLIError(
          error instanceof Error ? error.message : String(error),
          categorizeError(error)
        );
        if (error instanceof Error) {
          cliError.cause = error;
        }
        throw cliError;
      }
    });

  tier1Commands(analyzer, program);
}

/** What moved since the last full run's suggestions: leads for the agent, nothing is applied (#1601). */
function printDrift(d: SuggestionDrift): void {
  const c = d.counts;
  console.log(ansis.bold(`Suggestions since the last full run (${d.from.commit?.slice(0, 8) ?? d.from.id}):`));
  console.log(`  ${c.suggestionChanged} moved, ${c.stateChangedSameSuggestion} changed with the same suggestion, ${c.unchanged} unchanged, ${c.added} new, ${c.removed} gone`);
  for (const b of d.basis) console.log(ansis.yellow(`  basis: ${b}`));
  for (const e of d.changed.slice(0, 10)) console.log(`  ${e.key}: ${e.before} -> ${e.after}`);
  if (d.page.changed.total > Math.min(10, d.changed.length)) console.log(ansis.dim(`  ... ${d.page.changed.total - Math.min(10, d.changed.length)} more in --json (suggestion_drift)`));
  console.log(ansis.dim(`  ${d.note}`));
  console.log(ansis.dim("─".repeat(60)));
}

/** The Tier-1 part of `dr analyzer classify`'s text output: the bands, the spend and the notice. */
function printTier1Block(report: Tier1ClassifyReport): void {
  const t = report.tier1;
  if (t.state === "off" || t.state === "misconfigured" || t.state === "no-credentials") {
    console.log((t.state === "off" ? ansis.dim : ansis.yellow)(t.notice));
    for (const w of t.warnings ?? []) console.log(ansis.yellow(w));
    console.log(ansis.dim("─".repeat(60)));
    return;
  }
  const colour = t.state === "on" ? ansis.green : ansis.yellow;
  console.log(ansis.bold(`Tier 1: ${colour(t.state)}, ${t.model} (${t.provider}), ${t.qset}, ${t.mode} mode`));
  const row = (label: string, n: number | undefined, note = "") => console.log(`  ${label.padEnd(12)} ${String(n ?? 0).padStart(6)}${note}`);
  row("asked", t.cards, `  (cached ${t.cached ?? 0}, sent ${t.sent ?? 0}, failed ${t.failed ?? 0}, skipped ${t.skipped ?? 0})`);
  if (t.bands) {
    row("accept", t.bands.accept, "  (suggested elements)");
    row("not-element", t.bands.notElement);
    row("escalate", t.bands.escalate, "  (for the agent)");
  }
  if (t.thresholds) console.log(ansis.dim(`  thresholds: layer ${t.thresholds.layer}, type ${t.thresholds.type}, none ${t.thresholds.none} (${t.thresholds.source}, ${t.thresholds.fit})`));
  console.log(`  cost ${`$${(t.costUsd ?? 0).toFixed(4)}`} in ${((t.durationMs ?? 0) / 1000).toFixed(1)} s`);
  console.log("");
  console.log(t.notice);
  for (const w of t.warnings ?? []) console.log(ansis.yellow(w));
  if (report.run) console.log(ansis.dim(`Run output: ${report.run}/ (decisions.jsonl, summary.json)`));
  console.log(ansis.dim("─".repeat(60)));
}

/** The error text recorded on a failed background index run: the message and its suggestions. */
function describeJobError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const suggestions = error instanceof CLIError ? (error.suggestions ?? []) : [];
  return suggestions.length > 0 ? `${message}\n${suggestions.map((s) => `- ${s}`).join("\n")}` : message;
}
