/**
 * Model Report Orchestrator
 *
 * Coordinates report generation across all 13 architecture layers.
 * The reports are generated on request only (#1748): `dr reports regenerate` and the model_reports
 * tool write them, by default to documentation-robotics/ (the README) and documentation-robotics/reports/
 * (the layer reports), or to another directory laid out the same way.
 */

import type { Model } from '../core/model.js';
import { ModelReportDataCollector } from './model-report-data.js';
import { ModelLayerReportGenerator } from './model-layer-report-generator.js';
import { ModelReadmeGenerator } from './model-readme-generator.js';
import { CANONICAL_LAYER_NAMES, type CanonicalLayerName } from '../core/layers.js';
import { getErrorMessage } from '../utils/errors.js';
import { getLayerReportFileName } from './model-report-utils.js';
import * as fs from 'fs/promises';
import * as path from 'path';

export class ModelReportOrchestrator {
  private collector: ModelReportDataCollector;
  private generator: ModelLayerReportGenerator;
  private readmeGenerator: ModelReadmeGenerator;
  /**
   * The report files this orchestrator wrote: one whose content only differs in its timestamps is
   * left alone (#1658). Relative to the project root, or absolute when they are written outside it.
   */
  readonly written: string[] = [];
  /** Where the README goes; the layer reports go in its `reports/` folder. */
  readonly outDir: string;

  constructor(private model: Model, private rootPath: string, outDir?: string) {
    this.outDir = outDir ? path.resolve(outDir) : path.join(rootPath, 'documentation-robotics');
    this.collector = new ModelReportDataCollector();
    const modelVersion = model.manifest.version || 'unknown';
    const generatedAt = new Date().toISOString();
    this.generator = new ModelLayerReportGenerator(modelVersion, generatedAt);
    this.readmeGenerator = new ModelReadmeGenerator(generatedAt);
  }

  /**
   * Regenerate all 13 layer reports and the README.
   * Lets mkdir errors propagate so callers can handle them with proper telemetry.
   * README is generated first so it exists even if a layer report throws.
   */
  async regenerateAll(): Promise<void> {
    // Ensure report directory exists
    const reportDir = this.getReportDir();
    await fs.mkdir(reportDir, { recursive: true });

    // Generate README first so it exists even if a layer report throws
    await this.generateReadme();

    // Generate all 13 layer reports
    for (const layerName of CANONICAL_LAYER_NAMES) {
      await this.generateLayerReport(layerName);
    }
  }

  /** A written file's path: relative to the project root, or absolute when it is outside it. */
  private displayPath(filePath: string): string {
    const relative = path.relative(this.rootPath, filePath);
    return relative.startsWith('..') || path.isAbsolute(relative) ? filePath : relative;
  }

  /**
   * Get the reports directory path.
   */
  private getReportDir(): string {
    return path.join(this.outDir, 'reports');
  }

  /**
   * Get the full file path for a layer report.
   */
  private getReportFilePath(layerName: CanonicalLayerName): string {
    const filename = getLayerReportFileName(layerName);
    return path.join(this.getReportDir(), filename);
  }

  /**
   * Generate and write a single layer report.
   * Separates concerns to distinguish programming bugs from I/O errors.
   * Lets generation and write errors propagate so callers can handle them with proper telemetry.
   */
  private async generateLayerReport(layerName: CanonicalLayerName): Promise<void> {
    let data;
    let markdown;

    try {
      // Collect layer data (may throw if programming bug or model is corrupted)
      data = this.collector.collectLayerData(this.model, layerName);

      // Generate markdown report (may throw if programming bug)
      markdown = this.generator.generate(data);
    } catch (error) {
      throw new Error(
        `Failed to generate report content for layer: ${layerName} (programming error or corrupted model) - ${getErrorMessage(error)}`,
        { cause: error }
      );
    }

    // Write to file (may throw for I/O errors like ENOSPC, EACCES, EIO)
    // Let write errors propagate so callers can handle them with proper telemetry
    const filePath = this.getReportFilePath(layerName);
    if (await writeIfChanged(filePath, markdown)) this.written.push(this.displayPath(filePath));
  }

  /**
   * Generate and write the model README.
   * Separates concerns to distinguish programming bugs from I/O errors.
   * Lets generation and write errors propagate so callers can handle them with proper telemetry.
   * README is written to documentation-robotics/README.md (outside reports/ folder).
   */
  private async generateReadme(): Promise<void> {
    let data;
    let markdown;

    try {
      // Collect model-wide data (may throw if programming bug or model is corrupted)
      data = this.collector.collectModelData(this.model);

      // Generate markdown README (may throw if programming bug)
      markdown = this.readmeGenerator.generate(data);
    } catch (error) {
      throw new Error(
        `Failed to generate README content (programming error or corrupted model) - ${getErrorMessage(error)}`,
        { cause: error }
      );
    }

    // Write to file (may throw for I/O errors like ENOSPC, EACCES, EIO)
    // Let write errors propagate so callers can handle them with proper telemetry
    const filePath = path.join(this.outDir, 'README.md');
    if (await writeIfChanged(filePath, markdown)) this.written.push(this.displayPath(filePath));
  }
}

/**
 * The footer's generation time changes on every generation, and the README's "Last Updated" row
 * (the manifest's modified time) on every save: neither is a change to the report's content.
 */
const GENERATED_AT = /^Generated: [^|\n]*\|/m;
const LAST_UPDATED_ROW = /^\|\s*Last Updated\s*\|[^\n]*$/m;

function withoutTimestamps(markdown: string): string {
  return markdown.replace(GENERATED_AT, 'Generated: |').replace(LAST_UPDATED_ROW, '| Last Updated |');
}

/**
 * Write a generated report unless the file already holds the same report apart from its
 * timestamps, so regenerating a report nothing changed leaves no diff. A file that cannot be read
 * is written.
 */
async function writeIfChanged(filePath: string, markdown: string): Promise<boolean> {
  let current: string | undefined;
  try {
    current = await fs.readFile(filePath, 'utf-8');
  } catch {
    current = undefined;
  }
  if (current !== undefined && withoutTimestamps(current) === withoutTimestamps(markdown)) {
    return false;
  }
  await fs.writeFile(filePath, markdown, 'utf-8');
  return true;
}
