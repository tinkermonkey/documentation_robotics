/**
 * Verify report formatters
 * Supports text (default), JSON, and markdown output formats for verification reports
 */

import ansis from "ansis";
import type { VerifyReport, MatchedEntry, GraphOnlyEntry, ModelOnlyEntry, IgnoredEntry, LayerVerifyEntry, NotCheckedGroup } from "../analyzers/types.js";
import { formatDate } from "../utils/date-utils.js";
import { escapeMarkdown } from "./markdown-utils.js";
import { codebaseVerifyInterpret } from "../core/verify-interpret.js";

export type VerifyReportFormat = "text" | "json" | "markdown";

export interface VerifyFormatterOptions {
  format: VerifyReportFormat;
}

/**
 * Format verify report for output
 */
export function formatVerifyReport(report: VerifyReport, options: VerifyFormatterOptions): string {
  const format: VerifyReportFormat = options.format;
  switch (format) {
    case "json":
      return formatVerifyJSON(report);
    case "markdown":
      return formatVerifyMarkdown(report);
    case "text":
      return formatVerifyText(report);
    default:
      // Exhaustive check: if this line is reached, options.format is not a valid VerifyReportFormat
      const _exhaustive: never = format;
      return _exhaustive;
  }
}

/**
 * Format as JSON
 */
export function formatVerifyJSON(report: VerifyReport): string {
  // The same interpret block codebase_verify opens its answer with: what the lists are and how to start judging them.
  const interpret = codebaseVerifyInterpret({ layers: report.layers, buckets: report.buckets });
  return JSON.stringify({ ...report, interpret }, null, 2) + "\n";
}

/**
 * Whether the report checked the API layer. A report with per-layer results lists the API layer
 * among them when it was asked for; one without them (older reports) is the API check alone.
 */
function apiChecked(report: VerifyReport): boolean {
  return !report.layers || report.layers.some((l) => l.layer === "api");
}

/** The per-layer results other than the API layer's top-level buckets. */
function otherLayers(report: VerifyReport) {
  return (report.layers ?? []).filter((l) => l.layer !== "api");
}

/**
 * Format as Markdown
 */
export function formatVerifyMarkdown(report: VerifyReport): string {
  const lines: string[] = [];
  const api = apiChecked(report);
  const others = otherLayers(report);

  // Header
  lines.push(api ? `# API Verification Report` : `# Verification Report`);
  lines.push("");
  lines.push(`**Project:** ${escapeMarkdown(report.project_root)}`);
  lines.push(`**Generated:** ${formatDate(report.generated_at)}`);
  lines.push(`**Analyzer:** ${escapeMarkdown(report.analyzer)} (indexed: ${formatDate(report.analyzer_indexed_at)})`);
  lines.push("");
  const interpret = codebaseVerifyInterpret({ layers: report.layers, buckets: report.buckets });
  lines.push("## How to read this report", "", escapeMarkdown(interpret.rule), "");
  interpret.start.forEach((step, i) => lines.push(`${i + 1}. ${escapeMarkdown(step)}`));
  lines.push("");

  // Table of Contents
  lines.push("## Contents");
  lines.push("- [Changeset Context](#changeset-context)");
  if (api) {
    lines.push("- [Summary](#summary)");
    lines.push("- [Matched Entries](#matched-entries)");
    lines.push("- [Graph-only Entries (Gaps)](#graph-only-entries-gaps)");
    lines.push("- [Model-only Entries (Drift)](#model-only-entries-drift)");
    lines.push("- [Ignored Entries](#ignored-entries)");
  }
  for (const layer of others) lines.push(`- [Layer: ${layer.layer}](#layer-${layer.layer})`);
  lines.push("");

  // Changeset context
  formatChangesetContextMarkdown(lines, report);
  lines.push("");
  const rejectionsMd = rejectionsLine(report);
  if (rejectionsMd) {
    lines.push(`**${escapeMarkdown(rejectionsMd)}**`);
    lines.push("");
  }

  if (api) {
    // Summary section
    formatSummaryMarkdown(lines, report);
    lines.push("");

    // Matched section
    formatMatchedMarkdown(lines, report.buckets.matched);
    lines.push("");

    // Graph-only section (gaps)
    formatGraphOnlyMarkdown(lines, report.buckets.in_graph_only, report.summary);
    lines.push("");

    // Model-only section (drift)
    formatModelOnlyMarkdown(lines, report.buckets.in_model_only, report.summary);
    lines.push("");

    // Ignored section
    formatIgnoredMarkdown(lines, report.buckets.ignored);
    lines.push("");
  }

  // The other layers (data-store, technology, testing), and layers whose check failed
  formatLayersMarkdown(lines, report);

  return lines.join("\n");
}

/**
 * What to print when no route is in the code only. "No gaps" is said only when routes were
 * discovered: with none found, nothing was compared on this side.
 */
function noGapsLine(summary: VerifyReport["summary"]): string {
  return summary.total_graph_entries === 0
    ? "No routes were discovered in the code, so none could be missing from the model."
    : "No gaps detected — all discovered routes are in the model.";
}

/**
 * What to print when no operation is in the model only. "No drift" is said only when every model
 * operation was compared: an operation that could not be checked is neither drift nor in step.
 */
function noDriftLine(summary: VerifyReport["summary"]): string {
  const unchecked = (summary.elements_without_source_ref ?? 0) + (summary.elements_not_checked ?? 0) + (summary.not_indexed_count ?? 0);
  if (summary.total_model_entries === 0) return "The model has no API operations to compare.";
  if (unchecked > 0) {
    const checked = summary.total_model_entries - unchecked;
    return (
      `No operation is in the model only among the ${checked} checked. ${unchecked} of the model's ${summary.total_model_entries} ` +
      "could not be checked: that is not \"no drift\" (the api layer's status below says why)."
    );
  }
  return "No drift detected — all model operations were discovered.";
}

/** Said beside routes in the code only: how they get into the model. Names no deprecated command. */
const GAPS_TIP =
  "Extraction stages an operation for each of these, with its source reference. An operation added by hand is matched " +
  "only when it carries a source file and symbol, or http_method and http_path.";

/**
 * The recorded rejections a report applied, in one line: the file, how many were read and how many
 * each layer applied, or why none was (no file, or a read error). Printed in every format, since a
 * rejection changes what a layer reports.
 */
function rejectionsLine(report: VerifyReport): string | null {
  const r = report.rejections;
  if (!r) return null;
  if (r.error) return `Recorded rejections: none applied, ${r.error}. Entries someone rejected may be listed as in the code only.`;
  if (!r.found) return `Recorded rejections: none (${r.file} is not in this worktree).`;
  const applied = Object.entries(r.applied).map(([layer, n]) => `${layer} ${n}`).join(", ");
  return `Recorded rejections: ${r.recorded.elements} read from ${r.file}; applied ${applied || "none"} (listed under each layer's ignored). The file is this worktree's own and not in git, so another worktree or clone may report differently.`;
}

/** A layer's status sentence without the label it starts with ("Not checked: ..."), which the report prints itself. */
function statusSentence(layer: NonNullable<VerifyReport["layers"]>[number]): string {
  const label = `${STATUS_LABEL[layer.status]}: `;
  return layer.status_text.startsWith(label) ? layer.status_text.slice(label.length) : layer.status_text;
}

/** An entry's dotted id when the model gave one, else its id. */
const entryId = (entry: { id: string; path?: string }) => entry.path ?? entry.id;

/** Ids printed per not-checked group in the text and markdown reports; the JSON report has them all. */
const NOT_CHECKED_IDS_SHOWN = 20;

/** A not-checked id as those reports print it: a duplicate says what it duplicates. */
const notCheckedName = (group: NotCheckedGroup, id: string) => (group.duplicate_of?.[id] ? `${id} (duplicate of ${group.duplicate_of[id]})` : id);

/** A layer's status as the reports print it. */
const STATUS_LABEL: Record<NonNullable<VerifyReport["layers"]>[number]["status"], string> = {
  in_step: "In step",
  partial: "Partial",
  drifted: "Drifted",
  not_checked: "Not checked",
};

/**
 * Format the per-layer checks beyond the API layer, the API layer's parse gaps, and the layers
 * whose check failed, for markdown output
 */
function formatLayersMarkdown(lines: string[], report: VerifyReport): void {
  const table = (title: string, entries: LayerVerifyEntry[] | undefined) => {
    if (!entries?.length) return;
    lines.push(`### ${title} (${entries.length})`);
    lines.push("");
    lines.push("| ID | Type | Files | Reason |");
    lines.push("|----|------|-------|--------|");
    for (const e of entries.slice(0, 50)) {
      lines.push(`| ${escapeMarkdown(e.id)} | ${escapeMarkdown(e.type)} | ${escapeMarkdown(e.files.join(", "))} | ${escapeMarkdown(e.reason ?? "")} |`);
    }
    if (entries.length > 50) lines.push(`| _... and ${entries.length - 50} more_ | | | |`);
    lines.push("");
  };
  const status = (layer: NonNullable<VerifyReport["layers"]>[number]) => {
    lines.push(`**${STATUS_LABEL[layer.status]}:** ${escapeMarkdown(statusSentence(layer))}`);
    lines.push("");
    for (const group of layer.not_checked ?? []) {
      const shown = group.ids.slice(0, NOT_CHECKED_IDS_SHOWN).map((id) => notCheckedName(group, id));
      const more = group.count > shown.length ? `, ... (${group.count - shown.length} more; --json lists them all)` : "";
      lines.push(
        `- Not checked (${group.count}): ${escapeMarkdown(group.reason)}${group.to_check ? `. To check: ${escapeMarkdown(group.to_check)}` : ""}: ` +
          `${escapeMarkdown(shown.join(", "))}${more}`
      );
    }
    if (layer.not_checked?.length) lines.push("");
  };
  for (const layer of report.layers ?? []) {
    const { summary, buckets } = layer;
    if (layer.layer === "api") {
      lines.push("## Layer: api");
      lines.push("");
      status(layer);
      table("API operations not indexed (parse gaps, not drift)", buckets.not_indexed);
      continue;
    }
    lines.push(`## Layer: ${escapeMarkdown(layer.layer)}`);
    lines.push("");
    lines.push(`_${escapeMarkdown(layer.checks)}_`);
    lines.push("");
    status(layer);
    lines.push("| Metric | Count |");
    lines.push("|--------|-------|");
    lines.push(`| Matched | ${summary.matched_count} |`);
    lines.push(`| In code only (gaps) | ${summary.gap_count} |`);
    lines.push(`| In model only (drift) | ${summary.drift_count} |`);
    lines.push(`| Not indexed (parse gaps) | ${summary.not_indexed_count} |`);
    if (summary.ignored_count) lines.push(`| Ignored | ${summary.ignored_count} |`);
    lines.push(`| Not checked | ${summary.elements_not_checked} |`);
    lines.push(`| Without a source | ${summary.elements_without_source_ref} |`);
    lines.push("");
    table("In code only", buckets.in_graph_only);
    table("Suggested by a rule, to check (not a gap or drift)", buckets.suggested_to_check ?? []);
    table("In model only (drift)", buckets.in_model_only);
    table("Not indexed (parse gaps, not drift)", buckets.not_indexed);
    table("Ignored", buckets.ignored);
    if (layer.relationships) {
      const r = layer.relationships;
      lines.push(`**tests relationships:** matched ${r.matched.length}, in code only ${r.in_graph_only.length}, to check ${r.tests_to_check.length}${r.inferred_to_check?.length ? `, inferred ${r.inferred_to_check.length}` : ""}${r.ignored?.length ? `, ignored ${r.ignored.length}` : ""}`);
      lines.push("");
      if (r.tests_to_check.length && layer.tests_to_check_note) lines.push(escapeMarkdown(layer.tests_to_check_note), "");
      for (const rel of r.tests_to_check) lines.push(`- ${escapeMarkdown(`${rel.source} ${rel.predicate} ${rel.target}`)} (to check${rel.reason ? `: ${escapeMarkdown(rel.reason)}` : ""})`);
      if (r.tests_to_check.length) lines.push("");
      if (r.inferred_to_check?.length) {
        if (layer.inferred_to_check_note) lines.push(escapeMarkdown(layer.inferred_to_check_note), "");
        for (const rel of r.inferred_to_check) lines.push(`- ${escapeMarkdown(`${rel.source} ${rel.predicate} ${rel.target}`)} (inferred${rel.edge ? `, ${escapeMarkdown(rel.edge)}` : ""})`);
        lines.push("");
      }
      for (const rel of r.accepted_gaps ?? []) lines.push(`- ${escapeMarkdown(`${rel.source} ${rel.predicate} ${rel.target}`)} (accepted gap: ${escapeMarkdown(rel.reason ?? "no reason recorded")})`);
      if (r.accepted_gaps?.length) lines.push("");
      for (const rel of r.ignored ?? []) lines.push(`- ${escapeMarkdown(`${rel.source} ${rel.predicate} ${rel.target}`)} (ignored: ${escapeMarkdown(rel.reason ?? "no reason recorded")})`);
      if (r.ignored?.length) lines.push("");
    }
  }
  if (report.layers_not_verified?.length) {
    lines.push("## Layers Not Verified");
    lines.push("");
    for (const { layer, reason } of report.layers_not_verified) lines.push(`- **${escapeMarkdown(layer)}**: ${escapeMarkdown(reason)}`);
    lines.push("");
  }
}

/**
 * Format changeset context for markdown output
 */
function formatChangesetContextMarkdown(lines: string[], report: VerifyReport): void {
  const context = report.changeset_context;

  lines.push("## Changeset Context");

  if (context.active_changeset) {
    lines.push(`- **Active Changeset:** ${escapeMarkdown(context.active_changeset)}`);
    lines.push(`- **Verified Against:** changeset view`);
  } else {
    lines.push(`- **Active Changeset:** none`);
    lines.push(`- **Verified Against:** base model`);
  }
}

/**
 * Format summary statistics for markdown output
 */
function formatSummaryMarkdown(lines: string[], report: VerifyReport): void {
  const summary = report.summary;
  const api = report.layers?.find((l) => l.layer === "api");

  lines.push("## Summary");
  lines.push("");
  // The API layer's status first: the counts below don't say what was left unchecked.
  if (api) {
    lines.push(`**${STATUS_LABEL[api.status]}:** ${escapeMarkdown(statusSentence(api))}`);
    lines.push("");
  }
  lines.push("| Metric | Count | Description |");
  lines.push("|--------|-------|-------------|");
  lines.push(`| Matched | ${summary.matched_count} | Operations found in both graph and model |`);
  lines.push(`| Graph-only | ${summary.gap_count} | Routes discovered but not in model (gaps) |`);
  lines.push(`| Model-only | ${summary.drift_count} | Operations defined but not discovered (drift) |`);
  lines.push(`| Ignored | ${summary.ignored_count} | Entries excluded by rules |`);
  lines.push("");
  lines.push(`**Total Graph Entries Analyzed:** ${summary.total_graph_entries}`);
  lines.push("");
  lines.push(`**Total Model Entries (API Layer):** ${summary.total_model_entries}`);
  if (summary.elements_without_source_ref > 0) {
    lines.push(`_(${summary.elements_without_source_ref} element(s) not checked — no source attribution)_`);
  }
  if (summary.elements_not_checked) {
    lines.push(`_(${summary.elements_not_checked} element(s) not checked — sourced to a file the analyzer reads no route from)_`);
  }
}

/**
 * Format matched entries for markdown output
 */
function formatMatchedMarkdown(lines: string[], matched: MatchedEntry[]): void {
  lines.push(`## Matched Entries`);
  lines.push("");

  if (matched.length === 0) {
    lines.push("_No matched entries._");
    return;
  }

  lines.push(`**Count:** ${matched.length}`);
  lines.push("");
  lines.push("| ID | Type | Source |");
  lines.push("|----|----|--------|");

  for (const entry of matched.slice(0, 50)) {
    const source = `${escapeMarkdown(entry.source_file)}:${escapeMarkdown(entry.source_symbol)}`;
    lines.push(`| ${escapeMarkdown(entryId(entry))} | ${escapeMarkdown(entry.type)} | ${source} |`);
  }

  if (matched.length > 50) {
    lines.push("");
    lines.push(`_... and ${matched.length - 50} more entries._`);
  }
}

/**
 * Format graph-only entries for markdown output (gaps)
 */
function formatGraphOnlyMarkdown(lines: string[], graphOnly: GraphOnlyEntry[], summary: VerifyReport["summary"]): void {
  lines.push(`## Graph-only Entries (Gaps)`);
  lines.push("");

  if (graphOnly.length === 0) {
    lines.push(`_${noGapsLine(summary)}_`);
    return;
  }

  lines.push(`**Count:** ${graphOnly.length}`);
  lines.push("");
  lines.push("Routes discovered in the codebase but missing from the model:");
  lines.push("");
  lines.push(`> **Tip:** ${GAPS_TIP}`);
  lines.push("");
  lines.push("| ID | Endpoint | Source |");
  lines.push("|----|----|--------|");

  for (const entry of graphOnly.slice(0, 50)) {
    const endpoint = entry.http_method && entry.http_path ? `${entry.http_method} ${entry.http_path}` : "—";
    const source = `${escapeMarkdown(entry.source_file)}:${escapeMarkdown(entry.source_symbol)}`;
    lines.push(`| ${escapeMarkdown(entry.id)} | ${escapeMarkdown(endpoint)} | ${source} |`);
  }

  if (graphOnly.length > 50) {
    lines.push("");
    lines.push(`_... and ${graphOnly.length - 50} more entries._`);
  }
}

/**
 * Format model-only entries for markdown output (drift)
 */
function formatModelOnlyMarkdown(lines: string[], modelOnly: ModelOnlyEntry[], summary: VerifyReport["summary"]): void {
  lines.push(`## Model-only Entries (Drift)`);
  lines.push("");

  if (modelOnly.length === 0) {
    lines.push(`_${noDriftLine(summary)}_`);
    return;
  }

  lines.push(`**Count:** ${modelOnly.length}`);
  lines.push("");
  lines.push("Operations defined in the model but not found in the codebase:");
  lines.push("");
  lines.push("| ID | Type | Source |");
  lines.push("|----|----|--------|");

  for (const entry of modelOnly.slice(0, 50)) {
    const source = `${escapeMarkdown(entry.source_file)}:${escapeMarkdown(entry.source_symbol)}`;
    lines.push(`| ${escapeMarkdown(entryId(entry))} | ${escapeMarkdown(entry.type)} | ${source} |`);
  }

  if (modelOnly.length > 50) {
    lines.push("");
    lines.push(`_... and ${modelOnly.length - 50} more entries._`);
  }
}

/**
 * Format ignored entries for markdown output
 */
function formatIgnoredMarkdown(lines: string[], ignored: IgnoredEntry[]): void {
  lines.push(`## Ignored Entries`);
  lines.push("");

  if (ignored.length === 0) {
    lines.push("_No ignored entries._");
    return;
  }

  lines.push(`**Count:** ${ignored.length}`);
  lines.push("");

  // Group by entry type
  const byType = new Map<string, IgnoredEntry[]>();
  for (const entry of ignored) {
    const group = byType.get(entry.entry_type) ?? [];
    group.push(entry);
    byType.set(entry.entry_type, group);
  }

  for (const [type, entries] of byType) {
    lines.push(`### ${escapeMarkdown(type)} (${entries.length})`);
    lines.push("");
    lines.push("| ID | Reason |");
    lines.push("|----|----|");

    for (const entry of entries.slice(0, 20)) {
      lines.push(`| ${escapeMarkdown(entry.id)} | ${escapeMarkdown(entry.reason)} |`);
    }

    if (entries.length > 20) {
      lines.push(`| _... and ${entries.length - 20} more_ | |`);
    }
    lines.push("");
  }
}

/**
 * Format as plain text (default)
 */
export function formatVerifyText(report: VerifyReport): string {
  const lines: string[] = [];

  const api = apiChecked(report);

  // Header
  lines.push("");
  lines.push(ansis.bold(`✓ ${api ? "API " : ""}Verification Report: ${ansis.cyan(report.project_root)}`));
  lines.push(ansis.dim("=".repeat(80)));
  lines.push("");
  lines.push(`Generated: ${formatDate(report.generated_at)}`);
  lines.push(`Analyzer: ${report.analyzer} (indexed: ${formatDate(report.analyzer_indexed_at)})`);
  lines.push("");
  const interpret = codebaseVerifyInterpret({ layers: report.layers, buckets: report.buckets });
  lines.push(ansis.bold("How to read this report"), ansis.dim(interpret.rule));
  interpret.start.forEach((step, i) => lines.push(ansis.dim(`  ${i + 1}. ${step}`)));
  lines.push("");

  // Changeset context
  formatChangesetContextText(lines, report);
  lines.push("");
  const rejectionsText = rejectionsLine(report);
  if (rejectionsText) {
    lines.push(report.rejections?.error ? ansis.yellow(rejectionsText) : ansis.dim(rejectionsText));
    lines.push("");
  }

  // The API layer's sections, when it was asked for: an all-zero API summary would read as a result.
  if (api) {
    // Summary section
    formatSummaryText(lines, report);
    lines.push("");

    // Matched section
    formatMatchedText(lines, report.buckets.matched);
    lines.push("");

    // Graph-only section (gaps)
    formatGraphOnlyText(lines, report.buckets.in_graph_only, report.summary);
    lines.push("");

    // Model-only section (drift)
    formatModelOnlyText(lines, report.buckets.in_model_only, report.summary);
    lines.push("");

    // Ignored section
    formatIgnoredText(lines, report.buckets.ignored);
    lines.push("");
  }

  // The other layers (data-store, technology, testing), parse gaps, and layers whose check failed
  formatLayersText(lines, report);

  return lines.join("\n");
}

/**
 * Format the per-layer checks beyond the API layer's buckets, and every layer's not-indexed
 * elements, for text output
 */
function formatLayersText(lines: string[], report: VerifyReport): void {
  for (const layer of report.layers ?? []) {
    const { summary, buckets } = layer;
    lines.push(ansis.bold.blue(`Layer: ${layer.layer}`));
    lines.push(ansis.dim("─".repeat(60)));
    lines.push(ansis.dim(layer.checks));
    // In step, partial, drifted or not checked: never left to be read off the counts.
    const paint = layer.status === "in_step" ? ansis.green : layer.status === "drifted" ? ansis.red : ansis.yellow;
    lines.push(`${paint(STATUS_LABEL[layer.status])}: ${statusSentence(layer)}`);
    for (const group of layer.not_checked ?? []) {
      lines.push(`  Not checked (${group.count}): ${group.reason}${group.to_check ? `. To check: ${group.to_check}` : ""}`);
      const shown = group.ids.slice(0, NOT_CHECKED_IDS_SHOWN).map((id) => notCheckedName(group, id));
      lines.push(ansis.dim(`    ${shown.join(", ")}${group.count > shown.length ? `, ... (${group.count - shown.length} more; --json lists them all)` : ""}`));
    }
    lines.push(
      `Matched: ${summary.matched_count}   In code only: ${summary.gap_count}   In model only (drift): ${summary.drift_count}   ` +
        `Not indexed: ${summary.not_indexed_count}${summary.ignored_count ? `   Ignored: ${summary.ignored_count}` : ""}`
    );
    const list = (title: string, entries: typeof buckets.matched) => {
      if (entries.length === 0 || (layer.layer === "api" && title !== "Not indexed (parse gaps, not drift)")) return;
      lines.push(ansis.bold(title));
      for (const e of entries) {
        lines.push(`  ${e.id} (${e.type})${e.files.length ? ` ${ansis.dim(e.files.join(", "))}` : ""}${e.reason ? ` - ${e.reason}` : ""}`);
      }
    };
    list("In code only", buckets.in_graph_only);
    list("Suggested by a rule, to check (not a gap or drift)", buckets.suggested_to_check ?? []);
    list("In model only (drift)", buckets.in_model_only);
    list("Not indexed (parse gaps, not drift)", buckets.not_indexed);
    list("Ignored", buckets.ignored ?? []);
    if (layer.relationships) {
      const r = layer.relationships;
      lines.push(`tests relationships: matched ${r.matched.length}, in code only ${r.in_graph_only.length}, to check ${r.tests_to_check.length}${r.inferred_to_check?.length ? `, inferred ${r.inferred_to_check.length}` : ""}${r.ignored?.length ? `, ignored ${r.ignored.length}` : ""}`);
      if (r.tests_to_check.length && layer.tests_to_check_note) lines.push(`  ${layer.tests_to_check_note}`);
      for (const rel of r.tests_to_check) lines.push(`  ${rel.source} ${rel.predicate} ${rel.target} (to check${rel.reason ? `: ${rel.reason}` : ""})`);
      if (r.inferred_to_check?.length && layer.inferred_to_check_note) lines.push(`  ${layer.inferred_to_check_note}`);
      for (const rel of r.inferred_to_check ?? []) lines.push(`  ${rel.source} ${rel.predicate} ${rel.target} (inferred${rel.edge ? `, ${rel.edge}` : ""})`);
      for (const rel of r.accepted_gaps ?? []) lines.push(`  ${rel.source} ${rel.predicate} ${rel.target} (accepted gap: ${rel.reason ?? "no reason recorded"})`);
      for (const rel of r.ignored ?? []) lines.push(`  ${rel.source} ${rel.predicate} ${rel.target} (ignored: ${rel.reason ?? "no reason recorded"})`);
    }
    lines.push("");
  }
  for (const { layer, reason } of report.layers_not_verified ?? []) {
    lines.push(ansis.bold.red(`Layer: ${layer} not verified`) + ` - ${reason}`);
    lines.push("");
  }
}

/**
 * Format changeset context for text output
 */
function formatChangesetContextText(lines: string[], report: VerifyReport): void {
  const context = report.changeset_context;

  lines.push(ansis.bold.blue("Changeset Context"));
  lines.push(ansis.dim("─".repeat(60)));

  if (context.active_changeset) {
    lines.push(`Active Changeset: ${ansis.cyan(context.active_changeset)}`);
    lines.push(`Verified Against: ${ansis.cyan("changeset view")}`);
  } else {
    lines.push("Active Changeset: none");
    lines.push(`Verified Against: ${ansis.cyan("base model")}`);
  }
}

/**
 * Format summary statistics for text output
 */
function formatSummaryText(lines: string[], report: VerifyReport): void {
  const summary = report.summary;
  const api = report.layers?.find((l) => l.layer === "api");

  lines.push(ansis.bold.yellow("SUMMARY"));
  lines.push(ansis.dim("─".repeat(60)));
  lines.push("");
  // The API layer's status first: the counts below don't say what was left unchecked.
  if (api) {
    const paint = api.status === "in_step" ? ansis.green : api.status === "drifted" ? ansis.red : ansis.yellow;
    lines.push(`${paint(STATUS_LABEL[api.status])}: ${statusSentence(api)}`);
    lines.push("");
  }

  lines.push(ansis.bold("Verification Results:"));
  lines.push(`  Matched:        ${ansis.green(String(summary.matched_count).padStart(4))} operations found in both graph and model`);
  lines.push(`  Graph-only:     ${ansis.yellow(String(summary.gap_count).padStart(4))} routes discovered but not in model (gaps)`);
  lines.push(`  Model-only:     ${ansis.red(String(summary.drift_count).padStart(4))} operations defined but not discovered (drift)`);
  lines.push(`  Ignored:        ${ansis.dim(String(summary.ignored_count).padStart(4))} entries excluded by rules`);
  lines.push("");
  lines.push(`Total Graph Entries Analyzed:   ${summary.total_graph_entries}`);
  lines.push(`Total Model Entries (API Layer): ${summary.total_model_entries}`);
  if (summary.elements_without_source_ref > 0) {
    lines.push(ansis.dim(`  (${summary.elements_without_source_ref} element(s) not checked — no source attribution)`));
  }
  if (summary.elements_not_checked) {
    lines.push(ansis.dim(`  (${summary.elements_not_checked} element(s) not checked — sourced to a file the analyzer reads no route from)`));
  }
}

/**
 * Format matched entries for text output
 */
function formatMatchedText(lines: string[], matched: MatchedEntry[]): void {
  lines.push(ansis.bold.green(`✓ Matched (${matched.length})`));
  lines.push(ansis.dim("─".repeat(60)));

  if (matched.length === 0) {
    lines.push(ansis.dim("  No matched entries."));
    return;
  }

  for (const entry of matched.slice(0, 20)) {
    lines.push(`  ${ansis.green("✓")} ${entryId(entry)}`);
    lines.push(`    Type: ${entry.type}`);
    lines.push(`    Source: ${entry.source_file}:${entry.source_symbol}`);
    lines.push("");
  }

  if (matched.length > 20) {
    lines.push(ansis.dim(`  ... and ${matched.length - 20} more`));
  }
}

/**
 * Format graph-only entries for text output (gaps)
 */
function formatGraphOnlyText(lines: string[], graphOnly: GraphOnlyEntry[], summary: VerifyReport["summary"]): void {
  lines.push(ansis.bold.yellow(`⚠ Graph-only / Gaps (${graphOnly.length})`));
  lines.push(ansis.dim("─".repeat(60)));

  if (graphOnly.length === 0) {
    lines.push(ansis.dim(`  ${noGapsLine(summary)}`));
    return;
  }

  lines.push(ansis.dim("Routes discovered in the codebase but missing from the model:"));
  lines.push(ansis.dim(`  Tip: ${GAPS_TIP}`));
  lines.push("");

  for (const entry of graphOnly.slice(0, 20)) {
    lines.push(`  ${ansis.yellow("!")} ${entry.id}`);
    if (entry.http_method && entry.http_path) {
      lines.push(`    Endpoint: ${entry.http_method} ${entry.http_path}`);
    }
    lines.push(`    Source: ${entry.source_file}:${entry.source_symbol}`);
    lines.push("");
  }

  if (graphOnly.length > 20) {
    lines.push(ansis.dim(`  ... and ${graphOnly.length - 20} more`));
  }
}

/**
 * Format model-only entries for text output (drift)
 */
function formatModelOnlyText(lines: string[], modelOnly: ModelOnlyEntry[], summary: VerifyReport["summary"]): void {
  lines.push(ansis.bold.red(`✗ Model-only / Drift (${modelOnly.length})`));
  lines.push(ansis.dim("─".repeat(60)));

  if (modelOnly.length === 0) {
    lines.push(ansis.dim(`  ${noDriftLine(summary)}`));
    return;
  }

  lines.push(ansis.dim("Operations defined in the model but not found in the codebase:"));
  lines.push("");

  for (const entry of modelOnly.slice(0, 20)) {
    lines.push(`  ${ansis.red("✗")} ${entryId(entry)}${entry.reason ? ` - ${entry.reason}` : ""}`);
    lines.push(`    Type: ${entry.type}`);
    lines.push(`    Source: ${entry.source_file}:${entry.source_symbol}`);
    lines.push("");
  }

  if (modelOnly.length > 20) {
    lines.push(ansis.dim(`  ... and ${modelOnly.length - 20} more`));
  }
}

/**
 * Format ignored entries for text output
 */
function formatIgnoredText(lines: string[], ignored: IgnoredEntry[]): void {
  lines.push(ansis.bold.dim(`⊘ Ignored (${ignored.length})`));
  lines.push(ansis.dim("─".repeat(60)));

  if (ignored.length === 0) {
    lines.push(ansis.dim("  No ignored entries."));
    return;
  }

  // Group by entry type
  const byType = new Map<string, IgnoredEntry[]>();
  for (const entry of ignored) {
    const group = byType.get(entry.entry_type) ?? [];
    group.push(entry);
    byType.set(entry.entry_type, group);
  }

  for (const [type, entries] of byType) {
    lines.push(`  ${type}: ${entries.length} entries`);
    for (const entry of entries.slice(0, 5)) {
      lines.push(ansis.dim(`    • ${entry.id}`));
      lines.push(ansis.dim(`      Reason: ${entry.reason}`));
    }
    if (entries.length > 5) {
      lines.push(ansis.dim(`    ... and ${entries.length - 5} more`));
    }
    lines.push("");
  }
}
