/**
 * The element a decide item names with `element`: one the plan or the model has, which the card's code builds (#2534), or a test
 * sketch the card's test is written in (#2417). Test sketches take one test each, so an item that would put a second test on one is refused.
 */

import { type ExtractedSymbol } from "../../analyzers/cards/extract.js";
import { TEST_CASE_LABEL, TEST_SUITE_LABEL, TITLE_SEPARATOR } from "../../analyzers/cards/test-cases.js";
import { decisionKey, sourceSymbolOf } from "../../analyzers/extraction-plan.js";
import { suggestionFor } from "../../analyzers/suggestion.js";
import { normFile } from "../../analyzers/triage.js";
import { type ChangesetGraph } from "../../core/changeset-graph.js";

const TEST_SKETCH = "testing.testcasesketch";

/** An element a decide item can name. */
export interface DecisionTarget {
  id: string;
  name: string;
  layer: string;
  type: string;
  locations: ReadonlyArray<{ file: string; symbol?: string }>;
}

/** The live element with this id: the model's (with what the extraction changeset stages), else the plan's. */
export function decisionTarget(id: string, before: ChangesetGraph, plan: ChangesetGraph | null): DecisionTarget | null {
  for (const graph of [before, plan]) {
    const e = graph?.elements.get(id);
    if (!e || e.status === "deleted") continue;
    const locations = (e.sourceReference?.locations ?? []).flatMap((l) => (typeof l.file === "string" ? [{ file: normFile(l.file)!, ...(l.symbol ? { symbol: l.symbol } : {}) }] : []));
    return { id: e.id, name: e.name, layer: e.layer, type: e.type, locations };
  }
  return null;
}

/** Whether a symbol is a test: a JavaScript or TypeScript case, or a function a rule suggests is one. */
function isTest(s: ExtractedSymbol): boolean {
  return s.card.label === TEST_CASE_LABEL || suggestionFor(s)?.as === TEST_SKETCH;
}

const BY_FILE = new WeakMap<readonly ExtractedSymbol[], Map<string, ExtractedSymbol[]>>();

/** A run's symbols by their file, built once: {@link separateTests} is asked about many cards of one run. */
function symbolsByFile(symbols: readonly ExtractedSymbol[]): Map<string, ExtractedSymbol[]> {
  const known = BY_FILE.get(symbols);
  if (known) return known;
  const byFile = new Map<string, ExtractedSymbol[]>();
  for (const s of symbols) if (s.card.file_path) (byFile.get(s.card.file_path) ?? byFile.set(s.card.file_path, []).get(s.card.file_path)!).push(s);
  BY_FILE.set(symbols, byFile);
  return byFile;
}

/**
 * The other tests of the code a test sketch already stands for, when a card would add its test to it. A parameterized test
 * (`it.each`, a case in a loop) is written once and is one symbol, so any other live test is a separate one, with a sketch of its own.
 * A location that names a describe block stands for each case in it. A location whose test is gone stands for nothing.
 */
export function separateTests(target: Pick<DecisionTarget, "layer" | "type" | "locations">, card: { file: string | null; symbol: string }, symbols: readonly ExtractedSymbol[], testInFile: (file: string, symbol: string) => boolean): string[] {
  if (`${target.layer}.${target.type}` !== TEST_SKETCH) return [];
  const own = decisionKey(card.file, card.symbol);
  const byFile = symbolsByFile(symbols);
  const others = new Set<string>();
  for (const { file, symbol } of target.locations) {
    if (!symbol || decisionKey(file, symbol) === own) continue;
    const read = byFile.get(file);
    if (!read) {
      // A file the run did not read: its text says whether the test is still there.
      if (testInFile(file, symbol)) others.add(`${file}#${symbol}`);
      continue;
    }
    const suite = read.some((s) => s.card.label === TEST_SUITE_LABEL && sourceSymbolOf(s) === symbol);
    for (const s of read) {
      const name = sourceSymbolOf(s);
      if (isTest(s) && decisionKey(file, name) !== own && (suite ? name.startsWith(`${symbol}${TITLE_SEPARATOR}`) : name === symbol)) others.add(`${file}#${name}`);
    }
  }
  return [...others].sort();
}
