/**
 * Whose code a call is: the elements that name the symbols at a call's two ends, the function a nested
 * function belongs to, and the calls a function makes through a private helper that is no element
 * (#2367, #2387). planRelationships (extraction-plan.ts) turns these into suggested links.
 */

import { toKebabCase } from "../utils/id-generator.js";

/** Elements that say why or what for, and cite the code that answers them. */
const INTENT_LAYERS: ReadonlySet<string> = new Set(["motivation", "business", "product"]);
/** Elements that cite code they are about rather than implement. */
export const ABOUT_LAYERS: ReadonlySet<string> = new Set(["security", "technology", "apm"]);

/** How directly an element of a type stands for the code its source names: 0 is the function itself. */
export function standing({ layer, type }: { layer: string; type: string }): number {
  if (INTENT_LAYERS.has(layer)) return 4;
  if (ABOUT_LAYERS.has(layer) || (layer === "testing" && type !== "testcasesketch")) return 3;
  if (type === "applicationfunction" || type === "testcasesketch") return 0;
  return layer === "application" && type !== "dataobject" ? 1 : 2;
}

/**
 * The elements naming one symbol, the implementing one first: one function can be named by a feature, a service and the function
 * element itself, and a call to it is a call to the function. An element that only cites the code is left out when another
 * implements it. Elements that stand for it alike come by id, so the order of the model never matters.
 */
export function elementsNaming(ids: Iterable<string>, elements: ReadonlyMap<string, { layer: string; type: string }>): string[] {
  const ranked = [...new Set(ids)]
    .flatMap((id) => (elements.has(id) ? [{ id, rank: standing(elements.get(id)!) }] : []))
    .sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1));
  const implemented = ranked.length > 0 && ranked[0].rank < 3;
  return ranked.filter((r) => !implemented || r.rank < 3).map((r) => r.id);
}

/** A symbol as this module reads it: extraction's symbols have all of these. */
export interface DeclaredSymbol {
  qualifiedName: string;
  card: { name: string; label: string; file_path: string | null; start_line: number | null; end_line: number | null };
  triage?: { nested?: boolean };
}

const HOLDS_CODE: ReadonlySet<string> = new Set(["Function", "Method"]);

/** The first and last line a symbol covers, when the index has them. */
export const linesOf = (s: DeclaredSymbol): [number, number] | undefined => (s.card.start_line && s.card.end_line ? [s.card.start_line, s.card.end_line] : undefined);

/**
 * The functions and methods written around some lines of a file, innermost first: what a closure calls, the function it is
 * written in calls. Only the lines say it, as the analyzer can name a closure under its file.
 */
export function enclosingSymbols<S extends DeclaredSymbol>(symbols: readonly S[]): (file: string, lines: readonly [number, number], except?: S) => S[] {
  const byFile = new Map<string, S[]>();
  for (const s of symbols) {
    if (!s.card.file_path || !HOLDS_CODE.has(s.card.label) || !linesOf(s)) continue;
    (byFile.get(s.card.file_path) ?? byFile.set(s.card.file_path, []).get(s.card.file_path)!).push(s);
  }
  const size = (s: S) => linesOf(s)![1] - linesOf(s)![0];
  return (file, [first, last], except) =>
    (byFile.get(file) ?? [])
      .filter((s) => s !== except && linesOf(s)![0] <= first && linesOf(s)![1] >= last && (!except || size(s) > last - first))
      .sort((a, b) => size(a) - size(b));
}

/** A call's caller, as the lines say it: whether the symbol the analyzer names is it, and the functions around the call. */
export interface WrittenIn<S> {
  /** False when the call is outside the named symbol's lines: another function of that name in the file makes it. */
  own: boolean;
  around: S[];
}

/**
 * Who makes each call. The analyzer keeps one symbol for all the closures of one name in a file, with the last one's lines and
 * the calls of all; a call's own line says which function it is written in. A top-level function of that name shares the symbol
 * too: a call outside every function is that function's (or, which the lines can't tell, a closure's inside a callback the
 * analyzer has no symbol for). A call with no line (a usage) from such a symbol is nobody's.
 */
export function callersByLine<S extends DeclaredSymbol>(
  symbols: readonly S[],
  symbolOf: (qualifiedName: string) => S | undefined,
  edges: ReadonlyArray<CallEdge & { line?: number }>
): (edge: CallEdge & { line?: number }) => WrittenIn<S> {
  const around = enclosingSymbols(symbols);
  const outside = (s: S | undefined, line: number | undefined): boolean => {
    // Only a function's: a variable can hold a function written elsewhere in the file (`const handler = createHandler()`).
    const own = s && HOLDS_CODE.has(s.card.label) ? linesOf(s) : undefined;
    return line !== undefined && !!own && (line < own[0] || line > own[1]);
  };
  const at = new Map<string, S[]>();
  const aroundLine = (file: string, line: number): S[] => {
    const key = `${file}:${line}`;
    return at.get(key) ?? at.set(key, around(file, [line, line])).get(key)!;
  };
  const shared = new Set<string>();
  const topLevel = new Set<string>();
  for (const e of edges) {
    const s = symbolOf(e.from.qualifiedName);
    if (!s || !e.from.file || !outside(s, e.line)) continue;
    shared.add(e.from.qualifiedName);
    if (!aroundLine(e.from.file, e.line!).length) topLevel.add(e.from.qualifiedName);
  }
  return (e) => {
    const s = symbolOf(e.from.qualifiedName);
    const nested = !!s?.triage?.nested;
    if (!e.from.file) return { own: true, around: [] };
    // A closure in a method can have no symbol: the file is the caller the analyzer gives.
    if (e.line !== undefined && (!s || !HOLDS_CODE.has(s.card.label) || outside(s, e.line))) {
      const others = aroundLine(e.from.file, e.line).filter((o) => o !== s);
      // With no symbol, the caller is the file, or a variable an element can name (`const handler = createHandler()`).
      const isFile = !s && !!e.from.name && `/${e.from.file}`.endsWith(`/${e.from.name}`);
      return { own: (!isFile && !outside(s, e.line)) || !others.length, around: others };
    }
    if (e.line === undefined && shared.has(e.from.qualifiedName)) return { own: !nested, around: [] };
    const own = nested ? linesOf(s!) : undefined;
    return { own: !nested || !topLevel.has(e.from.qualifiedName), around: own ? around(e.from.file, own, s) : [] };
  };
}

/**
 * Whether a test case's title path names a function: its words in a row (`inCliTerms on a named call`), the class's before
 * them for a method of one word (`Storage.load`), or the tool a handler serves (`changeset_brief` for
 * `changesetBriefHandler`). A name of one word is a word of the sentence as often as it is the function.
 */
export function titleNames(title: string, symbol: string): boolean {
  const words = (s: string) => s.split(/[^A-Za-z0-9]+/).filter(Boolean).map(toKebabCase).join("-");
  const name = symbol.slice(symbol.lastIndexOf(".") + 1);
  const said = `-${words(title)}-`;
  return [words(symbol), words(name), words(name).replace(/^(?:create-)?(.*)-handler$/, "$1")].some((w) => w.includes("-") && said.includes(`-${w}-`));
}

/** How many helpers in a row a call is followed through. */
export const MAX_HELPER_STEPS = 3;
/** A helper that more modelled callers than this reach is shared code, and its calls are nobody's in particular. */
export const MAX_HELPER_CALLERS = 3;

interface CallEdge {
  type: string;
  from: { qualifiedName: string; name?: string; file: string | null };
  to: { qualifiedName: string; file: string | null };
}

/** A call a helper makes, and the modelled caller it is made for. */
export interface HelperCall<E, R> {
  owner: R;
  /** The call into the helper, from the owner's code. */
  into: E;
  /** The helper's own call. */
  call: E;
  /** The helpers it goes through, the owner's first. */
  through: string[];
}

/** The callers of a helper no link is suggested for: more than {@link MAX_HELPER_CALLERS} elements reach it, or these reach it only through more than {@link MAX_HELPER_STEPS} helpers. */
export interface HelperLeftOut<E> {
  helper: string;
  why: "shared" | "deep";
  callers: string[];
  calls: E[];
}

/**
 * The calls modelled functions make through helpers of their own file that are no elements (#2387), and the helpers left out.
 * `isHelper` says which symbols are; `ownerOf` gives the element a caller is, or undefined.
 */
export function callsThroughHelpers<E extends CallEdge, R extends { id: string }>(
  edges: readonly E[],
  isHelper: (qualifiedName: string) => boolean,
  callerOf: (edge: E) => string,
  ownerOf: (edge: E) => R | undefined
): { calls: HelperCall<E, R>[]; leftOut: HelperLeftOut<E>[] } {
  const into = new Map<string, E[]>();
  const outOf = new Map<string, E[]>();
  // Who makes each call, read once: the walk up from each helper passes the same calls again.
  const callers = new Map<E, { caller: string; helper: boolean; owner?: R }>();
  const madeBy = (e: E) => {
    const known = callers.get(e);
    if (known) return known;
    const caller = callerOf(e);
    const helper = isHelper(caller);
    const made = { caller, helper, ...(helper ? {} : { owner: ownerOf(e) }) };
    callers.set(e, made);
    return made;
  };
  for (const e of edges) {
    if (e.type !== "CALLS") continue;
    if (e.from.file === e.to.file && isHelper(e.to.qualifiedName)) (into.get(e.to.qualifiedName) ?? into.set(e.to.qualifiedName, []).get(e.to.qualifiedName)!).push(e);
    const caller = callerOf(e);
    if (isHelper(caller)) (outOf.get(caller) ?? outOf.set(caller, []).get(caller)!).push(e);
  }
  const out: HelperCall<E, R>[] = [];
  const leftOut: HelperLeftOut<E>[] = [];
  for (const [helper, calls] of outOf) {
    const owners = new Map<string, { owner: R; into: E; through: string[] }>();
    const far = new Set<string>();
    const seen = new Set([helper]);
    let step: string[][] = [[helper]];
    for (let depth = 1; step.length; depth++) {
      const next: string[][] = [];
      for (const through of step) {
        for (const e of into.get(through[0]) ?? []) {
          const { caller, helper: again, owner } = madeBy(e);
          if (again) {
            // Past the limit only the last helper matters: the path is no link's.
            if (!seen.has(caller)) next.push(depth < MAX_HELPER_STEPS ? [caller, ...through] : [caller]);
            seen.add(caller);
            continue;
          }
          if (!owner || owners.has(owner.id)) continue;
          if (depth > MAX_HELPER_STEPS) far.add(owner.id);
          else owners.set(owner.id, { owner, into: e, through });
        }
      }
      step = next;
    }
    const onward = calls.filter((c) => !isHelper(c.to.qualifiedName));
    if (owners.size > MAX_HELPER_CALLERS) leftOut.push({ helper, why: "shared", callers: [...owners.keys(), ...far], calls: onward });
    else {
      for (const o of owners.values()) for (const call of onward) out.push({ ...o, call });
      if (far.size) leftOut.push({ helper, why: "deep", callers: [...far], calls: onward });
    }
  }
  return { calls: out, leftOut };
}
