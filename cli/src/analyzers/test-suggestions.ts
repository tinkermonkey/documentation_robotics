/**
 * Suggestions about the test case sketches a model already holds: the elements each one tests
 * (#1448) and the coverage target each one belongs under (#1312).
 *
 * Both are read from the test files the sketches' source references name, not from the code graph,
 * so they work on sketches extraction made earlier and on elements added by hand since: no run is
 * repeated and nothing in the model is staged again.
 *
 * - **Links.** A case's callback calls names (cards/js-tests.ts). A call whose receiver or name the
 *   test file imports is followed to the file it imports from; an element whose source reference is
 *   that file and symbol is what the case exercises. The suggestion is `sketch tests element`,
 *   with the call, its line and the import as evidence.
 * - **Clusters.** Every sketch goes under a coverage target (`testing.testcoveragetarget`: the
 *   production unit its tests verify). A sketch's subject is the element its case exercises; a case
 *   that exercises none takes the subject its outermost `describe` points at; a case in a suite with
 *   none, or one with no readable case, is grouped by that suite or its file. Nothing is dropped:
 *   every sketch with a source file lands in a cluster.
 *
 * Only suggestions (docs: the founding rule in CLAUDE.md). Which element a call exercises and which
 * target a test belongs under are the agent's call; the evidence says how each was read, and what
 * could not be read (a call on a local variable, a file that is not JavaScript or TypeScript, a
 * sketch with no source file) is counted for the agent to check, never taken as untested.
 */
import path from "node:path";
import { callNames, TITLE_SEPARATOR } from "./cards/test-cases.js";
import type { JsImport, JsTestCall } from "./cards/js-tests.js";
import { SHARED_TEST_HELPER_FILES } from "./extraction-plan.js";
import { titleNames } from "./link-ends.js";

/** A test case sketch of the model. */
export interface SketchRef {
  id: string;
  name: string;
  /** The test file its source reference names. */
  file?: string;
  /** Its source symbol: the case's title path (`Describe > case`). */
  symbol?: string;
}

/** A production element a call can be followed to: the code it is sourced from. */
export interface SubjectRef {
  id: string;
  layer: string;
  type: string;
  name: string;
  file: string;
  symbol: string;
}

/** A test file, read. */
export interface TestFileRead {
  file: string;
  calls: JsTestCall[];
  imports: JsImport[];
}

export interface SuggestOptions {
  sketches: SketchRef[];
  /** Elements with a source file and symbol, outside the testing layer. */
  subjects: SubjectRef[];
  files: Map<string, TestFileRead>;
  /** Whether the catalog has `sketch tests <layer>.<type>`. */
  canTest: (layer: string, type: string) => boolean;
  /** `source::tests::target` keys the model already has, live or deleted. */
  linked: ReadonlySet<string>;
  /** Of those, the ones that were deleted: not suggested again. */
  removed: ReadonlySet<string>;
}

export interface TestLinkEvidence {
  /** The call as the test file spells it (`reachRelationships`, `Model.load`). */
  callee: string;
  /** What the file imports it through: `./reach.js`. */
  importedFrom: string;
  /** The case's first line. */
  line: number;
  testFile: string;
  /** The source file and symbol the call was followed to. */
  sourceFile: string;
  sourceSymbol: string;
}

export interface TestLinkSuggestion {
  /** `source::tests::target`. */
  key: string;
  sketch: string;
  target: string;
  targetType: string;
  evidence: TestLinkEvidence;
}

export interface ClusterMember {
  sketch: string;
  file?: string;
  case?: string;
  line?: number;
  /** How the sketch came to be in the cluster: the element it exercises, its suite's, or its file. */
  by: "symbol" | "describe" | "file";
  /** The elements its case exercises, when it exercises any. */
  exercises?: string[];
}

export interface TestClusterSuggestion {
  /** Stable across runs: `covers:<element id>`, `suite:<file>#<describe>` or `file:<file>`. */
  key: string;
  /** What the cluster is named from. */
  name: string;
  /** The element the tests exercise, when one is. */
  subject?: { id: string; layer: string; type: string; name: string };
  members: ClusterMember[];
  /** How many members each signal placed. */
  signals: { symbol: number; describe: number; file: number };
  files: string[];
}

export interface TestSuggestionStats {
  sketches: number;
  /** Matched to a case in a test file that was read. */
  matchedToCase: number;
  /** A source file but no case to match (not read, not JavaScript or TypeScript, or a symbol no case has). */
  fileOnly: number;
  /** No source file at all: not in any cluster. */
  withoutSource: number;
  /** Calls the file's imports led to an element. */
  callsFollowed: number;
  /** Followed to a source file the model has elements for, but to no element sourced from that symbol. */
  callsNoElement: number;
  /** Imported from a package or a file no element is sourced from (a test library, a utility). */
  callsExternal: number;
  /** Calls on something the file doesn't import (a local variable, `this`, a builtin): not followed. */
  callsNotImported: number;
  /** Links already in the model, and ones deleted from it (not suggested again). */
  alreadyLinked: number;
  previouslyRemoved: number;
  /** Elements called from this many test files or more: shared test helpers, not what any one test is about. */
  sharedHelpers: number;
}

export interface TestSuggestions {
  links: TestLinkSuggestion[];
  clusters: TestClusterSuggestion[];
  stats: TestSuggestionStats;
}

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const stripExt = (f: string) => f.replace(/\.[cm]?[jt]sx?$/i, "");

const kebab = (s: string): string =>
  s
    .replace(/([a-z\d])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z\d]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();

/** The files a module specifier can name, among the files the subjects come from. */
function resolveModule(testFile: string, specifier: string, known: ReadonlySet<string>, byStem: ReadonlyMap<string, string[]>): string[] {
  if (specifier.startsWith(".")) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(testFile), specifier));
    const bare = stripExt(base);
    const candidates = [base, ...EXTENSIONS.map((e) => bare + e), ...EXTENSIONS.map((e) => `${bare}/index${e}`), ...EXTENSIONS.map((e) => `${base}/index${e}`)];
    return [...new Set(candidates.filter((c) => known.has(c)))];
  }
  // An alias (`@/lib/x`, `~/x`, `#x`) or a workspace package: the files whose path ends with it.
  const tail = stripExt(specifier.replace(/^[@~#]+\/?/, "")).replace(/^\/+/, "");
  if (!tail) return [];
  const out = new Set<string>();
  for (const [stem, files] of byStem) {
    if (stem === tail || stem.endsWith(`/${tail}`) || stem === `${tail}/index` || stem.endsWith(`/${tail}/index`)) for (const f of files) out.add(f);
  }
  return [...out];
}

/** The symbols a call can name in the file it was followed to, most specific first: `Model.load`, then `Model`. */
function symbolCandidates(call: string, binding: JsImport): string[] {
  const parts = call.split(".");
  const rest = parts.slice(1);
  if (binding.imported === "*") return rest.length ? prefixes(rest) : [];
  const head = binding.imported === "default" ? binding.local : binding.imported;
  return prefixes([head, ...rest]);
}

function prefixes(parts: string[]): string[] {
  const out: string[] = [];
  for (let n = Math.min(parts.length, 2); n >= 1; n--) out.push(parts.slice(0, n).join("."));
  return out;
}

interface CaseRead {
  sketch: SketchRef;
  testFile: string;
  caseName: string;
  line: number;
  suites: string[];
  /** The elements the case exercises, with how. */
  exercised: Array<{ subject: SubjectRef; evidence: TestLinkEvidence }>;
}

export function suggestTests(o: SuggestOptions): TestSuggestions {
  const stats: TestSuggestionStats = {
    sketches: o.sketches.length,
    matchedToCase: 0,
    fileOnly: 0,
    withoutSource: 0,
    callsFollowed: 0,
    callsNoElement: 0,
    callsExternal: 0,
    callsNotImported: 0,
    alreadyLinked: 0,
    previouslyRemoved: 0,
    sharedHelpers: 0,
  };

  const subjectsByFile = new Map<string, SubjectRef[]>();
  for (const s of o.subjects) (subjectsByFile.get(s.file) ?? subjectsByFile.set(s.file, []).get(s.file)!).push(s);
  const known = new Set(subjectsByFile.keys());
  const byStem = new Map<string, string[]>();
  for (const f of known) {
    const stem = stripExt(f);
    (byStem.get(stem) ?? byStem.set(stem, []).get(stem)!).push(f);
  }

  // Sketches by the case they stand for.
  const sketchByCase = new Map<string, SketchRef>();
  for (const sk of o.sketches) if (sk.file && sk.symbol) sketchByCase.set(`${sk.file}\u0000${sk.symbol}`, sk);

  const cases: CaseRead[] = [];
  const matched = new Set<string>();
  for (const file of [...o.files.keys()].sort()) {
    const read = o.files.get(file)!;
    const names = callNames(read.calls);
    const bindings = new Map(read.imports.map((i) => [i.local, i]));
    for (const [i, call] of read.calls.entries()) {
      if (call.kind !== "case") continue;
      const sketch = sketchByCase.get(`${file}\u0000${names[i]}`);
      if (!sketch) continue;
      matched.add(sketch.id);
      const exercised = new Map<string, { subject: SubjectRef; evidence: TestLinkEvidence }>();
      for (const callee of call.calls) {
        const root = callee.split(".")[0];
        const binding = bindings.get(root);
        if (!binding) {
          stats.callsNotImported++;
          continue;
        }
        const sourceFiles = resolveModule(file, binding.module, known, byStem);
        if (!sourceFiles.length) {
          stats.callsExternal++;
          continue;
        }
        const wanted = symbolCandidates(callee, binding);
        let found: SubjectRef | undefined;
        for (const symbol of wanted) {
          found = sourceFiles.flatMap((f) => subjectsByFile.get(f) ?? []).find((s) => s.symbol === symbol);
          if (found) break;
        }
        if (!found) {
          stats.callsNoElement++;
          continue;
        }
        stats.callsFollowed++;
        if (!exercised.has(found.id)) {
          exercised.set(found.id, {
            subject: found,
            evidence: { callee, importedFrom: binding.module, line: call.startLine, testFile: file, sourceFile: found.file, sourceSymbol: found.symbol },
          });
        }
      }
      cases.push({ sketch, testFile: file, caseName: names[i], line: call.startLine, suites: call.suites, exercised: [...exercised.values()].sort((a, b) => a.subject.id.localeCompare(b.subject.id)) });
    }
  }
  stats.matchedToCase = matched.size;

  // An element called from many test files (a fixture, a cache reset) is a helper the tests use, not
  // what they are about: it is no case's subject and no link is suggested, unless the file is named
  // after it or the case's title names it (the extraction's rule for the same thing, SHARED_TEST_HELPER_FILES).
  const stemOf = (f: string) => kebab(path.posix.basename(f).replace(/\.(test|spec)\.[cm]?[jt]sx?$/i, "").replace(/\.[cm]?[jt]sx?$/i, ""));
  const testFilesOf = new Map<string, Set<string>>();
  for (const c of cases) for (const { subject } of c.exercised) (testFilesOf.get(subject.id) ?? testFilesOf.set(subject.id, new Set()).get(subject.id)!).add(c.testFile);
  const sharedIds = new Set([...testFilesOf].filter(([, f]) => f.size >= SHARED_TEST_HELPER_FILES).map(([id]) => id));
  stats.sharedHelpers = sharedIds.size;
  for (const c of cases) {
    c.exercised = c.exercised.filter(({ subject }) => !sharedIds.has(subject.id) || kebab(subject.name) === stemOf(c.testFile) || (!!subject.symbol && titleNames([...c.suites, c.caseName].join(" "), subject.symbol)));
  }

  // Links: every (sketch, exercised element) the model doesn't have, and the catalog allows.
  const links: TestLinkSuggestion[] = [];
  for (const c of cases) {
    for (const { subject, evidence } of c.exercised) {
      if (!o.canTest(subject.layer, subject.type)) continue;
      const key = `${c.sketch.id}::tests::${subject.id}`;
      if (o.removed.has(key)) {
        stats.previouslyRemoved++;
        continue;
      }
      if (o.linked.has(key)) {
        stats.alreadyLinked++;
        continue;
      }
      links.push({ key, sketch: c.sketch.id, target: subject.id, targetType: `${subject.layer}.${subject.type}`, evidence });
    }
  }
  links.sort((a, b) => a.key.localeCompare(b.key));

  // Clusters. An element's weight in a file: the cases there that exercise it.
  const perFile = new Map<string, Map<string, number>>();
  const overall = new Map<string, number>();
  for (const c of cases) {
    const seen = new Set<string>();
    for (const { subject } of c.exercised) {
      if (seen.has(subject.id)) continue;
      seen.add(subject.id);
      const m = perFile.get(c.testFile) ?? perFile.set(c.testFile, new Map()).get(c.testFile)!;
      m.set(subject.id, (m.get(subject.id) ?? 0) + 1);
      overall.set(subject.id, (overall.get(subject.id) ?? 0) + 1);
    }
  }
  const subjectById = new Map(o.subjects.map((s) => [s.id, s]));
  const best = (testFile: string, ids: string[]): string | undefined => {
    const weight = perFile.get(testFile);
    return [...ids].sort((a, b) => {
      const byFile = (weight?.get(b) ?? 0) - (weight?.get(a) ?? 0);
      if (byFile) return byFile;
      const named = Number(kebab(subjectById.get(b)?.name ?? "") === stemOf(testFile)) - Number(kebab(subjectById.get(a)?.name ?? "") === stemOf(testFile));
      if (named) return named;
      const total = (overall.get(b) ?? 0) - (overall.get(a) ?? 0);
      return total || a.localeCompare(b);
    })[0];
  };
  const caseSubject = new Map<CaseRead, string>();
  for (const c of cases) {
    if (c.exercised.length) caseSubject.set(c, best(c.testFile, c.exercised.map((e) => e.subject.id))!);
  }
  // A suite's subject: the one most of its cases with a subject point at.
  const suiteSubject = new Map<string, string>();
  const suiteTally = new Map<string, Map<string, number>>();
  const suiteKey = (c: CaseRead) => `${c.testFile}#${c.suites[0] ?? ""}`;
  for (const c of cases) {
    const id = caseSubject.get(c);
    if (!id) continue;
    const t = suiteTally.get(suiteKey(c)) ?? suiteTally.set(suiteKey(c), new Map()).get(suiteKey(c))!;
    t.set(id, (t.get(id) ?? 0) + 1);
  }
  for (const [k, t] of suiteTally) {
    const top = [...t].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    suiteSubject.set(k, top[0]);
  }

  const groups = new Map<string, TestClusterSuggestion>();
  const place = (key: string, name: string, subject: SubjectRef | undefined, member: ClusterMember): void => {
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        name,
        ...(subject ? { subject: { id: subject.id, layer: subject.layer, type: subject.type, name: subject.name } } : {}),
        members: [],
        signals: { symbol: 0, describe: 0, file: 0 },
        files: [],
      };
      groups.set(key, g);
    }
    g.members.push(member);
    g.signals[member.by]++;
    if (member.file && !g.files.includes(member.file)) g.files.push(member.file);
  };
  for (const c of cases) {
    const own = caseSubject.get(c);
    const inherited = own ? undefined : suiteSubject.get(suiteKey(c));
    const id = own ?? inherited;
    const member: ClusterMember = {
      sketch: c.sketch.id,
      file: c.testFile,
      case: c.caseName,
      line: c.line,
      by: own ? "symbol" : inherited ? "describe" : "file",
      ...(c.exercised.length ? { exercises: c.exercised.map((e) => e.subject.id) } : {}),
    };
    if (id) {
      const subject = subjectById.get(id)!;
      place(`covers:${id}`, subject.name, subject, member);
    } else if (c.suites.length) {
      place(`suite:${c.testFile}#${c.suites[0]}`, c.suites[0], undefined, member);
    } else {
      place(`file:${c.testFile}`, stemOf(c.testFile) || c.testFile, undefined, member);
    }
  }
  // A sketch with a source file and no case to match: grouped by the file.
  for (const sk of o.sketches) {
    if (matched.has(sk.id)) continue;
    if (!sk.file) {
      stats.withoutSource++;
      continue;
    }
    stats.fileOnly++;
    place(`file:${sk.file}`, stemOf(sk.file) || sk.file, undefined, { sketch: sk.id, file: sk.file, ...(sk.symbol ? { case: sk.symbol } : {}), by: "file" });
  }
  const clusters = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
  for (const g of clusters) {
    g.members.sort((a, b) => (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0) || a.sketch.localeCompare(b.sketch));
    g.files.sort();
  }
  return { links, clusters, stats };
}

/** The title separator a sketch's source symbol uses: exported so callers can say what a symbol looks like. */
export { TITLE_SEPARATOR };
