/**
 * Whether the difference a codebase_verify drift entry reports was there at the range's merge base
 * (#2315). `since` alone marks an entry by its file, so an old entry in a changed file read as the
 * branch's own; this goes to the thing the entry names.
 *
 * It reads the base's version of the files and the base's model. The base is not indexed, so
 * `present` and `absent` are said only where those two readings settle it, and everything else is
 * `unknown`: a file the thing may have moved from, a form the reading can't follow, a base that
 * can't be read. It never guesses.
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
  changes: Pick<CodeChangesResult, "base" | "changed" | "deleted" | "fileAtBase">;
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
  /** It is not found in the code now. Did the base's text have it? */
  lost(base: string, now: string): Read;
  /** Did the file lose a copy of it, so it may have moved from there? */
  left(base: string, now: string): boolean;
}

/** An identity read by counting: how many times a text declares it, or null when the text can't be read. */
function counted(word: string, count: (text: string) => number | null): Identity {
  return {
    word,
    had(base, now) {
      const n = count(now);
      const m = count(base);
      if (!n || m === null) return { why: CHANGED_FORM };
      if (m === 0) return "no";
      return m >= n ? "yes" : { why: "the file holds more of them than at the base" };
    },
    lost(base, now) {
      const n = count(now);
      const m = count(base);
      if (n === null || m === null) return { why: CHANGED_FORM };
      if (m > 0 && n === 0) return "yes";
      return m === 0 && !base.includes(word) ? "no" : { why: CHANGED_FORM };
    },
    left: (base, now) => (count(base) ?? 0) > (count(now) ?? 0),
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

/** A symbol in source, a table, a manifest's dependency or a name a YAML file declares. */
function symbolIdentity(cached: Cached, file: string, symbol: string, type: string): Identity {
  const last = symbol.split(/[./]/).filter(Boolean).pop() ?? symbol;
  if (DEPENDENCY_MANIFEST_FILE.test(file)) {
    return counted(last, (text) => {
      const listed = manifestLists(file, text, symbol);
      return listed === null ? (text ? null : 0) : listed ? 1 : 0;
    });
  }
  if (/\.sql$/i.test(file) && type.startsWith("data-store.")) {
    const create = new RegExp(`\\bcreate\\s+(?:(?:global|local|temp|temporary|unlogged)\\s+)*table\\s+(?:if\\s+not\\s+exists\\s+)?(?:["\`\\[]?\\w+["\`\\]]?\\.)?["\`\\[]?${escape(last)}(?![\\w$])`, "gi");
    return counted(last, (text) => text.replace(/--[^\n]*/g, "").match(create)?.length ?? 0);
  }
  if (/\.ya?ml$/i.test(file)) {
    const declared = new RegExp(`^\\s*(?:-\\s*)?(?:(?:name|image|container_name):\\s*["']?${escape(symbol)}["']?|["']?${escape(symbol)}["']?:)\\s*(?:#.*)?$`, "gm");
    return counted(last, (text) => text.match(declared)?.length ?? 0);
  }
  const parts = symbol.split(".");
  if (!parts.every((p) => /^[\w$]+$/.test(p)) || parts.length > 2) return counted(last, (text) => (text ? null : 0));
  const [owner, name] = parts.length === 2 ? parts : [undefined, parts[0]];
  const count = (text: string, assignments: boolean): number => (owner && !declarations(cached, file, text, owner, false) ? 0 : declarations(cached, file, text, name, assignments));
  // Keys and assignments count only when nothing declares the name otherwise, chosen by the text that has it.
  const reading = (having: string) => counted(name, (text) => count(text, count(having, false) === 0));
  return {
    word: name,
    had: (base, now) => reading(now).had(base, now),
    lost: (base, now) => reading(base).lost(base, now),
    left: (base, now) => reading(base).left(base, now),
  };
}

/** A route's path as written in code, every way of naming a parameter alike. */
const shape = (p: string): string => routeKey(`GET ${p.replace(/\$\{[^}]*\}|<[^>]*>/g, "{}")}`)?.slice(4) ?? p;

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
const namesMethod = (text: string, method: string): boolean => new RegExp(`\\b${escape(method)}(?:mapping)?\\b`, "i").test(text);

/** A route read from a source file: the lines that quote its path, and the method they name. */
function routeInSource(cached: Cached, file: string, method: string, routePath: string): Identity {
  const wanted = `${method.toUpperCase()} ${shape(routePath)}`;
  const word = shape(routePath).split("/").filter((s) => s && s !== "{}").pop() ?? "/";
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
    return { found, named: found.filter((f) => f.named).length, mentions: code.match(new RegExp(`\\b${escape(method)}\\b`, "gi"))?.length ?? 0 };
  };
  const read = (text: string) => cached(`route|${path.extname(file)}|${wanted}`, text, () => readLines(text));
  return {
    word,
    had(base, now) {
      const is = read(now);
      // The path isn't written in the file (a route named by where the file is): read the handler instead.
      if (!is.found.length) return null;
      const was = read(base);
      if (!was.found.length) return "no";
      if (is.named) {
        if (was.named >= is.named) return "yes";
        return !was.named && was.found.some((f) => f.other) ? "no" : { why: CHANGED_FORM };
      }
      // The method is on another line: the same only when the path's lines and the method's mentions are.
      const same = is.found.some((a) => was.found.some((b) => a.window === b.window)) && is.mentions <= was.mentions;
      return same ? "yes" : { why: CHANGED_FORM };
    },
    lost(base, now) {
      const was = read(base);
      if (was.named && !read(now).named) return "yes";
      return was.found.length ? { why: CHANGED_FORM } : "no";
    },
    left: (base, now) => read(base).found.length > read(now).found.length,
  };
}

/** A route an API description declares. */
function routeInDescription(cached: Cached, file: string, method: string, routePath: string): Identity {
  const wanted = shape(routePath);
  return counted(wanted.split("/").filter((s) => s && s !== "{}").pop() ?? "/", (text) => {
    if (!text) return 0;
    try {
      const doc = cached(`description|${path.extname(file)}`, text, () => (/\.json$/i.test(file) ? JSON.parse(text) : parseYAML(text)) as { paths?: Record<string, Record<string, unknown>> } | null);
      return Object.entries(doc?.paths ?? {}).filter(([p, ops]) => shape(p) === wanted && !!ops && method.toLowerCase() in ops).length;
    } catch {
      return null;
    }
  });
}

const routeIdentity = (cached: Cached, file: string, route: { method: string; path: string }): Identity =>
  (/\.(?:ya?ml|json)$/i.test(file) ? routeInDescription : routeInSource)(cached, file, route.method, route.path);

const JS_FILE = /\.[cm]?[jt]sx?$/i;

function testIdentity(cached: Cached, file: string, title: string): Identity {
  return counted(title.split(TITLE_SEPARATOR).pop()!.replace(/ #\d+$/, ""), (text) => {
    if (!text) return 0;
    const all = testCalls(cached, file, text).names;
    return all.filter((t) => t === title).length || (all.some((t) => testTitleMatches(title, t) !== null) ? 1 : 0);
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
 * The comparison for one codebase_verify call. The base's model is read once, here; files are read as
 * entries ask for them.
 */
export async function readDifferenceAtBase(input: DifferenceAtBaseInput): Promise<DifferenceAtBase> {
  const { changes, codebaseRoot, projectRoot, elements } = input;
  const cached = textCache();
  const texts = new Map<string, string | null | undefined>();
  const atBase = (file: string): string | null | undefined => {
    if (!texts.has(file)) texts.set(file, changes.fileAtBase?.(file));
    return texts.get(file);
  };
  const nowTexts = new Map<string, string | null>();
  const current = (file: string): string | null => {
    let text = nowTexts.get(file);
    if (text === undefined) {
      try {
        text = readFileSync(path.join(codebaseRoot, file), "utf-8");
      } catch {
        text = null;
      }
      nowTexts.set(file, text);
    }
    return text;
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

  // A kept rule decides what code is listed as in the code only, so a changed rules file can change that list by itself.
  const rules = path.relative(codebaseRoot, path.join(projectRoot, "documentation-robotics", PROJECT_RULES_FILE)).split(path.sep).join("/");
  const rulesAtBase = rules.startsWith("..") ? undefined : atBase(rules);
  const rulesChanged = rulesAtBase !== undefined && rulesAtBase !== current(rules);

  /** The paths a file was renamed from in the range. */
  const origins = (file: string): string[] => [...changes.deleted].filter(([, to]) => to === file).map(([from]) => from);
  const inRange = (file: string): boolean => changes.changed.has(file) || changes.deleted.has(file);

  /** The code side for something the code has now: was it in this file at the base? */
  const hadIn = (file: string, identities: Array<(file: string) => Identity>): Read => {
    const base = atBase(file);
    if (base === undefined) return { why: UNREADABLE };
    const now = current(file);
    if (base !== null && base === now) return "yes";
    if (base === null) return inRange(file) ? "no" : { why: UNTRACKED };
    for (const identity of identities) {
      const read = identity(file).had(base, now ?? "");
      if (read) return read;
    }
    return { why: CHANGED_FORM };
  };

  /** Something the base's files lack where it is now: a changed or deleted file it left is where it may have moved from. */
  const movedFrom = (files: string[], identities: Array<(file: string) => Identity>): string | undefined =>
    [...changes.changed, ...changes.deleted.keys()].find((other) => {
      if (files.includes(other)) return false;
      const base = atBase(other);
      if (!base) return false;
      return identities.some((make) => {
        const identity = make(other);
        return base.includes(identity.word) && identity.left(base, current(other) ?? "");
      });
    });

  /** What an entry in the code only names, read the surest way first. */
  const inCode = (s: Subject): Array<(file: string) => Identity> => {
    const symbol = s.symbol ?? s.name;
    if (s.type.startsWith("testing.") && symbol) return [(file) => (JS_FILE.test(file) ? testIdentity(cached, file, symbol) : symbolIdentity(cached, file, symbol, s.type))];
    return [
      ...(s.route ? [(file: string) => routeIdentity(cached, file, s.route!)] : []),
      ...(symbol && !routeKey(symbol) ? [(file: string) => symbolIdentity(cached, file, symbol, s.type)] : []),
    ];
  };

  /** The base's elements that are gone now, or name something else than they did: what a range's model change can uncover. */
  const changedElements = baseElements.filter((element) => {
    const now = elements.get(element.id);
    return !now || covers(now) !== covers(element);
  });

  /** Whether a base element that is gone or changed covered this code. */
  const covered = (s: Subject): Read => {
    const layer = s.type.split(".")[0];
    const files = new Set([...s.files, ...s.files.flatMap(origins)]);
    const key = s.route && routeKeyOf(s.route.method, s.route.path);
    let unsure = false;
    for (const element of changedElements) {
      if (element.layer !== layer) continue;
      const located = elementLocations(element).filter((l) => files.has(l.file));
      const names = (symbol: string): boolean =>
        symbol === s.symbol || symbol === s.name || (!!key && routeKey(symbol) === key) || (layer === "testing" && !!s.name && testTitleMatches(symbol, s.name) !== null);
      if (element.id === s.id || (!!key && routeKeyOf(element.attributes?.http_method, element.attributes?.http_path) === key) || located.some((l) => !!l.symbol && names(l.symbol))) return "yes";
      unsure ||= located.some((l) => !l.symbol);
    }
    return unsure ? { why: "a model element for this whole file changed in the range" } : "no";
  };

  const inGraphOnly = (s: Subject): AtBaseMark => {
    const identities = inCode(s);
    const reads = s.files.map((file) => hadIn(file, identities));
    if (!reads.length) return unknown("it names no source file to compare");
    if (!reads.includes("yes")) {
      const unsure = reads.find((r) => typeof r === "object");
      if (unsure) return unknown((unsure as { why: string }).why);
      const from = movedFrom(s.files, identities);
      return from ? unknown(`moved from ${from}?`) : ABSENT;
    }
    if (rulesChanged) return unknown("the kept extraction rules changed in the range");
    if (!model) return unknown();
    const was = covered(s);
    return was === "yes" ? ABSENT : was === "no" ? PRESENT : unknown(was.why);
  };

  /** The code side for something a model element points at and the code lacks now: did the base's code have it there? */
  const lostFrom = (file: string, symbol: string | undefined, element: MatchableElement | undefined, s: Subject): Read => {
    const base = atBase(file);
    if (base === undefined) return { why: UNREADABLE };
    const now = current(file);
    if (base === now) return "no";
    if (base === null) return inRange(file) ? "no" : { why: UNTRACKED };
    const route =
      s.type === "api.operation"
        ? element?.attributes?.http_method && element.attributes.http_path
          ? { method: String(element.attributes.http_method), path: String(element.attributes.http_path) }
          : s.route
        : undefined;
    const identities = [
      ...(route ? [routeIdentity(cached, file, route)] : []),
      ...(symbol && !routeKey(symbol) ? [s.type.startsWith("testing.") && JS_FILE.test(file) ? testIdentity(cached, file, symbol) : symbolIdentity(cached, file, symbol, s.type)] : []),
    ];
    if (!identities.length) return now === null ? "yes" : { why: "it names a file and no symbol, and the file changed" };
    const reads = identities.map((i) => i.lost(base, now ?? ""));
    if (reads.includes("yes")) return "yes";
    return reads.find((r) => typeof r === "object") ?? "no";
  };

  const inModelOnly = (s: Subject): AtBaseMark => {
    const element = elements.get(s.id);
    const locations = element ? elementLocations(element) : s.files.map((file) => ({ file, symbol: s.symbol }));
    if (model) {
      const points = (e: MatchableElement, file: string, symbol: string | undefined): boolean => {
        const files = [file, ...origins(file)];
        return elementLocations(e).some((l) => files.includes(l.file) && l.symbol === symbol);
      };
      const was = baseById.get(s.id) ?? baseElements.find((e) => e.type === element?.type && locations.some((l) => points(e, l.file, l.symbol)));
      // The element, or where it points, is new to the model: the base had no such difference.
      if (!was || locations.some((l) => !points(was, l.file, l.symbol))) return ABSENT;
    }
    if (!locations.length) return unknown(model ? "it names no source file to compare" : undefined);
    const reads = locations.map((l) => lostFrom(l.file, l.symbol, element, s));
    if (reads.includes("yes")) return ABSENT;
    const unsure = reads.find((r) => typeof r === "object") as { why: string } | undefined;
    if (unsure) return unknown(unsure.why);
    return model ? PRESENT : unknown();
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
      for (const { file, symbol } of locations) {
        const s: Subject = { id: element!.id, type: `${element!.layer}.${element!.type}`, files: [file], ...(symbol ? { symbol } : {}) };
        const read = hadIn(file, inCode(s));
        if (read === "no") return ABSENT;
        if (read !== "yes") why = read.why;
      }
    }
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
