/**
 * Test-case cards for JavaScript and TypeScript test files, and the `tests` evidence for them.
 *
 * CBM gives a JS/TS test file as a Module (`is_test: "true"`) whose CALLS and HTTP_CALLS edges
 * carry every call the file makes, one edge per caller and callee with the line of the first call;
 * the `it()` / `test()` callbacks that make the calls have no node (docs/analyzers/
 * CBM_MAPPING_INVENTORY.md). This module reads each test file's text (cards/js-tests.ts) and:
 *
 * - makes one card per call: an `it` / `test` is a `TestCase` card, decided as a
 *   `testing.testcasesketch`; a `describe` is a `TestSuite` card, rejected (its title prefixes the
 *   names of the cases in it: `ModelLoader > loads every layer`);
 * - attributes the file's calls to the cases that make them: a case makes a call when its callback
 *   calls the callee's name (an HTTP call: when its text quotes the whole URL path of the route,
 *   with the same method when the code says it), and when CBM's line for the call is inside the
 *   case. CBM keeps one edge per caller and callee with its first line, so the name is what finds
 *   the other cases making the same call. A call to a helper defined in the test file counts as
 *   the calls of the helper the case's own scope names (cards/test-scope.ts): CBM holds same-named
 *   helpers as one (#2755). A call of what a factory returned counts as the factory's call, wherever
 *   the value was made (#2729). A method called on an instance (`storage.load()`), which CBM records no call
 *   for, counts as a call of its class's method when the text says which class the value is of
 *   (cards/instance-calls.ts, #2774). A call with a line that no case makes (a hook, a suite body, the
 *   module's top level) is left out; a plain call with no line that no case names is attributed
 *   to every case in the file (file level), an HTTP call only when the file has one case. Each way
 *   is counted in the stats;
 * - keeps a call only into production code: a source file that is not a test file or test support
 *   (`testing/`, mocks, fixtures), and that the test file imports (or that CBM resolved through the
 *   file's imports), so a call CBM bound by a bare name to some unrelated function is dropped; as
 *   is one CBM bound to a symbol of another name. A qualified callee (`Model.load`) is matched only
 *   by a case calling it on that receiver.
 *
 * A test file in scope that CBM holds no Module for (added after the index was taken, or left out
 * of it) still gives its cards; their calls are not read, and each card says so.
 *
 * The edges come out as CALLS and HTTP_CALLS from the case, which the edge mapping turns into
 * `testing.testcasesketch tests ...` relationships (extraction-plan.ts), where the rule that a
 * member call counts only when the test file uses or imports the class still applies.
 *
 * Card labels `TestCase` and `TestSuite` are DR's, not CBM's: CBM has no node for either.
 */
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { SymbolLines } from "../call-path.js";
import type { Tier0Outcome } from "../tier0-rules.js";
import { SOURCE_EXT, VENDOR_EXCLUDE } from "./build.js";
import { codeHashes } from "./code-hash.js";
import type { ExtractedEdge, ExtractedSymbol } from "./extract.js";
import { JS_SOURCE, loadTypeScript, parseJsImports, parseJsTestCalls, parseSource, requireTypeScript, type JsTestCall } from "./js-tests.js";
import { instanceMethods, testFilesCalling, type InstanceCaller } from "./instance-calls.js";
import { TEST_PATH, normRoutePath, urlMatchesRoute } from "./routes.js";
import { PROJECT_SPECIFIER, readTestScopes, type MadeCall, type Maker, type Meaning, type ScopedBody, type TestScopes } from "./test-scope.js";
import type { CardFacts, CardGraph, NotFollowed, SymbolCard } from "./types.js";

/** Card labels for test calls read from a file's text. */
export const TEST_CASE_LABEL = "TestCase";
export const TEST_SUITE_LABEL = "TestSuite";

/** Rule names on the outcomes of test calls (in the place of a Tier-0 rule's name). */
export const TEST_CASE_RULE = "js_test_case_call";
export const TEST_SUITE_RULE = "js_test_suite_call";

/** Separator between suite and case titles in a test call's name and source symbol. */
export const TITLE_SEPARATOR = " > ";

/**
 * The name of each suite and case of a file, in order: its title path, made unique within the file
 * (`A > b`, then `A > b #2`). The source symbol an extracted test case sketch carries.
 */
export function callNames(calls: readonly JsTestCall[]): string[] {
  const seen = new Map<string, number>();
  return calls.map((call) => {
    const base = [...call.suites, call.title].join(TITLE_SEPARATOR);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base} #${n}` : base;
  });
}

/** The last file {@link testNamesIn} read: a file's sketches are looked up one after another. */
let lastNames: { file: string; text: string; names: { cases: string[]; suites: string[] } } | undefined;

/** The names of a file's test cases and suites, read from its text: what a test sketch's source symbol is looked up in. */
export function testNamesIn(file: string, text: string): { cases: string[]; suites: string[] } {
  if (lastNames?.file === file && lastNames.text === text) return lastNames.names;
  const calls = parseJsTestCalls(requireTypeScript(), file, text);
  const all = callNames(calls);
  const names = { cases: all.filter((_, i) => calls[i].kind === "case"), suites: all.filter((_, i) => calls[i].kind === "suite") };
  lastNames = { file, text, names };
  return names;
}

/** Test files per graph query. */
const FILES_PER_QUERY = 200;
/** Source lines kept on a test card. */
const SOURCE_LINES = 120;
/** How deep calls through helpers in the test file are followed. */
const HELPER_DEPTH = 4;

export interface TestCaseStats {
  /** JS/TS test files read. */
  files: number;
  /** Files with at least one suite or case. */
  filesWithTests: number;
  cases: number;
  suites: number;
  /** Cases with at least one call into production code attributed to them. */
  casesWithCalls: number;
  /** Production calls (caller, callee) from test files, before attribution. */
  calls: number;
  /** Of those, attributed to at least one case by the name it calls. */
  byName: number;
  /** Attributed by CBM's line only (the case's callback never names the callee). */
  byLine: number;
  /**
   * Calls with no line that no case names, attributed to every case in their file (file level);
   * an HTTP call only in a file with one case (else it is counted in {@link outsideCases}).
   */
  byFile: number;
  /** Made by no case: hooks, suite bodies, the module's top level. No link. */
  outsideCases: number;
  /** Dropped: the callee's file is not one the test file imports, and CBM didn't resolve it through an import. */
  notImported: number;
  /** Dropped: CBM bound the call to a symbol of another name (`path.join` to a function `path`). */
  misbound: number;
  /** Edges from cases to production symbols and routes (CALLS and HTTP_CALLS). */
  edges: number;
}

export interface TestCaseExtraction {
  symbols: ExtractedSymbol[];
  edges: ExtractedEdge[];
  /** The test files read: every suite and case in them is in {@link fileSymbols}. */
  filesRead: string[];
  /** Test files that are there and could not be read: none of their cases is here. */
  unread: string[];
  /** For each file with tests: the source symbols of its suites and cases. */
  fileSymbols: Record<string, string[]>;
  /** For each file with tests: the titles of its cases alone (an `it` / `test`), not its suites (#1589). */
  fileCases: Record<string, string[]>;
  /** And the titles of its suites alone (a `describe`). */
  fileSuites: Record<string, string[]>;
  /** What each case calls in production code, with the line of the call where the graph has one (#2398): the case's title as in {@link fileCases}. */
  calls: Array<{ file: string; title: string; callee: string; calleeQn: string; calleeFile: string | null; line: number | null; /** How the call was given to this case: by its name or its line, never by the file alone (which says nothing of this case). */ by: "byName" | "byLine" | "byFile" }>;
  /** For each method a case calls on an instance: how many test files, of the whole project, call it so. */
  methodTestFiles: Map<string, number>;
  stats: TestCaseStats;
}

export interface TestCaseOptions {
  /** Absolute path of the indexed codebase: test files are read from it. */
  sourceRoot: string;
  /** Only test files in this set (paths relative to the root). */
  files?: ReadonlySet<string>;
  /** Without `files`: the codebase's JS/TS test files, so one the graph holds no node for is read too (#2790). */
  alsoRead?: readonly string[];
  /** Edge types to produce (those the edge mapping maps). */
  edgeTypes: ReadonlySet<string>;
}

interface CallRow {
  type: "CALLS" | "HTTP_CALLS";
  callerQn: string;
  callerLabel: string;
  callerFile: string;
  calleeQn: string;
  calleeLabel: string;
  calleeName: string;
  calleeFile: string;
  /** The name the code calls (`load`, `Model.init`); for HTTP, the URL path. */
  callee: string | null;
  line: number | null;
  strategy: string | null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function cypherString(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Whether a module's file is a JS/TS test file: CBM's `is_test`, or DR's test-path pattern. */
export function isJsTestFile(file: string, isTest: unknown): boolean {
  if (!JS_SOURCE.test(file) || VENDOR_EXCLUDE.test(file)) return false;
  return isTest === true || isTest === "true" || TEST_PATH.test(file);
}

const NO_FACTS: CardFacts = Object.freeze({ decorators: [], decorator_names: [], file_importers: 0, methods: 0, usage_files: 0 }) as CardFacts;

function emptyCard(): Omit<SymbolCard, "id" | "label" | "name" | "qualified_name" | "file_path" | "start_line" | "end_line" | "source" | "source_lines_total" | "source_truncated"> {
  return {
    signature: null,
    docstring: null,
    is_exported: null,
    is_entry_point: null,
    complexity: null,
    parent_class: null,
    base_classes: [],
    return_type: null,
    callers: [],
    callees: [],
    callers_total: 0,
    callees_total: 0,
    imports: [],
    env_vars: [],
    routes_handled: [],
    http_calls: [],
    inherits: [],
    implements: [],
    route_method: null,
  };
}

/**
 * A URL literal in code: a quoted or template string that is a path, after an optional
 * `scheme://host` or (in a template) a `${base}` substitution, ending at its closing quote.
 */
const URL_LITERAL = /(["'`])((?:[a-z][a-z\d+.-]*:\/\/[^/"'`\s]*|\$\{[^}]*\})?\/[^"'`\s]*)\1/gi;
const URL_PREFIX = /^(?:[a-z][a-z\d+.-]*:\/\/[^/]*|\$\{[^}]*\})/i;
const VERB_BEFORE = /(?:^|[^\w$])(get|post|put|patch|delete|head|options)\s*\(\s*$/i;
const FETCH_BEFORE = /(?:^|[^\w$])fetch\s*\(\s*$/;
const FETCH_METHOD = /\bmethod\s*:\s*["'`](\w+)["'`]/;

/**
 * The method a `fetch(url, ...)` call names, from what follows the URL literal: GET when the call
 * ends there (`fetch(url)`), the `method` of an options object literal (nested objects such as
 * `headers` included), and null when the options are not a literal the code spells out
 * (`fetch(url, init)`) or name no method there: unknown, not compared.
 */
function fetchMethod(after: string): string | null {
  const rest = after.replace(/^\s+/, "");
  if (rest.startsWith(")")) return "GET";
  const options = /^,\s*\{/.exec(rest);
  if (!options) return null;
  // The options object, to its matching brace (strings skipped), so a later call's method isn't read.
  let depth = 0;
  let quote: string | null = null;
  for (let i = options[0].length - 1; i < rest.length; i++) {
    const c = rest[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      const found = FETCH_METHOD.exec(rest.slice(options[0].length, i));
      return found ? found[1].toUpperCase() : null;
    }
  }
  return null;
}

/** The HTTP method of the call a URL literal is the first argument of, when the code says it. */
function methodAt(source: string, start: number, end: number): string | null {
  const before = source.slice(Math.max(0, start - 60), start);
  const verb = VERB_BEFORE.exec(before);
  if (verb) return verb[1].toUpperCase();
  if (FETCH_BEFORE.test(before)) return fetchMethod(source.slice(end, end + 400));
  return null;
}

/**
 * Whether a test's source quotes a URL that reaches a route's path (CBM's `{}` parameter, or
 * the route's own `{name}`, standing for any one segment): the whole path of a string literal,
 * not a prefix of a longer one (`/api/models` doesn't reach `/api/models/{}/elements`). A
 * template's `${id}` fills a parameter segment. When both the route's method and the method of
 * the call the URL is passed to (`.post(...)`, `fetch(url, {method})`) are known, they must agree.
 * The root route `/` matches only a call whose method is known.
 */
export function quotesUrl(source: string, routePath: string, method: string | null = null): boolean {
  for (const m of source.matchAll(URL_LITERAL)) {
    const url = m[2].replace(URL_PREFIX, "");
    if (!urlMatchesRoute(url, routePath)) continue;
    const called = methodAt(source, m.index!, m.index! + m[0].length);
    if (method && called && called !== method) continue;
    // A bare "/" is in plenty of code that isn't a request (`path.split("/")`): the root route
    // needs a call whose method the code says.
    if (normRoutePath(routePath) === "/" && called === null) continue;
    return true;
  }
  return false;
}

const NOT_INDEXED: NotFollowed = { reason: "the code graph holds no node for this file, so the calls its cases make are not read: read them and add the links (indexing again helps only if the file is newer than the index)" };

function note(card: SymbolCard, call: string, reason: string): void {
  if (!card.notFollowed?.some((n) => n.call === call && n.reason === reason)) (card.notFollowed ??= []).push({ call, reason });
}

/**
 * Whether a case's call of a name the graph gave a function of the test file is followed into it: the name is that
 * function where the case calls it, or the reader has nothing to say against it (no function of the file is defined
 * by the name; or only one is, and the case calls it as a value read from something else).
 */
function followsHelper(meaning: Meaning | undefined, defined: number): boolean {
  if (!meaning || meaning.kind === "helper") return true;
  if (meaning.kind === "value") return defined <= 1;
  return meaning.kind === "unseen" && defined === 0;
}

/** Whether a helper of the file makes a call the graph records under its name. */
function makes(helper: ScopedBody, r: CallRow): boolean {
  if (r.type === "CALLS") {
    if (!r.callee) return false;
    // The graph writes `new Mgr(root).commit` for what a case's call names spell `commit`.
    return helper.calls.includes(callKey(r.callee)) || (r.callee.includes("(") && helper.calls.includes(calledName(r.callee)));
  }
  const route = routeOf(r);
  const urlPath = route?.path ?? r.callee;
  return !!urlPath && quotesUrl(helper.text, urlPath, route?.method ?? null);
}

const PARAMETER = "it is a parameter here, so the text doesn't say which function it runs";
const ELSEWHERE = "a suite this call isn't written in gives it its value, so the text doesn't say what it holds here";
const SEVERAL = "several functions of this file have that name and the text doesn't say which this is, so none is followed";

/** A route callee's method and path, from CBM's `__route__METHOD__/path` name. */
function routeOf(r: CallRow): { method: string; path: string } | null {
  const m = /^__route__([A-Z]+)__(\/.*)$/.exec(r.calleeName) ?? /__route__([A-Z]+)__(\/.*)$/.exec(r.calleeQn);
  return m ? { method: m[1], path: m[2] } : null;
}

/** The last part of a callee as written: `Model.init` -> `init`. */
function calledName(callee: string): string {
  return callee.slice(callee.lastIndexOf(".") + 1);
}

/**
 * How a case's call names (cards/js-tests.ts) spell a callee: `Model.init` for CBM's `Model.init`
 * or `a.Model.init`, `load` for `load`. A qualified callee needs the case to call it on that
 * receiver, so a case calling `FarmManifest.load()` doesn't make CBM's `Model.load`.
 */
function callKey(callee: string): string {
  // The graph writes `client?.fetch` and `client!.check`; a case's call names have neither mark.
  const parts = callee.replace(/[?!]\./g, ".").split(".");
  return parts.length >= 2 ? parts.slice(-2).join(".") : callee;
}

/** Whether a module specifier written in `from` names `file`: by its path, or by the end of it for an alias (`@/core/storage`). */
function specifies(specifier: string, from: string, file: string): boolean {
  const bare = (f: string) => f.replace(/\/$/, "").replace(/\.[cm]?[jt]sx?$/, "").replace(/(^|\/)index$/, "");
  if (specifier.startsWith(".")) return bare(path.posix.join(path.posix.dirname(from), specifier)) === (bare(file) || ".");
  const end = bare(specifier.replace(/^(@\/|~\/|#\/?)/, ""));
  return !!end && `/${bare(file)}`.endsWith(`/${end}`);
}

/**
 * Test support outside test files: `testing/` and `test-utils/` folders, `testing.ts` and
 * `foo.testing.ts`, mocks and fixtures. Calls into them are not tests of production code.
 */
export const TEST_SUPPORT = /(^|[/.])(testing|test-?utils?|test-?helpers?|__mocks__|mocks?|__fixtures__|fixtures?)(\/|\.[cm]?[jt]sx?$)/;

/**
 * The lines of each test case in some test files, for placing a `testing.testcasesketch` against the lines a range
 * changed (#2607). A sketch is sourced to its test file with the test's title path as its symbol, and the code graph
 * holds no node by that name, so the reader that makes the cards (cases only, no edges: nothing is parsed twice)
 * gives the symbol, in the shape the graph's own symbols have. A file with no test the reader finds maps to nothing,
 * so a sketch it can't find stays unplaced.
 */
export async function testCaseLinesIn(graph: CardGraph, files: readonly string[], sourceRoot: string): Promise<Map<string, SymbolLines[]>> {
  const out = new Map<string, SymbolLines[]>();
  const read = await collectJsTestCases(graph, (qn) => qn, { sourceRoot, files: new Set(files), edgeTypes: new Set() });
  for (const { qualifiedName, card } of read.symbols) {
    const file = card.file_path;
    if (card.label !== TEST_CASE_LABEL || !file) continue;
    (out.get(file) ?? out.set(file, []).get(file)!).push({ qualifiedName, name: card.name, start: card.start_line, end: card.end_line });
  }
  return out;
}

/**
 * Read every JS/TS test file in scope: a card per suite and case, and the CALLS and HTTP_CALLS
 * edges from each case into production code.
 */
export async function collectJsTestCases(
  graph: CardGraph,
  cardId: (qualifiedName: string) => string,
  options: TestCaseOptions
): Promise<TestCaseExtraction> {
  const stats: TestCaseStats = {
    files: 0,
    filesWithTests: 0,
    cases: 0,
    suites: 0,
    casesWithCalls: 0,
    calls: 0,
    byName: 0,
    byLine: 0,
    byFile: 0,
    outsideCases: 0,
    notImported: 0,
    misbound: 0,
    edges: 0,
  };
  const result: TestCaseExtraction = { symbols: [], edges: [], filesRead: [], fileSymbols: {}, fileCases: {}, fileSuites: {}, calls: [], methodTestFiles: new Map(), unread: [], stats };
  const root = path.resolve(options.sourceRoot);

  // Test modules, and every test file (a call into one is never production code).
  // `./src/a.test.ts` is the file the graph calls `src/a.test.ts`.
  const wanted = options.files && new Set([...options.files].map((f) => path.posix.normalize(f)));
  const moduleOf = new Map<string, string>();
  const testFiles = new Set<string>();
  for (const [file, qn, isTest] of await graph.rows("MATCH (m:Module) RETURN m.file_path, m.qualified_name, m.is_test")) {
    if (typeof file !== "string" || typeof qn !== "string" || !file) continue;
    if (isTest === true || isTest === "true" || TEST_PATH.test(file)) testFiles.add(file);
    if (!isJsTestFile(file, isTest) || (wanted && !wanted.has(file))) continue;
    moduleOf.set(file, qn);
  }
  // A test file in scope that the graph holds no node for is read from its text all the same (#2137).
  const unindexed = new Set<string>();
  for (const file of wanted ?? options.alsoRead ?? []) {
    if (moduleOf.has(file) || !isJsTestFile(file, false)) continue;
    // The extension stays: `a.test.ts` and `a.test.tsx` are two files.
    moduleOf.set(file, `${graph.project}.${file.split("/").join(".")}`);
    unindexed.add(file);
  }
  if (!moduleOf.size) return result;

  const ts = await loadTypeScript();
  const realRoot = await realpath(root).catch(() => root);
  const textOf = async (file: string): Promise<string | undefined> => {
    const abs = path.resolve(root, file);
    if (!abs.startsWith(root + path.sep)) return undefined;
    try {
      // A link that leads out of the project is not read.
      return (await realpath(abs)).startsWith(realRoot + path.sep) ? await readFile(abs, "utf-8") : undefined;
    } catch {
      return undefined;
    }
  };
  const parsed = new Map<string, { scopes: TestScopes; lines: string[]; aliases: Map<string, string> }>();
  for (const file of [...moduleOf.keys()].sort()) {
    const text = await textOf(file);
    if (text === undefined) {
      if (existsSync(path.join(root, file))) result.unread.push(file);
      continue;
    }
    stats.files++;
    result.filesRead.push(file);
    const source = parseSource(ts, file, text);
    const scopes = readTestScopes(ts, file, text, source);
    if (!scopes.calls.length) continue;
    stats.filesWithTests++;
    // `import { load as realLoad }`: a call of `realLoad` is a call of `load`, not a misbound one.
    const aliases = new Map(parseJsImports(ts, file, text, source).map((i) => [i.local, i.imported]));
    parsed.set(file, { scopes, lines: text.split("\n"), aliases });
  }
  if (!parsed.size) return result;

  // The files' calls, HTTP calls and imports, a batch of files per query.
  const files = [...parsed.keys()];
  const rows: CallRow[] = [];
  const imports = new Map<string, Set<string>>();
  for (let i = 0; i < files.length; i += FILES_PER_QUERY) {
    const list = `[${files.slice(i, i + FILES_PER_QUERY).map(cypherString).join(", ")}]`;
    if (options.edgeTypes.has("CALLS")) {
      for (const r of await graph.rows(
        `MATCH (a)-[r:CALLS]->(b) WHERE a.file_path IN ${list} RETURN a.qualified_name, a.label, a.file_path, b.qualified_name, b.label, b.name, b.file_path, r.callee, r.line, r.strategy`
      )) {
        const [aq, al, af, bq, bl, bn, bf, callee, line, strategy] = r;
        if (typeof aq !== "string" || typeof bq !== "string" || typeof af !== "string") continue;
        rows.push({ type: "CALLS", callerQn: aq, callerLabel: str(al) ?? "", callerFile: af, calleeQn: bq, calleeLabel: str(bl) ?? "", calleeName: str(bn) ?? bq, calleeFile: str(bf) ?? "", callee: str(callee), line: num(line), strategy: str(strategy) });
      }
    }
    if (options.edgeTypes.has("HTTP_CALLS")) {
      for (const r of await graph.rows(
        `MATCH (a)-[r:HTTP_CALLS]->(b) WHERE a.file_path IN ${list} RETURN a.qualified_name, a.label, a.file_path, b.qualified_name, b.label, b.name, b.file_path, r.url_path, r.line`
      )) {
        const [aq, al, af, bq, bl, bn, bf, url, line] = r;
        if (typeof aq !== "string" || typeof bq !== "string" || typeof af !== "string") continue;
        rows.push({ type: "HTTP_CALLS", callerQn: aq, callerLabel: str(al) ?? "", callerFile: af, calleeQn: bq, calleeLabel: str(bl) ?? "", calleeName: str(bn) ?? bq, calleeFile: str(bf) ?? "", callee: str(url), line: num(line), strategy: null });
      }
    }
    // The imports only gate the edges: a read with no edge types (testCaseLinesIn) asks the graph for none of them.
    if (options.edgeTypes.size === 0) continue;
    for (const [af, bf] of await graph.rows(`MATCH (a)-[r:IMPORTS]->(b) WHERE a.file_path IN ${list} RETURN a.file_path, b.file_path`)) {
      if (typeof af !== "string" || typeof bf !== "string" || !bf) continue;
      (imports.get(af) ?? imports.set(af, new Set()).get(af)!).add(bf);
    }
  }
  const rowsByCaller = new Map<string, CallRow[]>();
  for (const r of rows) (rowsByCaller.get(r.callerQn) ?? rowsByCaller.set(r.callerQn, []).get(r.callerQn)!).push(r);

  const isRoute = (r: CallRow) => r.calleeLabel === "Route" || /^__route__[A-Z]+__\//.test(r.calleeName) || /^__route__[A-Z]+__\//.test(r.calleeQn);
  const production = (r: CallRow) =>
    r.type === "HTTP_CALLS"
      ? isRoute(r)
      : !!r.calleeFile &&
        SOURCE_EXT.test(r.calleeFile) &&
        !VENDOR_EXCLUDE.test(r.calleeFile) &&
        !testFiles.has(r.calleeFile) &&
        !TEST_PATH.test(r.calleeFile) &&
        !TEST_SUPPORT.test(r.calleeFile);
  const rowsIn = new Map<string, CallRow[]>();
  for (const r of rows) (rowsIn.get(r.callerFile) ?? rowsIn.set(r.callerFile, []).get(r.callerFile)!).push(r);
  /** What can't be a call the file makes, by its imports and names. */
  const doubtsIn = (file: string, aliases: ReadonlyMap<string, string>) => {
    const imported = imports.get(file) ?? new Set<string>();
    const resolvedByImport = (r: CallRow) => !!r.strategy && r.strategy.startsWith("import_map");
    return {
      // CBM bound the call to a symbol of another name (`path.join` to a function `path`).
      misbound: (r: CallRow) =>
        r.type === "CALLS" && !!r.callee && calledName(r.callee) !== r.calleeName && aliases.get(r.callee) !== r.calleeName && r.calleeName !== "constructor",
      // A call CBM bound by a bare name into a file this test file doesn't import is not one it makes.
      unimported: (r: CallRow) => r.type === "CALLS" && !imported.has(r.calleeFile) && !resolvedByImport(r),
    };
  };

  const callers = new Map<string, InstanceCaller>();
  for (const [file, { scopes, aliases }] of options.edgeTypes.has("CALLS") ? parsed : []) {
    const { misbound, unimported } = doubtsIn(file, aliases);
    callers.set(file, {
      calls: scopes.calls.flatMap((call) => (call.kind === "case" ? (scopes.bodyOf(call)?.instances() ?? []) : [])),
      exported: (local) => {
        const name = aliases.get(local);
        return name === "default" ? undefined : name && name !== "*" ? name : local;
      },
      at: (specifier) => [...(imports.get(file) ?? [])].filter((f) => specifies(specifier, file, f)),
      reaches: (callee) =>
        (rowsIn.get(file) ?? [])
          .filter((r) => r.type === "CALLS" && !!r.callee && callKey(r.callee) === callKey(callee) && production(r) && !unimported(r) && !misbound(r))
          .map((r) => ({ qualifiedName: r.calleeQn, file: r.calleeFile })),
    });
  }
  const methodCalled = await instanceMethods(graph, callers);
  if (methodCalled.size) {
    result.methodTestFiles = await testFilesCalling(graph, methodCalled.values(), {
      isTest: (file) => testFiles.has(file) && JS_SOURCE.test(file),
      text: async (file) => parsed.get(file)?.lines.join("\n") ?? (await textOf(file)),
    });
  }

  for (const [file, { scopes, lines, aliases }] of parsed) {
    const { calls } = scopes;
    const { misbound, unimported } = doubtsIn(file, aliases);
    const moduleQn = moduleOf.get(file)!;
    const fileRows = rowsIn.get(file) ?? [];
    const moduleRows = fileRows.filter((r) => r.callerQn === moduleQn || r.callerLabel === "Module");

    // A call of a value a factory made is the factory's call, wherever in the file the value was made (#2729).
    const rowsOf = (maker: Maker) => fileRows.filter((r) => r.type === "CALLS" && !!r.callee && callKey(r.callee) === callKey(maker.callee));
    /** The production calls that made a value; a maker that isn't production code gives way to what it was given. */
    const madeBy = (maker: Maker): CallRow[] => {
      const found = rowsOf(maker).filter((r) => production(r) && !unimported(r) && !misbound(r));
      return found.length ? found : maker.given.flatMap(madeBy);
    };
    /**
     * Whether the production function `name`, in `calleeFile`, can be the value a call returned: the call is named
     * it (`const resolver = registry.resolver()`), or it sits in the factory's module, where a returned closure
     * does, and the test file doesn't import a function of that name to tell the two apart.
     */
    const mayBeMade = (body: ScopedBody, name: string, calleeFile: string) => {
      const made = body.made().filter((m) => m.name === name).flatMap((m) => m.by);
      if (made.some((maker) => maker.callee.split(".").pop() === name)) return true;
      return !scopes.imports(name) && made.flatMap(madeBy).some((r) => r.calleeFile === calleeFile);
    };

    /**
     * A call's production calls, as `body` (a case, or a helper of this file it reaches) makes it: itself,
     * or a helper's own calls. A name means what it means where `body` calls it (#2755): a function of
     * this file, never the production function of the same name; a value or an import, never the helper;
     * a parameter or a factory's value, never the production function that happens to share the name.
     */
    const expand = (r: CallRow, body: ScopedBody | undefined, depth: number, seen: Set<unknown>, out: CallRow[], unsure?: (name: string, reason: string) => void, helperAt?: (calleeQn: string, name: string, followed: boolean) => void): void => {
      const name = r.type === "CALLS" && r.callee && !r.callee.includes(".") ? r.callee : null;
      const meaning = name ? body?.means(name) : undefined;
      if (r.type === "CALLS" && r.calleeFile === file) {
        if (depth >= HELPER_DEPTH) return helperAt?.(r.calleeQn, name ?? r.calleeName, false);
        helperAt?.(r.calleeQn, name ?? r.calleeName, true);
        const spelled = r.callee ? calledName(r.callee) : "";
        // Called on an object: the graph drops a receiver it can't name, and then writes the bare name.
        const onObject = !name || (!!body && !meaning);
        const defined = !spelled ? 0 : onObject ? scopes.members(spelled) : scopes.definitions(spelled);
        let helpers: Array<ScopedBody | undefined> = meaning?.kind === "helper" ? meaning.bodies : [undefined];
        if (name && !followsHelper(meaning, defined)) {
          if (meaning?.kind === "parameter" && defined) unsure?.(name, PARAMETER);
          else if (meaning?.kind === "elsewhere") unsure?.(name, ELSEWHERE);
          else if (meaning?.kind === "value") unsure?.(name, SEVERAL);
          return;
        }
        // `fixture.run()` where several functions of the file are `run`: the object says which.
        if (onObject && r.callee && body && defined > 1) {
          helpers = body.member(r.callee);
          if (!helpers.length) return unsure?.(r.callee, "the text doesn't show what it is called on, and several functions of this file have the name, so none is followed");
        }
        for (const helper of helpers) {
          const key = helper ?? r.calleeQn;
          if (seen.has(key)) continue;
          seen.add(key);
          for (const h of rowsByCaller.get(r.calleeQn) ?? []) {
            // The graph's node holds the calls of every function of this name: only those this one makes.
            if (helper && defined > 1 && !makes(helper, h)) continue;
            expand(h, helper, depth + 1, seen, out, unsure, helperAt);
          }
        }
        return;
      }
      // A parameter the file also imports the name of (`twice(load)`) may be given the import: say so.
      if (meaning?.kind === "parameter" && scopes.imports(name!)) unsure?.(name!, PARAMETER);
      if (meaning?.kind === "elsewhere") unsure?.(name!, ELSEWHERE);
      if ((meaning?.kind === "helper" && !meaning.imported) || meaning?.kind === "parameter" || meaning?.kind === "elsewhere") return;
      if (meaning?.kind === "made" && !mayBeMade(body!, name!, r.calleeFile)) return;
      if (production(r)) out.push(r);
    };

    // Production calls of the file, for the counts: every (caller, callee) a case could make.
    const fileProduction = new Map<string, CallRow>();
    for (const r of moduleRows) {
      const out: CallRow[] = [];
      expand(r, undefined, 0, new Set(), out);
      for (const p of out) fileProduction.set(`${p.type}|${p.calleeQn}`, p);
    }
    stats.calls += fileProduction.size;

    // Names: the title path, made unique within the file.
    const names = callNames(calls);
    const cases: Array<{ call: JsTestCall; symbol: ExtractedSymbol }> = [];
    for (const [i, call] of calls.entries()) {
      const name = names[i];
      const qualifiedName = `${moduleQn}::${name}`;
      const all = lines.slice(call.startLine - 1, call.endLine);
      const source = all.slice(0, SOURCE_LINES).join("\n");
      const tier0: Tier0Outcome =
        call.kind === "case"
          ? { kind: "decide", layer: "testing", type: "testcasesketch", rule: TEST_CASE_RULE, confidence: "high" }
          : { kind: "reject", rule: TEST_SUITE_RULE, confidence: "high" };
      const card: SymbolCard = {
        id: cardId(qualifiedName),
        label: call.kind === "case" ? TEST_CASE_LABEL : TEST_SUITE_LABEL,
        name,
        qualified_name: `${moduleQn.slice(graph.project.length + 1)}::${name}`,
        file_path: file,
        start_line: call.startLine,
        end_line: call.endLine,
        ...emptyCard(),
        signature: call.callee,
        source,
        source_lines_total: all.length,
        source_truncated: all.length > SOURCE_LINES,
      };
      const code = codeHashes(all.join("\n"), call.title);
      if (unindexed.has(file) && call.kind === "case") card.notFollowed = [NOT_INDEXED];
      const symbol: ExtractedSymbol = { qualifiedName, card, facts: NO_FACTS, ...(code ? { code } : {}), tier0 };
      result.symbols.push(symbol);
      (result.fileSymbols[file] ??= []).push(name);
      if (call.kind === "case") {
        (result.fileCases[file] ??= []).push(name);
        stats.cases++;
        cases.push({ call, symbol });
      } else {
        (result.fileSuites[file] ??= []).push(name);
        stats.suites++;
      }
    }

    // Attribute each of the module's calls: to the cases whose callback calls the callee's name
    // (an HTTP call: whose text quotes its URL), and to the case CBM's line is in. A plain call
    // with no line that no case names goes to every case in the file; an HTTP call with no line
    // and no quoted URL only when the file has one case. A call with a line in no case is a
    // hook's, a suite body's or the module's own.
    const how = new Map<string, "byName" | "byLine" | "byFile">();
    const RANK = { byFile: 0, byLine: 1, byName: 2 } as const;
    const targetsOf = new Map<ExtractedSymbol, Map<string, CallRow>>(cases.map((c) => [c.symbol, new Map()]));
    const wayOf = new Map<ExtractedSymbol, Map<string, "byName" | "byLine" | "byFile">>(cases.map((c) => [c.symbol, new Map()]));
    /** A production call one case makes: `way` is how the file's call was found, `by` how it was given to this case. */
    const link = (p: CallRow, symbol: ExtractedSymbol, way: "byName" | "byLine" | "byFile", by: "byName" | "byLine" | "byFile") => {
      if (unimported(p) || misbound(p)) return;
      const key = `${p.type}|${p.calleeQn}`;
      const before = how.get(key);
      if (!before || RANK[way] > RANK[before]) how.set(key, way);
      targetsOf.get(symbol)!.set(key, p);
      wayOf.get(symbol)!.set(key, by);
    };
    // The helpers each case's calls go into, and the ones only reached past the depth: a case that also calls one nearer follows it.
    const followed = new Set<string>();
    const tooDeep = new Map<string, { symbol: ExtractedSymbol; name: string }>();
    for (const r of moduleRows) {
      let way: "byName" | "byLine" | "byFile" = "byName";
      const route = r.type === "HTTP_CALLS" ? routeOf(r) : null;
      const urlPath = route?.path ?? r.callee;
      const byName = cases.filter(({ call, symbol }) =>
        r.type === "CALLS"
          ? !!r.callee && call.calls.includes(callKey(r.callee))
          : !!urlPath && quotesUrl(symbol.card.source ?? "", urlPath, route?.method ?? null)
      );
      const byLine = cases.filter(({ call }) => r.line !== null && r.line >= call.startLine && r.line <= call.endLine);
      let hits = [...new Set([...byName, ...byLine])];
      if (!byName.length) way = "byLine";
      if (!hits.length && r.line === null && (r.type === "CALLS" || cases.length === 1)) {
        way = "byFile";
        hits = cases;
      }
      for (const hit of hits) {
        const out: CallRow[] = [];
        const helperAt = (calleeQn: string, name: string, near: boolean) => {
          const key = `${hit.symbol.qualifiedName}\u0000${calleeQn}`;
          if (near) followed.add(key);
          else tooDeep.set(key, { symbol: hit.symbol, name });
        };
        expand(r, scopes.bodyOf(hit.call), 0, new Set(), out, (name, reason) => note(hit.symbol.card, name, reason), helperAt);
        for (const p of out) link(p, hit.symbol, way, byName.includes(hit) ? "byName" : byLine.includes(hit) ? "byLine" : "byFile");
      }
    }
    for (const [key, { symbol, name }] of tooDeep) {
      if (!followed.has(key)) note(symbol.card, name, `it is a helper more than ${HELPER_DEPTH} helpers deep from the case, so what it calls is not followed`);
    }
    /** Whether the file mocks the module a class is imported from, or the one it is in. */
    const mocked = (from: string, classFile: string): boolean =>
      scopes.mocks().some((m) => m === from || (PROJECT_SPECIFIER.test(m) && [classFile, ...callers.get(file)!.at(from)].some((f) => specifies(m, file, f))));
    const unread = ({ by }: MadeCall): string | undefined => {
      const ours = by.find((m) => m.ofProject);
      if (!ours) return undefined;
      const helper = rowsOf(ours).find((r) => r.calleeFile && (testFiles.has(r.calleeFile) || TEST_PATH.test(r.calleeFile) || TEST_SUPPORT.test(r.calleeFile)));
      const why = helper ? `, a test helper (${helper.calleeFile}): what it runs is not read` : ": the code graph records no production call to it in this file";
      return `made by \`${ours.callee}\`${why}, so no link is suggested for it`;
    };
    for (const { call, symbol } of cases) {
      for (const made of scopes.bodyOf(call)?.made() ?? []) {
        const found = made.by.flatMap(madeBy);
        for (const p of found) link(p, symbol, "byName", "byName");
        const why = found.length ? undefined : unread(made);
        if (why) note(symbol.card, made.name, why);
      }
      for (const called of scopes.bodyOf(call)?.instances() ?? []) {
        const method = methodCalled.get(called);
        if (!method || mocked(called.of.from, method.file)) continue;
        // The class is one the file imports, or that a factory it calls is declared to return: no name was guessed.
        const p: CallRow = { type: "CALLS", callerQn: symbol.qualifiedName, callerLabel: TEST_CASE_LABEL, callerFile: file, calleeQn: method.qualifiedName, calleeLabel: "Method", calleeName: method.name, calleeFile: method.file, callee: called.callee, line: null, strategy: "import_map" };
        if (production(p)) link(p, symbol, "byName", "byName");
      }
    }
    const short = (qn: string) => (qn.startsWith(graph.project + ".") ? qn.slice(graph.project.length + 1) : qn);
    for (const [symbol, targets] of targetsOf) {
      for (const [key, p] of targets) {
        result.calls.push({ file, title: symbol.card.name, callee: p.calleeName, calleeQn: p.calleeQn, calleeFile: p.calleeFile || null, line: p.line, by: wayOf.get(symbol)!.get(key) ?? "byFile" });
        result.edges.push({
          type: p.type,
          from: { qualifiedName: symbol.qualifiedName, name: symbol.card.name, file },
          to: { qualifiedName: p.calleeQn, name: p.calleeName, file: p.calleeFile || null },
        });
      }
      if (targets.size) stats.casesWithCalls++;
      // sorted before capped, as the card builder does (card version 2)
      symbol.card.callees = [...targets.values()].map((p) => short(p.calleeQn)).sort().slice(0, 12);
      symbol.card.callees_total = targets.size;
    }

    for (const [key, p] of fileProduction) {
      const way = how.get(key);
      if (way) stats[way]++;
      else if (unimported(p)) stats.notImported++;
      else if (misbound(p)) stats.misbound++;
      else stats.outsideCases++;
    }
  }
  stats.edges = result.edges.length;
  return result;
}
