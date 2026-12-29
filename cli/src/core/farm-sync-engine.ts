/**
 * Farm Sync Engine - Orchestrates headless sync pipeline
 *
 * Implements:
 * - Git pull for tracked codebases
 * - Diff computation between sync commits
 * - File-to-element mapping via source references
 * - A pointer to codebase_extract since the last sync: sync stages nothing (#2091)
 */

import path from "path";
import { execSync, execFileSync } from "child_process";
import { fileExists, ensureDir } from "../utils/file-io.js";
import { FarmSyncState } from "./farm-sync-state.js";
import { Model } from "./model.js";
import { getErrorMessage } from "../utils/errors.js";
import type { FarmProject } from "./farm-manifest.js";
import { resolveMainCheckout } from "./project-registry.js";
import { suggestionDriftFor, type SuggestionDriftResult } from "../analyzers/suggestion-drift.js";
import { readSession } from "../analyzers/session-state.js";
import { GIT_READ_CONFIG } from "./git-read-config.js";

/**
 * Options for sync operation
 */
export interface SyncOptions {
  dryRun?: boolean; // Preview without recording the sync
  verbose?: boolean; // Detailed output
}

/**
 * Result of file diff analysis
 */
export interface FileDiffResult {
  added: string[];
  modified: string[];
  deleted: string[];
}

/**
 * Mapping of file path to model elements
 */
export interface FileElementMapping {
  filePath: string;
  possibleElements: Array<{
    elementId: string;
    layer: string;
    confidence: number; // 0-100
    sourceRef: {
      file: string;
      symbol?: string;
    };
  }>;
}

/**
 * Result of a sync operation
 */
export interface SyncResult {
  status: "success" | "partial" | "failed";
  projectName: string;
  commitsBefore: string;
  commitsAfter: string;
  filesChanged: FileDiffResult;
  elementMappings: FileElementMapping[];
  ambiguities: FileElementMapping[]; // Files that more than one element's source references name
  /**
   * What reads this change into an as-built record: `codebase_extract` in the project, since the commit
   * the last sync recorded. Sync stages nothing: the agent interprets the extract's cards (#2091).
   */
  extract?: { tool: "codebase_extract"; since: string; project: string };
  notes: string[];
  dryRun?: boolean; // True if this was a dry run (no state changed)
  /** What the cascade suggested then and now, or why that wasn't checked: leads for the agent, never staged (#1601). */
  suggestionDrift?: SuggestionDriftResult;
}

/**
 * FarmSyncEngine - Orchestrates the sync pipeline
 * Model parameter is optional - only required for sync operations, not for pull
 */
export class FarmSyncEngine {
  private farmRoot: string;
  private model: Model | null;

  constructor(farmRoot: string, model?: Model) {
    this.farmRoot = farmRoot;
    this.model = model || null;
  }

  /**
   * Pull latest changes from remote for a codebase
   * @param codebasePath - Path to the codebase folder: absolute, or relative to the farm root
   * @returns Updated commit SHA
   */
  async pullCodebase(codebasePath: string): Promise<string> {
    const fullPath = path.resolve(this.farmRoot, codebasePath);

    if (!(await fileExists(fullPath))) {
      throw new Error(`Codebase directory not found: ${codebasePath}`);
    }

    try {
      // Try to fetch latest if remote exists
      try {
        execSync("git fetch --prune", { cwd: fullPath, stdio: "pipe" });
      } catch (fetchError) {
        const fetchMsg = getErrorMessage(fetchError);
        // Only treat "no remote" as acceptable; re-throw auth, merge, and network errors
        const isNoRemote = fetchMsg.includes("No remote repository specified") ||
                          fetchMsg.includes("no remote");
        if (!isNoRemote) {
          throw new Error(`git fetch failed: ${fetchMsg}`);
        }
      }

      // Try to pull if remote exists
      try {
        execSync("git pull --no-rebase", { cwd: fullPath, stdio: "pipe" });
      } catch (pullError) {
        const pullMsg = getErrorMessage(pullError);
        // Only treat "no remote" or "no tracking information" as acceptable; re-throw auth, merge, and network errors
        const isAcceptable = pullMsg.includes("No remote repository specified") ||
                             pullMsg.includes("no remote") ||
                             pullMsg.includes("no tracking information");
        if (!isAcceptable) {
          throw new Error(`git pull failed: ${pullMsg}`);
        }
      }

      // Get current HEAD commit
      const commit = execSync("git rev-parse HEAD", { cwd: fullPath, encoding: "utf-8" }).trim();

      return commit;
    } catch (error) {
      throw new Error(`Failed to pull codebase '${codebasePath}': ${getErrorMessage(error)}`);
    }
  }

  /**
   * Get the current HEAD commit SHA for a codebase
   */
  async getCurrentCommit(codebasePath: string): Promise<string> {
    const fullPath = path.resolve(this.farmRoot, codebasePath);

    if (!(await fileExists(fullPath))) {
      throw new Error(`Codebase directory not found: ${codebasePath}`);
    }

    try {
      const commit = execSync("git rev-parse HEAD", { cwd: fullPath, encoding: "utf-8" }).trim();
      return commit;
    } catch (error) {
      throw new Error(`Failed to get current commit for '${codebasePath}': ${getErrorMessage(error)}`);
    }
  }

  /**
   * Compute diff between two commits
   * Commit SHAs are validated before use to prevent command injection
   */
  async computeDiff(codebasePath: string, fromCommit: string, toCommit: string): Promise<FileDiffResult> {
    const fullPath = path.resolve(this.farmRoot, codebasePath);

    if (!(await fileExists(fullPath))) {
      throw new Error(`Codebase directory not found: ${codebasePath}`);
    }

    // Validate commit SHAs to prevent command injection
    const commitShaRegex = /^[0-9a-f]{7,40}$/i;
    if (!commitShaRegex.test(fromCommit) || !commitShaRegex.test(toCommit)) {
      throw new Error(
        `Invalid commit SHA format. Expected 7-40 character hex string. Got: ${fromCommit}, ${toCommit}`
      );
    }

    try {
      // Get diff status between commits using execFileSync to avoid shell interpretation
      const diffOutput = execFileSync("git", [...GIT_READ_CONFIG, "diff", "--name-status", `${fromCommit}...${toCommit}`], {
        cwd: fullPath,
        encoding: "utf-8",
      });

      const added: string[] = [];
      const modified: string[] = [];
      const deleted: string[] = [];

      for (const line of diffOutput.trim().split("\n")) {
        if (!line) continue;

        const [status, ...fileParts] = line.split("\t");
        const filePath = fileParts.join("\t"); // Handle paths with tabs

        switch (status) {
          case "A":
            added.push(filePath);
            break;
          case "M":
            modified.push(filePath);
            break;
          case "D":
            deleted.push(filePath);
            break;
          default:
            if (status.startsWith("R")) {
              // Handle renames (R100, R087, R095, etc. - any similarity index)
              // Report as both a delete of the old name and add of the new name
              const [oldPath, newPath] = fileParts;
              deleted.push(oldPath);
              added.push(newPath);
            } else if (status.startsWith("C")) {
              // Handle copies (C100, C087, etc. - any similarity index)
              // Report as add of new file
              added.push(fileParts[1]);
            }
            break;
          // Ignore other statuses
        }
      }

      return { added, modified, deleted };
    } catch (error) {
      throw new Error(`Failed to compute diff for '${codebasePath}': ${getErrorMessage(error)}`);
    }
  }

  /**
   * Map changed files to model elements using source references
   * Looks at each model element's source references and matches against changed files
   * Returns empty results if model is not available
   */
  async mapFilesToElements(): Promise<{ confident: FileElementMapping[]; ambiguous: FileElementMapping[] }> {
    if (!this.model) {
      return { confident: [], ambiguous: [] };
    }

    const confident: Map<string, FileElementMapping> = new Map();
    const ambiguous: Map<string, FileElementMapping> = new Map();

    // Iterate through all layers and elements
    for (const layer of this.model.layers.values()) {
      for (const element of layer.listElements()) {
        if (!element.source_reference) continue;

        const sourceRef = element.source_reference;
        if (!sourceRef.locations || sourceRef.locations.length === 0) continue;

        // Match each source location against potential changed files
        for (const location of sourceRef.locations) {
          // Use file path as key
          const filePath = location.file;

          if (!confident.has(filePath) && !ambiguous.has(filePath)) {
            const mapping: FileElementMapping = {
              filePath,
              possibleElements: [
                {
                  elementId: element.id,
                  layer: layer.name,
                  confidence: 100, // Exact match from source reference
                  sourceRef: location,
                },
              ],
            };
            confident.set(filePath, mapping);
          } else if (confident.has(filePath)) {
            // Multiple elements reference the same file - mark as ambiguous
            const existing = confident.get(filePath)!;
            confident.delete(filePath);

            existing.possibleElements.push({
              elementId: element.id,
              layer: layer.name,
              confidence: 100,
              sourceRef: location,
            });

            ambiguous.set(filePath, existing);
          } else {
            // Already ambiguous, add another possibility
            const existing = ambiguous.get(filePath)!;
            existing.possibleElements.push({
              elementId: element.id,
              layer: layer.name,
              confidence: 100,
              sourceRef: location,
            });
          }
        }
      }
    }

    return {
      confident: Array.from(confident.values()),
      ambiguous: Array.from(ambiguous.values()),
    };
  }

  /**
   * The folder a project's sync and pull act on: its repository's main checkout. A farm entry
   * that names a linked worktree (a dr-farm-v1 farm read before migration) is followed to the
   * main checkout; a folder that is not a git working tree is used as it is.
   */
  async mainCheckoutPath(project: FarmProject): Promise<string> {
    const repositoryPath = path.resolve(this.farmRoot, project.repository);
    return (await resolveMainCheckout(repositoryPath)) ?? repositoryPath;
  }

  /**
   * Execute a complete sync operation for a project, against its main checkout (the project's
   * repository path); linked worktrees are not synced.
   */
  async syncProject(project: FarmProject, options: SyncOptions = {}): Promise<SyncResult> {
    const codebasePath = await this.mainCheckoutPath(project);
    const notes: string[] = [];

    // Step 1: Get current commit (pull only if not dry run)
    if (options.verbose && !options.dryRun) {
      notes.push(`Pulling latest from ${codebasePath}...`);
    }
    const currentCommit = options.dryRun
      ? await this.getCurrentCommit(codebasePath)
      : await this.pullCodebase(codebasePath);
    if (options.dryRun) {
      notes.push("(DRY RUN - skipping git pull)");
    }

    // Step 2: Load sync state
    const syncStatePath = path.join(path.resolve(this.farmRoot, project.model), ".farm-sync.yaml");
    await ensureDir(path.dirname(syncStatePath));
    const syncState = await FarmSyncState.loadOrCreate(syncStatePath, project.name);

    const previousCommit = syncState.lastSyncCommit;
    notes.push(`Current commit: ${currentCommit}`);
    notes.push(`Previous sync commit: ${previousCommit || "none"}`);

    // Step 3: If no previous sync, this is initial sync - just record state
    if (!previousCommit) {
      notes.push("Initial sync - recording baseline only");
      if (!options.dryRun) {
        syncState.recordSync({
          timestamp: new Date().toISOString(),
          commit: currentCommit,
          status: "success",
          files_changed: 0,
          elements_affected: 0,
          notes: "Initial sync, no changes to sync",
        });
        await syncState.save(syncStatePath);
      } else {
        notes.push("(DRY RUN - sync state not recorded)");
      }

      return {
        status: "success",
        projectName: project.name,
        commitsBefore: "none",
        commitsAfter: currentCommit.substring(0, 8),
        filesChanged: { added: [], modified: [], deleted: [] },
        elementMappings: [],
        ambiguities: [],
        notes,
        dryRun: options.dryRun,
        suggestionDrift: await this.suggestionDrift(),
      };
    }

    // Step 4: Compute diff
    if (options.verbose) {
      notes.push(`Computing diff between ${previousCommit.substring(0, 8)} and ${currentCommit.substring(0, 8)}...`);
    }
    const diff = await this.computeDiff(codebasePath, previousCommit, currentCommit);

    // If no changes, return early
    if (diff.added.length === 0 && diff.modified.length === 0 && diff.deleted.length === 0) {
      notes.push("No changes detected");
      if (!options.dryRun) {
        syncState.recordSync({
          timestamp: new Date().toISOString(),
          commit: currentCommit,
          status: "success",
          files_changed: 0,
          elements_affected: 0,
          notes: "No changes to sync",
        });
        await syncState.save(syncStatePath);
      } else {
        notes.push("(DRY RUN - sync state not recorded)");
      }

      return {
        status: "success",
        projectName: project.name,
        commitsBefore: previousCommit.substring(0, 8),
        commitsAfter: currentCommit.substring(0, 8),
        filesChanged: diff,
        elementMappings: [],
        ambiguities: [],
        notes,
        dryRun: options.dryRun,
        suggestionDrift: await this.suggestionDrift(),
      };
    }

    notes.push(
      `Files changed: ${diff.added.length} added, ${diff.modified.length} modified, ${diff.deleted.length} deleted`
    );

    // Step 5: Check that model is available before attempting to map files
    if (!this.model) {
      notes.push("CRITICAL: Model is not loaded, cannot map files to elements");
      if (!options.dryRun) {
        syncState.recordSync({
          timestamp: new Date().toISOString(),
          commit: previousCommit, // Don't advance lastSyncCommit - stay at previous commit
          status: "failed",
          files_changed: diff.added.length + diff.modified.length + diff.deleted.length,
          elements_affected: 0,
          notes: "Model not loaded - file changes not synced. Load the model and retry to process these files.",
        });
        await syncState.save(syncStatePath);
      } else {
        notes.push("(DRY RUN - sync state not recorded)");
      }

      return {
        status: "failed",
        projectName: project.name,
        commitsBefore: previousCommit.substring(0, 8),
        commitsAfter: currentCommit.substring(0, 8),
        filesChanged: diff,
        elementMappings: [],
        ambiguities: [],
        notes,
        dryRun: options.dryRun,
      };
    }

    // Step 6: Map files to elements
    if (options.verbose) {
      notes.push("Mapping changed files to model elements...");
    }
    const mappings = await this.mapFilesToElements();

    // Step 7: Record ambiguities in sync state
    if (mappings.ambiguous.length > 0) {
      syncState.recordAmbiguities(
        mappings.ambiguous.map((m) => ({
          filePath: m.filePath,
          possibleElements: m.possibleElements.map((e) => ({
            elementId: e.elementId,
            layer: e.layer,
            confidence: e.confidence,
          })),
        }))
      );
      notes.push(`Ambiguities detected: ${mappings.ambiguous.length} files`);
    }

    // Step 8: Record sync in state (skip for dry run)
    const syncStatus = "success";

    if (!options.dryRun) {
      syncState.recordSync({
        timestamp: new Date().toISOString(),
        commit: currentCommit,
        status: syncStatus,
        files_changed: diff.added.length + diff.modified.length + diff.deleted.length,
        elements_affected: mappings.confident.length + mappings.ambiguous.length,
        notes: notes.join("\n"),
      });
      await syncState.save(syncStatePath);
    } else {
      notes.push("(DRY RUN - sync state not recorded)");
    }

    return {
      status: syncStatus,
      projectName: project.name,
      commitsBefore: previousCommit.substring(0, 8),
      commitsAfter: currentCommit.substring(0, 8),
      filesChanged: diff,
      elementMappings: mappings.confident,
      ambiguities: mappings.ambiguous,
      extract: { tool: "codebase_extract", since: previousCommit, project: project.name },
      notes,
      dryRun: options.dryRun,
      suggestionDrift: await this.suggestionDrift(),
    };
  }

  /**
   * What the cascade suggested at the last two full classify runs of the model's project (CASCADE_DESIGN.md
   * section 7, #1601): leads for the agent, never staged. Without two recorded runs, or an analyzer, it says
   * so (`not_checked`) rather than reporting no drift.
   */
  private async suggestionDrift(): Promise<SuggestionDriftResult | undefined> {
    if (!this.model) return undefined;
    try {
      const analyzer = (await readSession(this.model.rootPath))?.active_analyzer ?? "cbm";
      return await suggestionDriftFor(this.model.rootPath, analyzer);
    } catch (error) {
      return { state: "not_checked", reason: `The suggestion snapshots could not be read: ${getErrorMessage(error)}`, resolve: "Run `dr analyzer classify` to record a snapshot." };
    }
  }
}
