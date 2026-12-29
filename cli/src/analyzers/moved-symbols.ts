/**
 * Where code a range moved went (#2381): the files of the range that declare a symbol now and did not
 * at its base. A declaration is read from the text, so an import or a re-export left behind in the old
 * file is not one. Evidence for the agent: nothing is matched on it.
 */

import type * as TS from "typescript";
import { TEST_FILE, withoutComments } from "../core/build-evidence.js";
import { findSymbolDeclaration, isCFamily } from "../core/symbol-declaration.js";
import { requireTypeScript, scriptKind } from "./cards/js-tests.js";
import type { CodeChangesResult } from "./code-changes.js";

/** A name, or a dotted one (`Store.save`): what can be looked for as a declaration. A route or a test title can't. */
export const DECLARABLE = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

/** The files read with the TypeScript parser. */
export const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i;

/** Test files of the languages {@link TEST_FILE} doesn't name. */
const MORE_TEST_FILES = /(^|\/)[^/]*(Test|Tests)\.(java|kt|cs|swift|php)$|_(test|spec)\.rb$/;
const isTest = (file: string) => TEST_FILE.test(file) || MORE_TEST_FILES.test(file);

/**
 * How far into a file a declaration counts. `top`: the file's own declarations and their members, the
 * most that says code is now here. `any`: at any depth, the most that says a file already had it or
 * still does.
 */
export type DeclarationScope = "top" | "any";

type Declarations = Record<DeclarationScope, Set<string>>;

/** Passed on rather than declared: an import by `require`, or a binding that only takes a name from elsewhere. */
function passesOn(ts: typeof TS, name: string, initializer: TS.Expression, destructured: boolean): boolean {
  let value: TS.Expression = initializer;
  while (ts.isAwaitExpression(value) || ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
  if (ts.isCallExpression(value)) return value.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(value.expression) && value.expression.text === "require");
  if (ts.isIdentifier(value)) return destructured || value.text === name;
  if (ts.isPropertyAccessExpression(value)) return destructured || value.name.text === name;
  return false;
}

function scriptDeclarations(file: string, text: string): Declarations {
  const ts = requireTypeScript();
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const found: Declarations = { top: new Set(), any: new Set() };
  const add = (name: string, top: boolean) => {
    found.any.add(name);
    if (top) found.top.add(name);
  };
  /** A member is known as `Owner.member`; by its bare name it only says the file may have it. */
  const member = (owner: string | undefined, name: string, top: boolean) => {
    found.any.add(name);
    if (owner) add(`${owner}.${name}`, top);
  };
  const nameOf = (node: TS.Node | undefined): string | null =>
    node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isPrivateIdentifier(node)) ? node.text : null;
  const isFunction = (node: TS.Node | undefined): boolean => !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node));

  /** The members of an object a top-level name or an export holds: its functions are declared there, a value it passes on is not. */
  const objectMembers = (object: TS.ObjectLiteralExpression, owner: string | undefined, top: boolean) => {
    for (const p of object.properties) {
      const name = nameOf(p.name);
      if (name) {
        if (ts.isMethodDeclaration(p) || ts.isAccessor(p) || (ts.isPropertyAssignment(p) && isFunction(p.initializer))) {
          member(owner, name, top);
          if (!owner) add(name, top);
        } else if (ts.isPropertyAssignment(p) && !passesOn(ts, name, p.initializer, false) && owner) add(`${owner}.${name}`, top);
      }
      ts.forEachChild(p, (child) => visit(child, false));
    }
  };

  const visit = (node: TS.Node, top: boolean): void => {
    if (ts.isFunctionDeclaration(node)) {
      if (node.name) add(node.name.text, top);
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const owner = node.name?.text ?? (ts.isVariableDeclaration(node.parent) ? (nameOf(node.parent.name) ?? undefined) : undefined);
      if (node.name) add(node.name.text, top);
      for (const m of node.members) {
        const name = ts.isConstructorDeclaration(m) ? "constructor" : nameOf(m.name);
        if (name) member(owner, name, top);
        ts.forEachChild(m, (child) => visit(child, false));
      }
      return;
    } else if (ts.isInterfaceDeclaration(node)) {
      add(node.name.text, top);
      for (const m of node.members) {
        const name = nameOf(m.name);
        if (name) found.any.add(`${node.name.text}.${name}`);
      }
      return;
    } else if (ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) add(node.name.text, top);
    else if (ts.isModuleDeclaration(node)) {
      if (nameOf(node.name)) add(nameOf(node.name)!, top);
      if (node.body) ts.forEachChild(node.body, (child) => visit(child, top));
      return;
    } else if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          if (!d.initializer || !passesOn(ts, d.name.text, d.initializer, false)) add(d.name.text, top);
          if (d.initializer && ts.isObjectLiteralExpression(d.initializer)) objectMembers(d.initializer, d.name.text, top);
          else if (d.initializer) visit(d.initializer, false);
        } else {
          for (const e of d.name.elements) {
            if (ts.isBindingElement(e) && ts.isIdentifier(e.name) && !(d.initializer && passesOn(ts, e.name.text, d.initializer, true))) add(e.name.text, top);
          }
          if (d.initializer) visit(d.initializer, false);
        }
      }
      return;
    } else if (ts.isExportAssignment(node) && ts.isObjectLiteralExpression(node.expression)) {
      objectMembers(node.expression, undefined, top);
      return;
    } else if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression) && node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      // CommonJS declares by assigning a function or a class to an export; assigning a name to one passes it on.
      const { left, right } = node.expression;
      const target = left.getText(source);
      const exported = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(target)?.[1];
      const proto = /^([A-Za-z_$][\w$]*)\.prototype\.([A-Za-z_$][\w$]*)$/.exec(target);
      if (exported && isFunction(right)) add(exported, top);
      else if (proto && isFunction(right)) member(proto[1], proto[2], top);
      else if (target === "module.exports" && ts.isObjectLiteralExpression(right)) {
        objectMembers(right, undefined, top);
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, false));
  };
  ts.forEachChild(source, (child) => visit(child, true));
  return found;
}

/** A range's texts are asked for once per symbol that left a file: each is parsed once. */
const parsed = new Map<string, { text: string; found: Declarations }>();
/** How many files' declarations are kept: the server lives on, and each entry holds its file's text. */
const PARSED_KEPT = 64;

/** Visits a node and all under it, parents first, without recursing on the depth of the code. */
export function walk(ts: typeof TS, root: TS.Node, visit: (node: TS.Node) => void): void {
  const stack: TS.Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    visit(node);
    const from = stack.length;
    ts.forEachChild(node, (child) => void stack.push(child));
    // Reversed, so they come off the stack in source order.
    for (let i = from, j = stack.length - 1; i < j; i++, j--) [stack[i], stack[j]] = [stack[j], stack[i]];
  }
}

/**
 * Whether a file's text declares a symbol, a dotted one as the member of its owner. Outside JS and TS
 * the text is scanned for each part, and the scope is not told apart.
 */
export function fileDeclares(file: string, text: string, symbol: string, scope: DeclarationScope): boolean {
  const parts = symbol.split(".");
  if (!parts.every((part) => text.includes(part))) return false;
  if (SCRIPT_FILE.test(file)) {
    const key = `${file}\n${text.length}`;
    let known = parsed.get(key);
    if (known?.text !== text) {
      try {
        known = { text, found: scriptDeclarations(file, text) };
      } catch (error) {
        // Generated code can nest deeper than the stack: read such a file as text.
        if (!(error instanceof RangeError)) throw error;
        return scanned(file, text, parts, scope);
      }
      if (parsed.size >= PARSED_KEPT) parsed.delete(parsed.keys().next().value!);
      parsed.set(key, known);
    }
    return known.found[scope].has(parts.slice(-2).join("."));
  }
  return scanned(file, text, parts, scope);
}

function scanned(file: string, text: string, parts: string[], scope: DeclarationScope): boolean {
  const code = withoutComments(file, text);
  return parts.every((part) => findSymbolDeclaration(code, part, { assignments: scope === "any", cFamily: isCFamily(file) }) !== null);
}

export interface DeclaredNowInput {
  changes: Pick<CodeChangesResult, "changed" | "deleted" | "fileAtBase">;
  fileText?: (file: string) => string | null | undefined;
  /** The symbols the graph lists in each file, for the languages this reads by scanning. */
  fileSymbols: ReadonlyMap<string, ReadonlySet<string>>;
  /** For a plan made from a saved run: whether it holds a file's text at the base. */
  holdsBase?: (file: string) => boolean;
}

/**
 * The range's files, other than `from`, that declare `symbol` now and did not at the base: a new file,
 * or one the range added it to. A file that had it before is another symbol of the same name. A test's
 * helper is not where source code went.
 */
export function declaredNowIn(symbol: string, from: string, input: DeclaredNowInput): string[] {
  const { changes, fileText } = input;
  if (!changes.fileAtBase || !DECLARABLE.test(symbol)) return [];
  const renamedFrom = new Map([...changes.deleted].flatMap(([old, to]) => (to ? [[to, old] as const] : [])));
  const name = new RegExp(`(?<![\\w$])${symbol.split(".").pop()!.replace(/\$/g, "\\$")}(?![\\w$])`);
  return [...changes.changed]
    .filter((file) => {
      if (file === from || (isTest(file) && !isTest(from))) return false;
      const script = SCRIPT_FILE.test(file);
      const listed = !script && input.fileSymbols.get(file)?.has(symbol);
      const now = listed ? null : fileText?.(file);
      if (!listed && (!now || !fileDeclares(file, now, symbol, "top"))) return false;
      const old = renamedFrom.get(file) ?? file;
      if (input.holdsBase && !input.holdsBase(old)) return false;
      const before = changes.fileAtBase!(old);
      if (!before) return true;
      if (fileDeclares(file, before, symbol, "any")) return false;
      // The graph lists it and the scan can't see its form of declaration: any mention at the base may have been it.
      return !(listed && name.test(before));
    })
    .sort();
}
