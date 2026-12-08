/**
 * How relationships.yaml is written (#1748): one fixed header with no timestamp, and rows sorted by
 * (source, predicate, target), so two branches that each add relationships change different places
 * in the file and their merge is clean. Nothing reads the file's order (readers use the model's
 * relationships), so the sort costs nothing.
 */

import YAML from "yaml";
import type { Relationship } from "./relationships.js";
import { stringifyDrYaml } from "./dr-yaml.js";
import { extractRelationshipsHeader } from "./relationship-prune.js";

/** The header every writer uses; the file has no timestamp. */
export const RELATIONSHIPS_HEADER = `# Intra-layer relationships
# Format: source_id -> predicate -> target_id

`;

const LAST_UPDATED_LINE = /^# Last updated:/;

function compareText(a: unknown, b: unknown): number {
  const left = String(a ?? "");
  const right = String(b ?? "");
  return left < right ? -1 : left > right ? 1 : 0;
}

/** A copy of the rows sorted by (source, predicate, target), comparing the strings as written. */
export function sortRelationships<T extends Pick<Relationship, "source" | "predicate" | "target">>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) => compareText(a.source, b.source) || compareText(a.predicate, b.predicate) || compareText(a.target, b.target)
  );
}

/**
 * The text of relationships.yaml for these rows. `existingHeader` (from extractRelationshipsHeader)
 * keeps a file's own comment block; a `# Last updated` line in it is dropped.
 */
export function relationshipsFileText(rows: Relationship[], existingHeader?: string): string {
  let header = RELATIONSHIPS_HEADER;
  if (existingHeader) {
    const kept = existingHeader.split("\n").filter((line) => !LAST_UPDATED_LINE.test(line.trim()));
    const text = kept.join("\n").replace(/\n+$/, "");
    if (text.trim() !== "") header = text + "\n\n";
  }
  return header + stringifyDrYaml(sortRelationships(rows));
}

/** Whether a relationships.yaml's text has a `# Last updated` line or rows out of order. */
export function relationshipsFileNeedsRewrite(content: string): boolean {
  if (extractRelationshipsHeader(content).split("\n").some((line) => LAST_UPDATED_LINE.test(line.trim()))) return true;
  let rows: unknown;
  try {
    rows = YAML.parse(content);
  } catch {
    return false;
  }
  if (!Array.isArray(rows)) return false;
  const typed = rows.filter((row): row is Relationship => row !== null && typeof row === "object");
  const sorted = sortRelationships(typed);
  return typed.some((row, i) => row !== sorted[i]);
}
