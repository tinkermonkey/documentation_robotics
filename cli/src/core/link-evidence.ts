/**
 * What TypeScript and JavaScript show of a link the code graph could not have shown (#2707, #2713, #2729).
 *
 * The graph records a use of a type where the code names it, and a call where the code names the
 * callee. A function that builds a data shape as an object literal, or holds one as an inferred
 * result, names nothing, and a name inside a closure is recorded as the closure's use; a test that
 * calls what a factory returns names no callee either, and a data shape that names another as a
 * member type leaves no edge from the shape itself (#2734). The compiler's type checker sees all four.
 * What it finds is evidence for the agent to read. The one exception is a direct call (`callOf`): the caller's own code
 * calling the target matches a planned `depends-on` or `uses` link (#2709).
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

/** Where the code uses, or may use, a data shape or a function. */
export interface UnnamedUse {
  line: number;
  /** The expression that holds it, the name that the closure reads, or the member whose type names it. */
  expression: string;
  /** The function inside this one that names it, by its own name or the property that holds it, when only closures do. */
  closure?: string;
}

/**
 * How a symbol's code uses a target. Only `none` says the code lacks the use: the code was read whole and holds nothing
 * of the target. `unread` says why it could not be read, so that no caller takes one answer for the other (#2803).
 */
export type UseReading =
  /** It names the target itself, or one is declared inside the other: the code graph could show that. */
  | ({ use: "named" } & UnnamedUse)
  /** It holds the shape without naming it, or names the target only inside a closure: the graph has no edge for it. */
  | ({ use: "unnamed" } & UnnamedUse)
  /** Something of the target's name, or a union the target is a part of: `why` says which, and the code alone doesn't settle it. */
  | ({ use: "unsure"; why: string } & UnnamedUse)
  | { use: "none" }
  | { use: "unread"; why: string };

/** A call of a target written in a symbol's own code, the closures and methods inside it included (#2709). */
export interface DirectCall {
  file: string;
  line: number;
  /** The callee as written (`store.save`). */
  expression: string;
  /** The names the call is held under inside the symbol (a function, a class, a variable or a member), outermost first. */
  within: string[];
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
  /** How the code of `user` (a function, a class, a variable or a data shape) uses the target, a shape or a function. */
  useOf(user: CodeRef, target: CodeRef): UseReading;
  /**
   * The first call of the target written in the code of `user` whose names held pass `counts`, where the type checker ties
   * the callee to the target's own declaration (a class's members and `new` count for the class). Null when it shows none,
   * when either end can't be read, when a symbol is declared twice at one depth, and when the two are the same code.
   */
  callOf(user: CodeRef, target: CodeRef, counts?: (heldIn: string[]) => boolean): DirectCall | null;
  /** Whether the code has no such file, or the file was read and declares no such symbol. False when it can't be read. */
  isGone(ref: CodeRef): boolean;
  /**
   * Where the data shape `shape` (an interface, a type alias or a class) names the target as a member type, its
   * heritage clauses aside. Null when it doesn't, or `shape` is no such declaration.
   */
  memberType(shape: CodeRef, target: CodeRef): UnnamedUse | null;
  /** What the test case at `test` shows of `target`; null when the file can't be read as a test file. */
  testCase(test: CodeRef, target: CodeRef | null): TestCaseReading | null;
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;
/** A module a bundler reads as a file, which holds no code. */
const ASSET = /\.(css|s[ac]ss|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|mp[34]|json|ya?ml|md|txt|html|graphql|gql|wasm)(\?.*)?$/i;
/** The methods that put a value in a map, a set or a list. A function may be kept by any method. */
const PUTS = /^(set|add|push|unshift)$/;
/** How far into a type's unions and type arguments the shape is looked for: `Promise<Array<Shape | null>>`. */
const TYPE_DEPTH = 4;
const EXPRESSION_SHOWN = 60;
/** The compiler's `CheckFlags.Instantiated`, which its public types leave out: a test fails if it ever means another thing. */
const INSTANTIATED = 1;
/** The modules whose functions start another process. */
const PROCESS_MODULES = /^(node:)?child_process$|^bun$|^(execa|cross-spawn|tinyexec|zx)$/;
const PROCESS_CALLS = /^(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|\$|execa\w*|x)$/;
const HOOKS = /^(before|after)(Each|All)?$/;
/** Functions behind a case that a walk of the calls starts from. */
const CALLS_READ = 40;

/** Stands for the target's symbol where the program doesn't hold it: no code resolves to it. */
const NO_SYMBOL = {} as TS.Symbol;
const fileStem = (file: string) => path.basename(file).replace(/\.[cm]?[jt]sx?$/i, "");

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
  /** The outermost declarations of the symbol in the file that `accept`s: more than one when a name is declared twice at that depth. */
  const declarationsOf = <T extends TS.Node>(source: TS.SourceFile, symbol: string, accept: (node: TS.Node) => node is T): T[] => {
    let level: TS.Node[] = [source];
    while (level.length) {
      const found = level.filter((node): node is T => accept(node) && isDeclarationOf(node, symbol));
      if (found.length) return found;
      const next: TS.Node[] = [];
      for (const node of level) ts.forEachChild(node, (child) => void next.push(child));
      level = next;
    }
    return [];
  };
  const declarationOf = <T extends TS.Node>(source: TS.SourceFile, symbol: string, accept: (node: TS.Node) => node is T): T | null =>
    declarationsOf(source, symbol, accept)[0] ?? null;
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
    const own = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    // A member of an instantiated type (`this`, a generic) is a copy of the declared one, not the same symbol.
    const roots = own && isInstantiated(own) ? checker.getRootSymbols(own) : [];
    return roots.length === 1 ? roots[0] : own;
  };
  /**
   * The checker's copy of a declared member for one set of type arguments. A mapped type's member is another thing: it can
   * have a signature of its own, so a call of it is no call of the method it is named for.
   */
  const isInstantiated = (symbol: TS.Symbol): boolean =>
    !!(symbol.flags & ts.SymbolFlags.Transient) && !!((symbol as { links?: { checkFlags?: number } }).links?.checkFlags! & INSTANTIATED);

  /** The target as the program of the file that uses it has it (a file it imports, or one read beside it), with that file. */
  const reach = (user: CodeRef, target: CodeRef) => {
    const from = open(user.file);
    if (!from || !SCRIPT.test(target.file)) return null;
    const to = from.program.getSourceFile(absolute(target.file));
    // Nothing the user's program loads leads to the target's file: only its name can show a use there.
    if (!to) return { ...from, shape: null, declared: null, declaredName: undefined, wanted: NO_SYMBOL };
    const shape = to && declarationOf(to, target.symbol, isShape);
    const declared = shape ?? (to && declarationOf(to, target.symbol, isCode));
    const declaredName = declared && ts.getNameOfDeclaration(declared);
    const wanted = declaredName && from.checker.getSymbolAtLocation(declaredName);
    return wanted ? { ...from, shape, declared, declaredName, wanted } : null;
  };

  /** Why a file or a symbol in it can't be read, or null when it can. */
  const whyUnread = new Map<string, string | null>();
  const unreadable = (ref: CodeRef): string | null => {
    const key = `${ref.file}#${ref.symbol}`;
    if (!whyUnread.has(key)) whyUnread.set(key, unreadableOf(ref));
    return whyUnread.get(key)!;
  };
  const unreadableOf = ({ file, symbol }: CodeRef): string | null => {
    if (!SCRIPT.test(file)) return `${file} is not TypeScript or JavaScript, the only code read here`;
    const text = ts.sys.readFile(absolute(file));
    if (text === undefined || !inside(absolute(file))) return `${file} can't be read`;
    const source = ts.createSourceFile(absolute(file), text, ts.ScriptTarget.ESNext, true);
    // A file the parser had to recover in may have lost the very lines that would show the use.
    if ((source as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return `${file} doesn't parse`;
    return declarationsOf(source, symbol, (node): node is TS.Node => isCode(node) || isShape(node)).length ? null : `${file} declares no ${symbol} that can be read`;
  };

  const isReadable = (node: TS.Node): node is TS.Declaration => isCode(node) || isShape(node);
  const isExported = (node: TS.Declaration): boolean => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
  /** What a file puts in each variable or member after its declaration (`run = save`, `this.run ??= save`, `table.set("run", save)`). */
  const ASSIGNS = new Set<TS.SyntaxKind>([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
  const assignments = new Map<TS.SourceFile, Map<TS.Symbol, TS.Expression[]>>();
  const assignedTo = (file: TS.SourceFile, symbol: TS.Symbol, checker: TS.TypeChecker): TS.Expression[] => {
    let bySymbol = assignments.get(file);
    if (!bySymbol) {
      const found = (bySymbol = new Map<TS.Symbol, TS.Expression[]>());
      const visit = (node: TS.Node): void => {
        const put = (into: TS.Expression, values: readonly TS.Expression[]) => {
          const held = ts.isElementAccessExpression(into) ? into.expression : into;
          const symbol = symbolAt(checker, ts.isPropertyAccessExpression(held) ? held.name : held);
          if (values.length && symbol?.declarations?.some((d) => isProject(d.getSourceFile()))) found.set(symbol, [...(found.get(symbol) ?? []), ...values]);
        };
        if (ts.isBinaryExpression(node) && ASSIGNS.has(node.operatorToken.kind)) put(node.left, [node.right]);
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          // Any method may keep a function it is given (`bus.on("saved", save)`); a value is kept by one that says so.
          const keeps = PUTS.test(node.expression.name.text);
          put(node.expression.expression, node.arguments.filter((a) => keeps || checker.getTypeAtLocation(a).getCallSignatures().length));
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
      assignments.set(file, bySymbol);
    }
    return bySymbol.get(symbol) ?? [];
  };
  /** The variable a name is bound in (`const { save: keep } = store`), or the declaration itself. */
  const boundIn = (declaration: TS.Declaration): TS.Declaration => {
    let up: TS.Node = declaration;
    while (ts.isBindingElement(up) || ts.isObjectBindingPattern(up) || ts.isArrayBindingPattern(up)) up = up.parent;
    return ts.isVariableDeclaration(up) ? up : declaration;
  };
  /** Code that a declaration names and may use something through, by the name it uses it by. */
  type Helper = { node: TS.Node; name: string };
  const helpers = new Map<TS.Node, Helper[]>();
  /**
   * What a declaration's code names that may hold the use for it: the functions, classes, values and private types of its
   * own file, and from another file of the project a value (a table of handlers, a bound function) or the class it extends.
   * Another file's function is not one: the code graph has the calls between the two.
   */
  const helpersOf = (code: TS.Node, checker: TS.TypeChecker): Helper[] => {
    const known = helpers.get(code);
    if (known) return known;
    const found = new Map<TS.Node, string>();
    const file = code.getSourceFile();
    const visit = (node: TS.Node): void => {
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
        const symbol = symbolAt(checker, node);
        const files = new Set([file, ...(symbol?.declarations ?? []).map((d) => d.getSourceFile()).filter(isProject)]);
        for (const from of symbol ? files : []) for (const value of assignedTo(from, symbol!, checker)) if (!within(value, code)) found.set(value, node.text);
        for (const declaration of symbol?.declarations ?? []) {
          const d = boundIn(declaration);
          if (d === code || within(d, code) || within(code, d)) continue;
          if (d.getSourceFile() === file) {
            if (isCode(d) || (isShape(d) && !isExported(d))) found.set(d, node.text);
          } else if (isProject(d.getSourceFile())) {
            const isValue = ts.isVariableDeclaration(d) && !!d.initializer && !ts.isFunctionLike(d.initializer);
            const isBase = ts.isClassDeclaration(d) && ts.isExpressionWithTypeArguments(node.parent) && ts.isHeritageClause(node.parent.parent);
            if (isValue || isBase) found.set(d, node.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(code);
    const list = [...found].map(([node, name]) => ({ node, name }));
    helpers.set(code, list);
    return list;
  };
  const within = (inner: TS.Node, outer: TS.Node): boolean => {
    for (let up: TS.Node | undefined = inner; up; up = up.parent) if (up === outer) return true;
    return false;
  };

  const callOf = (user: CodeRef, target: CodeRef, counts: (heldIn: string[]) => boolean = () => true): DirectCall | null => {
    if (unreadable(user) ?? unreadable(target)) return null;
    const reached = reach(user, target);
    if (!reached?.declared) return null;
    const { checker, declared, wanted } = reached;
    // A name the file declares twice at one depth doesn't say which of them an element is.
    const users = declarationsOf(reached.source, user.symbol, isCode);
    const targets = declarationsOf(declared.getSourceFile(), target.symbol, isCode);
    if (users.length !== 1 || targets.length !== 1) return null;
    const [code, used] = [users[0], targets[0]];
    // Code that calls itself depends on nothing by it, and neither does a class by what its own members call.
    if (code === used || (ts.isClassDeclaration(code) && within(used, code)) || (ts.isClassDeclaration(used) && within(code, used))) return null;
    // A member of the class itself: a copy the checker makes for another type (a mapped type) still points at its declaration.
    const memberOfTarget = (symbol: TS.Symbol) =>
      ts.isClassDeclaration(declared) && !(symbol.flags & ts.SymbolFlags.Transient) && !!symbol.declarations?.length && symbol.declarations.every((d) => d.parent === declared);
    const isTarget = (symbol: TS.Symbol) => symbol === wanted || memberOfTarget(symbol);
    /** The name a node holds its code under: a function, a class, or the variable or member it is put in. */
    const holderName = (node: TS.Node): string | null =>
      ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) ? nameOf(node) : null;
    const own = ts.isVariableDeclaration(code) || ts.isPropertyAssignment(code) || ts.isPropertyDeclaration(code) ? code.initializer : undefined;
    let found: DirectCall | null = null;
    const visit = (node: TS.Node, heldIn: string[]): void => {
      if (found) return;
      const name = node !== code && node !== own ? holderName(node) : null;
      const inner = name ? [...heldIn, name] : heldIn;
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        let callee: TS.Expression = node.expression;
        while (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee) || ts.isAsExpression(callee)) callee = callee.expression;
        const at = ts.isIdentifier(callee) ? callee : ts.isPropertyAccessExpression(callee) ? callee.name : null;
        const symbol = at && symbolAt(checker, at);
        if (symbol && isTarget(symbol) && counts(inner)) {
          found = { file: user.file, line: lineOf(node), expression: shown(callee), within: inner };
          return;
        }
      }
      ts.forEachChild(node, (child) => visit(child, inner));
    };
    visit(code, []);
    return found;
  };

  const useOf = (user: CodeRef, target: CodeRef): UseReading => {
    const why = unreadable(user) ?? unreadable(target);
    if (why) return { use: "unread", why };
    const reached = reach(user, target);
    if (!reached) return { use: "unread", why: `${target.file} can't be read together with ${user.file}` };
    const code = declarationsOf(reached.source, user.symbol, isReadable);
    const readings = code.map((node) => useIn(node, user.symbol, target, reached));
    const first = (use: UseReading["use"]) => readings.find((r) => r.use === use);
    // An overload's signatures have no body: they are read when the code that has one doesn't show the use.
    const signed = first("named") || first("unnamed") ? [] : code.flatMap((node) => signaturesOf(node, reached.checker)).map((node) => useIn(node, user.symbol, target, reached));
    const own = first("named") ?? first("unnamed") ?? signed.find((r) => r.use === "named" || r.use === "unnamed") ?? first("unsure") ?? signed.find((r) => r.use === "unsure");
    if (own) return own;
    // A function or a private type of the file is how the code does its work, and the code graph loses some uses of one.
    const read = new Map<TS.Node, string | null>(code.map((node) => [node, null]));
    for (const [node, name] of read) {
      if (name !== null) {
        // An untyped value counts in the code itself: one that a helper returns untyped is held here too, and one it gives a type is the helper's own.
        const through = useIn(node, name, target, reached, false);
        if (through.use !== "none" && through.use !== "unread") {
          return { use: "unsure", line: through.line, expression: through.expression, why: `may use ${target.symbol} through ${name}, which it names` };
        }
      }
      // Added while the set is read: a helper's helpers are read too.
      for (const helper of helpersOf(node, reached.checker)) if (!read.has(helper.node)) read.set(helper.node, helper.name);
    }
    return { use: "none" };
  };

  /** The signatures an overloaded function or method is declared with, beside its body. */
  const signaturesOf = (node: TS.Declaration, checker: TS.TypeChecker): TS.Declaration[] => {
    const name = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ? node.name : undefined;
    const declarations = (name && checker.getSymbolAtLocation(name)?.declarations) ?? [];
    return declarations.filter((d) => d !== node && (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && !d.body && d.getSourceFile() === node.getSourceFile());
  };

  /** The package a file is part of: its folder, and its name in package.json. */
  const packages = new Map<string, { dir: string; name?: string } | null>();
  const packageOf = (file: string): { dir: string; name?: string } | null => {
    const dir = path.dirname(file);
    if (!packages.has(dir)) {
      const text = ts.sys.readFile(path.join(dir, "package.json"));
      let name: string | undefined;
      try {
        name = text === undefined ? undefined : (JSON.parse(text) as { name?: string }).name;
      } catch {
        // A package.json that doesn't parse still marks the package's folder.
      }
      packages.set(dir, text !== undefined ? { dir, name } : dir === base || !inside(dir) ? null : packageOf(dir));
    }
    return packages.get(dir)!;
  };
  /**
   * Why an imported name can't be told from the target: its module may hold the target, and doesn't lead to the source
   * read here (a relative path or an alias that doesn't resolve, another package of the project read as its build).
   */
  const unresolvedImport = (node: TS.Identifier, checker: TS.TypeChecker, targetFile: string): string | null => {
    const symbol = checker.getSymbolAtLocation(node);
    if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return null;
    let up: TS.Node | undefined = symbol.declarations?.[0];
    while (up && !ts.isImportDeclaration(up)) up = up.parent;
    if (!up || !ts.isStringLiteral(up.moduleSpecifier)) return null;
    const from = up.moduleSpecifier.text;
    if (ASSET.test(from)) return null;
    const declared = checker.getAliasedSymbol(symbol).declarations?.[0]?.getSourceFile();
    if (declared && !declared.isDeclarationFile) return null;
    if (!declared && /^(\.|\/|[@~]\/|#)/.test(from)) return `imports ${node.text} from ${from}, which doesn't resolve`;
    const own = packageOf(absolute(targetFile));
    if (!own?.name || own.dir === packageOf(node.getSourceFile().fileName)?.dir) return null;
    return from === own.name || from.startsWith(`${own.name}/`) ? `imports ${node.text} from ${from}, the package that holds ${targetFile}, which doesn't lead to its source` : null;
  };

  /** How the code at one node, a declaration or a value assigned later, uses the target. */
  const useIn = (code: TS.Node, userSymbol: string, { file: targetFile, symbol: targetSymbol }: CodeRef, reached: NonNullable<ReturnType<typeof reach>>, untyped = true): UseReading => {
    const { checker, shape, declared, declaredName, wanted } = reached;
    const targetName = targetSymbol.split(/[.#]/).filter(Boolean).pop()!;
    if (declared && within(declared, code)) return { use: "named", line: lineOf(declaredName!), expression: `${userSymbol} declares ${targetSymbol}` };
    if (declared && within(code, declared)) return { use: "named", line: lineOf(code), expression: `${targetSymbol} declares ${userSymbol}` };

    /** With `part`, a union that has the shape among its parts holds it too: it may be the shape, and may not. */
    const holds = (type: TS.Type | undefined, depth = 0, part = false): boolean => {
      if (!type || depth > TYPE_DEPTH) return false;
      if (type.aliasSymbol === wanted || type.symbol === wanted) return true;
      // An optional enum or union alias: `c?: Color`.
      const present = checker.getNonNullableType(type);
      if (present.aliasSymbol === wanted || present.symbol === wanted) return true;
      // A value of a union is the shape only when every part of it is: `Created | Deleted` is not shown to be a `Deleted`.
      if (type.isUnion()) {
        // The argument of a generic alias (`Result<Shape>`) is held, though one of its parts is not the shape.
        if (type.aliasTypeArguments?.some((a) => !type.types.includes(a) && holds(a, depth + 1, part))) return true;
        const parts = type.types.filter((t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
        return part ? parts.some((t) => holds(t, depth + 1, part)) : parts.length > 0 && parts.every((t) => holds(t, depth + 1));
      }
      if (type.isIntersection() && type.types.some((t) => holds(t, depth + 1, part))) return true;
      const args = [...(type.aliasTypeArguments ?? [])];
      if (type.flags & ts.TypeFlags.Object && (type as TS.ObjectType).objectFlags & ts.ObjectFlags.Reference) {
        args.push(...checker.getTypeArguments(type as TS.TypeReference));
      }
      return args.some((t) => holds(t, depth + 1, part));
    };
    /** What the target is written in terms of: a value its type is read from (`typeof schema`), and what a class implements or extends. */
    const behind = new Set<TS.Symbol>();
    if (shape) {
      const add = (node: TS.Node) => {
        const symbol = symbolAt(checker, node);
        if (symbol) behind.add(symbol);
      };
      const collect = (node: TS.Node): void => {
        if (ts.isTypeQueryNode(node)) add(ts.isIdentifier(node.exprName) ? node.exprName : node.exprName.right);
        ts.forEachChild(node, collect);
      };
      if (ts.isTypeAliasDeclaration(shape)) collect(shape.type);
      if (ts.isClassDeclaration(shape)) for (const clause of shape.heritageClauses ?? []) for (const type of clause.types) add(type.expression);
    }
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
    /** The name a declaration gives, which uses nothing: a binding (`const { save } = store`) reads what it names. */
    const givesName = (node: TS.Identifier) =>
      (node.parent as TS.NamedDeclaration).name === node && !ts.isPropertyAccessExpression(node.parent) && !ts.isBindingElement(node.parent) && !ts.isShorthandPropertyAssignment(node.parent);
    /** The name an identifier was declared by: an import's own (`{ save as keep }`), and its file's for a default import. */
    const importedName = (node: TS.Identifier): string => {
      const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0];
      if (declaration && ts.isImportSpecifier(declaration)) return (declaration.propertyName ?? declaration.name).text;
      if (!declaration || !ts.isImportClause(declaration) || !ts.isStringLiteral(declaration.parent.moduleSpecifier)) return node.text;
      return fileStem(declaration.parent.moduleSpecifier.text) === fileStem(targetFile) ? targetName : node.text;
    };
    /** `any` as written or inferred, not the type of a name that doesn't resolve (a library that isn't installed). */
    const isUntyped = (type: TS.Type) => !!(type.flags & ts.TypeFlags.Any) && (type as { intrinsicName?: string }).intrinsicName === "any";
    /** A value with no type, or a list, a map or a promise of one. */
    const holdsUntyped = (type: TS.Type, depth = 0): boolean => {
      if (isUntyped(type)) return true;
      if (depth > TYPE_DEPTH) return false;
      if (type.isUnionOrIntersection()) return type.types.some((t) => holdsUntyped(t, depth + 1));
      const args = type.flags & ts.TypeFlags.Object && (type as TS.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type as TS.TypeReference) : [];
      const index = type.aliasSymbol || type.symbol?.flags & ts.SymbolFlags.TypeLiteral ? checker.getIndexTypeOfType(type, ts.IndexKind.String) : undefined;
      return [...args, ...(index ? [index] : [])].some((t) => holdsUntyped(t, depth + 1));
    };
    /** A value given a type where it stands (`JSON.parse(t) as Config`), or a list that starts empty and takes its type from what is put in it. */
    const isTypedByPlace = (node: TS.Expression): boolean => {
      const place = checker.getContextualType(node);
      if (place && !(place.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) && !holdsUntyped(place) && !holds(place, 0, true)) return true;
      const declared = ts.isIdentifier(node) ? checker.getSymbolAtLocation(node)?.valueDeclaration : node.parent;
      return !!declared && ts.isVariableDeclaration(declared) && !declared.type && !!declared.initializer && ts.isArrayLiteralExpression(declared.initializer) && !declared.initializer.elements.length;
    };
    /** The parameter of a callback that a library, not the project, gives its value: `catch`'s reason, one of a library that isn't installed. */
    const isGivenByCall = (node: TS.Node): boolean => {
      // What is read from such a value (`f.name`) is as little the project's.
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node)) return isGivenByCall(node.expression);
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) return isGivenByCall(node.parent.expression);
      const declaration = ts.isIdentifier(node) ? checker.getSymbolAtLocation(node)?.valueDeclaration : undefined;
      const callback = declaration && ts.isParameter(declaration) && !declaration.type ? declaration.parent : undefined;
      const call = callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ? callback.parent : undefined;
      if (!call || !ts.isCallExpression(call) || (holdsItsValue(code) && call === code.initializer)) return false;
      const called = checker.getTypeAtLocation(call.expression);
      return (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "catch") || (!!(called.flags & ts.TypeFlags.Any) && !isUntyped(called));
    };
    /** Why a value of this type may be of the target's, though it is not the target's own: a kind of it, or another build's type of its name. */
    const nearShape = (type: TS.Type): string | null => {
      const own = checker.getBaseTypeOfLiteralType(checker.getNonNullableType(type));
      if (own.symbol === wanted) return `holds a value of ${targetSymbol}`;
      for (const symbol of [own.aliasSymbol, own.symbol]) {
        if (!symbol || symbol === wanted) continue;
        if (behind.has(symbol)) return `holds a ${symbol.name}, which ${targetSymbol} is a kind of`;
        if (symbol.name === targetName) return `holds a ${targetName} that the type checker doesn't tie to ${targetFile}`;
      }
      return own.isClassOrInterface() && checker.getBaseTypes(own).some((t) => t.symbol === wanted) ? `holds a ${own.symbol.name}, a kind of ${targetSymbol}` : null;
    };
    let named: UnnamedUse | null = null;
    let use: UnnamedUse | null = null;
    let inClosure: UnnamedUse | null = null;
    let unsure: (UnnamedUse & { why: string }) | null = null;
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
      if (named) return;
      // `typeof target` names a function as a type, and calls nothing.
      if (!shape && ts.isTypeQueryNode(node)) {
        const name = ts.isIdentifier(node.exprName) ? node.exprName : node.exprName.right;
        if (symbolAt(checker, name) === wanted || importedName(name) === targetName) {
          unsure ??= { line: lineOf(node), expression: shown(node), why: `names ${targetSymbol} only as a type` };
        }
        return;
      }
      closure = closureName(node) ?? closure;
      if (ts.isIdentifier(node) && node !== declaredName && symbolAt(checker, node) === wanted) {
        const at = { line: lineOf(node), expression: shown(node) };
        if (!closure) named = at;
        else inClosure ??= { ...at, expression: node.text, closure };
        return;
      }
      // The same name reached another way (an interface's method, an import that doesn't resolve, a name looked up as
      // text) may be the target: the checker doesn't tie the two, and nothing says they are apart.
      if ((ts.isIdentifier(node) && !givesName(node) ? importedName(node) : ts.isStringLiteralLike(node) ? node.text : null) === targetName) {
        unsure ??= { line: lineOf(node), expression: shown(node.parent), why: `has the name ${targetName}, which the type checker doesn't tie to ${targetSymbol}` };
      }
      if (ts.isIdentifier(node)) {
        const from = unresolvedImport(node, checker, targetFile);
        if (from) unsure ??= { line: lineOf(node), expression: shown(node.parent), why: from };
        if (behind.has(symbolAt(checker, node)!)) unsure ??= { line: lineOf(node), expression: shown(node.parent), why: `uses ${node.text}, which ${targetSymbol} is written in terms of` };
      }
      if (ts.isStringLiteralLike(node) && node.text.startsWith(".") && path.resolve(path.dirname(node.getSourceFile().fileName), node.text).replace(SCRIPT, "") === absolute(targetFile).replace(SCRIPT, "")) {
        unsure ??= { line: lineOf(node), expression: shown(node.parent), why: `loads ${targetFile}` };
      }
      // A value with no type (plain JavaScript, what JSON.parse gives) may be the shape, and nothing says it isn't.
      const isValue = (ts.isParameter(node) && !ts.isIdentifier(node.name)) || ts.isBindingElement(node) || (ts.isExpression(node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) && !isTypedByPlace(node));
      if (shape && untyped && !unsure && isValue && !isGivenByCall(node) && holdsUntyped(checker.getTypeAtLocation(node))) {
        unsure = { line: lineOf(node), expression: shown(node.parent), why: `holds ${shown(ts.isBindingElement(node) || ts.isParameter(node) ? node.name : node)}, which has no type, so nothing says whether it is a ${targetSymbol}` };
      }
      // A pattern reads the members of what it takes apart: `const { user: { name } } = context`.
      if (shape && !use && (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) && holds(checker.getTypeAtLocation(node))) {
        use = { line: lineOf(node), expression: shown(node.parent) };
      }
      if (shape && !use && ts.isExpression(node) && !isDeclaredName(node)) {
        const near = unsure ? null : nearShape(checker.getTypeAtLocation(node));
        if (near) unsure = { line: lineOf(node), expression: shown(node), why: near };
        const literal = ts.isObjectLiteralExpression(node) || ts.isStringLiteral(node) || ts.isArrayLiteralExpression(node);
        if ((literal && goesToShape(node)) || (!ts.isObjectLiteralExpression(node) && holds(checker.getTypeAtLocation(node)))) {
          use = { line: lineOf(node), expression: shown(node) };
        } else if (!literal && holds(checker.getTypeAtLocation(node), 0, true)) {
          unsure ??= { line: lineOf(node), expression: shown(node), why: `holds a union ${targetSymbol} is a part of` };
        }
      }
      ts.forEachChild(node, (child) => visit(child, closure));
    };
    visit(code, null);
    if (named) return { use: "named", ...(named as UnnamedUse) };
    const seen: UnnamedUse | null = inClosure ?? use;
    if (seen) return { use: "unnamed", ...(seen as UnnamedUse) };
    return unsure ? { use: "unsure", ...(unsure as UnnamedUse & { why: string }) } : { use: "none" };
  };

  const isGone = ({ file, symbol }: CodeRef): boolean => {
    const text = ts.sys.readFile(absolute(file));
    const name = symbol.split(/[.#]/).filter(Boolean).pop();
    // Its text, not its declarations: a re-export or an interface's member is there, though no code can be read for it.
    if (text === undefined) return !existsSync(absolute(file));
    return !!name && name !== "default" && name !== "constructor" && !text.includes(name);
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

  return { useOf, callOf, isGone, memberType, testCase };
}
