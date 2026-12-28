/**
 * What TypeScript and JavaScript show of a link the code graph could not have shown (#2707, #2713, #2729).
 *
 * The graph records a use of a type where the code names it, and a call where the code names the
 * callee. A function that builds a data shape as an object literal, or holds one as an inferred
 * result, names nothing, and a name inside a closure is recorded as the closure's use; a test that
 * calls what a factory returns names no callee either. The compiler's type checker sees all three.
 * What it finds is evidence for the agent to read, never a match by itself.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import type * as TS from "typescript";
import { parseJsTestCalls, requireTypeScript } from "../analyzers/cards/js-tests.js";
import { TITLE_SEPARATOR } from "../analyzers/cards/test-cases.js";
import { testTitleMatches } from "./code-matcher.js";

/** A code location: the file, relative to the root, and the symbol in it. */
export interface CodeRef {
  file: string;
  symbol: string;
}

/** Where a function holds a data shape without the code graph seeing it use it. */
export interface UnnamedUse {
  line: number;
  /** The expression that holds it, or the name that the closure reads. */
  expression: string;
  /** The named function inside this one that names the shape, when only closures do. */
  closure?: string;
}

/** A call, in a test case or a helper it uses, of what another function returned. */
export interface FactoryCall {
  /** The factory's name and the file that declares it, relative to the root. */
  name: string;
  file: string;
  /** The line of the call in the test file. */
  line: number;
  /** Whether the factory's own code refers to the target. */
  refersToTarget: boolean;
}

/** What a test case's text shows of a target. */
export type TestCaseReading =
  /** The file has no test case with the title. */
  | { found: false }
  | {
      found: true;
      /** The first line of the test file where the case, or a helper of it in that file, refers to the target. */
      refersAt: number | null;
      factories: FactoryCall[];
    };

export interface LinkReader {
  /**
   * Where `fn`'s code holds the shape without naming it, or names it only inside a closure. Null when
   * it names it itself (the graph could show that), holds none, or either can't be read as
   * TypeScript or JavaScript.
   */
  unnamedUse(fn: CodeRef, shape: CodeRef): UnnamedUse | null;
  /** What the test case at `test` shows of `target`; null when the file can't be read as a test file. */
  testCase(test: CodeRef, target: CodeRef | null): TestCaseReading | null;
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;
/** How far into a type's unions and type arguments the shape is looked for: `Promise<Array<Shape | null>>`. */
const TYPE_DEPTH = 4;
const EXPRESSION_SHOWN = 60;

/** A reader over `files` (relative to `root`): one type-checked program for each tsconfig among them. */
export function createLinkReader(root: string, files: string[]): LinkReader {
  const ts = requireTypeScript();
  const base = path.resolve(root);
  const absolute = (file: string) => path.resolve(base, file);
  const relative = (file: string) => path.relative(base, file).split(path.sep).join("/");
  const inside = (file: string) => {
    const rel = path.relative(base, file);
    return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  };

  const configOf = (file: string): string => {
    for (let dir = path.dirname(file); dir === base || inside(dir); dir = path.dirname(dir)) {
      const config = path.join(dir, "tsconfig.json");
      if (existsSync(config)) return config;
    }
    return "";
  };
  const roots = new Map<string, string[]>();
  for (const file of new Set(files.map(absolute))) {
    if (!SCRIPT.test(file) || !inside(file) || !existsSync(file)) continue;
    const config = configOf(file);
    roots.set(config, [...(roots.get(config) ?? []), file]);
  }

  const optionsOf = (config: string): TS.CompilerOptions => {
    let own: TS.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve };
    if (config) {
      const read = ts.readConfigFile(config, ts.sys.readFile);
      // Only the options are wanted: the files its `include` would list are not scanned for.
      if (!read.error) own = ts.parseJsonConfigFileContent(read.config, { ...ts.sys, readDirectory: () => [] }, path.dirname(config)).options;
    }
    return { ...own, noEmit: true, skipLibCheck: true, allowJs: true, types: [] };
  };
  const programs = new Map<string, TS.Program>();
  const open = (file: string): { program: TS.Program; source: TS.SourceFile; checker: TS.TypeChecker } | null => {
    const abs = absolute(file);
    for (const [config, names] of roots) {
      if (!names.includes(abs)) continue;
      let program = programs.get(config);
      if (!program) programs.set(config, (program = ts.createProgram(names, optionsOf(config))));
      const source = program.getSourceFile(abs);
      return source ? { program, source, checker: program.getTypeChecker() } : null;
    }
    return null;
  };

  const lineOf = (node: TS.Node) => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const nameOf = (node: TS.Node): string | null => {
    const name = (node as TS.NamedDeclaration).name;
    return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) ? name.text : null;
  };
  /** Whether a declaration is the symbol, `run` or `Store.save`: its name, and the owner among what holds it. */
  const declaresSymbol = (node: TS.Node, symbol: string): boolean => {
    const parts = symbol.split(/[.#]/).filter(Boolean);
    const name = parts.pop();
    if (!name || nameOf(node) !== name) return false;
    const owner = parts.pop();
    if (!owner) return true;
    for (let up = node.parent; up; up = up.parent) if (nameOf(up) === owner) return true;
    return false;
  };
  /** The outermost declaration of the symbol in the file that `accept`s. */
  const declarationOf = <T extends TS.Node>(source: TS.SourceFile, symbol: string, accept: (node: TS.Node) => node is T): T | null => {
    let level: TS.Node[] = [source];
    while (level.length) {
      const next: TS.Node[] = [];
      for (const node of level) {
        if (accept(node) && declaresSymbol(node, symbol)) return node;
        ts.forEachChild(node, (child) => void next.push(child));
      }
      level = next;
    }
    return null;
  };
  const isCode = (node: TS.Node): node is TS.Declaration =>
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isAccessor(node);
  const isShape = (node: TS.Node): node is TS.InterfaceDeclaration | TS.TypeAliasDeclaration | TS.EnumDeclaration | TS.ClassDeclaration =>
    ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isClassDeclaration(node);

  /** The symbol an identifier stands for, through imports and `{ name }` shorthand. */
  const symbolAt = (checker: TS.TypeChecker, node: TS.Node): TS.Symbol | undefined => {
    const symbol =
      ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };

  const unnamedUse = (fn: CodeRef, shape: CodeRef): UnnamedUse | null => {
    const from = open(fn.file);
    if (!from || !SCRIPT.test(shape.file)) return null;
    const { checker, program } = from;
    // The shape as the function's own program has it: a file it imports, or one read beside it.
    const to = program.getSourceFile(absolute(shape.file));
    const declared = to && declarationOf(to, shape.symbol, isShape);
    const code = declarationOf(from.source, fn.symbol, isCode);
    if (!declared?.name || !code) return null;
    const wanted = checker.getSymbolAtLocation(declared.name);
    if (!wanted) return null;

    const holds = (type: TS.Type | undefined, depth = 0): boolean => {
      if (!type || depth > TYPE_DEPTH) return false;
      if (type.aliasSymbol === wanted || type.symbol === wanted) return true;
      if (type.isUnionOrIntersection() && type.types.some((t) => holds(t, depth + 1))) return true;
      const args = [...(type.aliasTypeArguments ?? [])];
      if (type.flags & ts.TypeFlags.Object && (type as TS.ObjectType).objectFlags & ts.ObjectFlags.Reference) {
        args.push(...checker.getTypeArguments(type as TS.TypeReference));
      }
      return args.some((t) => holds(t, depth + 1));
    };
    let named = false;
    let use: UnnamedUse | null = null;
    let inClosure: UnnamedUse | null = null;
    /** The name the graph knows a function inside `code` by: it gets the uses written in it. */
    const closureName = (node: TS.Node): string | null => {
      if (node === code || (ts.isVariableDeclaration(code) && node === code.initializer)) return null;
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return nameOf(node);
      return (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent) ? nameOf(node.parent) : null;
    };
    const visit = (node: TS.Node, closure: string | null): void => {
      if (named) return;
      closure = closureName(node) ?? closure;
      if (ts.isIdentifier(node) && symbolAt(checker, node) === wanted) {
        if (!closure) named = true;
        else inClosure ??= { line: lineOf(node), expression: node.text, closure };
        return;
      }
      if (!use && ts.isExpression(node)) {
        // A literal takes its type from where it goes: an object pushed onto a list of the shape.
        const literal = ts.isObjectLiteralExpression(node) || ts.isStringLiteral(node) || ts.isArrayLiteralExpression(node);
        if (holds(checker.getTypeAtLocation(node)) || (literal && holds(checker.getContextualType(node)))) {
          const text = node.getText().replace(/\s+/g, " ");
          use = { line: lineOf(node), expression: text.length > EXPRESSION_SHOWN ? `${text.slice(0, EXPRESSION_SHOWN)}…` : text };
        }
      }
      ts.forEachChild(node, (child) => visit(child, closure));
    };
    visit(code, null);
    return named ? null : (inClosure ?? use);
  };

  const testCase = (test: CodeRef, target: CodeRef | null): TestCaseReading | null => {
    const opened = open(test.file);
    if (!opened) return null;
    const { source, checker } = opened;
    const cases = parseJsTestCalls(ts, source.fileName, source.text).filter(
      (c) => c.kind === "case" && [c.title, [...c.suites, c.title].join(TITLE_SEPARATOR)].some((title) => title === test.symbol || testTitleMatches(test.symbol, title) !== null)
    );
    if (cases.length === 0) return { found: false };

    const nodes: TS.Node[] = [];
    /** What each variable of the test file is assigned after its declaration (`handler = createX()` in a hook). */
    const assigned = new Map<TS.Symbol, TS.Expression>();
    const endLine = (node: TS.Node) => source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const find = (node: TS.Node): void => {
      if (ts.isCallExpression(node) && cases.some((c) => c.startLine === lineOf(node) && c.endLine === endLine(node))) nodes.push(node);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        const symbol = checker.getSymbolAtLocation(node.left);
        if (symbol) assigned.set(symbol, node.right);
      }
      ts.forEachChild(node, find);
    };
    find(source);

    const inTarget = (declaration: TS.Declaration) =>
      !!target && path.resolve(declaration.getSourceFile().fileName) === absolute(target.file) && declaresSymbol(declaration, target.symbol);
    const refersTo = (node: TS.Node): boolean =>
      (ts.isIdentifier(node) && !!symbolAt(checker, node)?.declarations?.some(inTarget)) || !!ts.forEachChild(node, (child) => refersTo(child) || undefined);
    /** The expression without what only wraps it: parentheses, `await`, `!`, `as`. */
    const bare = (node: TS.Expression): TS.Expression =>
      ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) ? bare(node.expression) : node;
    /** The call whose result `node` is: `create()`, or a variable that holds what `create()` returned. */
    const madeBy = (node: TS.Expression): TS.CallExpression | null => {
      const inner = bare(node);
      if (ts.isCallExpression(inner)) return inner;
      if (!ts.isIdentifier(inner)) return null;
      const symbol = checker.getSymbolAtLocation(inner);
      let declaration: TS.Node | undefined = symbol?.declarations?.[0];
      if (declaration?.getSourceFile() !== source) return null;
      while (declaration && ts.isBindingElement(declaration)) declaration = declaration.parent.parent;
      const value = (declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined) ?? (symbol && assigned.get(symbol));
      const call = value && bare(value);
      return call && ts.isCallExpression(call) ? call : null;
    };

    let refersAt: number | null = null;
    const factories: FactoryCall[] = [];
    const visited = new Set<TS.Node>(nodes);
    const follow = (node: TS.Node): void => {
      if (ts.isIdentifier(node)) {
        for (const declaration of symbolAt(checker, node)?.declarations ?? []) {
          if (inTarget(declaration)) refersAt ??= lineOf(node);
          // A helper of the test file: what it does, the case does.
          const helper =
            declaration.getSourceFile() === source &&
            (ts.isFunctionDeclaration(declaration) ||
              (ts.isVariableDeclaration(declaration) && !!declaration.initializer && ts.isFunctionLike(declaration.initializer)));
          if (helper && !visited.has(declaration)) {
            visited.add(declaration);
            nodes.push(declaration);
          }
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = bare(node.expression);
        const made = madeBy(ts.isPropertyAccessExpression(callee) ? callee.expression : callee);
        const factory = made && bare(made.expression);
        const id = factory && (ts.isPropertyAccessExpression(factory) ? factory.name : factory);
        const declaration = id && ts.isIdentifier(id) ? symbolAt(checker, id)?.declarations?.[0] : undefined;
        const file = declaration?.getSourceFile().fileName;
        // A factory of the project: not the test file's own helpers (followed above), nor a library's.
        if (declaration && file && file !== source.fileName && inside(file) && !file.includes("/node_modules/")) {
          const name = (id as TS.Identifier).text;
          if (!factories.some((f) => f.name === name && f.file === relative(file))) {
            factories.push({ name, file: relative(file), line: lineOf(node), refersToTarget: refersTo(declaration) });
          }
        }
      }
      ts.forEachChild(node, follow);
    };
    for (let i = 0; i < nodes.length; i++) follow(nodes[i]);
    return { found: true, refersAt, factories };
  };

  return { unnamedUse, testCase };
}
