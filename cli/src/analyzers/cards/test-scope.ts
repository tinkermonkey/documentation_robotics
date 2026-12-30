/**
 * What the names a test case calls mean where it calls them, read from the test file's text.
 *
 * The code graph holds the same-named functions of a file as one node, so a helper called `verify` in three
 * `describe` blocks has the calls of all three (#2755), and it binds a call of a value a factory made
 * (`const handle = createHandler(deps)`, then `handle(x)`) to whatever carries that name (#2729). The text
 * says which: each name a case, or a helper of the file, calls is resolved as the language scopes it. Nothing
 * here follows a name into another file.
 *
 * Syntax alone, one file at a time: core/link-evidence.ts resolves the same calls with the type checker, which
 * takes a program over the whole project; a card run reads every test file and must not pay for one. Where the
 * two differ, this one follows less.
 */
import type * as TS from "typescript";
import { callsUnder, memberOf, nameOfCallee, parseJsTestCalls, type JsTestCall } from "./js-tests.js";

/** The code of a test case's callback, or of a function of the test file. */
export interface ScopedBody {
  /** What it calls, spelled as {@link JsTestCall.calls}. */
  calls: string[];
  /** Its text, for the URLs it quotes. */
  text: string;
  /** What a bare name means where this code calls it; undefined when it doesn't call it by that name. */
  means(name: string): Meaning | undefined;
  /** The functions of the file a member call (`fixture.run`) can be; none when the text doesn't show the object. */
  member(callee: string): ScopedBody[];
  /** The values this code calls that a call made, directly or through the file's helpers. */
  made(): MadeCall[];
  /** The methods this code calls on an instance (`storage.load()`), directly or through the file's helpers. */
  instances(): InstanceCall[];
}

export type Meaning =
  /** A function of this file: the definitions visible where it is called. `imported`: another call of the name here is of an import. */
  | { kind: "helper"; bodies: ScopedBody[]; imported?: true }
  /** A value a call returned. */
  | { kind: "made" }
  | { kind: "imported" }
  /** A parameter of the code, or of a function around it. */
  | { kind: "parameter" }
  /** A `let` that only suites' hooks this code isn't in give a value. */
  | { kind: "elsewhere" }
  /** A value read from something else: the text doesn't say which function it is. */
  | { kind: "value" }
  /** No declaration of the name is visible where it is called. */
  | { kind: "unseen" };

/** A call of what a factory returned: the name called, and the calls that made the value. */
export interface MadeCall {
  name: string;
  by: Maker[];
}

/**
 * A method called on a value the text says the origin of (#2774). A value that can be more than one thing where it is
 * called (a parameter, one of two classes, an object the test writes) is none: the text doesn't say whose method runs.
 */
export interface InstanceCall {
  method: string;
  /** Spelled as {@link JsTestCall.calls}: `storage.load`. */
  callee: string;
  /**
   * The class it is constructed from (`new Storage()`), by the name the file imports it under; or the project's call that
   * returned it (`await Model.load()`). `from`: the module specifier that name is imported by.
   */
  of: { class: string; from: string } | { factory: string; from: string };
}

export interface Maker {
  /** Spelled as {@link JsTestCall.calls}. */
  callee: string;
  /** Imported by a relative or alias path. */
  ofProject: boolean;
  /** What made the calls it was given: a wrapper (`wrap(createHandler())`) returns what is built on them. */
  given: Maker[];
}

export interface TestScopes {
  calls: JsTestCall[];
  /** The code of one of {@link calls}; undefined when its callback is not written there. */
  bodyOf(call: JsTestCall): ScopedBody | undefined;
  /** How many functions of the file a bare call of this name could be. */
  definitions(name: string): number;
  /** How many functions of the file a member call of this name could be: those, and the ones objects hold. */
  members(name: string): number;
  /** Whether the file imports this name at its top. */
  imports(name: string): boolean;
  /** The specifiers of the modules it mocks (`vi.mock("../src/storage.js")`): what it imports from one is a stand-in. */
  mocks(): string[];
}

/** How deep a helper, an alias or a factory in the file is followed. */
const DEPTH = 4;
/** An object's member takes more steps: the name, what returned it, the object written there. */
const MEMBER_DEPTH = DEPTH * 3;
/** A module of the project, by a relative or alias path. */
export const PROJECT_SPECIFIER = /^(\.{1,2}(\/|$)|@\/|~\/|#)/;

type Fn = TS.FunctionDeclaration | TS.ArrowFunction | TS.FunctionExpression | TS.MethodDeclaration;

/** What a name can hold at one use: a `let` assigned in a hook holds each thing assigned. */
interface Bound {
  fns: Fn[];
  made: TS.CallExpression[];
  /** Constructed there; {@link value} is set too. */
  built: TS.NewExpression[];
  /** It can also hold something else than {@link fns}, {@link made} and {@link built}, or something the text doesn't show. */
  other?: true;
  /** What a case or suite below the use also gives it: code above the suites runs for them. */
  below?: TS.Expression[];
  /** The module specifier it is imported from. */
  imported?: string;
  value?: true;
  unseen?: true;
  parameter?: true;
  elsewhere?: true;
}

export function readTestScopes(ts: typeof TS, fileName: string, text: string, sf?: TS.SourceFile): TestScopes {
  const codeOf = new Map<JsTestCall, TS.Node>();
  const calls = parseJsTestCalls(ts, fileName, text, (call, code) => codeOf.set(call, code), sf);

  const isFn = (n: TS.Node): n is Fn =>
    ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
  /** The expression without what doesn't change its value: parentheses, `await`, a type assertion, `!`. */
  const unwrap = (e: TS.Expression): TS.Expression => {
    while (
      ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isAsExpression(e) ||
      ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)
    ) e = e.expression;
    return e;
  };
  const isNothing = (e: TS.Expression): boolean => e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined");
  const binds = (b: TS.BindingName, name: string): boolean =>
    ts.isIdentifier(b) ? b.text === name : b.elements.some((el) => !ts.isOmittedExpression(el) && binds(el.name, name));

  /** The declaration a name used at `from` refers to, with the node that holds its scope. */
  const declarationOf = (from: TS.Node, name: string): { scope: TS.Node; decl: TS.Node } | undefined => {
    for (let p: TS.Node | undefined = from.parent; p; p = p.parent) {
      if (ts.isFunctionLike(p)) {
        const param = p.parameters.find((x) => binds(x.name, name));
        if (param) return { scope: p, decl: param };
        if (ts.isFunctionExpression(p) && p.name?.text === name) return { scope: p, decl: p };
      }
      if (ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
        for (const s of p.statements) {
          if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name?.text === name) return { scope: p, decl: s };
          if (ts.isVariableStatement(s)) {
            const d = s.declarationList.declarations.find((x) => binds(x.name, name));
            if (d) return { scope: p, decl: d };
          }
          if (ts.isImportDeclaration(s)) {
            const clause = s.importClause;
            const named = clause?.namedBindings;
            const imports =
              clause?.name?.text === name ||
              (!!named && (ts.isNamespaceImport(named) ? named.name.text === name : named.elements.some((el) => el.name.text === name)));
            if (imports) return { scope: p, decl: s };
          }
          if (ts.isImportEqualsDeclaration(s) && s.name.text === name) return { scope: p, decl: s };
        }
      }
      if ((ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer && ts.isVariableDeclarationList(p.initializer)) {
        const d = p.initializer.declarations.find((x) => binds(x.name, name));
        if (d) return { scope: p, decl: d };
      }
      if (ts.isCatchClause(p) && p.variableDeclaration && binds(p.variableDeclaration.name, name)) return { scope: p, decl: p.variableDeclaration };
    }
    return undefined;
  };

  /**
   * The module a `require(...)`, an `import(...)` or a chain on one reads; undefined for any other call.
   * `direct`: the module or a property of it, never what a call on it gave.
   */
  const loads = (e: TS.Expression, how: "chain" | "called" | "direct" = "chain"): string | undefined => {
    e = unwrap(e);
    if (ts.isPropertyAccessExpression(e)) return loads(e.expression, how);
    if (!ts.isCallExpression(e)) return undefined;
    const callee = e.expression;
    // `jest.requireActual` and `vi.importActual` give the module itself, past any mock of it.
    const actual =
      ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
      /^(jest\.requireActual|vi\.importActual)$/.test(`${callee.expression.text}.${callee.name.text}`);
    const load = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require");
    if (load || (actual && how !== "called")) {
      const [module] = e.arguments;
      const specifier = module && ts.isStringLiteralLike(module) ? module.text : "";
      // A package's actual module is no more the project's than what the test mocks it with.
      if (load || PROJECT_SPECIFIER.test(specifier)) return specifier;
    }
    return how === "direct" ? undefined : loads(e.expression, "called");
  };

  /** The callbacks of the file's suites and cases. */
  const testScopes = new Set(codeOf.values());
  /** The innermost suite or case `node` is written in; undefined outside them all. */
  const testScopeOf = (node: TS.Node): TS.Node | undefined => {
    for (let p: TS.Node | undefined = node; p; p = p.parent) if (testScopes.has(p)) return p;
    return undefined;
  };
  /** Whether what runs in the suite or case `owner` runs for code written at `at`: a sibling's hooks don't. */
  const runsFor = (owner: TS.Node | undefined, at: TS.Node): boolean => {
    for (let p: TS.Node | undefined = at; owner && p; p = p.parent) if (p === owner) return true;
    return !owner;
  };

  /**
   * The values assigned to a `let` or `var`, anywhere in its scope: a hook gives most of them. `resets`: a setup
   * hook gives it on every run, without reading what it held, so it replaces what the declaration gave.
   */
  type Assigned = { value: TS.Expression; owner: TS.Node | undefined; resets: boolean };
  const SETUP_HOOK = /^(beforeEach|beforeAll|before|setup)$/;
  const resets = (n: TS.BinaryExpression, name: string): boolean => {
    if (n.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
    // Emptying it, or building on it (`run = wrap(run)`), replaces nothing.
    if (n.right.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(n.right) && n.right.text === "undefined")) return false;
    const reads = (x: TS.Node): boolean => (ts.isIdentifier(x) && x.text === name) || !!ts.forEachChild(x, (y) => reads(y) || undefined);
    if (reads(n.right)) return false;
    let at: TS.Node = n;
    while (ts.isParenthesizedExpression(at.parent)) at = at.parent;
    if (ts.isExpressionStatement(at.parent) && ts.isBlock(at.parent.parent)) at = at.parent.parent;
    const hook = at.parent;
    if (!hook || !(ts.isArrowFunction(hook) || ts.isFunctionExpression(hook)) || hook.body !== at) return false;
    return ts.isCallExpression(hook.parent) && ts.isIdentifier(hook.parent.expression) && SETUP_HOOK.test(hook.parent.expression.text);
  };
  const assignments = new Map<TS.Node, Assigned[]>();
  const assigned = (decl: TS.VariableDeclaration, scope: TS.Node, name: string) => {
    const known = assignments.get(decl);
    if (known) return known;
    const out: Assigned[] = [];
    assignments.set(decl, out);
    const visit = (n: TS.Node): void => {
      if (
        ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.left.text === name &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken || n.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken) &&
        declarationOf(n.left, name)?.decl === decl
      ) out.push({ value: n.right, owner: testScopeOf(n), resets: resets(n, name) });
      ts.forEachChild(n, visit);
    };
    visit(scope);
    return out;
  };

  const nameOf = (n: TS.PropertyName | TS.BindingName): string | undefined => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : undefined);
  const add = <T>(into: T[], from: readonly T[]): void => {
    for (const item of from) if (!into.includes(item)) into.push(item);
  };
  const merge = (into: Bound, from: Bound): void => {
    add(into.fns, from.fns);
    add(into.made, from.made);
    add(into.built, from.built);
    into.imported ??= from.imported;
    if (from.parameter) into.parameter = true;
    if (from.elsewhere) into.elsewhere = true;
    if (from.value || from.unseen) into.value = true;
    if (from.other || from.unseen) into.other = true;
    if (from.below) into.below = [...(into.below ?? []), ...from.below];
  };

  /** The object literals a value can be: written there, held by a name, or returned by a function of the file. */
  const objects = new Map<TS.Node, TS.ObjectLiteralExpression[]>();
  const objectsOf = (value: TS.Expression, depth: number): TS.ObjectLiteralExpression[] => {
    if (depth > MEMBER_DEPTH) return [];
    const e = unwrap(value);
    if (ts.isObjectLiteralExpression(e)) return [e];
    const known = objects.get(e);
    if (known) return known;
    // Read once, and empty while being read: a function that returns its own calls would otherwise never end.
    const out: TS.ObjectLiteralExpression[] = [];
    objects.set(e, out);
    if (ts.isCallExpression(e)) {
      for (const fn of fnsOf(e.expression, depth + 1)) for (const r of returned(fn)) add(out, objectsOf(r, depth + 1));
    } else if (ts.isIdentifier(e)) {
      const found = declarationOf(e, e.text);
      const decl = found?.decl;
      if (decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
        const here = decl.parent.flags & ts.NodeFlags.Const ? [] : assigned(decl, found.scope, e.text).filter((a) => runsFor(a.owner, e));
        if (decl.initializer && !here.some((a) => a.resets)) add(out, objectsOf(decl.initializer, depth + 1));
        const given = here
          .filter((a) => a.value.kind !== ts.SyntaxKind.NullKeyword && !(ts.isIdentifier(a.value) && a.value.text === "undefined"))
          .map((a) => objectsOf(a.value, depth + 1));
        // One assigned value the text doesn't show an object for (`ctx = setup()`): what is there isn't known.
        if (given.some((o) => !o.length)) out.length = 0;
        else for (const o of given) add(out, o);
      }
    }
    return out;
  };

  /** The functions of the file a callee can be. */
  const fnsOf = (callee: TS.Expression, depth: number): Fn[] => {
    const e = unwrap(callee);
    if (ts.isIdentifier(e)) return depth > MEMBER_DEPTH ? [] : boundAt(e, e.text, depth).fns;
    return ts.isPropertyAccessExpression(e) ? (boundMember(e.expression, e.name.text, depth)?.fns ?? []) : [];
  };

  /** What a property of an object written in the file holds; undefined when the text doesn't show the object. */
  const boundMember = (object: TS.Expression, property: string, depth: number): Bound | undefined => {
    if (depth > MEMBER_DEPTH) return undefined;
    // A spread after the property can replace it (`{ run, ...overrides }`): then the text doesn't say what it holds.
    const objects = objectsOf(object, depth);
    const members = objects.some((o) => {
      const at = o.properties.findIndex((m) => !!m.name && nameOf(m.name) === property);
      return at >= 0 && o.properties.slice(at + 1).some(ts.isSpreadAssignment);
    }) ? [] : objects.flatMap((o) => o.properties.filter((m) => !!m.name && nameOf(m.name) === property));
    if (!members.length) return undefined;
    const bound: Bound = { fns: [], made: [], built: [] };
    for (const m of members) {
      if (ts.isMethodDeclaration(m)) bound.fns.push(m);
      else if (ts.isShorthandPropertyAssignment(m)) merge(bound, boundAt(m.name, property, depth + 1));
      else if (ts.isPropertyAssignment(m)) take(bound, m.initializer, depth + 1);
      else bound.value = bound.other = true;
    }
    return bound;
  };

  /** Adds what `value` is to what a name or a property holds. */
  const take = (bound: Bound, value: TS.Expression, depth: number): void => {
    const e = unwrap(value);
    const module = loads(e);
    if (isFn(e)) bound.fns.push(e);
    else if (module !== undefined) bound.imported = module;
    else if (ts.isCallExpression(e)) takeCall(bound, e, depth);
    else if (ts.isIdentifier(e)) {
      if (e.text !== "undefined" && depth < MEMBER_DEPTH) merge(bound, boundAt(e, e.text, depth + 1));
    } else if (ts.isPropertyAccessExpression(e)) {
      const member = boundMember(e.expression, e.name.text, depth + 1);
      if (member) merge(bound, member);
      else bound.value = bound.other = true;
    } else if (ts.isNewExpression(e)) {
      bound.value = true;
      add(bound.built, [e]);
    } else if (e.kind !== ts.SyntaxKind.NullKeyword) bound.value = bound.other = true;
  };

  /** The project's module `e` is, when it is a load or a name that holds one: never what a call on it gave. */
  const moduleGiven = (e: TS.Expression): string | undefined => {
    let module = loads(e, "direct");
    if (module === undefined && ts.isIdentifier(e)) {
      const decl = declarationOf(e, e.text)?.decl;
      if (decl && ts.isImportDeclaration(decl)) module = (decl.moduleSpecifier as TS.StringLiteral).text;
      else if (decl && ts.isVariableDeclaration(decl) && decl.initializer) module = loads(decl.initializer, "direct");
    }
    return module !== undefined && PROJECT_SPECIFIER.test(module) ? module : undefined;
  };

  /** A call's value: the module a function of the file loads and returns (`await fresh()`), else what the call made. */
  const takeCall = (bound: Bound, call: TS.CallExpression, depth: number): void => {
    for (const fn of depth < DEPTH ? fnsOf(call.expression, depth + 1) : []) {
      for (const value of returned(fn)) {
        const module = moduleGiven(unwrap(value));
        if (module !== undefined) {
          bound.imported = module;
          return;
        }
      }
    }
    bound.made.push(call);
  };

  /**
   * What a callback's parameter is given by the function of the file it is passed to:
   * `withFixture(async ({ put }) => ...)` where `withFixture` calls `body({ put })`.
   */
  const passed = (bound: Bound, decl: TS.ParameterDeclaration, name: string, depth: number): void => {
    const callback = decl.parent;
    const call = callback.parent;
    if (depth > DEPTH || !ts.isCallExpression(call)) return;
    const slot = call.arguments.indexOf(callback as TS.Expression);
    if (slot < 0) return;
    const pattern = ts.isObjectBindingPattern(decl.name) ? decl.name.elements.find((el) => ts.isIdentifier(el.name) && el.name.text === name) : undefined;
    const property = pattern ? nameOf(pattern.propertyName ?? pattern.name) : undefined;
    if (!property && !ts.isIdentifier(decl.name)) return;
    for (const fn of fnsOf(call.expression, depth + 1)) {
      const parameter = fn.parameters[slot]?.name;
      if (!parameter || !ts.isIdentifier(parameter) || !fn.body) {
        bound.other = true;
        continue;
      }
      const visit = (n: TS.Node): void => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && declarationOf(n.expression, n.expression.text)?.decl === fn.parameters[slot]) {
          const given = n.arguments[callback.parameters.indexOf(decl)];
          if (given && property) {
            const member = boundMember(given, property, depth + 1);
            if (member) merge(bound, member);
            else bound.other = true;
          } else if (given) take(bound, given, depth + 1);
        }
        ts.forEachChild(n, visit);
      };
      visit(fn.body);
    }
  };

  // By declaration, then name (one destructuring declares several), then suite.
  const cache = new Map<TS.Node, Map<string, Map<TS.Node | undefined, Bound>>>();
  const boundAt = (from: TS.Node, name: string, depth = 0): Bound => {
    const found = declarationOf(from, name);
    if (!found) return { fns: [], made: [], built: [], unseen: true };
    const { decl, scope } = found;
    const reassigned = ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && !(decl.parent.flags & ts.NodeFlags.Const);
    // A `let` holds what the suites around the use gave it, so it is read once per suite or case.
    const at = reassigned ? testScopeOf(from) : undefined;
    const names = cache.get(decl) ?? new Map<string, Map<TS.Node | undefined, Bound>>();
    cache.set(decl, names);
    const reads = names.get(name) ?? new Map<TS.Node | undefined, Bound>();
    names.set(name, reads);
    const cached = reads.get(at);
    if (cached) return cached;
    const bound: Bound = { fns: [], made: [], built: [] };
    reads.set(at, bound);
    if (ts.isParameter(decl)) {
      passed(bound, decl, name, depth);
      if (!bound.fns.length && !bound.made.length && bound.imported === undefined) bound.parameter = true;
      return bound;
    }
    if (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl)) bound.fns.push(decl);
    else if (ts.isImportDeclaration(decl)) bound.imported = (decl.moduleSpecifier as TS.StringLiteral).text;
    else if (ts.isImportEqualsDeclaration(decl)) {
      bound.imported = ts.isExternalModuleReference(decl.moduleReference) && ts.isStringLiteralLike(decl.moduleReference.expression) ? decl.moduleReference.expression.text : "";
    } else if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
      const all = reassigned ? assigned(decl, scope, name) : [];
      const here = all.filter((a) => runsFor(a.owner, from));
      if (decl.initializer && !here.some((a) => a.resets)) take(bound, decl.initializer, depth);
      if (reassigned) {
        for (const { value } of here) take(bound, value, depth);
        const later = all.filter((a) => !here.includes(a) && runsFor(at, a.value) && !isNothing(unwrap(a.value)));
        if (later.length) bound.below = later.map((a) => a.value);
        if (!here.length && all.length && !bound.fns.length && !bound.made.length && bound.imported === undefined && !bound.value) {
          // A helper written above the suites runs for the case that calls it. Its value is known when every
          // case of the file is in the one suite that sets it, or when every suite sets it from one module.
          const below = all.filter((a) => runsFor(at, a.value));
          const modules = new Set(below.map((a) => loads(a.value, "direct")));
          const owner = new Set(below.map((a) => a.owner)).size === 1 ? below[0].owner : undefined;
          const only = !!owner && [...codeOf].every(([call, code]) => call.kind !== "case" || runsFor(owner, code));
          const [module] = modules;
          // With no suite below it setting it (an earlier case did), the value stays one the text doesn't identify.
          if (only) {
            delete bound.below;
            for (const { value } of below) take(bound, value, depth);
          }
          else if (modules.size === 1 && module !== undefined) bound.imported = module;
          else if (below.length) bound.elsewhere = true;
        }
      }
    } else if (ts.isVariableDeclaration(decl) && decl.initializer) {
      // Destructured: a property of an object the file writes, else part of what a call returned or of a module.
      const element = ts.isObjectBindingPattern(decl.name) ? decl.name.elements.find((el) => ts.isIdentifier(el.name) && el.name.text === name) : undefined;
      const property = element ? nameOf(element.propertyName ?? element.name) : undefined;
      const member = property ? boundMember(decl.initializer, property, depth + 1) : undefined;
      const e = unwrap(decl.initializer);
      const module = loads(e);
      if (member) merge(bound, member);
      else if (module !== undefined) bound.imported = module;
      else if (ts.isCallExpression(e)) {
        takeCall(bound, e, depth);
        bound.other = true; // Part of what the call returned, not all of it.
      } else bound.value = bound.other = true;
    }
    if (!bound.fns.length && !bound.made.length && bound.imported === undefined) bound.value = true;
    return bound;
  };

  /** What a function of the file returns. */
  const returned = (fn: Fn): TS.Expression[] => {
    const out: TS.Expression[] = [];
    if (fn.body && !ts.isBlock(fn.body)) out.push(fn.body);
    const visit = (n: TS.Node): void => {
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
      if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
    };
    if (fn.body && ts.isBlock(fn.body)) ts.forEachChild(fn.body, visit);
    return out;
  };

  /** The calls a function of the file returns. */
  const returnedCalls = (fn: Fn): TS.CallExpression[] =>
    returned(fn).flatMap((value) => {
      const e = unwrap(value);
      if (ts.isCallExpression(e)) return [e];
      return ts.isIdentifier(e) ? boundAt(e, e.text).made : [];
    });

  const readMakers = new Map<TS.CallExpression, Maker[][]>();
  /** The calls, of another file's functions or globals, that made the value `call` returns. */
  const makers = (call: TS.CallExpression, depth: number): Maker[] => {
    if (depth > DEPTH) return [];
    const byDepth = readMakers.get(call) ?? readMakers.set(call, []).get(call)!;
    if (!byDepth[depth]) {
      // Read once: a factory that returns its own calls in many branches would otherwise be read for each path.
      const out: Maker[] = [];
      add(out, makersOf(call, depth));
      byDepth[depth] = out;
    }
    return byDepth[depth];
  };
  const makersOf = (call: TS.CallExpression, depth: number): Maker[] => {
    let callee: TS.Expression = unwrap(call.expression);
    if (ts.isCallExpression(callee)) return makers(callee, depth + 1);
    // `load.bind(x)` is `load`.
    const bind = ts.isPropertyAccessExpression(callee) && callee.name.text === "bind";
    if (bind) callee = unwrap((callee as TS.PropertyAccessExpression).expression);
    const spelled = memberOf(ts, callee) ?? nameOfCallee(ts, callee);
    if (!spelled) return [];
    let root: TS.Expression = callee;
    while (ts.isPropertyAccessExpression(root)) root = unwrap(root.expression);
    const bound = ts.isIdentifier(root) ? boundAt(root, root.text) : undefined;
    if (ts.isIdentifier(callee) && bound) {
      if (bound.fns.length) return bound.fns.flatMap(returnedCalls).flatMap((c) => makers(c, depth + 1));
      if (bound.made.length) return bound.made.flatMap((c) => makers(c, depth + 1));
    }
    const given = bind ? [] : call.arguments.map(unwrap).filter(ts.isCallExpression).flatMap((c) => makers(c, depth + 1));
    return [{ callee: spelled, ofProject: bound?.imported !== undefined && PROJECT_SPECIFIER.test(bound.imported), given }];
  };

  type Origin = InstanceCall["of"];
  /** The one origin these agree on; undefined when any has none, or they differ. */
  const agreed = (origins: Array<Origin | undefined>): Origin | undefined => {
    const keys = new Set(origins.map((o) => o && JSON.stringify(o)));
    return keys.size === 1 ? origins[0] : undefined;
  };
  /**
   * What the file changes where a name's own declaration doesn't show it: a name that a pattern, a loop or a second `var`
   * gives a value, a property it assigns or stubs. A property is changed for the suite or case that does it.
   */
  type Change = { owner: TS.Node | undefined; on: "global" | "object" | undefined };
  let changed: { names: Set<TS.Node>; properties: Map<string, Change[]> } | undefined;
  const changes = () => {
    if (changed) return changed;
    const found = (changed = { names: new Set<TS.Node>(), properties: new Map<string, Change[]>() });
    const property = (name: string, receiver: TS.Expression, at: TS.Node): void => {
      const e = unwrap(receiver);
      const plain = ts.isObjectLiteralExpression(e) || (ts.isIdentifier(e) && objectsOf(e, 0).length > 0);
      const on = ts.isIdentifier(e) && (foreign.has(e.text) || !declarationOf(e, e.text)) ? "global" : plain ? "object" : undefined;
      (found.properties.get(name) ?? found.properties.set(name, []).get(name)!).push({ owner: testScopeOf(at), on });
    };
    const rename = (n: TS.Identifier): void => {
      const decl = declarationOf(n, n.text)?.decl;
      if (decl) found.names.add(decl);
    };
    const target = (n: TS.Node): void => {
      if (ts.isIdentifier(n)) rename(n);
      else if (ts.isPropertyAccessExpression(n)) property(n.name.text, n.expression, n);
      else ts.forEachChild(n, target);
    };
    const vars = new Map<TS.Node | undefined, Map<string, TS.VariableDeclaration[]>>();
    /** `vi.spyOn(storage, "load")`, by the name it is held under: the method still runs until the spy is given another. */
    const spies: Array<{ held: TS.Node; name: string; on: TS.Expression }> = [];
    const mocks = (n: TS.Node): boolean => ts.isPropertyAccessExpression(n) && /^(mock(Return|Resolved|Rejected|Implementation)|and$)/.test(n.name.text) &&
      !(n.name.text === "and" && ts.isPropertyAccessExpression(n.parent) && n.parent.name.text === "callThrough");
    const visit = (n: TS.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const left = unwrap(n.left);
        const read = n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken || n.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken;
        if (ts.isElementAccessExpression(left)) {
          if (ts.isStringLiteralLike(left.argumentExpression)) property(left.argumentExpression.text, left.expression, n);
        } else if (!ts.isIdentifier(left) || !read) target(left);
      } else if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) target(n.initializer);
      else if (ts.isVariableDeclarationList(n) && !(n.flags & ts.NodeFlags.BlockScoped)) {
        let fn: TS.Node | undefined = n;
        while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
        const own = vars.get(fn) ?? vars.set(fn, new Map()).get(fn)!;
        for (const d of n.declarations) if (ts.isIdentifier(d.name)) (own.get(d.name.text) ?? own.set(d.name.text, []).get(d.name.text)!).push(d);
      } else if (ts.isCallExpression(n)) {
        const called = memberOf(ts, n.expression) ?? nameOfCallee(ts, n.expression) ?? "";
        const [on, what] = n.arguments;
        if (on && what && ts.isStringLiteralLike(what)) {
          let at: TS.Node = n;
          while (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent;
          // `vi.spyOn(storage, "load").mockReturnValue(1)`, Jasmine's `.and`, sinon's `stub`, node:test's `mock.method`.
          if (/(^|\.)stub$|^sinon\.replace$|^mock\.method$|^Object\.defineProperty$/.test(called) || (/(^|\.)spyOn$/.test(called) && mocks(at.parent))) property(what.text, on, n);
          else if (/(^|\.)spyOn$/.test(called)) {
            const held = ts.isVariableDeclaration(at.parent) ? at.parent : ts.isBinaryExpression(at.parent) && ts.isIdentifier(at.parent.left) ? declarationOf(at.parent.left, at.parent.left.text)?.decl : undefined;
            if (held) spies.push({ held, name: what.text, on });
          }
        } else if (called === "Object.assign" && on) {
          for (const from of n.arguments.slice(1)) if (ts.isObjectLiteralExpression(from)) for (const m of from.properties) if (m.name && nameOf(m.name)) property(nameOf(m.name)!, on, n);
        }
      }
      ts.forEachChild(n, visit);
    };
    const [first] = codeOf.values();
    const file = first?.getSourceFile();
    if (file) visit(file);
    for (const own of vars.values()) for (const decls of own.values()) if (decls.length > 1) for (const d of decls) found.names.add(d);
    const given = (n: TS.Node): void => {
      if (mocks(n)) {
        const spy = unwrap((n as TS.PropertyAccessExpression).expression);
        const decl = ts.isIdentifier(spy) ? declarationOf(spy, spy.text)?.decl : undefined;
        for (const s of spies) if (s.held === decl) property(s.name, s.on, n);
      }
      ts.forEachChild(n, given);
    };
    if (file && spies.length) given(file);
    return found;
  };
  /** Whether the file gives a property of this name another value for the code at `at`; a helper's code runs for the cases below it too. */
  const replaced = (name: string, at: TS.Node, stubs: (c: Change) => boolean): boolean =>
    (changes().properties.get(name) ?? []).some((c) => stubs(c) && (runsFor(c.owner, at) || runsFor(testScopeOf(at), c.owner!)));
  const originOfBound = (b: Bound, depth: number): Origin | undefined =>
    b.other || b.fns.length || b.imported !== undefined || b.parameter || b.elsewhere || b.unseen ? undefined : agreed([...b.built, ...b.made, ...(b.below ?? [])].map((e) => originOf(e, depth + 1)));
  /** The module of the project a name is imported from, where `e` uses it. */
  const projectModule = (e: TS.Identifier): string | undefined => {
    const module = boundAt(e, e.text).imported;
    return module !== undefined && PROJECT_SPECIFIER.test(module) ? module : undefined;
  };
  // What a package gives is no instance of the project's: most calls of a test start with its runner's `expect`.
  const foreign = new Set<string>();
  for (const s of [...codeOf.values()][0]?.getSourceFile().statements ?? []) {
    if (!ts.isImportDeclaration(s) || !s.importClause || PROJECT_SPECIFIER.test((s.moduleSpecifier as TS.StringLiteral).text)) continue;
    const { name, namedBindings } = s.importClause;
    if (name) foreign.add(name.text);
    if (namedBindings && ts.isNamespaceImport(namedBindings)) foreign.add(namedBindings.name.text);
    else if (namedBindings) for (const el of namedBindings.elements) foreign.add(el.name.text);
  }
  const origins = new Map<TS.Node, Origin | undefined>();
  /** What a value was constructed from or returned by, when the text says one thing. */
  const originOf = (value: TS.Expression, depth: number): Origin | undefined => {
    if (depth > MEMBER_DEPTH) return undefined;
    const e = unwrap(value);
    if (!origins.has(e)) {
      // Read once, and unknown while being read: a value built on itself would otherwise never end.
      origins.set(e, undefined);
      origins.set(e, readOrigin(e, depth));
    }
    return origins.get(e);
  };
  const readOrigin = (e: TS.Expression, depth: number): Origin | undefined => {
    if (ts.isNewExpression(e)) {
      const cls = unwrap(e.expression);
      // A class the test file declares is a stand-in, or a subclass: whose method runs is not said.
      const from = ts.isIdentifier(cls) ? projectModule(cls) : undefined;
      return from !== undefined ? { class: (cls as TS.Identifier).text, from } : undefined;
    }
    const held = heldBy(e);
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) return held && originOfBound(held, depth);
    if (!ts.isCallExpression(e)) return undefined;
    const callee = unwrap(e.expression);
    if (isChanged(callee)) return undefined;
    const maker = heldBy(callee);
    const fns = maker?.fns ?? [];
    // One that can also be something else (`let make = () => ...; make = other`) returns what the text doesn't say.
    if (fns.length && (maker!.other || maker!.below || maker!.made.length || maker!.built.length || maker!.imported !== undefined || maker!.parameter || maker!.elsewhere)) return undefined;
    if (fns.length) return agreed(fns.flatMap((fn) => returned(fn)).filter((r) => !isNothing(unwrap(r))).map((r) => originOf(r, depth + 1)));
    // `load()` and `Model.load()`: what they are declared to return is for the code graph to say.
    const root = ts.isPropertyAccessExpression(callee) ? unwrap(callee.expression) : callee;
    const from = ts.isIdentifier(root) ? projectModule(root) : undefined;
    return from !== undefined ? { factory: memberOf(ts, callee) ?? (root as TS.Identifier).text, from } : undefined;
  };
  /** Whether the file changes a name or a property out of sight of its declaration. */
  const isChanged = (e: TS.Expression): boolean => {
    const other = (property: string) => replaced(property, e, (c) => c.on !== "global");
    if (ts.isPropertyAccessExpression(e)) return other(e.name.text);
    const decl = ts.isIdentifier(e) ? declarationOf(e, e.text)?.decl : undefined;
    if (!decl || changes().names.has(decl)) return !!decl;
    if (!ts.isVariableDeclaration(decl) || !decl.initializer) return false;
    // `const { s } = ctx` and `const s = ctx.s` hold what the property is given.
    const read = unwrap(decl.initializer);
    if (ts.isIdentifier(decl.name)) return ts.isPropertyAccessExpression(read) && other(read.name.text);
    const element = ts.isObjectBindingPattern(decl.name) ? decl.name.elements.find((el) => binds(el.name, (e as TS.Identifier).text)) : undefined;
    const property = element && nameOf(element.propertyName ?? element.name);
    return !!property && other(property);
  };
  /** What a name or a property holds; undefined when the text doesn't show it. */
  const heldBy = (e: TS.Expression): Bound | undefined => {
    if (isChanged(e)) return undefined;
    if (ts.isIdentifier(e)) return boundAt(e, e.text);
    return ts.isPropertyAccessExpression(e) ? boundMember(e.expression, e.name.text, 0) : undefined;
  };

  const bodies = new Map<TS.Node, ScopedBody>();
  const bodyFor = (code: TS.Node): ScopedBody => {
    const known = bodies.get(code);
    if (known) return known;
    let uses: Map<string, TS.Identifier[]> | undefined;
    const used = () => {
      if (uses) return uses;
      uses = new Map();
      const visit = (n: TS.Node): void => {
        if (ts.isCallExpression(n)) {
          const callee = unwrap(n.expression);
          if (ts.isIdentifier(callee)) (uses!.get(callee.text) ?? uses!.set(callee.text, []).get(callee.text)!).push(callee);
        }
        ts.forEachChild(n, visit);
      };
      visit(code);
      return uses;
    };
    const meaningOf = (name: string): Meaning | undefined => {
      const at = used().get(name);
      if (!at) return undefined;
      const bound = at.map((id) => boundAt(id, name));
      const fns = [...new Set(bound.flatMap((b) => b.fns))];
      const imported = bound.some((b) => b.imported !== undefined);
      if (fns.length) return { kind: "helper", bodies: fns.map(bodyFor), ...(imported ? { imported: true as const } : {}) };
      if (imported) return { kind: "imported" };
      if (bound.some((b) => b.made.length)) return { kind: "made" };
      if (bound.some((b) => b.parameter)) return { kind: "parameter" };
      if (bound.some((b) => b.elsewhere)) return { kind: "elsewhere" };
      return { kind: bound.some((b) => b.value) ? "value" : "unseen" };
    };
    const member = (spelled: string): ScopedBody[] => {
      const fns: Fn[] = [];
      const visit = (n: TS.Node): void => {
        if (ts.isCallExpression(n)) {
          const callee = unwrap(n.expression);
          if (ts.isPropertyAccessExpression(callee) && (memberOf(ts, callee) ?? nameOfCallee(ts, callee)) === spelled) {
            add(fns, boundMember(callee.expression, callee.name.text, 0)?.fns ?? []);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(code);
      return fns.map(bodyFor);
    };
    /** The name a chain starts with: `expect` for `expect(x).resolves.toBe`. */
    const rootOf = (e: TS.Expression): string | undefined => {
      let at = unwrap(e);
      while (ts.isPropertyAccessExpression(at) || ts.isCallExpression(at)) at = unwrap(at.expression);
      return ts.isIdentifier(at) ? at.text : undefined;
    };
    type Called = { made: MadeCall[]; instances: InstanceCall[] };
    const calledIn = (at: TS.Node, seen: Set<TS.Node>, depth: number, out: Called): Called => {
      if (seen.has(at) || depth > DEPTH) return out;
      seen.add(at);
      const visit = (n: TS.Node): void => {
        if (ts.isCallExpression(n)) {
          const callee = unwrap(n.expression);
          if (ts.isIdentifier(callee)) {
            const bound = boundAt(callee, callee.text);
            if (bound.fns.length) for (const fn of bound.fns) calledIn(fn, seen, depth + 1, out);
            else {
              const by = bound.made.flatMap((c) => makers(c, 0));
              if (by.length) out.made.push({ name: callee.text, by });
            }
          } else if (ts.isPropertyAccessExpression(callee)) {
            const root = rootOf(callee.expression);
            const method = callee.name.text;
            const of = (root !== undefined && foreign.has(root)) || replaced(method, n, (c) => !c.on) ? undefined : originOf(callee.expression, 0);
            if (of) out.instances.push({ method, callee: memberOf(ts, callee) ?? method, of });
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(at);
      return out;
    };
    let called: Called | undefined;
    const read = () => (called ??= calledIn(code, new Set(), 0, { made: [], instances: [] }));
    const body: ScopedBody = {
      calls: callsUnder(ts, code),
      text: code.getText(),
      means: meaningOf,
      member,
      made: () => read().made,
      instances: () => read().instances,
    };
    bodies.set(code, body);
    return body;
  };

  let defined: { named: Map<string, Set<TS.Node>>; held: Map<string, Set<TS.Node>> } | undefined;
  const read = () => {
    if (!defined) {
      defined = { named: new Map(), held: new Map() };
      const add = (into: Map<string, Set<TS.Node>>, n: string, at: TS.Node) => (into.get(n) ?? into.set(n, new Set()).get(n)!).add(at);
      const count = (n: string, at: TS.Node) => add(defined!.named, n, at);
      const hold = (n: string, at: TS.Node) => add(defined!.held, n, at);
      const visit = (n: TS.Node): void => {
        if (ts.isFunctionDeclaration(n) && n.name && n.body) count(n.name.text, n);
        else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isFn(unwrap(n.initializer))) count(n.name.text, n);
        else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && isFn(unwrap(n.right))) count(n.left.text, n);
        else if (ts.isMethodDeclaration(n) && n.body && ts.isObjectLiteralExpression(n.parent) && nameOf(n.name)) hold(nameOf(n.name)!, n);
        else if (ts.isPropertyAssignment(n) && isFn(unwrap(n.initializer)) && nameOf(n.name)) hold(nameOf(n.name)!, n);
        ts.forEachChild(n, visit);
      };
      const [first] = codeOf.values();
      if (first) visit(first.getSourceFile());
    }
    return defined;
  };
  const definitions = (name: string): number => read().named.get(name)?.size ?? 0;
  const members = (name: string): number => definitions(name) + (read().held.get(name)?.size ?? 0);

  const mocked = (): string[] => {
    const out = new Set<string>();
    const visit = (n: TS.Node): void => {
      const [module] = ts.isCallExpression(n) ? n.arguments : [];
      if (module && /\.(mock|doMock|unstable_mockModule|module)$/.test(memberOf(ts, (n as TS.CallExpression).expression) ?? "")) {
        const specifier = ts.isStringLiteralLike(module) ? module.text : loads(module, "direct");
        if (specifier) out.add(specifier);
      }
      ts.forEachChild(n, visit);
    };
    const [first] = codeOf.values();
    if (first) visit(first.getSourceFile());
    return [...out];
  };
  let mocks: string[] | undefined;

  return {
    calls,
    mocks: () => (mocks ??= mocked()),
    bodyOf: (call) => {
      const code = codeOf.get(call);
      return code ? bodyFor(code) : undefined;
    },
    definitions,
    members,
    imports: (name) => {
      const [first] = codeOf.values();
      const file = first?.getSourceFile();
      // The name's declaration as seen from the file itself: a local of the same name doesn't hide the import.
      return !!file?.statements.some((s) => {
        if (!ts.isImportDeclaration(s)) return false;
        const named = s.importClause?.namedBindings;
        // `import { handle as realHandle }` imports `handle` too.
        return s.importClause?.name?.text === name || (!!named && ts.isNamedImports(named) && named.elements.some((el) => el.name.text === name || el.propertyName?.text === name));
      });
    },
  };
}
