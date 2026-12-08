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
    .description("Write the README and the 13 markdown layer reports from the model; a file that differs only in its Generated: line is left alone")
    .option("--out <dir>", "Directory to write to: the README goes in it and the layer reports in its reports/ folder (default: documentation-robotics/)")
    .addHelpText(
      "after",
      `
The reports are not kept up to date as the model changes: this writes them when you want them (#1748).

Examples:
  $ dr reports regenerate                 # Write documentation-robotics/README.md and documentation-robotics/reports/
  $ dr reports regenerate --out ./site    # Write ./site/README.md and ./site/reports/`
    )
    .action(async (options: { out?: string }) => {
      await reportsRegenerateCommand(options);
    });
}

/**
 * Write the README and all 13 markdown layer reports, to `--out` or the default location.
 */
export async function reportsRegenerateCommand(options: { out?: string } = {}): Promise<void> {
  try {
    const projectRoot = await findProjectRoot();
    if (!projectRoot) {
      console.error(ansis.red("Error: No DR project found"));
      console.error(ansis.dim('Run "dr init" to create a new project'));
      process.exit(1);
    }

    await regenerateLayerReports(projectRoot, undefined, options.out);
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
 * Write all 13 layer reports and the README. A report whose only difference is its `Generated:` line (or the
 * README's `Last Updated` row) is left as it is, so regenerating after a git merge of the model leaves no diff
 * where nothing changed (#1658). Exported for `model_validate` (reports: true) and the `model_reports` tool.
 *
 * Written to documentation-robotics/ (the README) and documentation-robotics/reports/ (the layer reports), or,
 * with `outDir`, to that directory and its reports/ folder. Reports of removed or renamed layers are deleted from
 * the default location only: a directory the caller named may hold files that are not ours.
 *
 * @param log - where the progress lines go (default stdout); the MCP server passes its own,
 *   since its stdout carries the protocol
 * @param outDir - where to write instead of the default location
 */
export async function regenerateLayerReports(
  projectRoot: string,
  log: (message: string) => void = (message) => console.log(message),
  outDir?: string
): Promise<RegenerateResult> {
  log(ansis.dim("Loading model..."));
  const model = await Model.load(projectRoot);

  const orchestrator = new ModelReportOrchestrator(model, projectRoot, outDir);
  const reportDir = path.join(orchestrator.outDir, "reports");
  log(ansis.dim("Generating 13 layer reports and README..."));
  await orchestrator.regenerateAll();

  // Stale reports (a removed or renamed layer) don't linger in the default location; the reports just generated stay as they are.
  const removed: string[] = [];
  if (!outDir) {
    const current = new Set(CANONICAL_LAYER_NAMES.map((layer) => getLayerReportFileName(layer)));
    for (const entry of await fs.readdir(reportDir)) {
      if (entry.endsWith(".md") && !current.has(entry)) {
        await fs.rm(path.join(reportDir, entry), { force: true });
        removed.push(path.join("documentation-robotics", "reports", entry));
      }
    }
  }

  const unchanged = 14 - orchestrator.written.length;
  log(ansis.green(`✓ 13 layer reports and README regenerated: ${orchestrator.written.length} written, ${unchanged} unchanged${removed.length ? `, ${removed.length} stale removed` : ""}`));
  log(ansis.dim(`  Reports written to: ${reportDir}`));
  log(ansis.dim(`  README written to: ${path.join(orchestrator.outDir, "README.md")}`));
  return { written: orchestrator.written, removed };
}
