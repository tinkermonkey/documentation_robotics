/**
 * The small summary of a codebase_extract run that travels with its changeset (#1431).
 *
 * Extraction's full record (the cards, every run's lists) lives in `.dr/analyzers/extract/`, which
 * git ignores, so it stays in the checkout that ran the extraction. A changeset built there and
 * committed is verified, re-extracted into or landed from another checkout, which has none of it.
 * The summary is what verify needs from the record, written into the changeset's own folder
 * (`documentation-robotics/changesets/<id>/extraction.json`, committed with `metadata.yaml`): the
 * elements extraction staged, the updates it staged, what it left for the agent to check (candidate
 * deletes, suggested links and deletes), the commit it read (`gitHead`) and `since`. It leaves out the
 * cards, which are most of the record's size.
 */

import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "../utils/file-io.js";

export const EXTRACTION_SUMMARY_FILE = "extraction.json";

/**
 * Keep a record's base index out of git (#2298). A verification or upgrade record is never landed, so its
 * `base-index.json` (the whole base model, tens of thousands of lines) is not something to review or keep:
 * a `git add -A` leaves it out. `extraction.json` stays, since it travels with the record to the checkout
 * that verifies it (#1431), and so do `metadata.yaml` and `changes.yaml`. A plan lands from its base index,
 * so it is committed with it.
 */
export async function ignoreRecordBaseIndex(rootPath: string, changesetId: string): Promise<void> {
  const dir = path.join(rootPath, "documentation-robotics", "changesets", changesetId);
  try {
    await writeFile(path.join(dir, ".gitignore"), "base-index.json\n", "utf-8");
  } catch {
    // A record that git would pick up is a nuisance, not a failure of the run.
  }
}

/** An element extraction staged: the symbol it came from and what verify must not compare. */
export interface SummaryStaged {
  id: string;
  file: string | null;
  symbol: string;
  name?: string;
  /** Attributes whose staged value is a placeholder, with that value; verify doesn't compare them. */
  defaulted?: string[];
  attributes?: Record<string, unknown>;
  origin?: { by?: string };
}

export interface ExtractionSummary {
  version: 1;
  changesetId: string;
  changesetName: string;
  /** The commit the extraction read. */
  gitHead: string;
  since: string | null;
  /** The merge base of `since` and HEAD the run read from; absent in a summary written before it was recorded (#2090). */
  base?: string | null;
  layers: string[] | null;
  writtenAt: string;
  staged: SummaryStaged[];
  updated: Array<{ id: string; fields?: string[]; values?: Record<string, unknown> }>;
  /** What extraction left for the agent to decide or check. */
  candidateDeletes: string[];
  suggestedLinks: string[];
  suggestedDeletes: string[];
}

/** The fields of codebase_extract's stored record the summary is made from. */
export interface SummarySource {
  changesetId: string;
  changesetName: string;
  gitHead: string;
  since?: string | null;
  base?: string | null;
  layers?: string[] | null;
  staged?: Array<{ id: string; file: string | null; symbol: string; name?: string; attributes?: Record<string, unknown>; defaulted?: string[]; origin?: { by?: string } }>;
  updated?: Array<{ id: string; fields: string[]; values?: Record<string, unknown> }>;
  candidateDeletes?: string[];
  suggestedLinks?: Array<{ key: string }>;
  suggestedDeletes?: string[];
}

/** The summary of a stored record: its staged elements without their full attributes. */
export function summarize(record: SummarySource, now: string = new Date().toISOString()): ExtractionSummary {
  return {
    version: 1,
    changesetId: record.changesetId,
    changesetName: record.changesetName,
    gitHead: record.gitHead,
    since: record.since ?? null,
    ...(record.base ? { base: record.base } : {}),
    layers: record.layers ?? null,
    writtenAt: now,
    staged: (record.staged ?? []).map((s) => {
      const placeholders = s.defaulted?.length
        ? Object.fromEntries(s.defaulted.filter((k) => s.attributes && k in s.attributes).map((k) => [k, s.attributes![k]]))
        : undefined;
      return {
        id: s.id,
        file: s.file,
        symbol: s.symbol,
        ...(s.name ? { name: s.name } : {}),
        ...(s.defaulted?.length ? { defaulted: s.defaulted } : {}),
        ...(placeholders && Object.keys(placeholders).length ? { attributes: placeholders } : {}),
        ...(s.origin?.by ? { origin: { by: s.origin.by } } : {}),
      };
    }),
    updated: (record.updated ?? []).map((u) => ({ id: u.id, fields: u.fields, ...(u.values ? { values: u.values } : {}) })),
    candidateDeletes: record.candidateDeletes ?? [],
    suggestedLinks: (record.suggestedLinks ?? []).map((l) => l.key),
    suggestedDeletes: record.suggestedDeletes ?? [],
  };
}

function summaryPath(rootPath: string, changesetId: string): string {
  return path.join(rootPath, "documentation-robotics", "changesets", changesetId, EXTRACTION_SUMMARY_FILE);
}

/**
 * Write the summary into the changeset's folder. A changeset with no folder yet (a record kept for
 * cards that wait) gets none: the folder is the changeset's, and is made with it.
 */
export async function writeExtractionSummary(rootPath: string, record: SummarySource): Promise<void> {
  if (!record.changesetId) return;
  const file = summaryPath(rootPath, record.changesetId);
  try {
    await access(path.join(path.dirname(file), "metadata.yaml"));
  } catch {
    return;
  }
  await atomicWrite(file, JSON.stringify(summarize(record), null, 2) + "\n");
}

/** The summary committed with a changeset; null when it has none or it can't be read. */
export async function readExtractionSummary(rootPath: string, changesetId: string): Promise<ExtractionSummary | null> {
  try {
    const parsed = JSON.parse(await readFile(summaryPath(rootPath, changesetId), "utf-8")) as Partial<ExtractionSummary> | null;
    if (!parsed || parsed.version !== 1 || parsed.changesetId !== changesetId || !Array.isArray(parsed.staged)) return null;
    return parsed as ExtractionSummary;
  } catch {
    return null;
  }
}
