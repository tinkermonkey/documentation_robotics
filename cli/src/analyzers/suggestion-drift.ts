/**
 * The cascade's record of what it suggested, and the comparison of two records (CASCADE_DESIGN.md
 * section 7, #1601). Under the founding rule (CLAUDE.md, "Founding rule") nothing here decides or
 * stages: a snapshot is the suggestions (Tier 0's rule outcome, Tier 1's band and type) the cascade
 * put on each symbol's card in one full `dr analyzer classify` run, keyed by the symbol and stamped
 * with a hash of the card's state. `dr farm sync` and `codebase_verify` compare the two newest
 * snapshots and list the symbols whose suggestion moved for the agent to read. Drift is a lead:
 * the agent reads the code and decides; nothing is staged, rejected or accepted from it.
 *
 * - **What is compared.** A suggestion is the Tier 0 outcome (kind, rule, layer and type, or the
 *   narrowed candidates) and Tier 1's band, layer and type. Probabilities are not compared: a change
 *   in the last digit is not drift, and a probability crossing a band boundary shows as the band
 *   changing. Confidence labels are left out for the same reason.
 * - **What is not claimed.** A symbol that is in only one snapshot is listed as added or removed,
 *   not as drift. Snapshots made on another spec version, card version or rule set say so
 *   (`basis`): their differences can come from the cascade, not the code.
 * - **What a missing comparison says.** With fewer than two snapshots, or snapshots of different
 *   analyzers' projects, the answer is `not_checked` with why and what would make it checkable.
 *   It never reads as "no drift".
 * - **Cache.** Tier 1's answers are cached by rendered state (classifier/cache.ts), so a rerun at a
 *   new commit only asks about cards whose state changed; the snapshot's `state` hash is what tells
 *   the comparison which cards changed at all.
 *
 * Files: `<project>/.dr/analyzers/<analyzer>/snapshots/<id>.json`, the newest {@link KEEP_SNAPSHOTS}
 * kept (ids sort by time).
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ClassifyResult } from "./cards/classify.js";
import type { Tier1Decision } from "./classifier/types.js";
import { newRunId } from "./classifier/classify-run.js";
import { SpecDataLoader } from "../core/spec-loader.js";

export const SNAPSHOT_VERSION = 1;
/** Snapshots kept per analyzer; older ones are removed when a new one is recorded. */
export const KEEP_SNAPSHOTS = 10;

export interface SnapshotTier0 {
  kind: "decide" | "reject" | "narrow";
  rule: string;
  layer?: string;
  type?: string;
  /** For a narrowing rule: `layer.type`, sorted. */
  candidates?: string[];
}

export interface SnapshotTier1 {
  band: string;
  layer: string | null;
  type: string | null;
}

export interface SuggestionEntry {
  label: string;
  file: string | null;
  /** SHA-256 prefix of the card's state (or, without a card, of what the report holds about it). */
  state: string;
  tier0?: SnapshotTier0;
  tier1?: SnapshotTier1;
}

export interface SuggestionSnapshot {
  version: number;
  id: string;
  analyzer: string;
  project: string;
  createdAt: string;
  /** The codebase's HEAD when the run was made, or null outside a git checkout. */
  commit: string | null;
  specVersion: string | null;
  cardVersion: number;
  rules: number;
  /** By `label:qualified_name`. */
  entries: Record<string, SuggestionEntry>;
}

export interface SnapshotMeta {
  commit?: string | null;
  specVersion?: string | null;
  /** Tests. */
  now?: Date;
  id?: string;
}

const hash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

export const entryKey = (label: string, qualifiedName: string): string => `${label}:${qualifiedName}`;

/** A canonical JSON text: object keys sorted, so the hash doesn't depend on key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The hash of what the cascade read about a symbol: its card when the report has one. */
export function stateOf(result: ClassifyResult): string {
  if (result.card) return hash(canonical(result.card));
  const { tier0: _tier0, ...rest } = result as ClassifyResult & { tier1?: unknown };
  const { tier1: _tier1, ...readFromGraph } = rest;
  return hash(canonical(readFromGraph));
}

function tier0Of(result: ClassifyResult): SnapshotTier0 | undefined {
  const t = result.tier0;
  if (!t) return undefined;
  if (t.kind === "decide") return { kind: "decide", rule: t.rule, layer: t.layer, type: t.type };
  if (t.kind === "reject") return { kind: "reject", rule: t.rule };
  return { kind: "narrow", rule: t.rule, candidates: t.candidates.map((c) => `${c.layer}.${c.type ?? "*"}`).sort() };
}

function tier1Of(result: ClassifyResult & { tier1?: Tier1Decision }): SnapshotTier1 | undefined {
  const d = result.tier1;
  // A card Tier 1 failed on or skipped has no answer to compare.
  if (!d || d.status !== "answered") return undefined;
  return { band: d.band, layer: d.layer, type: d.type };
}

/** What a snapshot reads of a classify report (Tier 0 only, or with Tier 1's decisions). */
export interface SnapshotSource {
  analyzer: string;
  project: string;
  card_version: number;
  rules: number;
  results: Array<ClassifyResult & { tier1?: Tier1Decision }>;
}

/** The snapshot of a classify report. */
export function snapshotOf(report: SnapshotSource, meta: SnapshotMeta = {}): SuggestionSnapshot {
  const now = meta.now ?? new Date();
  const entries: Record<string, SuggestionEntry> = {};
  for (const r of report.results) {
    const t0 = tier0Of(r);
    const t1 = tier1Of(r);
    entries[entryKey(r.label, r.qualified_name)] = { label: r.label, file: r.file_path, state: stateOf(r), ...(t0 ? { tier0: t0 } : {}), ...(t1 ? { tier1: t1 } : {}) };
  }
  return {
    version: SNAPSHOT_VERSION,
    id: meta.id ?? newRunId(now.getTime()),
    analyzer: report.analyzer,
    project: report.project,
    createdAt: now.toISOString(),
    commit: meta.commit ?? null,
    specVersion: meta.specVersion ?? null,
    cardVersion: report.card_version,
    rules: report.rules,
    entries,
  };
}

/** The bundled spec's version, or null when it can't be read (recorded, not keyed). */
export async function bundledSpecVersion(): Promise<string | null> {
  try {
    return await new SpecDataLoader({ cache: false }).getSpecVersion();
  } catch {
    return null;
  }
}

export function snapshotDir(projectRoot: string, analyzer: string): string {
  if (!analyzer || /[\\/]/.test(analyzer) || analyzer.includes("..")) throw new Error(`Invalid analyzer name: ${analyzer}`);
  return path.join(projectRoot, ".dr", "analyzers", analyzer, "snapshots");
}

/** Write a snapshot and drop the oldest beyond {@link KEEP_SNAPSHOTS}. Returns its path. */
export async function recordSnapshot(projectRoot: string, snapshot: SuggestionSnapshot, keep: number = KEEP_SNAPSHOTS): Promise<string> {
  const dir = snapshotDir(projectRoot, snapshot.analyzer);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${snapshot.id}.json`);
  await writeFile(file, JSON.stringify(snapshot) + "\n", "utf8");
  const names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  for (const old of names.slice(0, Math.max(0, names.length - keep))) await rm(path.join(dir, old), { force: true });
  return file;
}

/** The newest `n` snapshots, oldest first. A file that can't be read or isn't a snapshot is skipped. */
export async function readSnapshots(projectRoot: string, analyzer: string, n: number = 2): Promise<{ snapshots: SuggestionSnapshot[]; unreadable: number }> {
  const dir = snapshotDir(projectRoot, analyzer);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return { snapshots: [], unreadable: 0 };
  }
  const snapshots: SuggestionSnapshot[] = [];
  let unreadable = 0;
  for (const name of names.reverse()) {
    if (snapshots.length >= n) break;
    try {
      const s = JSON.parse(await readFile(path.join(dir, name), "utf8")) as SuggestionSnapshot;
      if (s.version !== SNAPSHOT_VERSION || typeof s.entries !== "object" || s.entries === null) throw new Error("not a snapshot");
      snapshots.push(s);
    } catch {
      unreadable++;
    }
  }
  return { snapshots: snapshots.reverse(), unreadable };
}

export interface DriftEntry {
  key: string;
  label: string;
  file: string | null;
  /** What the cascade suggested then and now, as short text. */
  before: string;
  after: string;
  /** Which part of the suggestion moved. */
  moved: Array<"tier0" | "tier1">;
}

export interface SuggestionDrift {
  from: { id: string; commit: string | null; createdAt: string };
  to: { id: string; commit: string | null; createdAt: string };
  counts: {
    compared: number;
    unchanged: number;
    /** The card's state changed and the suggestion did not. */
    stateChangedSameSuggestion: number;
    suggestionChanged: number;
    added: number;
    removed: number;
  };
  /** What differs between the runs besides the code: read the entries with it in mind. */
  basis: string[];
  /** Symbols whose suggestion moved: leads for the agent to read, never staged or accepted. */
  changed: DriftEntry[];
  addedSymbols: string[];
  removedSymbols: string[];
  /** Entries listed of each list, and the true totals. */
  page: { limit: number; changed: { total: number; returned: number }; added: { total: number; returned: number }; removed: { total: number; returned: number } };
  note: string;
}

export const DRIFT_NOTE =
  "Drift is a lead, not a finding. A suggestion moved: the code changed under it, the cascade did (see basis), or both. " +
  "Read the code and decide; nothing was staged, rejected or accepted from this comparison. Symbols in only one run are " +
  "listed as added or removed, never as drift, and a symbol the cascade made no suggestion for is not compared.";

const T0 = (e: SuggestionEntry): string => {
  const t = e.tier0;
  if (!t) return "no rule";
  if (t.kind === "decide") return `${t.rule}: ${t.layer}.${t.type}`;
  if (t.kind === "reject") return `${t.rule}: not an element`;
  return `${t.rule}: one of ${(t.candidates ?? []).join(", ")}`;
};
const T1 = (e: SuggestionEntry): string => (e.tier1 ? `Tier 1 ${e.tier1.band}${e.tier1.layer ? ` ${e.tier1.layer}${e.tier1.type ? `.${e.tier1.type}` : ""}` : ""}` : "no Tier 1 answer");
const describe = (e: SuggestionEntry): string => `${T0(e)}; ${T1(e)}`;

function sameTier0(a?: SnapshotTier0, b?: SnapshotTier0): boolean {
  return canonical(a ?? null) === canonical(b ?? null);
}
function sameTier1(a?: SnapshotTier1, b?: SnapshotTier1): boolean {
  return canonical(a ?? null) === canonical(b ?? null);
}

export interface CompareOptions {
  limit?: number;
  /** Narrows or orders a list by the file each item is in, before it is cut to `limit` (codebase_verify's `files` and `since`). */
  narrow?: <T>(name: "changed" | "addedSymbols" | "removedSymbols", items: T[], fileOf: (item: T) => string | null) => T[];
}

/**
 * Compare two snapshots of the same project, oldest first. `limit` caps each listed list (default 50);
 * counts are over every symbol; `page` totals are of the lists as `narrow` leaves them.
 */
export function compareSnapshots(prev: SuggestionSnapshot, next: SuggestionSnapshot, options: CompareOptions = {}): SuggestionDrift {
  const limit = options.limit ?? 50;
  const counts = { compared: 0, unchanged: 0, stateChangedSameSuggestion: 0, suggestionChanged: 0, added: 0, removed: 0 };
  const changed: DriftEntry[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [key, now] of Object.entries(next.entries)) {
    const was = prev.entries[key];
    if (!was) {
      counts.added++;
      added.push(key);
      continue;
    }
    counts.compared++;
    const moved: Array<"tier0" | "tier1"> = [];
    if (!sameTier0(was.tier0, now.tier0)) moved.push("tier0");
    // Tier 1 answers only when it was asked; one run without it is not a move.
    if (was.tier1 && now.tier1 && !sameTier1(was.tier1, now.tier1)) moved.push("tier1");
    if (moved.length) {
      counts.suggestionChanged++;
      changed.push({ key, label: now.label, file: now.file, before: describe(was), after: describe(now), moved });
    } else if (was.state !== now.state) counts.stateChangedSameSuggestion++;
    else counts.unchanged++;
  }
  for (const key of Object.keys(prev.entries)) {
    if (!(key in next.entries)) {
      counts.removed++;
      removed.push(key);
    }
  }
  const basis: string[] = [];
  if (prev.specVersion !== next.specVersion) basis.push(`spec version ${prev.specVersion ?? "unknown"} then ${next.specVersion ?? "unknown"}`);
  if (prev.cardVersion !== next.cardVersion) basis.push(`card version ${prev.cardVersion} then ${next.cardVersion}`);
  if (prev.rules !== next.rules) basis.push(`${prev.rules} Tier-0 rules then ${next.rules}`);
  const withT1 = (s: SuggestionSnapshot) => Object.values(s.entries).some((e) => e.tier1);
  if (withT1(prev) !== withT1(next)) basis.push(`Tier 1 answered in ${withT1(prev) ? "the first run only" : "the second run only"}: its suggestions are not compared`);
  changed.sort((a, b) => a.key.localeCompare(b.key));
  added.sort();
  removed.sort();
  const narrow: NonNullable<CompareOptions["narrow"]> = options.narrow ?? ((_name, items) => items);
  const changedList = narrow("changed", changed, (e) => e.file);
  const addedList = narrow("addedSymbols", added, (key) => next.entries[key].file);
  const removedList = narrow("removedSymbols", removed, (key) => prev.entries[key].file);
  const cut = <T>(list: T[]) => ({ total: list.length, returned: Math.min(list.length, limit) });
  return {
    from: { id: prev.id, commit: prev.commit, createdAt: prev.createdAt },
    to: { id: next.id, commit: next.commit, createdAt: next.createdAt },
    counts,
    basis,
    changed: changedList.slice(0, limit),
    addedSymbols: addedList.slice(0, limit),
    removedSymbols: removedList.slice(0, limit),
    page: { limit, changed: cut(changedList), added: cut(addedList), removed: cut(removedList) },
    note: DRIFT_NOTE,
  };
}

export type SuggestionDriftResult =
  | { state: "compared"; drift: SuggestionDrift }
  | { state: "not_checked"; reason: string; resolve: string };

const RESOLVE = "Run `dr analyzer classify` (a full run, with no --file, --label, --exclude or --limit) at each commit to compare; it records a snapshot of the suggestions.";

/** The comparison `dr farm sync` and `codebase_verify` report: the two newest snapshots, or why there is none. */
export async function suggestionDriftFor(projectRoot: string, analyzer: string, options: CompareOptions = {}): Promise<SuggestionDriftResult> {
  const { snapshots, unreadable } = await readSnapshots(projectRoot, analyzer, 2);
  const unread = unreadable ? ` (${unreadable} unreadable snapshot${unreadable === 1 ? "" : "s"} skipped)` : "";
  if (snapshots.length < 2) {
    return { state: "not_checked", reason: `${snapshots.length === 0 ? "No" : "Only one"} suggestion snapshot is recorded for ${analyzer}${unread}, and a comparison needs two.`, resolve: RESOLVE };
  }
  const [prev, next] = snapshots;
  if (prev.project !== next.project) {
    return { state: "not_checked", reason: `The two newest snapshots are of different indexed projects (${prev.project}, ${next.project}).`, resolve: RESOLVE };
  }
  return { state: "compared", drift: compareSnapshots(prev, next, options) };
}
