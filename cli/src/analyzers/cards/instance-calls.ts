/**
 * The production method a test's call on an instance reaches (`storage.load()`, #2774). The code graph records no call
 * for one: a test's callback has no node, and the receiver's type is not resolved there. The text says what the
 * receiver is (cards/test-scope.ts), and the graph which class that is and which methods the class has.
 *
 * Only a class's own method counts, and only when one class fits: a name is no evidence by itself.
 */
import type { InstanceCall } from "./test-scope.js";
import type { CardGraph } from "./types.js";

/** A method of a production class. */
export interface InstanceMethod {
  qualifiedName: string;
  name: string;
  file: string;
  /** The files the tests import its class, or the factory that returns one, from; with the names they import there. */
  importedFrom: Map<string, Set<string>>;
}

/** What a test file says of the names its calls use. */
export interface InstanceCaller {
  calls: readonly InstanceCall[];
  /** The name a module exports for the name the file imports it under; undefined for a default import, which names none. */
  exported(local: string): string | undefined;
  /** The files it imports by this module specifier. */
  at(specifier: string): string[];
  /** The production functions the graph says a call spelled this way reaches. */
  reaches(callee: string): Array<{ qualifiedName: string; file: string }>;
}

const NAMES_PER_QUERY = 200;
const ANY_NAME = "*";

const list = (names: readonly string[]): string => `[${names.map((n) => `'${n.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`).join(", ")}]`;

/** The rows of a query asked for some names at a time. */
async function rowsFor(graph: CardGraph, names: Iterable<string>, query: (names: string) => string): Promise<unknown[][]> {
  const all = [...new Set(names)].sort();
  const out: unknown[][] = [];
  for (let i = 0; i < all.length; i += NAMES_PER_QUERY) out.push(...(await graph.rows(query(list(all.slice(i, i + NAMES_PER_QUERY))))));
  return out;
}

/** The class a declared return type names: `Model` for `: Promise<Model | null>`; undefined for anything less plain. */
export function returnedClass(returnType: unknown): string | undefined {
  if (typeof returnType !== "string") return undefined;
  const bare = (t: string) => t.split("|").map((x) => x.trim()).filter((x) => x !== "null" && x !== "undefined").join("|");
  let type = bare(returnType.replace(/^\s*:/, ""));
  const promised = /^Promise<(.*)>$/s.exec(type);
  if (promised) type = bare(promised[1]);
  return /^[A-Z][\w$]*$/.test(type) ? type : undefined;
}

/**
 * For each test file, the method each of its instance calls reaches; a call that reaches none, or that the graph can't
 * tell, is not in the answer. Asks the graph at most three things, each about every file at once.
 */
export async function instanceMethods(graph: CardGraph, callers: ReadonlyMap<string, InstanceCaller>): Promise<Map<InstanceCall, InstanceMethod>> {
  const out = new Map<InstanceCall, InstanceMethod>();
  const all = [...callers.values()].flatMap((c) => c.calls);
  if (!all.length) return out;

  // By class name and method name: `Storage.load` can be a method of two classes of that name.
  const methods = new Map<string, Map<string, InstanceMethod>>();
  for (const [qualifiedName, name, file, parent] of await rowsFor(graph, all.map((c) => c.method), (names) => `MATCH (m:Method) WHERE m.name IN ${names} RETURN m.qualified_name, m.name, m.file_path, m.parent_class`)) {
    if (typeof qualifiedName !== "string" || typeof name !== "string" || typeof file !== "string" || typeof parent !== "string") continue;
    const key = `${parent.slice(parent.lastIndexOf(".") + 1)}.${name}`;
    (methods.get(key) ?? methods.set(key, new Map()).get(key)!).set(qualifiedName, { qualifiedName, name, file, importedFrom: new Map() });
  }
  const methodOf = (cls: string, method: string, files: ReadonlySet<string>): InstanceMethod | undefined => {
    const fit = [...(methods.get(`${cls}.${method}`)?.values() ?? [])].filter((m) => files.has(m.file));
    return fit.length === 1 ? fit[0] : undefined;
  };

  // A factory's class is the one its declared return type names, in its own file or one it imports.
  type Factory = { qualifiedName: string; file: string };
  const factories = new Map<InstanceCall, Factory>();
  for (const { calls, reaches } of callers.values()) {
    for (const call of calls) {
      if (!("factory" in call.of)) continue;
      const reached = new Map(reaches(call.of.factory).map((f) => [f.qualifiedName, f]));
      if (reached.size === 1) factories.set(call, [...reached.values()][0]);
    }
  }
  const returns = new Map<string, string>();
  for (const [qualifiedName, type] of await rowsFor(graph, [...factories.values()].map((f) => f.qualifiedName), (names) => `MATCH (f) WHERE f.qualified_name IN ${names} RETURN f.qualified_name, f.return_type`)) {
    const cls = returnedClass(type);
    if (typeof qualifiedName === "string" && cls) returns.set(qualifiedName, cls);
  }
  const reach = new Map<string, Set<string>>();
  for (const f of factories.values()) if (returns.has(f.qualifiedName)) reach.set(f.file, new Set([f.file]));
  for (const [from, to] of await rowsFor(graph, reach.keys(), (files) => `MATCH (a)-[:IMPORTS]->(b) WHERE a.file_path IN ${files} RETURN a.file_path, b.file_path`)) {
    if (typeof from === "string" && typeof to === "string" && to) reach.get(from)?.add(to);
  }

  const methodOfCall = (call: InstanceCall, { exported, at, reaches }: InstanceCaller): InstanceMethod | undefined => {
    if ("class" in call.of) {
      // Imported through an index file, or as the default, the class is where the graph says its constructor call lands.
      const lands = reaches(call.of.class).map((c) => c.file);
      const name = exported(call.of.class);
      return methodOf(name ?? call.of.class, call.method, new Set(name ? [...at(call.of.from), ...lands] : lands));
    }
    const factory = factories.get(call);
    const cls = factory && returns.get(factory.qualifiedName);
    return cls ? methodOf(cls, call.method, reach.get(factory.file)!) : undefined;
  };
  for (const caller of callers.values()) {
    for (const call of caller.calls) {
      const method = methodOfCall(call, caller);
      if (!method) continue;
      out.set(call, method);
      // A default import is named as each file likes: any name counts.
      const name = caller.exported("class" in call.of ? call.of.class : call.of.factory.split(".")[0]) ?? ANY_NAME;
      for (const file of caller.at(call.of.from)) (method.importedFrom.get(file) ?? method.importedFrom.set(file, new Set()).get(file)!).add(name);
    }
  }
  return out;
}

/** How a test calls a method on a value: `.load(`, `?.load(`, `.load<T>(`. */
const callOf = (name: string): RegExp => new RegExp(`\\.${name.replace(/\$/g, "\\$&")}\\s*(?:<[^()]*>)?\\(`);

/**
 * How many test files that import a method's class, or what the run's own tests get one by (an index file, a factory's
 * file), call a method of that name, for the methods given. A run reads the
 * test files of its own scope only, and a method the whole suite sets up with (`model.saveLayer()`) is not what the one
 * test file in it is about.
 */
export async function testFilesCalling(
  graph: CardGraph,
  methods: Iterable<InstanceMethod>,
  tests: { isTest(file: string): boolean; text(file: string): Promise<string | undefined> }
): Promise<Map<string, number>> {
  const all = [...new Map([...methods].map((m) => [m.qualifiedName, m])).values()];
  const importers = new Map<string, Set<string>>();
  for (const [from, to] of await rowsFor(graph, all.flatMap((m) => [m.file, ...m.importedFrom.keys()]), (files) => `MATCH (a)-[:IMPORTS]->(b) WHERE b.file_path IN ${files} RETURN a.file_path, b.file_path`)) {
    if (typeof from === "string" && typeof to === "string" && tests.isTest(from)) (importers.get(to) ?? importers.set(to, new Set()).get(to)!).add(from);
  }
  const texts = new Map(await Promise.all([...new Set([...importers.values()].flatMap((f) => [...f]))].map(async (f) => [f, await tests.text(f)] as const)));
  const words = new Map<string, Set<string>>();
  const wordsOf = (file: string) => words.get(file) ?? words.set(file, new Set((texts.get(file) ?? "").split(/[^\w$]+/))).get(file)!;
  return new Map(all.map((m) => {
    const called = callOf(m.name);
    const calling = (file: string) => [...(importers.get(file) ?? [])].filter((f) => called.test(texts.get(f) ?? ""));
    // An index file exports other classes too: what imports it counts when it names this one.
    const through = [...m.importedFrom].flatMap(([file, names]) => calling(file).filter((f) => names.has(ANY_NAME) || [...names].some((name) => wordsOf(f).has(name))));
    return [m.qualifiedName, new Set([...calling(m.file), ...through]).size];
  }));
}
