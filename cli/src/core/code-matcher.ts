/**
 * The one element-to-code matcher (#2351): how codebase_extract, changeset_verify and codebase_verify
 * pair a model element with code, so the three agree on the same evidence.
 *
 * What it can do:
 *
 * - read every source location of an element, never only the first ({@link elementLocations});
 * - merge in the base element's locations, so a planned update pairs with what it updates
 *   (`base` of {@link elementLocations}, {@link MatchOptions.baseOf});
 * - follow git renames: a location in a file the range renamed pairs at the new path, marked
 *   `renamedFrom` (`renames`);
 * - normalise routes: path parameters (`{id}`, `{}`, `:id`), a trailing slash, the method's case, the
 *   `__route__GET__/x` spelling of the code graph, and a router prefix the route's file declares
 *   ({@link routeKey}, {@link routerPrefixes}, {@link routerPrefixReader}, {@link routeKeysWithPrefixes});
 * - offer renamed test titles as candidates for a sketch whose title is gone
 *   ({@link renamedTitleCandidates}).
 *
 * What each tool uses today (every one reads every location and normalises routes):
 *
 * - codebase_extract (analyzers/extraction-plan.ts): renames from the `since` range, router prefixes,
 *   renamed titles; it pairs in passes of its own over the lookups below, claiming each element for
 *   one symbol (a strong spelling, then a route in the file, then anywhere, then by attributes).
 * - changeset_verify (core/code-evidence.ts, core/changeset-matching.ts, analyzers/call-path.ts): the
 *   base element's locations, router prefixes, and the second direction ({@link routeAnswers}). It
 *   reads the code as it is now, so it has no range and no renames.
 * - cross-model references (analyzers/cross-model.ts): the other model's elements are a CodeMatcher
 *   (`indexExternalModel`); `operationsForRoute` pairs a call's route by attributes and route symbols,
 *   bare or under the router prefixes the handler's file declares in the other codebase.
 * - codebase_verify (analyzers/verify-engine.ts, analyzers/layer-verify.ts): `match(site)`, router
 *   prefixes, renamed titles. It reads the model against the code as it is now: no range, no renames.
 *
 * What it gives is evidence: which elements a place in the code pairs with, by which of their
 * locations, and how. It never decides that an element is gone, is the same as another, or should
 * be changed: the tool puts the evidence on a card, and the agent decides (the founding rule,
 * `motivation.principle.agents-interpret-everything`).
 *
 * Interface for the tools built on it, in two directions:
 *
 * - code to model: {@link CodeMatcher}, an index of elements by the code they name; `match(site)`
 *   answers which elements a code site pairs with, tier by tier ({@link MatchTier}), every hit of the
 *   first tier that has any; the lookups behind it (`bySymbol`, `byRoute`, `byRouteAnyFile`,
 *   `byAttributes`) are public for a tool that pairs in passes of its own.
 * - model to code: {@link routeAnswers}, whether a route the graph has answers a key the model names.
 * - {@link elementLocations}: an element's locations, cleaned, base merged, renames followed.
 * - {@link routeKey} / {@link routeKeyOf} / {@link normPath} / {@link parseRouteName}: one key per
 *   route, whatever its spelling.
 * - {@link routerPrefixes} / {@link routerPrefixReader} / {@link routeKeysWithPrefixes}: a route path
 *   read without its router's prefix.
 * - {@link nearTitle} / {@link renamedTitleCandidates}: a test title that is probably a renamed one.
 *
 * This module imports nothing from the analyzers or the tools: core and analyzers both use it.
 */

import { unnamedRoute } from "./drift-rule.js";

/** A source location as the matcher reads it. */
export interface CodeLocation {
  /** Codebase-relative, forward slashes, no leading `./`. */
  file: string;
  symbol?: string;
  /** The file the location named before a rename in the range: `file` is its new path. */
  renamedFrom?: string;
  /** Read from the base element (the element before the plan), not from the element itself. */
  fromBase?: true;
}

/** What the matcher needs of an element: the model's, a plan's, an as-built's or the graph's. */
export interface MatchableElement {
  id: string;
  layer: string;
  type: string;
  name?: string;
  attributes?: Record<string, unknown>;
  sourceReference?: { locations?: Array<{ file?: string; symbol?: string } | undefined> } | null;
}

/** Renamed files: old path → new path, codebase-relative (git's `-M` reading of a range). */
export type RenameMap = ReadonlyMap<string, string>;

export interface LocationOptions {
  /** The element before the plan, for an update: its locations are merged after the element's own. */
  base?: MatchableElement;
  renames?: RenameMap;
}

/** A path as the model and the code graph both write it. */
export function cleanFile(file: unknown): string {
  return typeof file === "string" ? file.replace(/\\/g, "/").replace(/^\.\//, "") : "";
}

/**
 * Every source location of an element, in order: its own, then the base element's that it does not
 * repeat. Locations with no file are left out; a symbol is trimmed (an empty one is none). A location
 * in a file the range renamed is given at the new path, with `renamedFrom`.
 */
export function elementLocations(element: MatchableElement | undefined, options: LocationOptions = {}): CodeLocation[] {
  const out: CodeLocation[] = [];
  const seen = new Set<string>();
  const read = (e: MatchableElement | undefined, fromBase: boolean) => {
    for (const raw of e?.sourceReference?.locations ?? []) {
      let file = cleanFile(raw?.file);
      if (!file) continue;
      const symbol = typeof raw?.symbol === "string" && raw.symbol.trim() ? raw.symbol.trim() : undefined;
      const to = options.renames?.get(file);
      const renamedFrom = to && to !== file ? file : undefined;
      if (renamedFrom) file = to!;
      const key = `${file}#${symbol ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ file, ...(symbol ? { symbol } : {}), ...(renamedFrom ? { renamedFrom } : {}), ...(fromBase ? { fromBase: true as const } : {}) });
    }
  };
  read(element, false);
  if (options.base && options.base !== element) read(options.base, true);
  return out;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** `GET /owners/{ownerId}` → `/owners/{}`: parameters unnamed, no trailing slash, `""` read as `/`. */
export function normPath(p: string): string {
  return p.replace(/\{[^}]*\}|:[A-Za-z_]\w*/g, "{}").replace(/\/+$/, "") || "/";
}

/** The code graph's route name (`__route__GET__/owners/{}`) as method and path. */
export function parseRouteName(name: string): { method: string; path: string } | null {
  const m = /^__route__([A-Z]+)__(\/.*)$/.exec(name);
  return m ? { method: m[1], path: m[2] } : null;
}

/** `GET /owners/{}`, `__route__GET__/owners/{}` or `GET /owners/{id}` → `GET /owners/{}`; null for a non-route. */
export function routeKey(symbol: string): string | null {
  const parsed = parseRouteName(symbol);
  if (parsed) return `${parsed.method} ${normPath(parsed.path)}`;
  const m = /^([A-Z]+) (\/\S*)$/.exec(symbol.trim());
  return m ? `${m[1]} ${normPath(m[2])}` : null;
}

/**
 * Whether two symbols are one route, however each spells its parameters ({@link unnamedRoute}). Stricter than comparing
 * {@link routeKey}s, which reads the `:batch` of `/files:batch` as a parameter.
 */
export function sameRouteSymbol(a: string, b: string): boolean {
  const route = (symbol: string): string | null => {
    const named = parseRouteName(symbol);
    return unnamedRoute(named ? `${named.method} ${named.path}` : symbol.trim());
  };
  const one = route(a);
  return one !== null && one === route(b);
}

/** A route key from a method and a path (an operation's `http_method` and `http_path`). */
export function routeKeyOf(method: unknown, routePath: unknown): string | null {
  if (typeof method !== "string" || typeof routePath !== "string" || !method.trim()) return null;
  const p = routePath.trim();
  return `${method.trim().toUpperCase()} ${normPath(p.startsWith("/") || p === "" ? p : `/${p}`)}`;
}

/**
 * The route an element stands for, as a key: its `http_method` and `http_path` attributes, else a `METHOD /path`
 * its name spells, else one a source location's symbol spells. Null when none does (#2166).
 */
export function elementRouteKey(element: MatchableElement): string | null {
  const attributes = routeKeyOf(element.attributes?.http_method, element.attributes?.http_path);
  if (attributes) return attributes;
  if (element.name) {
    const named = routeKey(element.name);
    if (named) return named;
  }
  for (const l of elementLocations(element)) {
    const located = l.symbol ? routeKey(l.symbol) : null;
    if (located) return located;
  }
  return null;
}

/**
 * Whether an element's id-name (`get-api-boards-board-id`, the route's method and path as kebab-case words) reads
 * as the route a key names (`GET /api/boards/{}`). A path parameter's words are whatever the plan named it
 * (`board-id`, `boardId`), which the graph drops, so a parameter matches one or two words (`id`, `board-id`; more would let a longer route's own segments read as a parameter); the method and every
 * fixed segment must be there in order. Evidence of a pairing, never proof: two routes can read alike.
 */
export function slugReadsAsRoute(slug: string, key: string): boolean {
  const m = /^([A-Z]+) (\/.*)$/.exec(key);
  if (!m) return false;
  const words = (text: string) =>
    text
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .join("-");
  const segments = m[2].split("/").filter(Boolean);
  const parts = [m[1].toLowerCase(), ...segments.map((seg) => (/^\{.*\}$|^:/.test(seg) ? "\u0000" : words(seg))).filter((x) => x)];
  const pattern = parts.map((x) => (x === "\u0000" ? "[a-z0-9]+(?:-[a-z0-9]+)?" : x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("-");
  const slugged = words(slug);
  return new RegExp(`^${pattern}$`).test(slugged);
}

/** The path under a router's prefix: `/api` and `/review-value` → `/api/review-value`; `/api` and `/` → `/api`. */
export function joinRoutePrefix(prefix: string, routePath: string): string {
  const head = `/${prefix.replace(/^\/+|\/+$/g, "")}`;
  if (head === "/") return routePath || "/";
  const tail = routePath.replace(/^\/+/, "");
  return tail ? `${head}/${tail}` : head;
}

const PREFIX_CALLS: Array<{ call: RegExp; arg: RegExp }> = [
  // FastAPI: router = APIRouter(prefix="/api", tags=[...])
  { call: /\bAPIRouter\s*\(((?:[^()]|\([^()]*\))*)\)/g, arg: /\bprefix\s*=\s*(["'])([^"']*)\1/ },
  // Flask: bp = Blueprint("name", __name__, url_prefix="/api")
  { call: /\bBlueprint\s*\(((?:[^()]|\([^()]*\))*)\)/g, arg: /\burl_prefix\s*=\s*(["'])([^"']*)\1/ },
];

/**
 * The route prefixes a file declares for the routers in it (FastAPI `APIRouter(prefix=...)`, Flask
 * `Blueprint(url_prefix=...)`). The code graph reads a route's path from its decorator alone, so a
 * route under such a router is `/review-value` where the API serves `/api/review-value` (#2159). The
 * prefixes are read from the file's text, so a prefix built at run time or set where the router is
 * included is not seen: such a route pairs only by its handler. A file with several routers gives
 * every route in it each of their prefixes, so a route may pair under a prefix that is not its own:
 * the pairing is evidence, and the entry names the route as the graph read it.
 */
export function routerPrefixes(text: string | null | undefined): string[] {
  if (!text) return [];
  const out = new Set<string>();
  for (const { call, arg } of PREFIX_CALLS) {
    for (const m of text.matchAll(call)) {
      const found = arg.exec(m[1]);
      const prefix = found?.[2]?.trim();
      if (prefix && prefix !== "/") out.add(`/${prefix.replace(/^\/+|\/+$/g, "")}`);
    }
  }
  return [...out];
}

/** A route key and the keys it has under each prefix (a path that already starts with the prefix keeps its own). */
export function routeKeysWithPrefixes(key: string | null, prefixes: readonly string[] = []): string[] {
  if (!key) return [];
  const at = key.indexOf(" ");
  const method = key.slice(0, at);
  const p = key.slice(at + 1);
  const out = [key];
  for (const prefix of prefixes) {
    if (p === prefix || p.startsWith(`${prefix}/`)) continue;
    const joined = `${method} ${normPath(joinRoutePrefix(prefix, p))}`;
    if (!out.includes(joined)) out.push(joined);
  }
  return out;
}

/**
 * Each file's router prefixes, read once: `read` gives a file's text (null or undefined when it can't
 * be read). The one way the tools read prefixes, so they read them alike.
 */
export function routerPrefixReader(read: (file: string) => string | null | undefined): (file: string) => string[] {
  const cache = new Map<string, string[]>();
  return (file) => {
    if (!file) return [];
    let found = cache.get(file);
    if (!found) {
      let text: string | null | undefined;
      try {
        text = read(file);
      } catch {
        text = null;
      }
      found = routerPrefixes(text);
      cache.set(file, found);
    }
    return found;
  };
}

/**
 * The second direction, from a key the model names to a route the code has: does a code route,
 * spelled as the graph names it (`__route__POST__/x/:id`, `POST /x/{id}`), answer `key`, bare or under
 * one of `prefixes` (the router prefixes its own file and its handlers' files declare)? changeset_verify
 * looks a planned route up this way (call-path.ts findSymbol); {@link CodeMatcher.match} pairs the
 * other way, a place in the code to the elements that name it.
 */
export function routeAnswers(routeName: string, key: string, prefixes: readonly string[] = []): boolean {
  return routeKeysWithPrefixes(routeKey(routeName), prefixes).includes(key);
}

// ---------------------------------------------------------------------------
// The matcher
// ---------------------------------------------------------------------------

/** A place in the code to pair with elements. */
export interface MatchSite {
  /** The file the code is in; null or absent when the code graph gives it none (a route seen only as a string). */
  file?: string | null;
  /** The spellings an element's source symbol may give it (`Parent.method`, the qualified name, the name, `METHOD /path`). */
  symbols?: readonly string[];
  /** Its route, any spelling routeKey reads (`GET /x`, `__route__GET__/x`). */
  route?: string | null;
  /** The router prefixes its file declares ({@link routerPrefixes}). */
  prefixes?: readonly string[];
}

/**
 * How a site paired with an element, surest first:
 * `symbol`: a location names the site's file and one of its symbol's spellings;
 * `route`: a location names the site's file and its route (parameters, prefix normalised);
 * `attributes`: an API operation whose `http_method` and `http_path` are the site's route;
 * `route-elsewhere`: a location names the site's route in another file, for a site with no file.
 */
export type MatchTier = "symbol" | "route" | "attributes" | "route-elsewhere";

export interface CodeMatch<E extends MatchableElement = MatchableElement> {
  element: E;
  by: MatchTier;
  /** The element's location that paired, for every tier but `attributes`. */
  location?: CodeLocation;
  /** The location named the site's file under its old path: the file was renamed. */
  renamed?: true;
}

export interface MatchOptions<E extends MatchableElement> {
  renames?: RenameMap;
  /** The base element of each element, for an update: its locations count as the element's. */
  baseOf?: (element: E) => MatchableElement | undefined;
  /**
   * Which API operations are indexed by their `http_method` and `http_path`: `all` (default), or
   * `unsourced`, only those that name no code (so a route elsewhere can't claim an operation that
   * names its own: codebase_extract), or `none`.
   */
  attributeRoutes?: "all" | "unsourced" | "none";
}

interface Entry<E> {
  element: E;
  location?: CodeLocation;
}

const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
};

/**
 * Elements indexed by the code they name. Each element is indexed under every location it has (its
 * base's too), so no location is second to another, and an element is returned once per lookup
 * even when several of its locations name the site.
 */
export class CodeMatcher<E extends MatchableElement = MatchableElement> {
  private readonly symbols = new Map<string, Entry<E>[]>();
  private readonly routes = new Map<string, Entry<E>[]>();
  private readonly routesAnyFile = new Map<string, Entry<E>[]>();
  private readonly attributes = new Map<string, Entry<E>[]>();
  private readonly locations = new Map<E, CodeLocation[]>();

  constructor(elements: Iterable<E>, private readonly options: MatchOptions<E> = {}) {
    const attributeRoutes = options.attributeRoutes ?? "all";
    for (const element of elements) {
      const locations = elementLocations(element, { base: options.baseOf?.(element), renames: options.renames });
      this.locations.set(element, locations);
      for (const location of locations) {
        if (!location.symbol) continue;
        push(this.symbols, `${location.file}#${location.symbol}`, { element, location });
        const route = routeKey(location.symbol);
        if (route) {
          push(this.routes, `${location.file}#${route}`, { element, location });
          push(this.routesAnyFile, route, { element, location });
        }
      }
      if (attributeRoutes !== "none" && element.layer === "api" && element.type === "operation" && (attributeRoutes === "all" || !locations.length)) {
        const key = routeKeyOf(element.attributes?.http_method, element.attributes?.http_path);
        if (key) push(this.attributes, key, { element });
      }
    }
  }

  /** The element's locations as the matcher reads them (base merged, renames followed). */
  locationsOf(element: E): CodeLocation[] {
    return this.locations.get(element) ?? elementLocations(element, { base: this.options.baseOf?.(element), renames: this.options.renames });
  }

  /** Elements a location names this file and symbol in (exact spelling). */
  bySymbol(file: string, symbol: string): CodeMatch<E>[] {
    return this.hits(this.symbols.get(`${cleanFile(file)}#${symbol.trim()}`), "symbol");
  }

  /** Elements a location names this route in this file (parameters normalised). */
  byRoute(file: string, route: string): CodeMatch<E>[] {
    const key = routeKey(route) ?? route;
    return this.hits(this.routes.get(`${cleanFile(file)}#${key}`), "route");
  }

  /** Elements a location names this route in, in any file. */
  byRouteAnyFile(route: string): CodeMatch<E>[] {
    return this.hits(this.routesAnyFile.get(routeKey(route) ?? route), "route-elsewhere");
  }

  /** API operations whose `http_method` and `http_path` are this route. */
  byAttributes(route: string): CodeMatch<E>[] {
    return this.hits(this.attributes.get(routeKey(route) ?? route), "attributes");
  }

  /**
   * The elements a code site pairs with, from the surest tier that pairs any: a symbol in its file,
   * its route in its file, an operation's method and path, its route in any file (only for a site
   * with no file). Each route tier tries the bare route first, then the route under each of the
   * file's router prefixes. Several elements in one tier are all returned: which is which is the
   * agent's to read, never the matcher's to pick.
   */
  match(site: MatchSite): CodeMatch<E>[] {
    const file = site.file ? cleanFile(site.file) : null;
    if (file) {
      for (const symbol of site.symbols ?? []) {
        const hit = this.bySymbol(file, symbol);
        if (hit.length) return hit;
      }
    }
    const keys = routeKeysWithPrefixes(site.route ? routeKey(site.route) : null, site.prefixes);
    if (file) {
      for (const key of keys) {
        const hit = this.byRoute(file, key);
        if (hit.length) return hit;
      }
    }
    for (const key of keys) {
      const hit = this.byAttributes(key);
      if (hit.length) return hit;
    }
    if (!file) {
      for (const key of keys) {
        const hit = this.byRouteAnyFile(key);
        if (hit.length) return hit;
      }
    }
    return [];
  }

  private hits(entries: Entry<E>[] | undefined, by: MatchTier): CodeMatch<E>[] {
    if (!entries?.length) return [];
    const seen = new Set<E>();
    const out: CodeMatch<E>[] = [];
    for (const { element, location } of entries) {
      if (seen.has(element)) continue;
      seen.add(element);
      out.push({ element, by, ...(location ? { location } : {}), ...(location?.renamedFrom ? { renamed: true as const } : {}) });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Renamed test titles
// ---------------------------------------------------------------------------

/** The separator of a test title's suites and case (`describe > it`). */
const TITLE_SEPARATOR = ">";
/** Shortest shared run (letters and digits) that says two titles are one test renamed. */
const NEAR_RUN_MIN = 16;
/** Share of the shorter title a shared prefix or suffix must cover. */
const NEAR_RUN_SHARE = 0.6;
/** Word overlap (Jaccard) that says two titles are one test reworded. */
const NEAR_WORDS = 0.6;

const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
const ownTitle = (title: string) => (title.split(TITLE_SEPARATOR).pop() ?? title).trim();

function sharedRun(a: string, b: string, fromEnd: boolean): number {
  let n = 0;
  const max = Math.min(a.length, b.length);
  while (n < max && (fromEnd ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n++;
  return n;
}

/**
 * Whether two test titles are probably one test renamed: the same test part under another suite
 * (`commit confirmation > lands` and `commit > lands`), a long shared start or end (a reworded tail),
 * or mostly the same words. Evidence, never a match: the agent reads both tests.
 */
export function nearTitle(a: string, b: string): boolean {
  if (a === b) return false;
  const own = letters(ownTitle(a));
  if (own.length >= 8 && own === letters(ownTitle(b))) return true;
  const la = letters(a);
  const lb = letters(b);
  const shorter = Math.min(la.length, lb.length);
  for (const fromEnd of [false, true]) {
    const run = sharedRun(la, lb, fromEnd);
    if (run >= NEAR_RUN_MIN && run >= NEAR_RUN_SHARE * shorter) return true;
  }
  const wa = words(a);
  const wb = words(b);
  if (wa.size < 3 || wb.size < 3) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / (wa.size + wb.size - shared) >= NEAR_WORDS;
}

const TITLE_SEP = " > ";
const TEMPLATE = /%[sdifjoOp#%]|\$\{?[\w.]+\}?|\$#/g;

/** A title as a regular expression when it is a describe.each / it.each template (`%s open state`), else null. */
function templateRegex(title: string): RegExp | null {
  const parts = title.split(TEMPLATE)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (parts.length === 1) return null;
  return new RegExp(`^${parts.join(".+?")}$`);
}

const titleParts = (title: string) => title.split(TITLE_SEP).map((p) => p.trim()).filter(Boolean);

/** One planned segment against one case segment: equal, or the planned one is a template the case's fills. */
function segmentAnswers(wanted: string, actual: string, templates: boolean): boolean {
  if (wanted === actual) return true;
  if (!templates) return false;
  const re = templateRegex(wanted);
  if (re?.test(actual)) return true;
  // The case may be the template (each-cases are named as written) and the sketch one of its fills.
  const reverse = templateRegex(actual);
  return !!reverse && reverse.test(wanted);
}

/**
 * How a planned test sketch's title (its source symbol) reads against a test case's name, or null
 * (#2245): `same`; `trailing` (the sketch names the case's own title, or a tail of its suite path,
 * and the case sits under suites the sketch leaves out); `suite` (the sketch names a describe block
 * and the case is in it, so one sketch may span several cases). A `%s` / `%d` / `$name` in a
 * segment stands for anything, as describe.each and it.each name their cases. A case repeated in a
 * file is named `title #2`: the suffix is ignored. Evidence for a pairing, never a rule.
 */
export function testTitleMatches(wanted: string, actual: string, templates = true): "same" | "trailing" | "suite" | null {
  const w = titleParts(wanted);
  const a = titleParts(actual).map((p, i, all) => (i === all.length - 1 ? p.replace(/ #\d+$/, "") : p));
  if (!w.length || !a.length) return null;
  if (w.length === a.length && w.every((p, i) => segmentAnswers(p, a[i], templates))) return "same";
  if (w.length < a.length) {
    const tail = a.slice(a.length - w.length);
    if (w.every((p, i) => segmentAnswers(p, tail[i], templates))) return "trailing";
    if (w.every((p, i) => segmentAnswers(p, a[i], templates))) return "suite";
  }
  return null;
}

/**
 * The cases of a file a sketch's title names. The title as written comes first, so that a plain `costs $5` stands for
 * that case alone; only when no case has it is it read as a template, against the cases not known to be titled as
 * written, whose own titles may be one.
 */
export function casesTitled<T extends { name: string; atRunTime?: boolean }>(cases: readonly T[], title: string): T[] {
  const exact = cases.filter((c) => c.name === title);
  if (exact.length) return exact;
  const plain = cases.filter((c) => testTitleMatches(title, c.name, false));
  return plain.length ? plain : cases.filter((c) => c.atRunTime !== false && testTitleMatches(title, c.name));
}

/**
 * Whether a test sketch's title is among a file's tests: a case or a describe block of that name, or
 * a case it reads against ({@link testTitleMatches}).
 */
export function testTitleFound(read: { cases: readonly string[]; suites: readonly string[] }, title: string): boolean {
  return read.cases.includes(title) || read.suites.includes(title) || read.cases.some((c) => testTitleMatches(title, c) !== null);
}

export interface RenamedTitle {
  title: string;
  /** `near`: the title reads as the old one renamed. `only-unpaired`: the one title in the file no sketch pairs with, beside the one sketch whose title is gone. */
  why: "near" | "only-unpaired";
}

/**
 * The titles a sketch whose title is gone was probably renamed to, among the titles in its file that
 * no element pairs with: the near ones ({@link nearTitle}); else, when this is the only sketch of the
 * file whose title is gone (`onlyMissing`) and one title in the file is unpaired, that title. Each is
 * a candidate for the agent, who reads the test and updates the sketch's source symbol or deletes it.
 */
export function renamedTitleCandidates(oldTitle: string, unpaired: readonly string[], options: { onlyMissing?: boolean } = {}): RenamedTitle[] {
  const titles = [...new Set(unpaired)].filter((t) => t !== oldTitle);
  const near = titles.filter((t) => nearTitle(oldTitle, t));
  if (near.length) return near.map((title) => ({ title, why: "near" as const }));
  if (options.onlyMissing && titles.length === 1) return [{ title: titles[0], why: "only-unpaired" }];
  return [];
}
