/**
 * Shared use on a card (#2362): when the code graph shows a symbol used from more than one file,
 * the card carries who uses it, the types the spec itself names as alternatives to the suggested
 * type (each node schema's "Use X instead when ..." guidance, read from the spec), and a question
 * for the agent: how does the spec model a shared one?
 *
 * Evidence and a question. Nothing here decides a type, stages, hides or links anything: a shared
 * symbol may be one whole's part, a library component many wholes use, or something else the agent
 * reads from the code.
 */
import type { SpecCriteria } from "./classifier/criteria.js";
import type { CardFacts } from "./cards/types.js";

/** A type the spec names as the one to use instead, and when. */
export interface TypeAlternative {
  /** `layer.type`. */
  type: string;
  /** The spec's clause, as written after "Use X instead when". */
  when: string;
}

export interface SharedUse {
  /** How many other files use the symbol. */
  files: number;
  /** Who uses it, the first of each file (a sample when `files` is larger). */
  usedBy: Array<{ file: string; symbol: string }>;
  /** What the spec names as alternatives to the type(s) the card can be, with when each applies. */
  alternatives: Array<{ instead: string; type: string; when: string }>;
  /** The question for the agent, and the calls that answer it. */
  ask: string;
}

/** A symbol used from at least this many other files is shared. */
export const SHARED_USE_FILES = 2;

/** Who uses a symbol, each symbol without the project prefix. */
function shortSymbols(by: CardFacts["used_by"], project: string | undefined): Array<{ file: string; symbol: string }> {
  const prefix = project ? `${project}.` : "";
  return (by ?? []).map((u) => ({ file: u.file, symbol: prefix && u.symbol.startsWith(prefix) ? u.symbol.slice(prefix.length) : u.symbol }));
}

/** The spec's alternatives for each of these types (`layer.type`), read from {@link SpecCriteria}. */
export function alternativesFrom(spec: SpecCriteria): (type: string) => TypeAlternative[] {
  const byId = new Map<string, Record<string, string>>();
  for (const layer of spec.layers) for (const t of layer.types) byId.set(t.specNodeId, t.distinguish);
  return (type) => Object.entries(byId.get(type) ?? {}).map(([alt, when]) => ({ type: alt, when }));
}

/**
 * The shared-use evidence for a card, or undefined when its symbol is not used from several files.
 * `types` are the `layer.type`s the card can be: its suggestion and its candidates.
 */
export function sharedUseOf(
  facts: Pick<CardFacts, "usage_files" | "used_by">,
  types: readonly string[],
  alternativesOf: (type: string) => TypeAlternative[] | undefined,
  project?: string
): SharedUse | undefined {
  if (facts.usage_files < SHARED_USE_FILES) return undefined;
  const usedBy = shortSymbols(facts.used_by, project);
  const alternatives: SharedUse["alternatives"] = [];
  for (const type of types.filter((t) => !t.endsWith(".*")).slice(0, 3)) {
    for (const alt of alternativesOf(type) ?? []) alternatives.push({ instead: type, type: alt.type, when: alt.when });
  }
  const typeNames = [...new Set(types)].slice(0, 3);
  return {
    files: facts.usage_files,
    usedBy,
    alternatives,
    ask:
      `Used from ${facts.usage_files} other files. Before modelling it as ${typeNames.length ? typeNames.join(" or ") : "one element"} that each of them composes (a whole composes a part; two wholes composing one part is a cardinality error), ` +
      "read the code: how does the spec model a part more than one whole uses? One whole may compose it and the others aggregate or use it, or a library element may be composed once and each user may place an instance that realizes it. " +
      "Read the alternatives' spec guidance with spec_type (or work the candidates through with the model-element-pressure-test skill), then decide. Nothing is staged for this.",
  };
}

export interface UnconfirmedUse {
  /** How many other files use the name with nothing tying them to this definition. */
  files: number;
  /** A sample of who, the first of each file. */
  usedBy: Array<{ file: string; symbol: string }>;
  /** Why they are not counted, and what to read. */
  note: string;
}

/**
 * For a symbol that would read as shared if its name matches counted: what the graph can't tell (#2430). Undefined when the
 * tied uses already make it shared ({@link sharedUseOf} says so), or when all of them together would not. Evidence only.
 */
export function unconfirmedUseOf(
  facts: Pick<CardFacts, "usage_files" | "name_only_files" | "name_only_by">,
  project?: string
): UnconfirmedUse | undefined {
  const named = facts.name_only_files ?? 0;
  if (!named || facts.usage_files >= SHARED_USE_FILES || facts.usage_files + named < SHARED_USE_FILES) return undefined;
  return {
    files: named,
    usedBy: shortSymbols(facts.name_only_by, project),
    note:
      `${named} other file${named === 1 ? " uses" : "s use"} this name, but the graph ties ${named === 1 ? "it" : "none of them"} to this definition ` +
      `(no import of this file that the index resolved, no call resolved by type or import), so ${named === 1 ? "it isn't" : "they aren't"} counted as shared use. ` +
      "They may be namesakes, or real uses the index can't tie (a language or layout whose imports it doesn't resolve): read them if it matters.",
  };
}
