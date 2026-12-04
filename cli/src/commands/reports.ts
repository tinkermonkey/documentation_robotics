/**
 * Reports subcommands for managing the maintained set of markdown layer reports
 */

import { Command } from "commander";
import ansis from "ansis";
import * as fs from "fs/promises";
import * as path from "path";
import { Model } from "../core/model.js";
import { CANONICAL_LAYER_NAMES } from "../core/layers.js";
import { getLayerReportFileName } from "../reports/model-report-utils.js";
import { ModelReportOrchestrator } from "../reports/model-report-orchestrator.js";
import { findProjectRoot } from "../utils/project-paths.js";
import { getErrorMessage } from "../utils/errors.js";

export function reportsCommands(parent: Command): void {
  parent
    .command("regenerate")
    .description("Regenerate all 13 markdown layer reports and the README; a report that differs only in its Generated: line is left alone")
    .addHelpText(
      "after",
      `
Examples:
  $ dr reports regenerate    # Regenerate the 13 layer reports and the README`
    )
    .action(async () => {
      await reportsRegenerateCommand();
    });
}

/**
 * Delete existing layer reports and regenerate all 13 markdown reports.
 */
export async function reportsRegenerateCommand(): Promise<void> {
  try {
    const projectRoot = await findProjectRoot();
    if (!projectRoot) {
      console.error(ansis.red("Error: No DR project found"));
      console.error(ansis.dim('Run "dr init" to create a new project'));
      process.exit(1);
    }

    await regenerateLayerReports(projectRoot);
  } catch (error) {
    console.error(ansis.red(`Error: ${getErrorMessage(error)}`));
    process.exit(1);
  }
}

/** What a regeneration did: the files it wrote and the stale reports it removed (paths relative to the project root). */
export interface RegenerateResult {
  written: string[];
  removed: string[];
}

/**
 * Regenerate all 13 layer reports and the README. A report whose only difference is its `Generated:` line (or the
 * README's `Last Updated` row) is left as it is, so regenerating after a git merge of the model leaves no diff
 * where nothing changed (#1658). Reports of removed or renamed layers are deleted. Exported for use in the
 * upgrade command and `model_validate`.
 *
 * @param log - where the progress lines go (default stdout); the MCP server passes its own,
 *   since its stdout carries the protocol
 */
export async function regenerateLayerReports(
  projectRoot: string,
  log: (message: string) => void = (message) => console.log(message)
): Promise<RegenerateResult> {
  const reportDir = path.join(projectRoot, "documentation-robotics", "reports");

  log(ansis.dim("Loading model..."));
  const model = await Model.load(projectRoot);

  const orchestrator = new ModelReportOrchestrator(model, projectRoot);
  log(ansis.dim("Generating 13 layer reports and README..."));
  await orchestrator.regenerateAll();

  // Stale reports (a removed or renamed layer) don't linger; the reports just generated stay as they are.
  const current = new Set(CANONICAL_LAYER_NAMES.map((layer) => getLayerReportFileName(layer)));
  const removed: string[] = [];
  for (const entry of await fs.readdir(reportDir)) {
    if (entry.endsWith(".md") && !current.has(entry)) {
      await fs.rm(path.join(reportDir, entry), { force: true });
      removed.push(path.join("documentation-robotics", "reports", entry));
    }
  }

  const unchanged = 14 - orchestrator.written.length;
  log(ansis.green(`✓ 13 layer reports and README regenerated: ${orchestrator.written.length} written, ${unchanged} unchanged${removed.length ? `, ${removed.length} stale removed` : ""}`));
  log(ansis.dim("  Reports written to: documentation-robotics/reports/"));
  log(ansis.dim("  README written to: documentation-robotics/README.md"));
  return { written: orchestrator.written, removed };
}

/**
 * Check whether any layer reports exist in the reports directory.
 * Returns false if the directory doesn't exist or contains no .md files.
 */
export async function hasLayerReports(projectRoot: string): Promise<boolean> {
  const reportDir = path.join(projectRoot, "documentation-robotics", "reports");
  try {
    const entries = await fs.readdir(reportDir);
    return entries.some((f) => f.endsWith(".md"));
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return false;
    throw error;
  }
}
