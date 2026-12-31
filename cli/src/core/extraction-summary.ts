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
 * cards, which are most of the record's size, but names the symbols of the ones still open and the files the run read
 * nothing from (`files`, #2695), which drift reads once the record's plan has landed (core/drift-rule.ts).
 */

import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { RangeFile } from "../analyzers/range-coverage.js";
import { atomicWrite } from "../utils/file-io.js";
import { routeKey } from "./code-matcher.js";
import type { RecordedFiles } from "./drift-rule.js";

export const EXTRACTION_SUMMARY_FILE = "extraction.json";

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
  /**
   * What became of the files of a `since` run's range (#2695): both lists always there, so empty ones say that every file
   * was read and decided. Absent when the record doesn't say: written by dr 0.25.0 or earlier, a run without `since` or of
   * some layers only, waiting cards no run has staged for yet, or a decision cleared, dropped or
   * replaced, or a pass over fewer layers or over part of the range from another base, since the last whole run.
   */
  files?: Pick<RecordedFiles, "undecided" | "notRead">;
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
  cards?: Array<{ file: string | null; symbol: string; changedInRange?: boolean; checkAgain?: unknown }>;
  rangeOnly?: boolean;
  lists?: Record<string, unknown[]>;
}

/** What became of the files of the range a run read, from its record; undefined when the run can't say it of every one. */
function filesOfRun(record: SummarySource, noCard: Iterable<{ file: string; symbol: string }>): ExtractionSummary["files"] {
  const range = record.lists?.rangeFiles as RangeFile[] | undefined;
  if (!record.since || record.layers || !range) return undefined;
  const undecided = new Map<string, Set<string>>();
  const open = (file: string, symbol: string) => undecided.set(file, (undecided.get(file) ?? new Set()).add(symbol));
  for (const card of record.cards ?? []) {
    // A symbol the range did not touch is not this run's to decide (analyzers/triage.ts inPile).
    if (!card.file || (record.rangeOnly && !card.changedInRange && !card.checkAgain)) continue;
    open(card.file, card.symbol);
  }
  // Decided as a type the model's spec version lacks: nothing was staged, so it is still to decide.
  const staged = new Set((record.staged ?? []).map((s) => `${s.file}#${s.symbol}`));
  for (const { file, symbol } of (record.lists?.declaredSpecNotStaged ?? []) as Array<{ file?: string; symbol?: string }>) {
    if (file && symbol && !staged.has(`${file}#${symbol}`)) open(file, symbol);
  }
  for (const { file, symbol } of noCard) open(file, symbol);
  const read = new Set(["carded", "read", "deleted"]);
  return {
    undecided: [...undecided].sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, symbols]) => ({ file, symbols: [...symbols].sort() })),
    notRead: range.filter((f) => !read.has(f.status)).map((f) => f.file).sort(),
  };
}

/** The summary of a stored record: its staged elements without their full attributes. */
export function summarize(record: SummarySource, now: string = new Date().toISOString(), files?: ExtractionSummary["files"]): ExtractionSummary {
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
    ...(files ? { files } : {}),
  };
}

function summaryPath(rootPath: string, changesetId: string): string {
  return path.join(rootPath, "documentation-robotics", "changesets", changesetId, EXTRACTION_SUMMARY_FILE);
}

/**
 * Write the summary into the changeset's folder. A changeset with no folder yet (a record kept for
 * cards that wait) gets none: the folder is the changeset's, and is made with it. Only a run (`ran`) says what became of
 * its range's files; any other write of the record keeps what the summary says of them. A run of part of the record's
 * range carries the rest from the record, which holds no card for a decision cleared since: what was unknown stays so.
 * `noCard`: the symbols still to decide that got no card, such as one an element made by hand in the changeset names. They are written as undecided: a
 * reader passes over a symbol the record or the model has an element for, and lists it once that element is gone.
 */
export async function writeExtractionSummary(rootPath: string, record: SummarySource, { ran, noCard = [] }: { ran?: "whole" | "part"; noCard?: Array<{ file: string; symbol: string }> } = {}): Promise<void> {
  if (!record.changesetId) return;
  const file = summaryPath(rootPath, record.changesetId);
  try {
    await access(path.join(path.dirname(file), "metadata.yaml"));
  } catch {
    return;
  }
  const earlier = ran === "whole" ? undefined : (await readExtractionSummary(rootPath, record.changesetId))?.files;
  const files = ran === "whole" || (ran && earlier) ? filesOfRun(record, noCard) : earlier;
  await atomicWrite(file, JSON.stringify(summarize(record, undefined, files), null, 2) + "\n");
}

/** Takes symbols decided without a run (a `reject` alone) out of the undecided ones in a staged changeset's summary. */
export async function settleUndecided(rootPath: string, changesetId: string, decided: Array<{ file: string | null; symbol: string }>): Promise<void> {
  const summary = await readExtractionSummary(rootPath, changesetId);
  if (!summary?.files) return;
  const { files } = summary;
  const key = (file: string | null, symbol: string) => `${file}#${routeKey(symbol) ?? symbol}`;
  const gone = new Set(decided.map((d) => key(d.file, d.symbol)));
  const undecided = files.undecided
    .map((entry) => ({ ...entry, symbols: entry.symbols.filter((symbol) => !gone.has(key(entry.file, symbol))) }))
    .filter((entry) => entry.symbols.length > 0);
  await atomicWrite(summaryPath(rootPath, changesetId), JSON.stringify({ ...summary, files: { ...files, undecided } }, null, 2) + "\n");
}

/**
 * Forgets what every staged changeset's summary (or `only` one's) says of its files, once a decision is cleared, dropped
 * or replaced: decisions are the checkout's, so any of them may rest on it. Unknown until its next whole run, never all decided. A landed record is fixed.
 */
export async function forgetFiles(rootPath: string, only?: string): Promise<void> {
  const changesets = path.join(rootPath, "documentation-robotics", "changesets");
  for (const id of only ? [only] : await readdir(changesets).catch(() => [])) {
    const summary = await readExtractionSummary(rootPath, id);
    if (!summary?.files) continue;
    const metadata = await readFile(path.join(changesets, id, "metadata.yaml"), "utf-8").catch(() => "");
    if (!/^status:\s*["']?staged\b/m.test(metadata)) continue;
    const { files: _files, ...rest } = summary;
    await atomicWrite(summaryPath(rootPath, id), JSON.stringify(rest, null, 2) + "\n");
  }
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
