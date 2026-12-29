/**
 * Route helpers for extraction: the parameter names a route's path has in the code, and the
 * routes test code calls by URL.
 *
 * CBM names a route's parameters `{}` (`__route__GET__/owners/{}`). The names come from CBM's own
 * route name when it has them (`/owners/{ownerId}`), else from the handler: a path literal in its
 * source with as many parameters, or its path-annotated parameters, or its parameters.
 */

/** A path with every parameter as `{}` and no trailing slash: `/owners/{ownerId}/` -> `/owners/{}`. */
export function normRoutePath(p: string): string {
  return p.replace(/\{[^}]*\}|:[A-Za-z_]\w*/g, "{}").replace(/\/+$/, "") || "/";
}

function slots(p: string): number {
  return (p.match(/\{\}/g) ?? []).length;
}

/** Fill a `{}` path's parameters with these names, in order. */
function fill(p: string, names: string[]): string {
  let i = 0;
  return p.replace(/\{\}/g, () => `{${names[i++]}}`);
}

/** Parameter names in a path template, `{name}` or `:name`, in order. */
function templateNames(p: string): string[] {
  return [...p.matchAll(/\{(\w+)[^}]*\}|:([A-Za-z_]\w*)/g)].map((m) => m[1] ?? m[2]);
}

/** Parameters that never carry a path segment: request objects, models, framework plumbing. */
const NOT_PATH = /^(req|res|request|response|next|ctx|context|model|modelMap|session|self|cls|body|payload|result|bindingResult|redirectAttributes|principal|page|pageable|locale|headers?|form|dto)$/i;
const SEGMENT_TYPE = /^(final\s+)?(int|long|short|Integer|Long|Short|String|string|number|str|UUID|uuid\.UUID|bool|boolean|Boolean|Int|i32|i64|u32|u64|&str)\b/;
const NOT_PATH_TYPE =/\b(Model|ModelMap|BindingResult|HttpServletRequest|HttpServletResponse|RedirectAttributes|Principal|Pageable|Locale|Errors|WebRequest|Request|Response|NextFunction)\b/;

/** The parameter list of the first function or method declared in a source text. */
function parameterList(source: string): string | null {
  const m = /\b[\w$]+\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*(?::[^{=]+)?(?:throws [\w., ]+)?\s*(?:\{|=>|->|:)/.exec(source);
  return m ? m[1] : null;
}

function splitParams(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of list) {
    if ("(<[{".includes(ch)) depth++;
    else if (")>]}".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** A parameter's name: `int ownerId`, `ownerId: int`, `owner_id: int = Path(...)`, `@PathVariable("ownerId") int id`. */
function paramName(p: string): { name: string; annotated: string | null; type: string } | null {
  const annotated = /@PathVariable\s*\(\s*(?:(?:name|value)\s*=\s*)?["'](\w+)["']/.exec(p)?.[1] ?? null;
  const pathMarked = annotated !== null || /@(PathVariable|PathParam|Param)\b|\bPath\s*\(/.test(p);
  const bare = p.replace(/@\w+(\s*\([^)]*\))?/g, "").replace(/=.*$/, "").trim();
  let name: string | undefined;
  let type = "";
  const colon = /^([A-Za-z_$][\w$]*)\??\s*:\s*(.+)$/.exec(bare);
  if (colon) {
    name = colon[1];
    type = colon[2];
  } else {
    const words = bare.split(/\s+/).filter(Boolean);
    name = words[words.length - 1]?.replace(/^[*&.]+/, "");
    type = words.slice(0, -1).join(" ");
  }
  if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  return { name, annotated: pathMarked ? (annotated ?? name) : null, type };
}

/**
 * The route's path with its parameters named where the code names them. `path` is CBM's
 * (`/owners/{}`); `cbmName` is CBM's own route name; `handlerSource` the handler's source.
 * Unnamed parameters stay `{}`.
 */
export function namedRoutePath(path: string, cbmName: unknown, handlerSource: string | null): string {
  const n = slots(path);
  if (n === 0) return path;
  if (typeof cbmName === "string" && cbmName.startsWith("/") && normRoutePath(cbmName) === normRoutePath(path) && templateNames(cbmName).length === n) {
    return fill(path, templateNames(cbmName));
  }
  if (!handlerSource) return path;
  // A path literal in the handler (its mapping annotation) whose parameters line up with the route's.
  const norm = normRoutePath(path);
  for (const m of handlerSource.matchAll(/["'`](\/[^"'`\s]*)["'`]/g)) {
    const literal = m[1];
    const names = templateNames(literal);
    if (names.length === n && norm.endsWith(normRoutePath(literal))) return fill(path, names);
  }
  // The handler's parameters: those marked as path parameters, else the ones that could be.
  const list = parameterList(handlerSource);
  if (list === null) return path;
  const params = splitParams(list).map(paramName).filter((p): p is NonNullable<typeof p> => !!p);
  const marked = params.filter((p) => p.annotated).map((p) => p.annotated!);
  if (marked.length === n) return fill(path, marked);
  // Unmarked, only those of a type a path segment can be (or of no stated type).
  const plain = params
    .filter((p) => !NOT_PATH.test(p.name) && !NOT_PATH_TYPE.test(p.type) && (!p.type || SEGMENT_TYPE.test(p.type.trim())))
    .map((p) => p.name);
  return plain.length === n ? fill(path, plain) : path;
}

/** A file named as a test in a language other than JavaScript and TypeScript. */
export const OTHER_TEST_FILE = /(^|\/)test_[^/]*\.py$|_test\.(py|go)$|Tests?\.(java|kt|cs)$|_spec\.rb$|Spec\.(kt|groovy|scala)$/;

/**
 * A test file, by its path: under a `test`/`tests`/`__tests__` folder, or named as a test
 * (`*.test.ts`, `*.spec.ts`, `test_*.py`, `*_test.go`, `*Tests.java`, `*_spec.rb`, `*Spec.kt`). A
 * `spec/` folder alone is not tests (this repository keeps its specification there).
 */
export const TEST_PATH = new RegExp(`(^|/)(tests?|__tests__)(/|$)|\\.(test|spec)\\.[cm]?[jt]sx?$|${OTHER_TEST_FILE.source}`);

/**
 * Whether a route's path is a URL path the code could serve: it starts with `/` and is made of URL
 * characters. CBM also names Route nodes after text that only looks like one (JSX's `/>`, a
 * comment's `/ *`, a path with `..`), which no server routes.
 */
export function isRoutePath(p: string): boolean {
  // Flask-style `<int:id>` parameters are balanced; a lone `>` (JSX's `/>`) is not.
  const plain = p.replace(/<[\w:]+>/g, "x");
  return /^\/[\w\-.~%!$&'()*+,;=:@/{}?#\[\]]*$/.test(plain) && !/(^|\/)\.\.(\/|$)/.test(plain);
}

const METHODS = "get|post|put|patch|delete";
const PATH_ARG = `\\(\\s*["'\`](\\/[^"'\`\\s]*)["'\`]`;
/** An HTTP or test client's call: `mockMvc.perform(get(...))` aside, `client.get("/x")`, `request(app).post('/x')`. */
const CLIENT_CALL = new RegExp(
  `\\b(?:mockMvc|mvc|webTestClient|testClient|client|restTemplate|testRestTemplate|RequestEntity|MockMvcRequestBuilders|http|httpClient|axios|supertest\\([^)]*\\)|request\\([^)]*\\)|agent|api)\\s*\\.\\s*(${METHODS})(?:ForEntity|ForObject|ForLocation)?\\s*${PATH_ARG}`,
  "gi"
);
/** A bare `get("/x")`: a request builder, but only in a test that uses an HTTP client. */
const BARE_CALL = new RegExp(`(?<![\\w$.])(${METHODS})\\s*${PATH_ARG}`, "g");
const FETCH_CALL = new RegExp(`\\bfetch\\s*${PATH_ARG}`, "g");
const USES_HTTP_CLIENT = /\b(mockMvc|perform\s*\(|webTestClient|TestClient|restTemplate|supertest|request\s*\(\s*app|axios|httpClient)\b/i;

/**
 * The served routes (`__route__METHOD__/path` names) a test's source calls by URL:
 * `client.get("/owners/1")`, `RequestEntity.get("/owners/1")`, `request(app).post('/users')`,
 * `fetch("/users")`, and in a test that uses an HTTP client, MockMvc's `get("/owners/{ownerId}", 1)`.
 * A URL matches a route whose literal segments it repeats, a parameter matching any segment; the
 * query string is ignored. Of several, the one with fewest parameters wins. A route with no
 * literal segment (`GET /{}`) matches nothing: it would match any URL.
 */
export function routesCalledIn(source: string | null, served: ReadonlyArray<{ name: string; method: string; path: string }>): string[] {
  if (!source) return [];
  const calls: Array<{ method: string; url: string }> = [];
  for (const m of source.matchAll(CLIENT_CALL)) calls.push({ method: m[1].toUpperCase(), url: m[2] });
  for (const m of source.matchAll(FETCH_CALL)) calls.push({ method: "GET", url: m[1] });
  if (USES_HTTP_CLIENT.test(source)) for (const m of source.matchAll(BARE_CALL)) calls.push({ method: m[1].toUpperCase(), url: m[2] });
  const out = new Set<string>();
  for (const call of calls) {
    const method = call.method;
    let best: { name: string; params: number } | null = null;
    for (const r of served) {
      if (r.method !== method) continue;
      if (!urlMatchesRoute(call.url, r.path)) continue;
      const params = slots(normRoutePath(r.path));
      if (!best || params < best.params) best = { name: r.name, params };
    }
    if (best) out.add(best.name);
  }
  return [...out];
}

/**
 * Whether a URL path as code writes it (no scheme or host) reaches a route's path: the same
 * number of segments, each literal segment of the route repeated, a route parameter matching any
 * one non-empty segment; the query string and fragment are ignored. A route with no literal
 * segment (`/{}`) matches nothing: it would match any URL.
 */
export function urlMatchesRoute(url: string, routePath: string): boolean {
  const segs = normRoutePath(url.replace(/[?#].*$/, "")).split("/");
  const rsegs = normRoutePath(routePath).split("/");
  if (rsegs.length !== segs.length) return false;
  if (rsegs.length > 1 && rsegs.slice(1).every((s) => s === "{}")) return false;
  return rsegs.every((s, i) => (s === "{}" ? segs[i] !== "" : s === segs[i]));
}

/** How many of a route's edges a card lists; `edges` counts them all. */
export const ROUTE_REACH_LISTED = 6;

/**
 * How the code graph reaches a Route node (#2062): evidence on its card, never a verdict.
 *
 * A Route node is a path the analyzer found. A `HANDLES` edge says a handler serves it; `HTTP_CALLS`
 * or `CALLS` say code calls it (a client, an integration, a redirect URL built by a handler) or
 * registers it without a linked handler (a router's `mux.Handle("/v1/", ...)`); a route with no edge
 * is a string the graph holds and nothing more (a test fixture, an analytics category, a sample
 * name). Which it is, the agent reads in the code: this only says what reaches it, from where.
 */
export interface RouteReach {
  /** Every edge into the route, counted by type (`HANDLES`, `HTTP_CALLS`, `CALLS`, ...). Empty: no edge reaches it. */
  edges: Record<string, number>;
  /** The first {@link ROUTE_REACH_LISTED} edges, `HANDLES` first: the type, the symbol it comes from, its file, and whether that file is a test. */
  from: Array<{ edge: string; symbol: string; file: string | null; test?: true }>;
  /** Every distinct file an edge into the route comes from, sorted: all of them, not only those in {@link RouteReach.from}. */
  files: string[];
  /** Every edge comes from a test file. */
  testOnly?: true;
}

const EDGE_ORDER = ["HANDLES", "CALLS", "HTTP_CALLS", "ASYNC_CALLS"];

/** A route's reach from the edges into it (`EdgeIndex.routeEdges`). `short` shortens a symbol's qualified name. */
export function routeReach(edges: ReadonlyArray<{ edge: string; from: string; file: string | null }>, short: (qn: string) => string = (qn) => qn): RouteReach {
  const counts: Record<string, number> = {};
  for (const e of edges) counts[e.edge] = (counts[e.edge] ?? 0) + 1;
  const rank = (edge: string) => {
    const i = EDGE_ORDER.indexOf(edge);
    return i < 0 ? EDGE_ORDER.length : i;
  };
  const isTest = (file: string | null) => !!file && TEST_PATH.test(file);
  const sorted = [...edges].sort(
    (a, b) => rank(a.edge) - rank(b.edge) || Number(isTest(a.file)) - Number(isTest(b.file)) || (a.file ?? "").localeCompare(b.file ?? "") || a.from.localeCompare(b.from)
  );
  return {
    edges: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))),
    from: sorted.slice(0, ROUTE_REACH_LISTED).map((e) => ({ edge: e.edge, symbol: short(e.from), file: e.file, ...(isTest(e.file) ? { test: true as const } : {}) })),
    files: [...new Set(edges.map((e) => e.file).filter((f): f is string => !!f))].sort(),
    ...(edges.length && edges.every((e) => isTest(e.file)) ? { testOnly: true as const } : {}),
  };
}

/** One line saying how a route is reached, for an unhandled route's reason. */
export function describeRouteReach(reach: RouteReach): string {
  const types = Object.entries(reach.edges);
  if (!types.length) return "No edge reaches this route in the code graph: it holds only the path as a string (a test fixture, an analytics event or a sample name, or a registration the analyzer did not link).";
  const counted = types.map(([t, n]) => `${t} ${n}`).join(", ");
  // The files in the card's own order (product before test), then the rest; the count of those not named is always said.
  const listed = [...new Set([...reach.from.map((f) => f.file).filter((f): f is string => !!f), ...reach.files])];
  const more = listed.length - 3;
  const from = listed.length ? `, from ${listed.slice(0, 3).join(", ")}${more > 0 ? ` and ${more} more file${more === 1 ? "" : "s"} (reach.files lists them all)` : ""}` : "";
  return `Reached by ${counted}${from}${reach.testOnly ? " (test files only)" : ""}.`;
}
