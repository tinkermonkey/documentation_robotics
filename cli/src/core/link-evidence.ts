/**
 * What TypeScript and JavaScript show of a link the code graph could not have shown (#2707, #2713, #2729).
 *
 * The graph records a use of a type where the code names it, and a call where the code names the
 * callee. A function that builds a data shape as an object literal, or holds one as an inferred
 * result, names nothing, and a name inside a closure is recorded as the closure's use; a test that
 * calls what a factory returns names no callee either, and a data shape that names another as a
 * member type leaves no edge from the shape itself (#2734). The compiler's type checker sees all four.
 * What it finds is evidence for the agent to read, never a match by itself.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import type * as TS from "typescript";
import { parseJsTestCalls, requireTypeScript } from "../analyzers/cards/js-tests.js";
import { TEST_SUPPORT, TITLE_SEPARATOR } from "../analyzers/cards/test-cases.js";
import { TEST_PATH } from "../analyzers/cards/routes.js";
import { testTitleMatches } from "./code-matcher.js";

/** A code location: the file, relative to the root, and the symbol in it. */
export interface CodeRef {
  file: string;
  symbol: string;
}

/** Where the code uses a data shape or a function without the code graph seeing it. */
export interface UnnamedUse {
  line: number;
  /** The expression that holds it, the name that the closure reads, or the member whose type names it. */
  expression: string;
  /** The function inside this one that names it, by its own name or the property that holds it, when only closures do. */
  closure?: string;
}

/** A call, in a test case or a helper it uses, of what another function returned. */
export interface FactoryCall {
  /** The factory's name and the file that declares it, relative to the root. */
  name: string;
  file: string;
  /** The line of the call, and the test file or helper it is in. */
  line: number;
  at: string;
  /** The hook and helpers on the way to it (see {@link TestStep}). */
  via: string[];
  /** Whether the factory's own code refers to the target. */
  refersToTarget: boolean;
}

/** Where a test case, or a helper it uses, does something: `via` names the hook and helpers on the way (`file#name`), none when the case does it itself. */
export interface TestStep {
  file: string;
  line: number;
  via: string[];
}

/** What a test case's text shows of a target. */
export type TestCaseReading =
  /** The file has no test case with the title. */
  | { found: false }
  | {
      found: true;
      /** False when the title only matches as a pattern (`it.each`, a template): which case is meant is not certain. */
      exact: boolean;
      /** Where the case, a helper of it in a test file, or a hook of its file first refers to the target. */
      refers: TestStep | null;
      factories: FactoryCall[];
      /** The project's own functions it refers to outside its tests, the case's own first: where a walk of the calls behind it starts. */
      calls: Array<CodeRef & Pick<TestStep, "via">>;
      /** How many more such functions there are, past the ones `calls` holds. */
      callsLeft?: number;
      /** Where it starts another process, by the name of the call: what runs there leaves no call to follow. */
      runs: (TestStep & { call: string }) | null;
    };

export interface LinkReader {
  /**
   * Where `fn`'s code holds the target shape without naming it, or names the target (a shape or a
   * function) only inside a closure. Null when it names it itself (the graph could show that), uses
   * none, or either can't be read as TypeScript or JavaScript.
   */
  unnamedUse(fn: CodeRef, target: CodeRef): UnnamedUse | null;
  /**
   * Where the data shape `shape` (an interface, a type alias or a class) names the target as a member type, its
   * heritage clauses aside. Null when it doesn't, or `shape` is no such declaration.
   */
  memberType(shape: CodeRef, target: CodeRef): UnnamedUse | null;
  /** What the test case at `test` shows of `target`; null when the file can't be read as a test file. */
  testCase(test: CodeRef, target: CodeRef | null): TestCaseReading | null;
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;
/** How far into a type's unions and type arguments the shape is looked for: `Promise<Array<Shape | null>>`. */
const TYPE_DEPTH = 4;
const EXPRESSION_SHOWN = 60;
/** The modules whose functions start another process. */
const PROCESS_MODULES = /^(node:)?child_process$|^bun$|^(execa|cross-spawn|tinyexec|zx)$/;
const PROCESS_CALLS = /^(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|\$|execa\w*|x)$/;
const HOOKS = /^(before|after)(Each|All)?$/;
/** Functions behind a case that a walk of the calls starts from. */
const CALLS_READ = 40;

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

  const parseConfig = (config: string): TS.ParsedCommandLine | null => {
    const read = ts.readConfigFile(config, ts.sys.readFile);
    // Only the options are wanted: the files its `include` would list are not scanned for.
    return read.error ? null : ts.parseJsonConfigFileContent(read.config, { ...ts.sys, readDirectory: () => [] }, path.dirname(config), undefined, config);
  };
  const optionsOf = (config: string): TS.CompilerOptions => {
    let own: TS.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve };
    const parsed = config ? parseConfig(config) : null;
    if (parsed) {
      own = parsed.options;
      // A solution-style config (Vite's default) keeps its options, path aliases among them, in the ones it references.
      for (const reference of own.paths || own.baseUrl ? [] : (parsed.projectReferences ?? [])) {
        const referenced = parseConfig(ts.resolveProjectReferencePath(reference))?.options;
        if (referenced?.paths) {
          own = { ...referenced, ...own };
          break;
        }
      }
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
  const isDeclarationOf = (node: TS.Node, symbol: string): boolean => {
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
        if (accept(node) && isDeclarationOf(node, symbol)) return node;
        ts.forEachChild(node, (child) => void next.push(child));
      }
      level = next;
    }
    return null;
  };
  const isCode = (node: TS.Node): node is TS.Declaration =>
    // An overload signature has no body: the declaration that has one is the code.
    ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && !!node.body) ||
    ts.isVariableDeclaration(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isAccessor(node);
  const isShape = (node: TS.Node): node is TS.InterfaceDeclaration | TS.TypeAliasDeclaration | TS.EnumDeclaration | TS.ClassDeclaration =>
    ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isClassDeclaration(node);
  /** A declaration whose members' types the graph records no edge from: it gives a class field's type to the module or the constructor. */
  const hasMembers = (node: TS.Node): node is TS.InterfaceDeclaration | TS.TypeAliasDeclaration | TS.ClassDeclaration =>
    ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassDeclaration(node);
  const shown = (node: TS.Node): string => {
    const text = node.getText().replace(/\s+/g, " ").replace(/[;,]$/, "");
    return text.length > EXPRESSION_SHOWN ? `${text.slice(0, EXPRESSION_SHOWN)}…` : text;
  };

  /** The symbol an identifier stands for, through imports and `{ name }` shorthand. */
  const symbolAt = (checker: TS.TypeChecker, node: TS.Node): TS.Symbol | undefined => {
    const symbol =
      ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };

  /** The target as the program of the file that uses it has it (a file it imports, or one read beside it), with that file. */
  const reach = (user: CodeRef, target: CodeRef) => {
    const from = open(user.file);
    if (!from || !SCRIPT.test(target.file)) return null;
    const to = from.program.getSourceFile(absolute(target.file));
    const shape = to && declarationOf(to, target.symbol, isShape);
    const declared = shape ?? (to && declarationOf(to, target.symbol, isCode));
    const declaredName = declared && ts.getNameOfDeclaration(declared);
    const wanted = declaredName && from.checker.getSymbolAtLocation(declaredName);
    return wanted ? { ...from, shape, declaredName, wanted } : null;
  };

  const unnamedUse = (fn: CodeRef, target: CodeRef): UnnamedUse | null => {
    const reached = reach(fn, target);
    const code = reached && declarationOf(reached.source, fn.symbol, isCode);
    if (!reached || !code) return null;
    const { checker, shape, declaredName, wanted } = reached;

    const holds = (type: TS.Type | undefined, depth = 0): boolean => {
      if (!type || depth > TYPE_DEPTH) return false;
      if (type.aliasSymbol === wanted || type.symbol === wanted) return true;
      // An optional enum or union alias: `c?: Color`.
      const present = checker.getNonNullableType(type);
      if (present.aliasSymbol === wanted || present.symbol === wanted) return true;
      // A value of a union is the shape only when every part of it is: `Created | Deleted` is not shown to be a `Deleted`.
      if (type.isUnion()) {
        // The argument of a generic alias (`Result<Shape>`) is held, though one of its parts is not the shape.
        if (type.aliasTypeArguments?.some((a) => !type.types.includes(a) && holds(a, depth + 1))) return true;
        const parts = type.types.filter((t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
        return parts.length > 0 && parts.every((t) => holds(t, depth + 1));
      }
      if (type.isIntersection() && type.types.some((t) => holds(t, depth + 1))) return true;
      const args = [...(type.aliasTypeArguments ?? [])];
      if (type.flags & ts.TypeFlags.Object && (type as TS.ObjectType).objectFlags & ts.ObjectFlags.Reference) {
        args.push(...checker.getTypeArguments(type as TS.TypeReference));
      }
      return args.some((t) => holds(t, depth + 1));
    };
    /** A literal takes its type from where it goes: an object pushed onto a list of the shape. */
    const goesToShape = (literal: TS.Expression): boolean => {
      const context = checker.getContextualType(literal);
      if (!context?.isUnion() || context.aliasSymbol === wanted || context.symbol === wanted) return holds(context);
      // Of a union, only the members the literal fits: `{ kind: "created" }` is no `Deleted`.
      const own = checker.getTypeAtLocation(literal);
      return context.types.some((member) => holds(member) && checker.isTypeAssignableTo(own, member));
    };
    /** A parameter's or variable's own name declares it, and uses nothing. */
    const isDeclaredName = (node: TS.Node) =>
      (ts.isParameter(node.parent) || ts.isBindingElement(node.parent) || ts.isVariableDeclaration(node.parent)) && node.parent.name === node;
    let named = false;
    let use: UnnamedUse | null = null;
    let inClosure: UnnamedUse | null = null;
    /** A declaration whose function or value is its initializer: a variable, an object's property, a class field. */
    const holdsItsValue = (node: TS.Node): node is TS.VariableDeclaration | TS.PropertyAssignment | TS.PropertyDeclaration =>
      ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node);
    /** Whether a function between `node` and `code`, `code` itself included, is written around it. */
    const inFunction = (node: TS.Node): boolean => {
      for (let up = node.parent; up; up = up.parent) {
        if (ts.isFunctionLike(up)) return true;
        if (up === code) return false;
      }
      return false;
    };
    /**
     * The name a function inside `code` is known by when the graph doesn't give the uses written in it to `code`.
     * A named function has its own, and so has an arrow a variable or property holds. Inside a function, an
     * arrow no name holds (a callback, `return () => ...`) and an unnamed function expression give their uses
     * to it. Outside any function the graph gives them to the module: a held one is read by its holder's name,
     * and one no name holds (`memo((props) => ...)`) as such.
     */
    const ownName = (node: TS.Node): string | null => {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return nameOf(node);
      if (ts.isFunctionExpression(node) && node.name) return node.name.text;
      if (!(ts.isArrowFunction(node) || ts.isFunctionExpression(node)) || !holdsItsValue(node.parent)) return null;
      return ts.isFunctionExpression(node) && inFunction(node) ? null : nameOf(node.parent);
    };
    const closureName = (node: TS.Node): string | null => {
      if (node === code || (holdsItsValue(code) && node === code.initializer)) return null;
      const name = ownName(node);
      if (name === null && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && !inFunction(node)) return "a function no name holds";
      // A function by the code's own name (`const Button = memo(function Button() {})`) is the code to the graph.
      return name === nameOf(code) ? null : name;
    };
    const visit = (node: TS.Node, closure: string | null): void => {
      // `typeof target` names a function as a type, and calls nothing.
      if (named || (!shape && ts.isTypeQueryNode(node))) return;
      closure = closureName(node) ?? closure;
      if (ts.isIdentifier(node) && node !== declaredName && symbolAt(checker, node) === wanted) {
        if (!closure) named = true;
        else inClosure ??= { line: lineOf(node), expression: node.text, closure };
        return;
      }
      if (shape && !use && ts.isExpression(node) && !isDeclaredName(node)) {
        const literal = ts.isObjectLiteralExpression(node) || ts.isStringLiteral(node) || ts.isArrayLiteralExpression(node);
        if ((literal && goesToShape(node)) || (!ts.isObjectLiteralExpression(node) && holds(checker.getTypeAtLocation(node)))) {
          use = { line: lineOf(node), expression: shown(node) };
        }
      }
      ts.forEachChild(node, (child) => visit(child, closure));
    };
    visit(code, null);
    return named ? null : (inClosure ?? use);
  };

  const memberType = (shape: CodeRef, target: CodeRef): UnnamedUse | null => {
    const reached = reach(shape, target);
    const declaration = reached && declarationOf(reached.source, shape.symbol, hasMembers);
    if (!reached || !declaration?.name) return null;
    const find = (node: TS.Node, member: TS.Node): UnnamedUse | null => {
      // `extends` is inheritance, not a member.
      if (ts.isHeritageClause(node)) return null;
      const within = ts.isTypeElement(node) ? node : member;
      if (ts.isIdentifier(node) && symbolAt(reached.checker, node) === reached.wanted) {
        return { line: lineOf(node), expression: shown(within) };
      }
      return ts.forEachChild(node, (child) => find(child, within) ?? undefined) ?? null;
    };
    /**
     * What a class's members say they are: its fields (by their type, or what they are constructed as), its index
     * signatures and the constructor's parameter properties. Never a body.
     */
    const fieldsOf = (node: TS.ClassDeclaration) =>
      node.members.flatMap((m): Array<[TS.Node, TS.Node]> => {
        if (ts.isPropertyDeclaration(m)) {
          if (m.type) return [[m.type, m]];
          const made = m.initializer && ts.isNewExpression(m.initializer) ? m.initializer : null;
          return made ? [made.expression, ...(made.typeArguments ?? [])].map((part): [TS.Node, TS.Node] => [part, m]) : [];
        }
        if (ts.isIndexSignatureDeclaration(m)) return [[m.type, m]];
        if (!ts.isConstructorDeclaration(m)) return [];
        return m.parameters.flatMap((p): Array<[TS.TypeNode, TS.Node]> => (p.type && ts.getModifiers(p)?.length ? [[p.type, p]] : []));
      });
    // A shape declared more than once (a merged interface) has the members of every declaration.
    const declarations = reached.checker.getSymbolAtLocation(declaration.name)?.declarations ?? [declaration];
    for (const node of declarations.filter(hasMembers)) {
      // Another file's declaration would give a line of that file.
      if (node.getSourceFile() !== reached.source) continue;
      const roots: Array<[TS.Node, TS.Node]> = ts.isClassDeclaration(node)
        ? fieldsOf(node)
        : ts.isInterfaceDeclaration(node)
          ? node.members.map((m): [TS.Node, TS.Node] => [m, m])
          : [[node.type, node]];
      // A type parameter's constraint or default names a shape too, and the graph shows that no better.
      roots.push(...(node.typeParameters ?? []).map((p): [TS.Node, TS.Node] => [p, p]));
      for (const [root, member] of roots) {
        const use = find(root, member);
        if (use) return use;
      }
    }
    return null;
  };

  /** A file of this project, not a library's nor a declaration without code. */
  const isProject = (file: TS.SourceFile) => inside(file.fileName) && !file.fileName.includes("/node_modules/") && !file.isDeclarationFile;
  /** A test file, or a helper kept with the tests. */
  const isTests = (file: TS.SourceFile) => isProject(file) && (TEST_PATH.test(relative(file.fileName)) || TEST_SUPPORT.test(relative(file.fileName)));

  /** The names in a file that start another process: imported from a module that does, or made from one (`promisify(exec)`). */
  const runners = new Map<TS.SourceFile, Set<string>>();
  const runnersOf = (file: TS.SourceFile): Set<string> => {
    let names = runners.get(file);
    if (names) return names;
    runners.set(file, (names = new Set()));
    for (const statement of file.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && PROCESS_MODULES.test(statement.moduleSpecifier.text)) {
        const { name, namedBindings } = statement.importClause ?? {};
        if (name) names.add(name.text);
        if (namedBindings && ts.isNamespaceImport(namedBindings)) names.add(namedBindings.name.text);
        if (namedBindings && ts.isNamedImports(namedBindings)) {
          for (const e of namedBindings.elements) if (PROCESS_CALLS.test((e.propertyName ?? e.name).text)) names.add(e.name.text);
        }
      }
      if (ts.isVariableStatement(statement)) {
        for (const { name, initializer } of statement.declarationList.declarations) {
          const made = initializer && ts.isCallExpression(initializer) && initializer.arguments.some((a) => ts.isIdentifier(a) && names!.has(a.text));
          if (made && ts.isIdentifier(name)) names.add(name.text);
        }
      }
    }
    return names;
  };
  /** The call that starts another process at this name (`spawnSync`, `Bun.spawn`, `childProcess.exec`), or null. */
  const processCall = (node: TS.Identifier): string | null => {
    const names = runnersOf(node.getSourceFile());
    const member = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? node.parent.name.text : null;
    if (member !== null) return (node.text === "Bun" || names.has(node.text)) && PROCESS_CALLS.test(member) ? `${node.text}.${member}` : null;
    const called =
      (ts.isCallExpression(node.parent) && node.parent.expression === node) || (ts.isTaggedTemplateExpression(node.parent) && node.parent.tag === node);
    return called && names.has(node.text) ? node.text : null;
  };

  const testCase = (test: CodeRef, target: CodeRef | null): TestCaseReading | null => {
    const opened = open(test.file);
    if (!opened) return null;
    const { source, checker } = opened;
    const all = parseJsTestCalls(ts, source.fileName, source.text).filter((c) => c.kind === "case");
    const titles = (c: (typeof all)[number]) => [c.title, [...c.suites, c.title].join(TITLE_SEPARATOR)];
    const written = all.filter((c) => titles(c).includes(test.symbol));
    const cases = written.length ? written : all.filter((c) => titles(c).some((title) => testTitleMatches(test.symbol, title) !== null));
    if (cases.length === 0) return { found: false };

    const nodes: Array<{ node: TS.Node; via: string[] }> = [];
    const hooks: TS.CallExpression[] = [];
    /** What each variable of the test file is assigned after its declaration (`handler = createX()` in a hook). */
    const assigned = new Map<TS.Symbol, TS.Expression>();
    const endLine = (node: TS.Node) => source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const find = (node: TS.Node): void => {
      if (ts.isCallExpression(node) && cases.some((c) => c.startLine === lineOf(node) && c.endLine === endLine(node))) nodes.push({ node, via: [] });
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && HOOKS.test(node.expression.text)) hooks.push(node);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        const symbol = checker.getSymbolAtLocation(node.left);
        if (symbol) assigned.set(symbol, node.right);
      }
      ts.forEachChild(node, find);
    };
    find(source);
    /** A hook runs around the case when the suite that holds it holds the case. */
    const around = (hook: TS.Node) => {
      let block: TS.Node = hook.parent;
      while (!ts.isBlock(block) && !ts.isSourceFile(block)) block = block.parent;
      return nodes.some(({ node }) => node.getStart() >= block.getStart() && node.getEnd() <= block.getEnd());
    };
    const setUp = hooks.filter(around).map((node) => ({ node, via: [`${relative(source.fileName)}#${(node.expression as TS.Identifier).text}`] }));

    const inTarget = (declaration: TS.Declaration) =>
      !!target && path.resolve(declaration.getSourceFile().fileName) === absolute(target.file) && isDeclarationOf(declaration, target.symbol);
    // `typeof target` names it as a type, and calls nothing.
    const refersTo = (node: TS.Node): boolean =>
      !ts.isTypeQueryNode(node) &&
      ((ts.isIdentifier(node) && !!symbolAt(checker, node)?.declarations?.some(inTarget)) || !!ts.forEachChild(node, (child) => refersTo(child) || undefined));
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
      if (!declaration || !isTests(declaration.getSourceFile())) return null;
      while (declaration && ts.isBindingElement(declaration)) declaration = declaration.parent.parent;
      const value = (declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined) ?? (symbol && assigned.get(symbol));
      const call = value && bare(value);
      return call && ts.isCallExpression(call) ? call : null;
    };

    let refers: TestStep | null = null;
    let runs: (TestStep & { call: string }) | null = null;
    const factories: FactoryCall[] = [];
    const calls: Array<CodeRef & Pick<TestStep, "via">> = [];
    let callsLeft = 0;
    const visited = new Set<TS.Node>([...nodes, ...setUp].map(({ node }) => node));
    const follow = (node: TS.Node, via: string[]): void => {
      // A type names code, and calls none of it.
      if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
      const step = (): TestStep => ({ file: relative(node.getSourceFile().fileName), line: lineOf(node), via });
      if (!runs && ts.isIdentifier(node)) {
        const call = processCall(node);
        if (call) runs = { ...step(), call };
      }
      if (ts.isIdentifier(node)) {
        for (const declaration of symbolAt(checker, node)?.declarations ?? []) {
          if (inTarget(declaration)) refers ??= step();
          const file = declaration.getSourceFile();
          const isFunction =
            ((ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) && !!declaration.body) ||
            (ts.isVariableDeclaration(declaration) && !!declaration.initializer && ts.isFunctionLike(declaration.initializer));
          if (visited.has(declaration)) continue;
          const name = nameOf(declaration);
          if (isTests(file)) {
            // A helper of the tests, in this file or beside it: what it does, the case does.
            if (!isFunction) continue;
            visited.add(declaration);
            (via.length && HOOKS.test(via[0].split("#").pop()!) ? setUp : nodes).push({ node: declaration, via: [...via, `${relative(file.fileName)}#${name}`] });
          } else if (name && isProject(file) && (isFunction || ts.isClassDeclaration(declaration))) {
            visited.add(declaration);
            if (calls.length < CALLS_READ) calls.push({ file: relative(file.fileName), symbol: name, via });
            else callsLeft++;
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
        // A factory of the project: not the tests' own helpers (followed above), nor a library's.
        if (declaration && file && isProject(declaration.getSourceFile()) && !isTests(declaration.getSourceFile())) {
          const name = (id as TS.Identifier).text;
          if (!factories.some((f) => f.name === name && f.file === relative(file))) {
            factories.push({ name, file: relative(file), line: lineOf(node), at: relative(node.getSourceFile().fileName), via, refersToTarget: refersTo(declaration) });
          }
        }
      }
      ts.forEachChild(node, (child) => follow(child, via));
    };
    // The lists grow while they are read: a helper's helper is followed too, and the hooks last.
    for (let i = 0; i < nodes.length; i++) follow(nodes[i].node, nodes[i].via);
    for (let i = 0; i < setUp.length; i++) follow(setUp[i].node, setUp[i].via);
    return { found: true, exact: written.length > 0, refers, factories, calls, ...(callsLeft ? { callsLeft } : {}), runs };
  };

  return { unnamedUse, memberType, testCase };
}
