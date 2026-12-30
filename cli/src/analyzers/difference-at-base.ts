/**
 * Whether the difference a codebase_verify drift entry reports was there at the range's merge base
 * (#2315). `since` alone marks an entry by its file, so an old entry in a changed file read as the
 * branch's own; this goes to the thing the entry names.
 *
 * It reads the base's version of the files and the base's model. The base is not indexed, so how it
 * paired the two is never known. `absent` and `present` each need something the two readings show,
 * and every doubt is `unknown`: a changed model element that may have covered the code, a form the
 * reading can't follow, a file the thing may have moved from, a base that can't be read.
 *
 * Not seen: a change elsewhere that renames what an unchanged line means (a re-export switched), and
 * a range that only reopened an accepted gap, cleared a rejection or removed an ignore rule.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { withoutComments } from "../core/build-evidence.js";
import { elementLocations, routeKey, routeKeyOf, routeKeysWithPrefixes, routerPrefixes, testTitleMatches, type MatchableElement } from "../core/code-matcher.js";
import { modelSideAtRef, type ModelSide } from "../core/model-merge.js";
import { findSymbolDeclaration, isCFamily } from "../core/symbol-declaration.js";
import { callNames, TITLE_SEPARATOR } from "./cards/test-cases.js";
import { parseJsTestCalls, requireTypeScript } from "./cards/js-tests.js";
import { DEPENDENCY_MANIFEST_FILE, manifestLists } from "./extraction-plan.js";
import { PROJECT_RULES_FILE } from "./project-rules.js";
import type { CodeChangesResult } from "./code-changes.js";
import { parse as parseYAML } from "yaml";

export type AtBase = "absent" | "present" | "unknown";

/** The mark a drift entry or link carries. */
export interface AtBaseMark {
  difference_at_base: AtBase;
  /** For unknown, when the reason is this entry's own. A base that couldn't be read is said once, for all of them. */
  difference_at_base_why?: string;
}

/** The lists that hold differences between the code and the model: the ones compared with the base. */
export const COMPARED_LISTS: ReadonlySet<string> = new Set(["in_graph_only", "in_model_only", "relationships.in_graph_only"]);

export interface DifferenceAtBase {
  /** The mark for an entry of a list, or undefined for a list that isn't compared. */
  mark(list: string, item: unknown): AtBaseMark | undefined;
  /** Why the base could not be read, when the model or the files of it couldn't. */
  notRead?: string;
}

export interface DifferenceAtBaseInput {
  changes: Pick<CodeChangesResult, "base" | "changed" | "deleted" | "fileAtBase" | "readAtBase">;
  codebaseRoot: string;
  projectRoot: string;
  /** The elements the report compared the code with (the active changeset's view), by id. */
  elements: ReadonlyMap<string, MatchableElement>;
  /** Reads the model at the base (defaults to git). */
  modelAtBase?: (projectRoot: string, ref: string) => Promise<ModelSide>;
}

/** Did the base's code have it: yes, no, or why it can't be told. */
type Read = "yes" | "no" | { why: string };

const CHANGED_FORM = "the code there changed and can't be compared by reading it";
const UNREADABLE = "the base's file can't be read";
const UNTRACKED = "the file isn't tracked by git";

const lastName = (symbol: string): string => symbol.split(/[./]/).filter(Boolean).pop() ?? symbol;

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a file's text reads as, kept for one call: hundreds of entries ask about the same few files. */
type Cached = <T>(what: string, text: string, read: () => T) => T;

function textCache(): Cached {
  const texts = new Map<string, Map<string, unknown>>();
  return <T>(what: string, text: string, read: () => T): T => {
    let of = texts.get(text);
    if (!of) texts.set(text, (of = new Map()));
    if (!of.has(what)) of.set(what, read());
    return of.get(what) as T;
  };
}

/** The file's test cases and suites, with the name each goes by. */
const testCalls = (cached: Cached, file: string, text: string) =>
  cached(`tests|${file}`, text, () => {
    const calls = parseJsTestCalls(requireTypeScript(), file, text);
    return { calls, names: callNames(calls) };
  });

const codeOf = (cached: Cached, file: string, text: string): string => cached(`code|${path.extname(file)}`, text, () => withoutComments(file, text));

/** One thing an entry names, and how to read a file's text for it. */
interface Identity {
  /** A word any text holding it would hold: what a file is searched for first. */
  word: string;
  /** It is in the code now. Did the base's text of the file have it? Null: this reading doesn't apply to the file. */
  had(base: string, now: string): Read | null;
  /** Does this text have it? `no` only when the text can't have had it. */
  found(text: string): Read;
  /** Did the file lose a copy of it, so it may have moved from there? */
  left(base: string, now: string): boolean;
  /** Is any sign of it in the file different now: how a range that changed a route's registration shows. */
  touched(base: string, now: string): boolean;
}

/** A text without its comments, for asking whether it mentions a word at all. */
const bare = (cached: Cached, file: string, text: string): string => {
  if (/\.sql$/i.test(file)) return text.replace(/--[^\n]*/g, "");
  if (/\.(?:ya?ml|toml|txt)$|(?:^|\/)(?:Gemfile|Dockerfile)$/i.test(file)) return text.replace(/(^|\s)#[^\n]*/g, "$1");
  return codeOf(cached, file, text);
};

/**
 * An identity read by counting: how many times a text declares it, or null when the text can't be
 * read. A count of zero means "not there" only for a `parsed` form; otherwise the text must not
 * mention the word either, since it may have written the thing another way. A symbol is mentioned
 * as a whole identifier (`load` is not in `download`); a route's last segment as any part of one.
 */
function counted(cached: Cached, file: string, word: string, count: (text: string) => number | null, { parsed = false, identifier = false } = {}): Identity {
  const mention = new RegExp(identifier ? `(?<![\\w$])${escape(word)}(?![\\w$])` : escape(word), "i");
  const none = (text: string): Read => (parsed || !mention.test(bare(cached, file, text)) ? "no" : { why: CHANGED_FORM });
  return {
    word,
    had(base, now) {
      const n = count(now);
      const m = count(base);
      if (!n || m === null) return { why: CHANGED_FORM };
      if (m === 0) return none(base);
      return m >= n ? "yes" : { why: "the file holds more of them than at the base" };
    },
    found(text) {
      const n = count(text);
      if (n === null) return { why: CHANGED_FORM };
      return n > 0 ? "yes" : none(text);
    },
    left: (base, now) => (count(base) ?? 0) > (count(now) ?? 0),
    touched: (base, now) => count(base) !== count(now),
  };
}

function declarations(cached: Cached, file: string, text: string, name: string, assignments: boolean): number {
  return cached(`declarations|${path.extname(file)}|${name}|${assignments}`, text, () => {
    if (!text.includes(name)) return 0;
    const code = codeOf(cached, file, text);
    let count = 0;
    for (let from = 0; from < code.length; ) {
      const at = findSymbolDeclaration(code.slice(from), name, { assignments, cFamily: isCFamily(file) });
      if (at === null) break;
      count++;
      const next = code.indexOf("\n", from + at);
      from = next === -1 ? code.length : next + 1;
    }
    return count;
  });
}

/** The lines indented under a declaration: a class's body, where its methods are declared. */
function bodyOf(cached: Cached, file: string, text: string, owner: string): string {
  return cached(`body|${path.extname(file)}|${owner}`, text, () => {
    const code = codeOf(cached, file, text);
    const at = findSymbolDeclaration(code, owner, { cFamily: isCFamily(file) });
    if (at === null) return "";
    const lines = code.slice(code.lastIndexOf("\n", at) + 1).split("\n");
    const indent = (line: string) => line.length - line.trimStart().length;
    const end = lines.findIndex((line, i) => i > 0 && !!line.trim() && indent(line) <= indent(lines[0]));
    return lines.slice(1, end === -1 ? undefined : end).join("\n");
  });
}

/** How many times a manifest declares a dependency; null when it is mentioned in a way this can't read. */
function manifestCount(file: string, text: string, name: string): number | null {
  if (!text) return 0;
  if (/package\.json$/i.test(file)) {
    try {
      const json = JSON.parse(text) as Record<string, Record<string, unknown> | undefined>;
      if (["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "engines"].some((key) => name in (json[key] ?? {}))) return 1;
      // Anything else the file declares is named by its dotted path: `scripts.start`, `engines.node`.
      const found = name.split(".").reduce<unknown>((at, key) => (at && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), json);
      // A bare name that is only a top-level key (a tool's own config block) may not be what the entry names.
      return found === undefined ? 0 : name.includes(".") ? 1 : null;
    } catch {
      return null;
    }
  }
  const declared = new RegExp(`^\\s*(?:(?:require|gem)\\s+)?["']?${escape(name)}["']?(?:\\[[^\\]]*\\])?\\s*(?:$|[=<>~!;:@"',]|v?\\d)`, "m");
  if (declared.test(text.replace(/(^|\s)(?:#|\/\/)[^\n]*/g, "$1"))) return 1;
  return manifestLists(file, text, name) === false ? 0 : null;
}

/** A symbol in source, a table, a manifest's dependency or a name a YAML file declares. */
function symbolIdentity(cached: Cached, file: string, symbol: string, type: string): Identity {
  const last = lastName(symbol);
  if (DEPENDENCY_MANIFEST_FILE.test(file)) {
    const dependency = symbol.replace(/^(?:dev|peer|optional)?[dD]ependencies\./, "");
    return counted(cached, file, dependency, (text) => manifestCount(file, text, dependency), { parsed: /package\.json$/i.test(file) });
  }
  if (/\.sql$/i.test(file) && type.startsWith("data-store.")) {
    const create = new RegExp(`\\bcreate\\s+(?:(?:global|local|temp|temporary|unlogged)\\s+)*table\\s+(?:if\\s+not\\s+exists\\s+)?(?:["\`\\[]?\\w+["\`\\]]?\\.)?["\`\\[]?${escape(last)}(?![\\w$])`, "gi");
    return counted(cached, file, last, (text) => bare(cached, file, text).match(create)?.length ?? 0);
  }
  if (/\.ya?ml$/i.test(file)) {
    const declared = new RegExp(`^\\s*(?:-\\s*)?(?:(?:name|image|container_name):\\s*["']?${escape(symbol)}["']?|["']?${escape(symbol)}["']?:)\\s*(?:#.*)?$`, "gm");
    return counted(cached, file, last, (text) => text.match(declared)?.length ?? 0);
  }
  const parts = symbol.split(".");
  if (!parts.every((p) => /^[\w$]+$/.test(p)) || parts.length > 2) return counted(cached, file, last, (text) => (text ? null : 0));
  const [owner, name] = parts.length === 2 ? parts : [undefined, parts[0]];
  const count = (text: string, assignments: boolean): number => declarations(cached, file, owner ? bodyOf(cached, file, text, owner) : text, name, assignments);
  // Keys and assignments count only when nothing declares the name otherwise, chosen by the text that has it.
  const reading = (having: string) => counted(cached, file, name, (text) => count(text, count(having, false) === 0), { identifier: true });
  return {
    word: name,
    had: (base, now) => reading(now).had(base, now),
    found: (text) => reading(text).found(text),
    left: (base, now) => reading(base).left(base, now),
    touched: (base, now) => reading(base).touched(base, now),
  };
}

/** A route's path as written in code, every way of naming a parameter alike. */
const shape = (p: string): string => routeKey(`GET ${p.replace(/\$\{[^}]*\}|<[^>]*>/g, "{}")}`)?.slice(4) ?? p;
const lastSegment = (routePath: string): string => shape(routePath).split("/").filter((s) => s && s !== "{}").pop() ?? "/";

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
const namesMethod = (text: string, method: string): boolean => new RegExp(`\\b${escape(method)}(?:mapping)?\\b`, "i").test(text);

/** A route read from a source file: the lines that quote its path, and the method they name. */
function routeInSource(cached: Cached, file: string, method: string, routePath: string): Identity {
  const wanted = `${method.toUpperCase()} ${shape(routePath)}`;
  const word = lastSegment(routePath);
  const readLines = (text: string) => {
    const code = codeOf(cached, file, text);
    const prefixes = routerPrefixes(code);
    const lines = code.split("\n");
    const found: Array<{ window: string; named: boolean; other: boolean }> = [];
    lines.forEach((line, i) => {
      let quotes = false;
      const rest = line.replace(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g, (literal, _q, value: string) => {
        const is = value.startsWith("/") && routeKeysWithPrefixes(`${method.toUpperCase()} ${shape(value)}`, prefixes).includes(wanted);
        quotes ||= is;
        return is ? '""' : literal;
      });
      if (!quotes) return;
      found.push({
        window: lines.slice(Math.max(0, i - 2), i + 3).map((l) => l.trim()).join("\n"),
        named: namesMethod(rest, method),
        other: METHODS.some((m) => m !== method.toLowerCase() && namesMethod(rest, m)),
      });
    });
    return {
      found,
      named: found.filter((f) => f.named).length,
      mentions: code.match(new RegExp(`\\b${escape(method)}\\b`, "gi"))?.length ?? 0,
      // Registered by a constant that carries the path's own word: `get(PATHS.users`.
      constant: new RegExp(`\\b${escape(method)}\\s*\\(\\s*(?:[\\w$]+\\.)*${escape(word)}\\b`, "i").test(code),
    };
  };
  const read = (text: string) => cached(`route|${path.extname(file)}|${wanted}`, text, () => readLines(text));
  return {
    word,
    had(base, now) {
      const is = read(now);
      // The path isn't written in the file (a route built at run time, or named by where the file is).
      if (!is.found.length) return null;
      const was = read(base);
      if (!was.found.length) return was.constant ? { why: CHANGED_FORM } : "no";
      if (is.named) {
        if (was.named >= is.named) return "yes";
        // A base line naming no method may be this route with its method on the next.
        return !was.named && was.found.every((f) => f.other) ? "no" : { why: CHANGED_FORM };
      }
      // The method is on another line: the same only when the path's lines and the method's mentions are.
      const same = is.found.some((a) => was.found.some((b) => a.window === b.window)) && is.mentions <= was.mentions;
      return same ? "yes" : { why: CHANGED_FORM };
    },
    found(text) {
      const is = read(text);
      if (is.named) return "yes";
      if (is.found.length) return is.found.every((f) => f.other) ? "no" : { why: CHANGED_FORM };
      return bare(cached, file, text).toLowerCase().includes(word.toLowerCase()) ? { why: CHANGED_FORM } : "no";
    },
    left: (base, now) => read(base).found.length > read(now).found.length,
    touched(base, now) {
      const was = read(base);
      const is = read(now);
      const lines = (r: typeof was) => r.found.map((f) => f.window).join("\n\n");
      return lines(was) !== lines(is) || was.constant !== is.constant;
    },
  };
}

/** A route an API description declares. */
function routeInDescription(cached: Cached, file: string, method: string, routePath: string): Identity {
  const wanted = shape(routePath);
  return counted(
    cached,
    file,
    lastSegment(routePath),
    (text) => {
      if (!text) return 0;
      try {
        const doc = cached(`description|${path.extname(file)}`, text, () => (/\.json$/i.test(file) ? JSON.parse(text) : parseYAML(text)) as { paths?: Record<string, Record<string, unknown>> } | null);
        return Object.entries(doc?.paths ?? {}).filter(([p, ops]) => shape(p) === wanted && !!ops && method.toLowerCase() in ops).length;
      } catch {
        return null;
      }
    },
    { parsed: true }
  );
}

type Route = { method: string; path: string };

const routeIdentity = (cached: Cached, file: string, route: Route): Identity =>
  (/\.(?:ya?ml|json)$/i.test(file) ? routeInDescription : routeInSource)(cached, file, route.method, route.path);

const JS_FILE = /\.[cm]?[jt]sx?$/i;

function testIdentity(cached: Cached, file: string, title: string, type: string): Identity {
  return counted(cached, file, title.split(TITLE_SEPARATOR).pop()!.replace(/ #\d+$/, ""), (text) => {
    if (!text) return 0;
    const { calls, names } = testCalls(cached, file, text);
    // A test case is not a suite of the same name.
    const all = type === "testing.testcasesketch" ? names.filter((_, i) => calls[i].kind === "case") : names;
    const exact = all.filter((t) => t === title).length;
    // A title that only matches loosely (a template, a suite's name) may or may not be this case.
    return exact || (all.some((t) => testTitleMatches(title, t) !== null) ? null : 0);
  });
}

/** The text of one test case, by its title. */
function caseText(cached: Cached, file: string, text: string, title: string): string | undefined {
  const { calls, names } = testCalls(cached, file, text);
  const call = calls[names.indexOf(title)];
  return call && text.split("\n").slice(call.startLine - 1, call.endLine).join("\n");
}

/** An entry, whichever shape its list gives it: the API check's top-level entries, or a layer's. */
interface Subject {
  id: string;
  type: string;
  files: string[];
  name?: string;
  symbol?: string;
  route?: { method: string; path: string };
}

function subjectOf(item: any): Subject {
  const type = typeof item.type === "string" && item.type.includes(".") ? item.type : `api.${item.type ?? "operation"}`;
  const symbol: string | undefined = item.symbol ?? item.source_symbol;
  const written = type === "api.operation" ? [item.name, symbol].map((s) => /^([A-Z]+) (\/\S*)$/.exec(s ?? "")).find(Boolean) : undefined;
  const route = item.http_method && item.http_path ? { method: item.http_method, path: item.http_path } : written ? { method: written[1], path: written[2] } : undefined;
  return {
    id: item.path ?? item.id,
    type,
    files: item.files ?? (item.source_file ? [item.source_file] : []),
    ...(item.name ? { name: item.name } : {}),
    ...(symbol ? { symbol } : {}),
    ...(route ? { route } : {}),
  };
}

const ABSENT: AtBaseMark = { difference_at_base: "absent" };
const PRESENT: AtBaseMark = { difference_at_base: "present" };
const unknown = (why?: string): AtBaseMark => ({ difference_at_base: "unknown", ...(why ? { difference_at_base_why: why } : {}) });

/** A model element as the matcher reads it, from the record a model side holds. */
const matchable = (e: { path: string; layer: string; type: string; record: Record<string, unknown> }): MatchableElement => ({
  id: e.path,
  layer: e.layer,
  type: e.type,
  name: e.record.name as string,
  attributes: e.record.attributes as Record<string, unknown> | undefined,
  sourceReference: e.record.source_reference as MatchableElement["sourceReference"],
});

/** What pairing an element with code goes by: a change to any of these is a change to what it covers. */
const covers = (e: MatchableElement): string =>
  JSON.stringify([e.name, e.attributes?.http_method, e.attributes?.http_path, elementLocations(e).map((l) => `${l.file}#${l.symbol ?? ""}`).sort()]);

/**
 * The comparison for one codebase_verify call. The base's model is read once, here, and so are the
 * files the range changed and those the model points at, then or now; any other is read when an entry
 * asks for it.
 */
export async function readDifferenceAtBase(input: DifferenceAtBaseInput): Promise<DifferenceAtBase> {
  const { changes, codebaseRoot, projectRoot, elements } = input;
  const cached = textCache();
  const texts = new Map<string, string | null | undefined>();
  const atBase = (file: string): string | null | undefined => {
    if (!texts.has(file)) texts.set(file, changes.fileAtBase?.(file));
    return texts.get(file);
  };
  const nowTexts = new Map<string, string | null | undefined>();
  /** The file's text now: null when there is no such file, undefined when it can't be read. */
  const current = (file: string): string | null | undefined => {
    if (!nowTexts.has(file)) {
      try {
        nowTexts.set(file, readFileSync(path.join(codebaseRoot, file), "utf-8"));
      } catch (error) {
        nowTexts.set(file, (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined);
      }
    }
    return nowTexts.get(file);
  };

  let model: ModelSide | undefined;
  let notRead: string | undefined;
  if (!changes.fileAtBase) notRead = "the base's files can't be read";
  else {
    try {
      model = await (input.modelAtBase ?? modelSideAtRef)(projectRoot, changes.base);
    } catch (error) {
      notRead = `the model at the base can't be read: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`;
    }
  }
  const baseElements = [...(model?.elements.values() ?? [])].map(matchable);
  const baseById = new Map(baseElements.map((e) => [e.id, e]));
  const baseByFile = new Map<string, MatchableElement[]>();
  for (const element of baseElements) {
    for (const file of new Set(elementLocations(element).map((l) => l.file))) baseByFile.set(file, [...(baseByFile.get(file) ?? []), element]);
  }
  /** What a model element pairs with code by differs between the base and now (or it is gone). */
  const changedInModel = (element: MatchableElement): boolean => {
    const now = elements.get(element.id);
    return !now || covers(now) !== covers(element);
  };

  // A kept rule decides what code is listed as in the code only, so a changed rules file can change that list by itself.
  const rules = path.relative(codebaseRoot, path.join(projectRoot, "documentation-robotics", PROJECT_RULES_FILE)).split(path.sep).join("/");
  const modelled = [...baseElements, ...elements.values()].flatMap((element) => elementLocations(element).map((l) => l.file));
  changes.readAtBase?.(new Set([...(rules.startsWith("..") ? [] : [rules]), ...changes.changed, ...changes.deleted.keys(), ...modelled]));
  const rulesAtBase = rules.startsWith("..") ? undefined : atBase(rules);
  const rulesChanged = rulesAtBase !== undefined && rulesAtBase !== current(rules);

  /** The paths a file was renamed from in the range. */
  const origins = (file: string): string[] => [...changes.deleted].filter(([, to]) => to === file).map(([from]) => from);
  const inRange = (file: string): boolean => changes.changed.has(file) || changes.deleted.has(file);
  const rangeFiles = (): string[] => [...changes.changed, ...changes.deleted.keys()];

  /** The code side for something the code has now: was it in this file at the base? */
  const hadIn = (file: string, identities: Array<(file: string) => Identity>): Read => {
    // A renamed file is read at the base under the name it had.
    const from = origins(file);
    const renamed = atBase(file) === null && from.length === 1;
    const base = atBase(renamed ? from[0] : file);
    if (base === undefined) return { why: UNREADABLE };
    const now = current(file);
    if (now === undefined) return { why: "the file can't be read" };
    // Not for a renamed file: with the same text, what its path gives (a file-routed route) is still new.
    if (base !== null && !renamed && base === now) return "yes";
    if (base === null) return inRange(file) ? "no" : { why: UNTRACKED };
    for (const identity of identities) {
      const read = identity(file).had(base, now ?? "");
      if (read) return read;
    }
    return { why: CHANGED_FORM };
  };

  /** Something the base's files lack where it is now: a changed or deleted file it left is where it may have moved from. */
  const movedFrom = (files: string[], identities: Array<(file: string) => Identity>): { from: string } | { why: string } | undefined => {
    for (const other of rangeFiles()) {
      if (files.includes(other)) continue;
      const base = atBase(other);
      if (base === undefined) return { why: "a file the range changed can't be read at the base" };
      if (base === null) continue;
      const now = current(other) ?? "";
      if (base === now) continue;
      const left = identities.some((make) => {
        const identity = make(other);
        return base.includes(identity.word) && identity.left(base, now);
      });
      if (left) return { from: other };
    }
    return undefined;
  };

  /** What an entry in the code only names. A route is read as a route: a handler that was there says nothing about it. */
  const inCode = (s: Subject): Array<(file: string) => Identity> => {
    const symbol = s.symbol ?? s.name;
    if (s.route) return [(file) => routeIdentity(cached, file, s.route!)];
    if (!symbol || routeKey(symbol)) return [];
    return [(file) => (s.type.startsWith("testing.") && JS_FILE.test(file) ? testIdentity(cached, file, symbol, s.type) : symbolIdentity(cached, file, symbol, s.type))];
  };

  const routeOf = (element: MatchableElement | undefined, s: Subject): Route | undefined => {
    if (element?.type !== "operation") return undefined;
    const { http_method: method, http_path: routePath } = element.attributes ?? {};
    return method && routePath ? { method: String(method), path: String(routePath) } : s.route;
  };

  /**
   * One place a model element points at: `removed` (the base's code had what it names and the code
   * now lacks it), `found` (the base had it and it is still there), `missing` (the base can't have
   * had it either), `same` (the file is unchanged, and what it holds can't be read), or why not.
   */
  const placeAt = (file: string, symbol: string | undefined, route: Route | undefined, type: string): "removed" | "found" | "missing" | "same" | { why: string } => {
    const base = atBase(file);
    if (base === undefined) return { why: UNREADABLE };
    const now = current(file);
    if (now === undefined) return { why: "the file can't be read" };
    if (base === null) return inRange(file) || now === null ? "missing" : { why: UNTRACKED };
    const byRoute = route && routeIdentity(cached, file, route);
    const bySymbol = symbol && !routeKey(symbol) ? (type.startsWith("testing.") && JS_FILE.test(file) ? testIdentity(cached, file, symbol, type) : symbolIdentity(cached, file, symbol, type)) : undefined;
    // A route's handler being there doesn't say the route was served.
    if (byRoute && byRoute.found(base) === "no") return "missing";
    const identities = [byRoute, bySymbol].filter((i): i is Identity => !!i);
    if (!identities.length) return now === null ? "removed" : now === base ? "found" : { why: "it names a file and no symbol, and the file changed" };
    const had = identities.map((i) => i.found(base));
    if (now === base) return had.every((r) => r === "yes") ? "found" : had.every((r) => r === "no") ? "missing" : "same";
    let unsure: { why: string } | undefined;
    for (const [i, identity] of identities.entries()) {
      const was = had[i];
      if (was === "no") continue;
      if (typeof was === "object") {
        unsure = was;
        continue;
      }
      const is = now === null ? "no" : identity.found(now);
      if (is === "no") return "removed";
      if (typeof is === "object") unsure = is;
    }
    return unsure ?? (had.includes("yes") ? "found" : "missing");
  };

  /**
   * A route none of its files writes out, where the range changed a quoted path that the route's
   * ends with elsewhere: a constant holding it, say.
   */
  const writtenElsewhere = (s: Subject): boolean => {
    const route = s.route!;
    const written = s.files.some((file) => /\.(?:ya?ml|json)$/i.test(file) || routeInSource(cached, file, route.method, route.path).had(current(file) ?? "", current(file) ?? "") !== null);
    if (written) return false;
    const whole = shape(route.path);
    const literals = (file: string, text: string | null | undefined): string =>
      [...(text ? bare(cached, file, text).matchAll(/(["'`])(\/[^"'`\n]+)\1/g) : [])]
        .map((m) => shape(m[2]))
        .filter((part) => part !== "/" && whole.endsWith(part))
        .join();
    return rangeFiles().some((file) => literals(file, atBase(file)) !== literals(file, current(file)));
  };

  /** Why a file the range changed leaves this route's registration in doubt: what it writes of the path differs. */
  const registrationChanged = (route: Route): string | undefined => {
    for (const file of rangeFiles()) {
      const base = atBase(file);
      if (base === undefined) return "a file the range changed can't be read at the base";
      const now = current(file) ?? "";
      if ((base ?? "") !== now && routeIdentity(cached, file, route).touched(base ?? "", now)) return `the range changed what ${file} writes of its route`;
    }
    return undefined;
  };

  /** A router prefix on the way to this route was taken out of a file the range changed. */
  const prefixLost = (route: Route): boolean => {
    const segments = shape(route.path).split("/").filter(Boolean);
    const prefixes = segments.map((_, i) => segments.slice(0, i + 1).join("/")).filter((p) => !p.includes("{}"));
    return rangeFiles().some((file) => {
      const base = atBase(file);
      if (!base) return false;
      const now = current(file) ?? "";
      return prefixes.some((prefix) => {
        const literal = new RegExp(`(["'\`])/?${escape(prefix)}/?\\1`, "g");
        return (bare(cached, file, base).match(literal)?.length ?? 0) > (bare(cached, file, now).match(literal)?.length ?? 0);
      });
    });
  };

  /**
   * Whether the base's model may have covered this code: `yes` when an element that is gone or
   * changed named it, why not when one may have, `no` when nothing suggests it.
   */
  const covered = (s: Subject): Read => {
    const layer = s.type.split(".")[0];
    const files = [...new Set([...s.files, ...s.files.flatMap(origins)])];
    const key = s.route && routeKeyOf(s.route.method, s.route.path);
    const nearby = new Set(files.flatMap((file) => baseByFile.get(file) ?? []));
    // A route served under a prefix is listed without it: an element whose path ends the same way may be it.
    const suffixed = new Set<MatchableElement>();
    if (s.route) {
      const tail = shape(s.route.path);
      for (const element of baseElements) {
        const { http_method: method, http_path: routePath } = element.attributes ?? {};
        if (String(method).toUpperCase() === s.route.method.toUpperCase() && typeof routePath === "string" && shape(routePath).endsWith(tail)) suffixed.add(element);
      }
    }
    let doubt: string | undefined;
    for (const element of new Set([...nearby, ...suffixed])) {
      if (element.layer !== layer) continue;
      const located = elementLocations(element).filter((l) => files.includes(l.file));
      // An element with a route of its own that doesn't end as this one does, or one naming another symbol, can't have covered it.
      const could = s.route && element.attributes?.http_path ? suffixed.has(element) : !located.length || located.some((l) => !l.symbol || !!s.route || lastName(l.symbol) === lastName(s.symbol ?? s.name ?? ""));
      if (changedInModel(element)) {
        const names = (symbol: string): boolean =>
          symbol === s.symbol || symbol === s.name || (!!key && routeKey(symbol) === key) || (layer === "testing" && !!s.name && testTitleMatches(symbol, s.name) !== null);
        if (element.id === s.id || (!!key && routeKeyOf(element.attributes?.http_method, element.attributes?.http_path) === key) || located.some((l) => !!l.symbol && names(l.symbol))) return "yes";
        if (could) doubt ??= "a model element that may have covered it changed in the range";
      } else if (s.files.some(inRange)) {
        const route = routeOf(element, s);
        const lost = elementLocations(element).some((l) => placeAt(l.file, l.symbol, route, `${element.layer}.${element.type}`) === "removed") || (!!route && suffixed.has(element) && prefixLost(route));
        if (lost) doubt ??= "a model element that may have covered it lost its code in the range";
      }
    }
    return doubt ? { why: doubt } : "no";
  };

  const inGraphOnly = (s: Subject): AtBaseMark => {
    const identities = inCode(s);
    const reads = s.files.map((file) => hadIn(file, identities));
    if (!reads.length) return unknown("it names no source file to compare");
    if (!reads.includes("yes")) {
      const unsure = reads.find((r) => typeof r === "object");
      if (unsure) return unknown((unsure as { why: string }).why);
      const moved = movedFrom(s.files, identities);
      return moved ? unknown("from" in moved ? `moved from ${moved.from}?` : moved.why) : ABSENT;
    }
    if (rulesChanged) return unknown("the kept extraction rules changed in the range");
    if (s.route && writtenElsewhere(s)) return unknown("its path is written in another file, which the range changed");
    if (!model) return unknown();
    const was = covered(s);
    return was === "yes" ? ABSENT : was === "no" ? PRESENT : unknown(was.why);
  };

  const inModelOnly = (s: Subject): AtBaseMark => {
    const element = elements.get(s.id);
    const locations = element ? elementLocations(element) : s.files.map((file) => ({ file, symbol: s.symbol }));
    let was: MatchableElement | undefined;
    if (model) {
      // A renamed element keeps its place: one of its type that is gone now, pointing where this one does.
      was = baseById.get(s.id) ?? baseElements.find((e) => !elements.has(e.id) && e.type === element?.type && elementLocations(e).some((l) => locations.some((n) => n.file === l.file && n.symbol === l.symbol)));
      if (!was) return ABSENT;
    }
    const subjectElement = element ?? was;
    const route = routeOf(subjectElement, s);
    const wasRoute = routeOf(was, s);
    const places = [...(was ? elementLocations(was).map((l) => ({ ...l, route: wasRoute })) : []), ...locations.map((l) => ({ ...l, route }))];
    const reads = places.map((l) => placeAt(l.file, l.symbol, l.route, s.type));
    // The range took away code the element names.
    if (reads.includes("removed")) return ABSENT;
    // A route may be registered in a file the element doesn't name. A change there says nothing sure either way.
    if (route && places.length) {
      const changed = registrationChanged(wasRoute ?? route);
      if (changed) return unknown(changed);
    }
    const unsure = reads.find((r) => typeof r === "object") as { why: string } | undefined;
    if (unsure) return unknown(unsure.why);
    if (!was) return unknown(model ? "it names no source file to compare" : undefined);
    if (!elementLocations(was).length) {
      // With nothing to point at it was not compared, except an operation, which is also paired by its route.
      return !locations.length ? unknown("it names no source file to compare") : wasRoute ? unknown("it had no source location at the base") : ABSENT;
    }
    if (element && covers(element) !== covers(was) && reads.some((r) => r === "found" || r === "same")) return unknown("the range changed what the element points at");
    if (wasRoute && prefixLost(wasRoute)) return unknown("a router prefix on its path was changed in the range");
    return PRESENT;
  };

  /** A link the code shows and the model lacks. */
  const linkInGraphOnly = (link: { source: string; predicate: string; target: string }): AtBaseMark => {
    if (model && (!baseById.has(link.source) || !baseById.has(link.target) || model.relationships.has(`${link.source}::${link.predicate}::${link.target}`))) return ABSENT;
    const ends = [link.source, link.target].map((id) => {
      const element = elements.get(id);
      return { element, locations: element ? elementLocations(element) : [] };
    });
    if (ends.some((end) => !end.locations.length)) return unknown("an end names no source file to compare");
    let why: string | undefined;
    for (const { element, locations } of ends) {
      const reads = locations.map(({ file, symbol }) => hadIn(file, inCode({ id: element!.id, type: `${element!.layer}.${element!.type}`, files: [file], ...(symbol ? { symbol } : {}) })));
      // An end is new only when none of its places was there: a place added beside old ones doesn't make the link new.
      if (reads.every((r) => r === "no")) return ABSENT;
      if (!reads.includes("yes")) why = (reads.find((r) => typeof r === "object") as { why: string } | undefined)?.why ?? CHANGED_FORM;
    }
    // Where the model change is what shows the link, the code alone can't say whether the base showed it.
    if (ends.some(({ element }) => model && changedInModel(baseById.get(element!.id)!))) why ??= "an end's model element changed in the range";
    // The call is the source's code: the same file, or the same test case naming the target.
    const target = ends[1].locations.map((l) => l.symbol?.split(".").pop()).filter((n): n is string => !!n);
    const sameCall = ends[0].locations.every(({ file, symbol }) => {
      const base = atBase(file);
      const now = current(file);
      if (base === now) return true;
      if (!base || !now || !symbol || !JS_FILE.test(file) || ends[0].element!.layer !== "testing") return false;
      const block = caseText(cached, file, now, symbol);
      return !!block && block === caseText(cached, file, base, symbol) && target.some((n) => new RegExp(`(?<![\\w$])${escape(n)}(?![\\w$])`).test(block));
    });
    if (why || !sameCall) return unknown(why ?? "the code that makes the link changed in the range");
    return model ? PRESENT : unknown();
  };

  const marks = new Map<string, AtBaseMark>();
  return {
    ...(notRead ? { notRead } : {}),
    mark(list, item: any) {
      if (!COMPARED_LISTS.has(list)) return undefined;
      const s = list === "relationships.in_graph_only" ? undefined : subjectOf(item);
      const key = `${list}|${s ? `${s.id}|${s.files.join(",")}|${s.symbol ?? s.name}` : `${item.source}|${item.predicate}|${item.target}`}`;
      let mark = marks.get(key);
      if (!mark) {
        // With no base file to read, nothing on the code side can be told.
        mark = !changes.fileAtBase ? unknown() : !s ? linkInGraphOnly(item) : list === "in_graph_only" ? inGraphOnly(s) : inModelOnly(s);
        marks.set(key, mark);
      }
      return mark;
    },
  };
}
