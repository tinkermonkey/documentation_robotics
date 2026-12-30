/**
 * Audit command - Analyze relationship coverage, gaps, duplicates, and balance
 */

import ansis from "ansis";
import { writeOutput, ensureDir } from "../utils/file-io.js";
import { getErrorMessage, CLIError } from "../utils/errors.js";
import {
  formatAuditReport,
  formatNodeAuditReport,
  AuditReportFormat,
} from "../export/audit-formatters.js";
import { SnapshotStorage } from "../audit/snapshot-storage.js";
import { ModelAuditOrchestrator } from "../audit/relationships/model/orchestrator.js";
import { ModelNodeAuditOrchestrator } from "../audit/nodes/model/orchestrator.js";
import { formatDate } from "../utils/date-utils.js";
import path from "path";

export type AuditType = "relationships" | "nodes" | "all";

export interface AuditOptions {
  layer?: string;
  type?: AuditType;
  format?: AuditReportFormat;
  output?: string;
  verbose?: boolean;
  debug?: boolean;
  saveSnapshot?: boolean;
  projectRoot?: string;
}

/**
 * Run the audit command
 */
export async function auditCommand(options: AuditOptions): Promise<void> {
  try {
    const validAuditTypes: AuditType[] = ["relationships", "nodes", "all"];
    if (options.type && !validAuditTypes.includes(options.type)) {
      throw new CLIError(
        `Invalid audit type: "${options.type}". Valid values are: ${validAuditTypes.join(", ")}.`
      );
    }
    const auditType: AuditType = options.type ?? "relationships";
    const projectRoot = options.projectRoot ?? process.cwd();

    // Determine output format
    let format: AuditReportFormat = "text";
    if (options.format) {
      format = options.format;
    } else if (options.output) {
      const ext = path.extname(options.output).toLowerCase();
      if (ext === ".json") {
        format = "json";
      } else if (ext === ".md") {
        format = "markdown";
      }
    }

    let output: string;

    if (auditType === "nodes") {
      // Node type audit - analyzes element types in the model
      const orchestrator = new ModelNodeAuditOrchestrator();
      const report = await orchestrator.runAudit({
        layer: options.layer,
        verbose: options.verbose,
        projectRoot,
      });

      output = formatNodeAuditReport(report, { format, verbose: options.verbose });
    } else if (auditType === "all") {
      // Combined audit - run both independently; one failing does not suppress the other
      const [relResult, nodeResult] = await Promise.allSettled([
        new ModelAuditOrchestrator().runAudit({
          layer: options.layer,
          verbose: options.verbose,
          debug: options.debug,
          projectRoot,
        }),
        new ModelNodeAuditOrchestrator().runAudit({
          layer: options.layer,
          verbose: options.verbose,
          projectRoot,
        }),
      ]);

      let relOutput: string | undefined;
      let nodeOutput: string | undefined;

      if (relResult.status === "fulfilled") {
        relOutput = formatAuditReport(relResult.value, { format, verbose: options.verbose });
      } else {
        console.error(ansis.red(`⚠️  Relationship audit failed: ${getErrorMessage(relResult.reason)}`));
      }
      if (nodeResult.status === "fulfilled") {
        nodeOutput = formatNodeAuditReport(nodeResult.value, { format, verbose: options.verbose });
      } else {
        console.error(ansis.red(`⚠️  Node audit failed: ${getErrorMessage(nodeResult.reason)}`));
      }

      if (!relOutput && !nodeOutput) {
        throw new CLIError("Both audit types failed. See errors above.");
      }

      if (format === "json") {
        const merged: Record<string, unknown> = {};
        if (relOutput) merged.relationships = JSON.parse(relOutput);
        if (nodeOutput) merged.nodes = JSON.parse(nodeOutput);
        output = JSON.stringify(merged, null, 2);
      } else {
        output = [relOutput, nodeOutput].filter(Boolean).join("\n\n");
      }
    } else {
      // Default: relationships audit - analyzes the project's actual relationship instances
      const orchestrator = new ModelAuditOrchestrator();
      const report = await orchestrator.runAudit({
        layer: options.layer,
        verbose: options.verbose,
        debug: options.debug,
        projectRoot,
      });

      output = formatAuditReport(report, { format, verbose: options.verbose });

      // Save snapshot if requested (relationships audit only)
      if (options.saveSnapshot) {
        if (options.debug) {
          console.log(ansis.dim("Saving audit snapshot..."));
        }

        const storage = new SnapshotStorage();
        const metadata = await storage.save(report);

        console.log(ansis.green(`✓ Snapshot saved: ${metadata.id}`));
        console.log(ansis.dim(`  Timestamp: ${formatDate(metadata.timestamp)}`));
      }
    }

    // Write to file or stdout
    if (options.output) {
      const outputPath = path.resolve(projectRoot, options.output);
      const outputDir = path.dirname(outputPath);

      await ensureDir(outputDir);
      await writeOutput(outputPath, output);

      console.log(ansis.green(`✓ Audit report written to ${options.output}`));
    } else {
      console.log(output);
    }
  } catch (error) {
    const message = getErrorMessage(error);
    if (options.debug) {
      console.error(error);
    }
    throw new CLIError(`Audit failed: ${message}`);
  }
}
