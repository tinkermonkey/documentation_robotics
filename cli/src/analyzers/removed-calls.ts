/**
 * Links whose calls a range removed (#2712): a relationship of the model between two elements that
 * name code, where the code of one called the other at the range's base and neither mentions the
 * other now. The base is read from git, not indexed, so both sides are read the same way: from the
 * text of each element's own code.
 *
 * What it can't see is a call made under another name (an alias, a dispatch table, an injected
 * dependency, an event), so a link listed here may hold and one not listed may not. The list is for
 * the agent to check: nothing is staged, and nothing here is drift.
 */

import type * as TS from "typescript";
import { TEST_FILE, withoutComments } from "../core/build-evidence.js";
import { createLinkReader, type CodeRef } from "../core/link-evidence.js";
import { findSymbolDeclaration, isCFamily } from "../core/symbol-declaration.js";
import { testTitleMatches } from "../core/code-matcher.js";
import { parseJsTestCalls, requireTypeScript, scriptKind } from "./cards/js-tests.js";
import { TITLE_SEPARATOR } from "./cards/test-cases.js";
import { DECLARABLE } from "./moved-symbols.js";
import type { CodeChangesResult } from "./code-changes.js";

export interface LinkWithoutCall {
  source: string;
  predicate: string;
  target: string;
  /** A call the base's code had between the two: the caller's `file#symbol` and the name it called. */
  had: { caller: string; callee: string };
  /** The plan the run verifies already deletes the link. */
  plannedDelete?: true;
  /** What still holds the two together that the code graph can't show (a shape held but never named). */
  stillUsed?: string;
}

/** What the code of one symbol calls and names. */
interface Body {
  /** The names it calls, constructs or renders. */
  calls: ReadonlySet<string>;
  /** Every name in it, its own declaration's aside. */
  mentions: ReadonlySet<string>;
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;

/** The names an `import { a as b }` or `const { a: b } = require()` gave another name, by the name used. */
function aliasesOf(ts: typeof TS, source: TS.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (node: TS.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName) out.set(node.name.text, node.propertyName.text);
    if (ts.isBindingElement(node) && node.propertyName && ts.isIdentifier(node.propertyName) && ts.isIdentifier(node.name)) out.set(node.name.text, node.propertyName.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The nodes of a file that are the symbol: its declarations, else the test cases of that title. */
function nodesOf(ts: typeof TS, source: TS.SourceFile, file: string, symbol: string): TS.Node[] {
  const nameOf = (node: TS.Node): string | null => {
    const name = (node as TS.NamedDeclaration).name;
    return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) ? name.text : null;
  };
  const parts = symbol.split(/[.#]/).filter(Boolean);
  const name = parts.pop();
  const owner = parts.pop();
  const is = (node: TS.Node): boolean => {
    const code =
      ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && !!node.body) ||
      ts.isVariableDeclaration(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isAccessor(node);
    if (!code || nameOf(node) !== name) return false;
    if (!owner) return true;
    for (let up = node.parent; up; up = up.parent) if (nameOf(up) === owner) return true;
    return false;
  };
  const lineOf = (pos: number) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const cases = TEST_FILE.test(file)
    ? parseJsTestCalls(ts, file, source.text).filter((c) => c.kind === "case" && [c.title, [...c.suites, c.title].join(TITLE_SEPARATOR)].some((t) => t === symbol || testTitleMatches(symbol, t) !== null))
    : [];
  const declared: TS.Node[] = [];
  const tested: TS.Node[] = [];
  const visit = (node: TS.Node): void => {
    if (DECLARABLE.test(symbol) && is(node)) declared.push(node);
    else if (ts.isCallExpression(node) && cases.some((c) => c.startLine === lineOf(node.getStart()) && c.endLine === lineOf(node.getEnd()))) tested.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return declared.length ? declared : tested;
}

/** The file's own functions by name, and the hooks a test file runs around its cases. */
function localsOf(ts: typeof TS, source: TS.SourceFile): { named: Map<string, TS.Node[]>; hooks: TS.Node[] } {
  const named = new Map<string, TS.Node[]>();
  const hooks: TS.Node[] = [];
  const add = (name: TS.Node | undefined, node: TS.Node) => {
    if (name && ts.isIdentifier(name)) named.set(name.text, [...(named.get(name.text) ?? []), node]);
  };
  const isFunction = (node: TS.Node | undefined) => !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
  const visit = (node: TS.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) add(node.name, node);
    else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && isFunction(node.initializer)) add(node.name, node);
    else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(before|after)(Each|All)?$/.test(node.expression.text)) hooks.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { named, hooks };
}

/**
 * What a symbol's code calls, and what it names, read through the file's own functions and, in a test
 * file, its hooks: a call made in a helper beside it holds the link. `follow` says which of its names
 * lead into one: what it calls, for the call a link rested on; anything it names, for what keeps it.
 */
function scriptBody(source: TS.SourceFile, file: string, symbol: string, follow: "calls" | "mentions"): Body | null {
  const ts = requireTypeScript();
  const nodes = nodesOf(ts, source, file, symbol);
  if (!nodes.length) return null;
  const aliases = aliasesOf(ts, source);
  const calls = new Set<string>();
  const mentions = new Set<string>();
  const add = (into: Set<string>, name: string) => {
    into.add(name);
    const given = aliases.get(name);
    if (given) into.add(given);
  };
  /** The names a callee goes by: `store.save` is a call of `save`, and of `store` (a class's static, a module's function). */
  const called = (expression: TS.Node): void => {
    if (ts.isIdentifier(expression)) add(calls, expression.text);
    else if (ts.isPropertyAccessExpression(expression)) {
      add(calls, expression.name.text);
      if (ts.isIdentifier(expression.expression)) add(calls, expression.expression.text);
    } else if (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression) || ts.isAsExpression(expression)) called(expression.expression);
  };
  const visit = (node: TS.Node, own: TS.Node | undefined): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) called(node.expression);
    else if (ts.isTaggedTemplateExpression(node)) called(node.tag);
    else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) called(node.tagName);
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) && node !== own) add(mentions, node.text);
    ts.forEachChild(node, (child) => visit(child, own));
  };
  for (const node of nodes) visit(node, (node as TS.NamedDeclaration).name);
  const { named, hooks } = localsOf(ts, source);
  const seen = new Set<TS.Node>(nodes);
  const into = (node: TS.Node) => {
    if (seen.has(node)) return;
    seen.add(node);
    visit(node, (node as TS.NamedDeclaration).name);
  };
  if (TEST_FILE.test(file)) hooks.forEach(into);
  // The set grows while it is read, so a helper's helper is followed too.
  for (const name of follow === "calls" ? calls : mentions) named.get(name)?.forEach(into);
  return { calls, mentions };
}

/** Other languages: the declaration's line and the lines indented under it, comments aside. */
function indentedBody(file: string, text: string, symbol: string): Body | null {
  if (!DECLARABLE.test(symbol)) return null;
  const name = symbol.split(".").pop()!;
  const code = withoutComments(file, text);
  const at = findSymbolDeclaration(code, name, { cFamily: isCFamily(file) });
  if (at === null) return null;
  const lines = code.slice(code.lastIndexOf("\n", at) + 1).split("\n");
  const indent = (line: string) => line.length - line.trimStart().length;
  // A line that closes the parameter list, or opens the block, is still the declaration's.
  const end = lines.findIndex((line, i) => i > 0 && !!line.trim() && indent(line) <= indent(lines[0]) && !/^\s*[)\]{}]/.test(line));
  const body = lines.slice(0, end === -1 ? undefined : end).join("\n");
  const own = body.indexOf(name);
  const rest = body.slice(0, own) + body.slice(own + name.length);
  const all = (pattern: RegExp) => new Set(Array.from(rest.matchAll(pattern), (m) => m[1]));
  return { calls: all(/([A-Za-z_$][\w$]*)[ \t]*\(/g), mentions: all(/([A-Za-z_$][\w$]*)/g) };
}

export interface LinksWithoutCallsInput {
  links: ReadonlyArray<{ source: string; predicate: string; target: string }>;
  /** The code an element names in this repository; none for one that names no code. */
  locationsOf: (id: string) => ReadonlyArray<{ file: string; symbol?: string }>;
  changes: Pick<CodeChangesResult, "changed" | "deleted" | "fileAtBase">;
  fileText: (file: string) => string | null | undefined;
  /** Elements the run lists as moved or deleted: their links go with that decision. */
  skip: ReadonlySet<string>;
  /** The codebase root, to read what a kept-up use of a target looks like (link-evidence.ts). */
  root: string;
}

/**
 * The links a call supported at the base and none supports now. Only a link one of whose ends the
 * range changed is read, and only a caller whose code is found both at the base and now.
 */
export function linksWithoutCalls(input: LinksWithoutCallsInput): LinkWithoutCall[] {
  const { changes } = input;
  if (!changes.fileAtBase) return [];
  const renamedFrom = new Map([...changes.deleted].flatMap(([old, to]) => (to ? [[to, old] as const] : [])));
  const pathNow = (file: string) => changes.deleted.get(file) ?? file;
  const touched = (file: string) => changes.changed.has(pathNow(file)) || changes.deleted.has(file);

  const bodies = new Map<string, Body | null>();
  const sources = new Map<string, TS.SourceFile>();
  const parsed = (key: string, path: string, text: string): TS.SourceFile => {
    let source = sources.get(key);
    if (!source) {
      const ts = requireTypeScript();
      sources.set(key, (source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(ts, path))));
    }
    return source;
  };
  const body = (when: "base" | "now", file: string, symbol: string): Body | null => {
    const key = `${when}|${file}#${symbol}`;
    let found = bodies.get(key);
    if (found === undefined) {
      const path = when === "now" ? pathNow(file) : (renamedFrom.get(file) ?? file);
      const text = when === "now" ? input.fileText(path) : changes.fileAtBase!(path);
      if (!text) found = null;
      else found = SCRIPT.test(path) ? scriptBody(parsed(`${when}|${path}`, path, text), path, symbol, when === "base" ? "calls" : "mentions") : indentedBody(path, text, symbol);
      bodies.set(key, found);
    }
    return found;
  };
  /** The names a location's code is called by: none for a route or a test title, which nothing calls. */
  const namesOf = (location: { symbol?: string }): string[] => (location.symbol && DECLARABLE.test(location.symbol) ? [location.symbol.split(".").pop()!] : []);

  const out: Array<LinkWithoutCall & { ends: [CodeRef, CodeRef] }> = [];
  for (const link of input.links) {
    if (link.source === link.target || input.skip.has(link.source) || input.skip.has(link.target)) continue;
    const source = input.locationsOf(link.source);
    const target = input.locationsOf(link.target);
    if (!source.length || !target.length || ![...source, ...target].some((l) => touched(l.file))) continue;
    let had: { from: CodeRef; to: CodeRef; callee: string } | undefined;
    let supported = false;
    // A call supports a link whichever way the link points: `depends-on` runs with it, `serves` against it.
    for (const [callers, callees] of [[source, target], [target, source]] as const) {
      for (const from of callers) {
        if (!from.symbol) continue;
        for (const to of callees) {
          const names = namesOf(to);
          if (!names.length) continue;
          const now = body("now", from.file, from.symbol);
          if (now && names.some((n) => now.mentions.has(n))) supported = true;
          if (had || !now || !touched(from.file)) continue;
          const before = body("base", from.file, from.symbol);
          const callee = names.find((n) => before?.calls.has(n));
          if (callee) had = { from: { file: pathNow(from.file), symbol: from.symbol }, to: { file: pathNow(to.file), symbol: to.symbol! }, callee };
        }
      }
    }
    if (had && !supported) {
      out.push({ source: link.source, predicate: link.predicate, target: link.target, had: { caller: `${had.from.file}#${had.from.symbol}`, callee: had.callee }, ends: [had.from, had.to] });
    }
  }
  addStillUsed(out, input.root);
  return out
    .map(({ ends: _ends, ...link }) => link)
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.predicate.localeCompare(b.predicate));
}

/** The graph's blind spots that the type checker sees (link-evidence.ts): said on the link, which stays listed. */
function addStillUsed(links: Array<LinkWithoutCall & { ends: [CodeRef, CodeRef] }>, root: string): void {
  if (!links.length) return;
  const reader = createLinkReader(root, links.flatMap((l) => l.ends.map((e) => e.file)));
  for (const link of links) {
    const [from, to] = link.ends;
    const use = reader.unnamedUse(from, to);
    if (use) {
      link.stillUsed = `${from.symbol} still uses ${to.symbol} without naming it, at ${from.file}:${use.line} (${use.expression}), which the code graph can't show`;
      continue;
    }
    const factory = TEST_FILE.test(from.file) ? reader.testCase(from, to) : null;
    const made = factory?.found ? factory.factories.find((f) => f.refersToTarget) : undefined;
    if (made) link.stillUsed = `the test calls what ${made.name} (${made.file}) returns, which refers to ${to.symbol}`;
  }
}
