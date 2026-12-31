/**
 * Links whose calls a range removed (#2712): a relationship of the model between two elements that
 * name code, where the code of one called the other at the range's base and does not now. The base is
 * read from git, not indexed, so both sides are read the same way: from the text of each element's own
 * code and of the helpers beside it that the model holds no element for.
 *
 * In JavaScript and TypeScript a method is told apart from another class's method of the same name by
 * its receiver (`this`, the class, a declared or constructed type). Where the receiver can't be told and
 * the base didn't use it, the link is listed and says what still names the method. Other languages are
 * read by their text: a link is listed only when the caller's file no longer names the callee at all.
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
import { parseJsTestCalls, requireTypeScript, scriptKind, type JsTestCall } from "./cards/js-tests.js";
import { TITLE_SEPARATOR } from "./cards/test-cases.js";
import { DECLARABLE, SCRIPT_FILE, fileDeclares, walk } from "./moved-symbols.js";
import type { CodeChangesResult } from "./code-changes.js";

export interface LinkWithoutCall {
  source: string;
  predicate: string;
  target: string;
  /** A call the base's code had between the two: the caller's `file#symbol` and the name it called. */
  callAtBase: { caller: string; callee: string };
  /** The plan the run verifies already deletes the link. */
  plannedDelete?: true;
  /** What may still hold the two together: a use the code graph can't show, or a name that may be the same one. */
  stillUsed?: string;
}

/** One place a symbol's code names something. */
interface Use {
  /** What it is named on: null for a bare name, "this" for `this` / `self`. */
  receiver: string | null;
  called: boolean;
  file: string;
  line: number;
  /** The classes the place is inside, and what they extend. */
  classes: string[];
  /** Read from text that can't tell receivers apart: it counts for any method of the name. */
  own?: true;
}

/** What the code of one symbol names, with what its file says about the names it uses. */
interface Body {
  uses: Map<string, Use[]>;
  /** The declared or constructed type of a variable or property; null when the file gives two. */
  types: ReadonlyMap<string, string | null>;
  /** Names that stand for a whole module. */
  modules: ReadonlySet<string>;
  /** Names taken off an object, so a bare call of one may be its method. */
  destructured: ReadonlySet<string>;
  /** Functions beside it that it names and the model holds an element for: not read as part of it. */
  elementHelpers: ReadonlySet<string>;
}

/** Types whose methods are never a modelled class's. */
const BUILTIN_TYPES: ReadonlySet<string> = new Set(["Array", "Map", "Set", "WeakMap", "WeakSet", "Promise", "Date", "RegExp", "String", "Number", "Object", "URL", "URLSearchParams", "Error", "Buffer"]);

/**
 * Whether a use of `name` is the target's; `owner` is the class of a `Class.method` target. "elsewhere":
 * its receiver is declared as another type, which counts for no call but is named, as that type may be
 * one the target's class implements. A type whose method of that name is an element of its own
 * (`modelled`) is another method.
 */
function classify(use: Use, name: string, owner: string | undefined, body: Body, modelled: (symbol: string) => boolean): "same" | "other" | "elsewhere" | "unknown" {
  const on = use.receiver;
  if (use.own) return "same";
  if (!owner) return on === null || body.modules.has(on) ? "same" : "unknown";
  if (on === null) return body.destructured.has(name) ? "unknown" : "other";
  if (on === "this" || on === "super") return use.classes.length ? (use.classes.includes(owner) ? "same" : "other") : "unknown";
  if (on === owner) return "same";
  const made = /^new ([A-Za-z_$][\w$]*)$/.exec(on)?.[1];
  const type = made ?? body.types.get(on.replace(/^this\./, ""));
  if (type === owner) return "same";
  if (type) return BUILTIN_TYPES.has(type) || modelled(`${type}.${name}`) ? "other" : "elsewhere";
  // A capitalised name with nothing declaring it is another class's static, or another module's object.
  return /^[A-Z][\w$]*$/.test(on) ? "other" : "unknown";
}

// ── JavaScript and TypeScript ────────────────────────────────────────────────

interface ScriptFile {
  source: TS.SourceFile;
  aliases: Map<string, string>;
  types: Map<string, string | null>;
  modules: Set<string>;
  destructured: Set<string>;
  /** The file's own functions by name. */
  named: Map<string, TS.Node[]>;
  /** The hooks a test file runs around its cases. */
  hooks: TS.Node[];
  /** What a symbol can name in the file: read on the first lookup, then kept (#2894). */
  index?: ScriptIndex;
}

function readScript(path: string, text: string): ScriptFile {
  const ts = requireTypeScript();
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(ts, path));
  const file: ScriptFile = { source, aliases: new Map(), types: new Map(), modules: new Set(), destructured: new Set(), named: new Map(), hooks: [] };
  const typed = (name: string, type: string | undefined) => {
    if (!type) return;
    file.types.set(name, file.types.has(name) && file.types.get(name) !== type ? null : type);
  };
  const constructed = (value: TS.Expression | undefined): string | undefined => {
    let at = value;
    while (at && (ts.isAwaitExpression(at) || ts.isParenthesizedExpression(at))) at = at.expression;
    return at && ts.isNewExpression(at) && ts.isIdentifier(at.expression) ? at.expression.text : undefined;
  };
  const referenced = (type: TS.TypeNode | undefined): string | undefined => {
    const one = type && ts.isUnionTypeNode(type) ? type.types.find((t) => ts.isTypeReferenceNode(t)) : type;
    return one && ts.isTypeReferenceNode(one) && ts.isIdentifier(one.typeName) ? one.typeName.text : undefined;
  };
  const isFunction = (node: TS.Node | undefined) => !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
  const add = (name: TS.Node | undefined, node: TS.Node) => {
    if (name && ts.isIdentifier(name)) file.named.set(name.text, [...(file.named.get(name.text) ?? []), node]);
  };
  const read = (node: TS.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName) file.aliases.set(node.name.text, node.propertyName.text);
    else if (ts.isNamespaceImport(node)) file.modules.add(node.name.text);
    else if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      if (ts.isObjectBindingPattern(node.parent)) file.destructured.add(node.name.text);
      if (node.propertyName && ts.isIdentifier(node.propertyName)) file.aliases.set(node.name.text, node.propertyName.text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && /^(await\s+)?(require|import)\s*\(/.test(node.initializer.getText(source))) {
      file.modules.add(node.name.text);
    }
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) && ts.isIdentifier(node.name)) {
      typed(node.name.text, referenced(node.type) ?? constructed((node as TS.VariableDeclaration).initializer));
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      typed(node.left.name.text, constructed(node.right));
    }
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) add(node.name, node);
    else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && isFunction(node.initializer)) add(node.name, node);
    else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(before|after)(Each|All)?$/.test(node.expression.text)) file.hooks.push(node);
  };
  walk(ts, source, read);
  return file;
}

/** A node a symbol can name. `prototypeOf` is there for a CommonJS assignment, which names its class in the text. */
interface Declaration {
  node: TS.Node;
  prototypeOf?: { owner: string | undefined };
}

interface ScriptIndex {
  declarations: Map<string, Declaration[]>;
  /** A test file's cases, and its calls with the lines each spans: what a test's title is looked up in. */
  cases: JsTestCall[];
  calls: Array<{ node: TS.Node; lines: string }>;
}

const nameOf = (ts: typeof TS, node: TS.Node): string | null => {
  const name = (node as TS.NamedDeclaration).name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) ? name.text : null;
};

/**
 * One walk of a file's parsed tree for every symbol looked up in it: parsing or walking it again per symbol
 * took half of a long range's extraction (#2894).
 */
function indexOf(ts: typeof TS, file: ScriptFile, path: string): ScriptIndex {
  if (file.index) return file.index;
  const { source } = file;
  const test = TEST_FILE.test(path);
  const index: ScriptIndex = {
    declarations: new Map(),
    cases: test ? parseJsTestCalls(ts, path, source.text, undefined, source).filter((c) => c.kind === "case") : [],
    calls: [],
  };
  const lineOf = (pos: number) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const record = (name: string, declaration: Declaration) => {
    const known = index.declarations.get(name);
    if (known) known.push(declaration);
    else index.declarations.set(name, [declaration]);
  };
  walk(ts, source, (node) => {
    // CommonJS: `exports.run = function () {}`, `Store.prototype.save = () => {}`.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isFunctionExpression(node.right) || ts.isArrowFunction(node.right))) {
      const assigned = /^(?:(?:module\.)?exports|([A-Za-z_$][\w$]*)\.prototype)\.([A-Za-z_$][\w$]*)$/.exec(node.left.getText(source));
      if (assigned) record(assigned[2], { node, prototypeOf: { owner: assigned[1] } });
      return;
    }
    if (test && ts.isCallExpression(node)) index.calls.push({ node, lines: `${lineOf(node.getStart())}:${lineOf(node.getEnd())}` });
    const code =
      ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && !!node.body) ||
      ts.isVariableDeclaration(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isAccessor(node) ||
      // A type makes no call: reading it says so.
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node);
    const name = code ? nameOf(ts, node) : null;
    if (name !== null) record(name, { node });
  });
  return (file.index = index);
}

/** The nodes of a file that are the symbol: its declarations, else the test cases of that title. */
function nodesOf(file: ScriptFile, path: string, symbol: string): TS.Node[] {
  const ts = requireTypeScript();
  const { declarations, cases, calls } = indexOf(ts, file, path);
  const parts = symbol.split(/[.#]/).filter(Boolean);
  const name = parts.pop();
  const owner = parts.pop();
  const within = (node: TS.Node): boolean => {
    for (let up = node.parent; up; up = up.parent) if (nameOf(ts, up) === owner) return true;
    return false;
  };
  if (name !== undefined && DECLARABLE.test(symbol)) {
    const declared = (declarations.get(name) ?? []).filter((d) => !owner || (d.prototypeOf ? d.prototypeOf.owner === owner : within(d.node)));
    if (declared.length) return declared.map((d) => d.node);
  }
  const titled = cases.filter((c) => [c.title, [...c.suites, c.title].join(TITLE_SEPARATOR)].some((t) => t === symbol || testTitleMatches(symbol, t) !== null));
  if (!titled.length) return [];
  const spans = new Set(titled.map((c) => `${c.startLine}:${c.endLine}`));
  return calls.filter((c) => spans.has(c.lines)).map((c) => c.node);
}

/**
 * What a symbol's code names, read through the file's own functions the model holds no element for
 * and, in a test file, its hooks: a call made in such a helper is the symbol's. `follow` says which
 * of its names lead into one: what it calls, or anything it names.
 */
function scriptBody(file: ScriptFile, path: string, symbol: string, follow: "calls" | "names", isElement: (name: string) => boolean): Body | null {
  const ts = requireTypeScript();
  const nodes = nodesOf(file, path, symbol);
  if (!nodes.length) return null;
  const { source } = file;
  const uses = new Map<string, Use[]>();
  const elementHelpers = new Set<string>();
  const helpers: string[] = [];
  const unwrapped = (node: TS.Node): TS.Node =>
    node.parent && (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent)) ? unwrapped(node.parent) : node;
  const isCalled = (node: TS.Node): boolean => {
    const at = unwrapped(node);
    const up = at.parent;
    if (!up) return false;
    if (ts.isCallExpression(up) || ts.isNewExpression(up)) return up.expression === at;
    if (ts.isTaggedTemplateExpression(up)) return up.tag === at;
    return (ts.isJsxOpeningElement(up) || ts.isJsxSelfClosingElement(up)) && up.tagName === at;
  };
  const classesOf = (node: TS.Node): string[] => {
    for (let up = node.parent; up; up = up.parent) {
      if (ts.isClassDeclaration(up) || ts.isClassExpression(up)) {
        const extended = (up.heritageClauses ?? []).flatMap((h) => h.types.map((t) => t.expression.getText(source)));
        return [...(up.name ? [up.name.text] : []), ...extended];
      }
    }
    return [];
  };
  const record = (node: TS.Node, name: string, receiver: string | null, called: boolean): void => {
    const use: Use = { receiver, called, file: path, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, classes: classesOf(node) };
    for (const known of new Set([name, file.aliases.get(name) ?? name])) uses.set(known, [...(uses.get(known) ?? []), use]);
    // A method of the symbol's own class is beside it, whether called on `this`, the class or an instance.
    const on = receiver?.replace(/^this\./, "").replace(/^new /, "");
    const own = receiver === null || receiver === "this" || use.classes.includes(on!) || use.classes.includes(file.types.get(on!) ?? "");
    if (own && (called || follow === "names")) helpers.push(name);
  };
  /** What a member is named on, as one string: `new X` for a construction, else the text. */
  const receiverOf = (expression: TS.Expression): string => {
    let at = expression;
    while (ts.isParenthesizedExpression(at) || ts.isNonNullExpression(at) || ts.isAsExpression(at) || ts.isAwaitExpression(at)) at = at.expression;
    if (ts.isNewExpression(at) && ts.isIdentifier(at.expression)) return `new ${at.expression.text}`;
    return at.getText(source).replace(/\?\./g, ".").replace(/[\s!]/g, "");
  };
  /** A name that declares, or keys an object, is not a use of anything. */
  const declares = (node: TS.Node): boolean => {
    const up = node.parent as TS.NamedDeclaration & TS.Node;
    if (!up || up.name !== node) return false;
    return !ts.isPropertyAccessExpression(up) && !ts.isShorthandPropertyAssignment(up) && !ts.isJsxOpeningElement(up) && !ts.isJsxSelfClosingElement(up);
  };
  const read = (node: TS.Node): void => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      const up = node.parent;
      if (up && ts.isPropertyAccessExpression(up) && up.name === node) {
        record(node, node.text, receiverOf(up.expression), isCalled(up));
      } else if (!declares(node)) {
        // `Store.open()` uses `Store` too.
        const receiverOfCall = !!up && ts.isPropertyAccessExpression(up) && up.expression === node && isCalled(up);
        record(node, node.text, null, isCalled(node) || receiverOfCall);
      }
    } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      record(node, node.argumentExpression.text, receiverOf(node.expression), isCalled(node));
    }
  };
  const visit = (node: TS.Node) => walk(ts, node, read);
  for (const node of nodes) visit(node);
  const seen = new Set<TS.Node>(nodes);
  const into = (node: TS.Node) => {
    if (seen.has(node)) return;
    seen.add(node);
    visit(node);
  };
  if (TEST_FILE.test(path)) file.hooks.forEach(into);
  // The list grows while it is read, so a helper's helper is followed too.
  for (let i = 0; i < helpers.length; i++) {
    const beside = file.named.get(helpers[i]);
    if (!beside || beside.every((n) => seen.has(n))) continue;
    if (isElement(helpers[i])) elementHelpers.add(helpers[i]);
    else beside.forEach(into);
  }
  return { uses, types: file.types, modules: file.modules, destructured: file.destructured, elementHelpers };
}

// ── Other languages ──────────────────────────────────────────────────────────

/** The text without comments or string literals, lines kept: neither calls anything, and neither ends a block. */
function codeOnly(path: string, text: string): string {
  return withoutComments(path, text).replace(/("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`]*`/g, (s) => s.replace(/[^\n]/g, " "));
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** The line at `at` and the lines indented under it. */
function block(code: string, at: number): { text: string; line: number } {
  const start = code.lastIndexOf("\n", at) + 1;
  const lines = code.slice(start).split("\n");
  // A line that closes the parameter list, or opens the block, is still the declaration's.
  const end = lines.findIndex((line, i) => i > 0 && !!line.trim() && indentOf(line) <= indentOf(lines[0]) && !/^\s*[)\]{}]/.test(line));
  return { text: lines.slice(0, end === -1 ? undefined : end).join("\n"), line: code.slice(0, start).split("\n").length };
}

/** A declaration's block: a method inside its own class, or by its Go receiver. */
function blockOf(path: string, code: string, symbol: string): { text: string; line: number } | null {
  const parts = symbol.split(".");
  const name = parts.pop()!;
  const owner = parts.pop();
  const escaped = name.replace(/\$/g, "\\$");
  const find = (within: string) => findSymbolDeclaration(within, name, { cFamily: isCFamily(path) });
  // Go declares a method outside its type, by its receiver.
  const method = new RegExp(`^func\\s*\\(\\s*(?:\\w+\\s+)?\\*?\\s*${owner ?? "\\w+"}(?:\\[[^\\]]*\\])?\\s*\\)\\s*${escaped}\\s*[(\\[]`, "m").exec(code);
  if (method) return block(code, method.index);
  if (owner) {
    const type = new RegExp(`(?<![\\w$])(?:class|struct|impl|object|interface|trait|module)\\s+${owner}(?![\\w$])`).exec(code);
    if (type) {
      const inside = block(code, type.index);
      const at = find(inside.text);
      if (at === null) return null;
      const found = block(inside.text, at);
      return { text: found.text, line: inside.line + found.line - 1 };
    }
  }
  const at = find(code);
  return at === null ? null : block(code, at);
}

/** A call, with the one name it is made on. */
const CALL = /(?:([A-Za-z_$][\w$]*)(?:\.|::|->|\?\.))?([A-Za-z_$][\w$]*)[ \t]*\(/g;
/** A name that is not the one a keyword declares. */
const NAME = /(?<![\w$])(?<!\b(?:def|func|fn|fun|function|sub|class|struct|trait|interface)[ \t]+)[A-Za-z_$][\w$]*/g;
/**
 * The names a type declaration may give: the word after the keyword, and the one past a second keyword
 * (`record struct`) or an export macro (`class API_EXPORT Repo`). Both, since an all-capitals type name
 * reads like a macro, and a word too many only misses a link.
 */
const TYPE_NAMES = [
  /(?<![\w$])(?:class|struct|record|enum)[ \t]+([A-Za-z_$][\w$]*)/g,
  /(?<![\w$])(?:class|struct|record|enum)(?:[ \t]+(?:class|struct|__declspec\([^)\n]*\)|[A-Z][A-Z0-9_]+))+[ \t]+(?!(?:final|extends|implements|where)\b)([A-Za-z_$][\w$]*)/g,
];
/** Words, then the name: a declaration's header (`public void save(`, `def save(`), unless a word takes a value. */
const HEADER = /^[ \t]*(?:(?!(?:return|await|yield|throw|new|else|case|go|defer|in|not|and|or|if|elif|unless|while|until|with|switch|match|when|print|puts|raise|assert)\b)[\w$<>\[\],.?*&:]+[ \t]+)+(?<!,[ \t]+)$/;
/** A line that only brings names in: `import a.b`, `use a::b`, not a call on something of that name. */
const IMPORT_LINE = /^[ \t]*(?:import|from[ \t]+[\w.]+[ \t]+import|use|#[ \t]*include)[ \t]+[^(=\n]*$/gm;

/** The calls a declaration's own block makes: what a link rested on at the base. */
function blockCalls(path: string, text: string, symbol: string): Body | null {
  if (!DECLARABLE.test(symbol)) return null;
  const root = blockOf(path, codeOnly(path, text), symbol);
  if (!root) return null;
  const uses = new Map<string, Use[]>();
  const self = symbol.split(".").pop()!;
  // Only the declaration's first line can be its own header: `def save` names no call to skip.
  let declared = false;
  // A constructor has no words before its name: a bare name the block declares as a type is not read as a call.
  const types = new Set(TYPE_NAMES.flatMap((pattern) => [...root.text.matchAll(pattern)].map((t) => t[1])));
  for (const m of root.text.matchAll(CALL)) {
    const [, on, name] = m;
    // The symbol's own header, and the headers inside its block, call nothing.
    if (!declared && name === self && !root.text.slice(0, m.index).includes("\n")) {
      declared = true;
      continue;
    }
    if ((!on && types.has(name)) || HEADER.test(root.text.slice(root.text.lastIndexOf("\n", m.index) + 1, m.index))) continue;
    // Without a receiver, or on the object itself, it may be any method of the name.
    const own = !on || /^(self|this|cls)$/.test(on);
    const use: Use = { receiver: own ? null : on, ...(own ? { own: true as const } : {}), called: true, file: path, line: root.line, classes: [] };
    uses.set(name, [...(uses.get(name) ?? []), use]);
  }
  return { uses, types: new Map(), modules: new Set(), destructured: new Set(), elementHelpers: new Set() };
}

/**
 * Every name a file still has, while it declares the symbol: what a link is checked against now. These
 * languages are read by their text alone, so a call moved to a helper, an implicit receiver, a call
 * inside a string or one commented out is not told apart: any of them keeps the link off the list.
 */
function fileNames(path: string, text: string, symbol: string): Body | null {
  if (!DECLARABLE.test(symbol) || !blockOf(path, codeOnly(path, text), symbol)) return null;
  const use: Use = { receiver: null, own: true, called: false, file: path, line: 1, classes: [] };
  const uses = new Map<string, Use[]>();
  for (const [name] of text.replace(IMPORT_LINE, "").matchAll(NAME)) uses.set(name, [use]);
  return { uses, types: new Map(), modules: new Set(), destructured: new Set(), elementHelpers: new Set() };
}

// ── The links ────────────────────────────────────────────────────────────────

interface Location {
  file: string;
  symbol?: string;
}

export interface LinksWithoutCallsInput {
  links: ReadonlyArray<{ source: string; predicate: string; target: string }>;
  /** The code an element named in this repository at the range's base, and names (or moved to) now. */
  locationsOf: (id: string) => { base: readonly Location[]; now: readonly Location[] };
  /** Whether the model holds an element for a function of this name in this file. */
  isElement: (file: string, name: string) => boolean;
  /** Whether the model holds an element for this `Class.method`, in any file. */
  isMethod: (symbol: string) => boolean;
  changes: Pick<CodeChangesResult, "changed" | "deleted" | "fileAtBase">;
  fileText: (file: string) => string | null | undefined;
  /** Elements the run lists as gone, not moved: their links go with that decision. */
  skip: ReadonlySet<string>;
  /** The codebase root, to read what a kept-up use of a target looks like (link-evidence.ts). */
  root: string;
}

export interface LinksWithoutCallsResult {
  links: LinkWithoutCall[];
  /** Symbols of linked elements whose code could not be read, on links no call was found for. */
  notRead: string[];
}

/**
 * The links a call supported at the base and none supports now. Only a link one of whose ends the
 * range changed is read, and only a caller whose code is found both at the base and now.
 */
export function linksWithoutCalls(input: LinksWithoutCallsInput): LinksWithoutCallsResult {
  const { changes } = input;
  if (!changes.fileAtBase) return { links: [], notRead: [] };
  const renamedFrom = new Map([...changes.deleted].flatMap(([old, to]) => (to ? [[to, old] as const] : [])));
  const pathNow = (file: string) => changes.deleted.get(file) ?? file;
  const touched = (file: string) => changes.changed.has(pathNow(file)) || changes.deleted.has(file);

  type When = "base" | "now";
  const texts = new Map<string, string | null>();
  const textOf = (when: When, path: string): string | null => {
    const key = `${when}|${path}`;
    let text = texts.get(key);
    if (text === undefined) texts.set(key, (text = (when === "now" ? input.fileText(path) : changes.fileAtBase!(path)) ?? null));
    return text;
  };
  const scripts = new Map<string, ScriptFile>();
  const bodies = new Map<string, Body | null>();
  /** `follow`: at the base only calls lead into a helper; now, anything the code names does. */
  const body = (when: When, file: string, symbol: string): Body | null => {
    const key = `${when}|${file}#${symbol}`;
    let found = bodies.get(key);
    if (found !== undefined) return found;
    const path = when === "now" ? pathNow(file) : (renamedFrom.get(file) ?? file);
    const text = textOf(when, path);
    const follow = when === "base" ? "calls" : "names";
    const isElement = (name: string) => input.isElement(pathNow(file), name);
    if (!text) found = null;
    else if (SCRIPT_FILE.test(path)) {
      let script = scripts.get(`${when}|${path}`);
      if (!script) scripts.set(`${when}|${path}`, (script = readScript(path, text)));
      found = scriptBody(script, path, symbol, follow, isElement);
    } else {
      found = when === "base" ? blockCalls(path, text, symbol) : fileNames(path, text, symbol);
    }
    bodies.set(key, found);
    return found;
  };

  /** A location's code as something a call names: nothing for a route or a test title, which nothing calls. */
  const callable = (locations: readonly Location[]) =>
    locations.flatMap((l) => {
      if (!l.symbol || !DECLARABLE.test(l.symbol)) return [];
      const parts = l.symbol.split(".");
      return [{ file: l.file, symbol: l.symbol, name: parts[parts.length - 1], owner: parts[parts.length - 2] }];
    });
  const notRead = new Set<string>();
  /** A symbol whose code the reader can't find, though the file has it: for a script file, by declaration; else by name. */
  const unread = (when: When, from: Location): string[] => {
    const path = when === "now" ? pathNow(from.file) : (renamedFrom.get(from.file) ?? from.file);
    const name = from.symbol!.split(".").pop()!;
    const text = DECLARABLE.test(from.symbol!) ? textOf(when, path) : null;
    const there = !!text && (SCRIPT_FILE.test(path) ? fileDeclares(path, text, from.symbol!, "any") : text.includes(name));
    return there ? [`${pathNow(from.file)}#${from.symbol}`] : [];
  };

  const out: Array<LinkWithoutCall & { ends: [CodeRef, CodeRef] }> = [];
  for (const link of input.links) {
    if (link.source === link.target || input.skip.has(link.source) || input.skip.has(link.target)) continue;
    const source = input.locationsOf(link.source);
    const target = input.locationsOf(link.target);
    if (!source.base.length || !target.base.length || ![source.base, source.now, target.base, target.now].some((side) => side.some((l) => touched(l.file)))) continue;
    let had: { caller: string; callee: string; ends: [CodeRef, CodeRef] } | undefined;
    let supported = false;
    const unseen: string[] = [];
    let mayBe: string | undefined;
    // A call supports a link whichever way the link points: `depends-on` runs with it, `serves` against it.
    const atBase = ([[source, target], [target, source]] as const).flatMap(([callers, callees]) => {
      const targets = callable([...callees.base, ...callees.now]);
      if (!targets.length) return [];
      /** The receivers the base called each target on: the same one now is the same call. */
      const receivers = new Set<string>();
      let called: typeof had;
      for (const from of callers.base) {
        if (!from.symbol || !touched(from.file)) continue;
        const before = body("base", from.file, from.symbol);
        if (!before) {
          unseen.push(...unread("base", from));
          continue;
        }
        for (const to of targets) {
          const calls = (before.uses.get(to.name) ?? []).filter((u) => {
            const is = u.called ? classify(u, to.name, to.owner, before, input.isMethod) : "other";
            return is === "same" || is === "unknown";
          });
          if (!calls.length) continue;
          for (const u of calls) receivers.add(`${to.name}|${u.receiver ?? ""}`);
          called ??= { caller: `${pathNow(from.file)}#${from.symbol}`, callee: to.name, ends: [{ file: pathNow(from.file), symbol: from.symbol }, { file: pathNow(to.file), symbol: to.symbol }] };
        }
      }
      return [{ callers, targets, receivers, called }];
    });
    // With no call at the base either way there is nothing for the code now to support: an unchanged file
    // is left unparsed, and a changed one is read only to say it couldn't be (#2894).
    const toSupport = atBase.some((way) => way.called);
    for (const { callers, targets, receivers, called } of atBase) {
      let readNow = false;
      for (const from of callers.now) {
        if (!from.symbol || (!toSupport && !touched(from.file))) continue;
        const now = body("now", from.file, from.symbol);
        if (!now) {
          if (touched(from.file)) unseen.push(...unread("now", from));
          continue;
        }
        readNow = true;
        for (const to of targets) {
          for (const u of now.uses.get(to.name) ?? []) {
            const is = classify(u, to.name, to.owner, now, input.isMethod);
            if (is === "same" || (is === "unknown" && receivers.has(`${to.name}|${u.receiver ?? ""}`))) supported = true;
            else if (is !== "other") {
              const why = is === "unknown" ? "its receiver can't be told" : "its receiver is declared as another type";
              mayBe ??= `${u.receiver ? `${u.receiver}.` : ""}${to.name} at ${u.file}:${u.line} may be ${to.symbol}: ${why}`;
            }
          }
          for (const helper of now.elementHelpers) {
            const through = body("now", from.file, helper);
            if (through && (through.uses.get(to.name) ?? []).some((u) => ["same", "unknown"].includes(classify(u, to.name, to.owner, through, input.isMethod)))) {
              mayBe ??= `${helper}, which ${from.symbol} names and the model holds as an element of its own, names ${to.symbol}: the link may now be through it`;
            }
          }
        }
      }
      // A call that is gone is one seen at the base by a caller still read now.
      if (readNow) had ??= called;
    }
    if (!had) for (const symbol of unseen) notRead.add(symbol);
    if (had && !supported) {
      out.push({ source: link.source, predicate: link.predicate, target: link.target, callAtBase: { caller: had.caller, callee: had.callee }, ...(mayBe ? { stillUsed: mayBe } : {}), ends: had.ends });
    }
  }
  addStillUsed(out, input.root);
  return {
    links: out.map(({ ends: _ends, ...link }) => link).sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.predicate.localeCompare(b.predicate)),
    notRead: [...notRead].sort(),
  };
}

/** The graph's blind spots that the type checker sees (link-evidence.ts): said on the link, which stays listed. */
function addStillUsed(links: Array<LinkWithoutCall & { ends: [CodeRef, CodeRef] }>, root: string): void {
  if (!links.length) return;
  const reader = createLinkReader(root, links.flatMap((l) => l.ends.map((e) => e.file)));
  for (const link of links) {
    const [from, to] = link.ends;
    const use = reader.useOf(from, to);
    if (use.use === "unnamed") {
      link.stillUsed = `${from.symbol} still uses ${to.symbol} without naming it, at ${from.file}:${use.line} (${use.expression}), which the code graph can't show`;
      continue;
    }
    const factory = TEST_FILE.test(from.file) ? reader.testCase(from, to) : null;
    const made = factory?.found ? factory.factories.find((f) => f.refersToTarget) : undefined;
    if (made) link.stillUsed = `the test calls what ${made.name} (${made.file}) returns, which refers to ${to.symbol}`;
  }
}
