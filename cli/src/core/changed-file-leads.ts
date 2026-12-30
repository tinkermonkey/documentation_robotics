/**
 * Leads for `onChangedFiles`, which changeset_verify (#2175, #2605) and codebase_extract (#2835) answer: the
 * model elements sourced to a file a range changed, placed against the lines git says changed.
 *
 * A file is too coarse to read a PR with: one edit to a 7,500-line source file would make every element sourced
 * to it a lead. Each element is read by its own source symbol instead, with the symbol's lines from the code
 * graph (and, for a test-case sketch, whose symbol is its test's title, the lines the test reader finds, #2607):
 *
 * - `changed`: a changed line falls inside a symbol the element names, or the element names the whole file (no
 *   symbol) or the file is new in the range.
 * - `unplaced`: the tool can't say (the graph and the test reader have none of the symbol's name, or no lines for it, or there is no
 *   usable index or git diff), so the file is the grain and the agent reads the code.
 * - `unchanged`: every symbol the element names in changed files sits outside the changed lines.
 *
 * Evidence only, for the agent to read. Nothing is dropped: `unchanged` leads are counted and paged in their own
 * section, and an element whose behaviour moved through a helper it calls is still the agent's call to make.
 */

import { changedInRange, type LineRanges } from "../analyzers/code-changes.js";
import { symbolsNamed, type SymbolLines } from "../analyzers/call-path.js";

/** How a lead stands against the lines the range changed. */
export type LeadReading = "changed" | "unplaced" | "unchanged";

/** A model element sourced to a changed file. */
export interface ChangedFileLead {
  id: string;
  /** The changed files it is sourced to. */
  files: string[];
  reading: LeadReading;
  /** For `changed`: the symbols it names whose lines the range touched (none when the whole file is new). */
  symbols?: string[];
}

/** An element and what its source references name. */
export interface LeadCandidate {
  id: string;
  locations: ReadonlyArray<{ file: string; symbol?: string }>;
}

/** Read the order: what changed first, what can't be placed next, what the range left alone last; then by id. */
const ORDER: Record<LeadReading, number> = { changed: 0, unplaced: 1, unchanged: 2 };

/**
 * Every candidate sourced to a changed file, read against the changed lines. `hunks` is git's lines per file and
 * `lines` the graph's symbols per file; either may be missing, and then what needs it is `unplaced`.
 */
export function placeChangedFileLeads(
  candidates: Iterable<LeadCandidate>,
  changedFiles: ReadonlySet<string>,
  hunks: ReadonlyMap<string, LineRanges> | undefined,
  lines: ReadonlyMap<string, readonly SymbolLines[]> | undefined
): ChangedFileLead[] {
  const leads: ChangedFileLead[] = [];
  for (const candidate of candidates) {
    const inChanged = candidate.locations.filter((l) => changedFiles.has(l.file));
    if (inChanged.length === 0) continue;
    let reading: LeadReading = "unchanged";
    const touched: string[] = [];
    for (const location of inChanged) {
      const where = readLocation(location, hunks?.get(location.file), lines?.get(location.file));
      if (where.reading === "changed") touched.push(...where.symbols);
      if (ORDER[where.reading] < ORDER[reading]) reading = where.reading;
    }
    leads.push({
      id: candidate.id,
      files: [...new Set(inChanged.map((l) => l.file))],
      reading,
      ...(reading === "changed" && touched.length > 0 ? { symbols: [...new Set(touched)] } : {}),
    });
  }
  return leads.sort((a, b) => ORDER[a.reading] - ORDER[b.reading] || a.id.localeCompare(b.id));
}

function readLocation(
  location: { file: string; symbol?: string },
  ranges: LineRanges | undefined,
  symbols: readonly SymbolLines[] | undefined
): { reading: LeadReading; symbols: string[] } {
  // A file new in the range changed whole, and an element sourced to a whole file (no symbol) is changed by any edit to it.
  if (ranges === "all" || !location.symbol) return { reading: "changed", symbols: [] };
  // No lines from git (binary, or the diff failed) or from the graph: the file is the only grain.
  if (!ranges || !symbols) return { reading: "unplaced", symbols: [] };
  const named = symbolsNamed(symbols, location.symbol);
  // The graph has no such symbol, or no lines for it: it can't be placed, never unchanged.
  if (named.length === 0 || named.some((s) => s.start === null)) return { reading: "unplaced", symbols: [] };
  return named.some((s) => changedInRange(ranges, s.start, s.end))
    ? { reading: "changed", symbols: [location.symbol] }
    : { reading: "unchanged", symbols: [] };
}

/**
 * {@link placeChangedFileLeads} with the symbols' lines read only for the files that need them: those git gave
 * changed lines for that an element names a symbol in. `unplacedWhy` says why no lead could be placed by line.
 */
export async function leadsOnChangedFiles(
  candidates: Iterable<LeadCandidate>,
  changedFiles: ReadonlySet<string>,
  hunks: ReadonlyMap<string, LineRanges> | undefined,
  symbolLines?: (files: string[]) => Promise<ReadonlyMap<string, readonly SymbolLines[]>>
): Promise<{ leads: ChangedFileLead[]; unplacedWhy?: string }> {
  const inChanged = [...candidates].filter((c) => c.locations.some((l) => changedFiles.has(l.file)));
  let lines: ReadonlyMap<string, readonly SymbolLines[]> | undefined;
  let unplacedWhy: string | undefined;
  // The graph's lines are placed against git's: only for a file whose symbols the range's changed lines can be read against.
  if (inChanged.length > 0 && hunks && symbolLines) {
    if (inChanged.some((c) => c.locations.some((l) => l.symbol && changedFiles.has(l.file)))) {
      const files = [...new Set(inChanged.flatMap((c) => c.locations.map((l) => l.file)).filter((f) => changedFiles.has(f) && hunks.get(f) !== "all"))];
      try {
        lines = await symbolLines(files);
      } catch (error) {
        unplacedWhy = `the code graph's symbol lines could not be read (${error instanceof Error ? error.message : String(error)})`;
      }
    }
  } else if (inChanged.length > 0 && !hunks) {
    unplacedWhy = "git gave no changed lines for the range";
  } else if (inChanged.length > 0) {
    unplacedWhy = "no code analyzer was given to read symbol lines";
  }
  return { leads: placeChangedFileLeads(inChanged, changedFiles, hunks, lines), ...(unplacedWhy ? { unplacedWhy } : {}) };
}

/** How a changed file no element references stands in the range (#2613). */
export type UnreferencedReading = "new" | "changed" | "unplaced";

/** A file the range changed that no model element's source reference names. */
export interface UnreferencedFileLead {
  file: string;
  /**
   * `new`: added whole in the range, so nothing in the model can describe it yet. `changed`: an existing file the range edited.
   * `unplaced`: git could not say whether the file existed at the range's base, so the tool can't tell new from changed.
   */
  reading: UnreferencedReading;
  /**
   * For `changed`: how many lines of the new side the range touched (0 when it only deleted). Counted only where git placed lines,
   * which it does for source files: absent for a document, a data file or a binary, whose edits git reports as changed without lines.
   */
  lines?: number;
}

/**
 * Reads each changed file no element references (#2613), as `placeChangedFileLeads` reads an element: by what git says
 * changed. New files come first, so a new source file is not buried among the docs and changelogs an alphabetical list
 * puts ahead of it; then by path. Whether a file is new comes from git's record of the range's base (`addedInRange`), so a
 * new document or data file reads new too, though git places no lines for it; the lines (`hunks`) only count what changed.
 * A file git can't say anything about reads `unplaced`, never changed by default. Evidence only: nothing is dropped, and
 * whether the model should describe a file is the agent's call.
 */
export function placeUnreferencedFiles(
  files: Iterable<string>,
  hunks: ReadonlyMap<string, LineRanges> | undefined,
  addedInRange?: (file: string) => boolean | undefined
): UnreferencedFileLead[] {
  const leads: UnreferencedFileLead[] = [];
  for (const file of files) {
    const ranges = hunks?.get(file);
    const added = ranges === "all" ? true : addedInRange?.(file);
    if (added) leads.push({ file, reading: "new" });
    else if (added === false || ranges) {
      const lines = ranges && ranges !== "all" ? ranges.reduce((n, [a, b, deletion]) => n + (deletion ? 0 : b - a + 1), 0) : undefined;
      leads.push({ file, reading: "changed", ...(lines === undefined ? {} : { lines }) });
    } else leads.push({ file, reading: "unplaced" });
  }
  const rank = (l: UnreferencedFileLead) => (l.reading === "new" ? 0 : l.reading === "unplaced" ? 1 : 2);
  return leads.sort((a, b) => rank(a) - rank(b) || a.file.localeCompare(b.file));
}
