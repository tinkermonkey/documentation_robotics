/**
 * What the names a test case calls mean where it calls them, read from the test file's text.
 *
 * The code graph holds the same-named functions of a file as one node, so a helper called `verify` in three
 * `describe` blocks has the calls of all three (#2755), and it binds a call of a value a factory made
 * (`const handle = createHandler(deps)`, then `handle(x)`) to whatever carries that name (#2729). The text
 * says which: each name a case, or a helper of the file, calls is resolved as the language scopes it. Nothing
 * here follows a name into another file.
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
  /** The values this code calls that a call made, directly or through the file's helpers. */
  made(): MadeCall[];
}

export type Meaning =
  /** A function of this file: the definitions visible where it is called. */
  | { kind: "helper"; bodies: ScopedBody[] }
  /** A value a call returned. */
  | { kind: "made" }
  | { kind: "imported" }
  /** A parameter, or a value read from something else: the text doesn't say which function it is. */
  | { kind: "value" }
  /** No declaration of the name is visible where it is called. */
  | { kind: "unseen" };

/** A call of what a factory returned: the name called, and the calls that made the value. */
export interface MadeCall {
  name: string;
  by: Maker[];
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
  /** How many functions of the file are defined by this name. */
  definitions(name: string): number;
}

/** How deep a helper, an alias or a factory in the file is followed. */
const DEPTH = 4;
/** An object's member takes more steps: the name, what returned it, the object written there. */
const MEMBER_DEPTH = DEPTH * 3;
const PROJECT_SPECIFIER = /^(\.{1,2}(\/|$)|@\/|~\/|#)/;

type Fn = TS.FunctionDeclaration | TS.ArrowFunction | TS.FunctionExpression | TS.MethodDeclaration;

/** What a name can hold at one use: a `let` assigned in a hook holds each thing assigned. */
interface Bound {
  fns: Fn[];
  made: TS.CallExpression[];
  /** The module specifier it is imported from. */
  imported?: string;
  value?: true;
  unseen?: true;
}

export function readTestScopes(ts: typeof TS, fileName: string, text: string): TestScopes {
  const codeOf = new Map<JsTestCall, TS.Node>();
  const calls = parseJsTestCalls(ts, fileName, text, (call, code) => codeOf.set(call, code));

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

  /** The module a `require(...)`, an `import(...)` or a chain on one reads; undefined for any other call. */
  const loads = (e: TS.Expression): string | undefined => {
    e = unwrap(e);
    if (ts.isPropertyAccessExpression(e)) return loads(e.expression);
    if (!ts.isCallExpression(e)) return undefined;
    if (e.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(e.expression) && e.expression.text === "require")) {
      const [module] = e.arguments;
      return module && ts.isStringLiteralLike(module) ? module.text : "";
    }
    return loads(e.expression);
  };

  /** The values assigned to a `let` or `var`, wherever in its scope: a hook gives most of them. */
  const assigned = (decl: TS.VariableDeclaration, scope: TS.Node, name: string): TS.Expression[] => {
    const out: TS.Expression[] = [];
    const visit = (n: TS.Node): void => {
      if (
        ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.left.text === name &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken || n.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken) &&
        declarationOf(n.left, name)?.decl === decl
      ) out.push(n.right);
      ts.forEachChild(n, visit);
    };
    visit(scope);
    return out;
  };

  const nameOf = (n: TS.PropertyName | TS.BindingName): string | undefined => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : undefined);
  const merge = (into: Bound, from: Bound): void => {
    into.fns.push(...from.fns);
    into.made.push(...from.made);
    into.imported ??= from.imported;
    if (from.value || from.unseen) into.value = true;
  };

  /** The object literals a value can be: written there, held by a name, or returned by a function of the file. */
  const objectsOf = (value: TS.Expression, depth: number): TS.ObjectLiteralExpression[] => {
    if (depth > MEMBER_DEPTH) return [];
    const e = unwrap(value);
    if (ts.isObjectLiteralExpression(e)) return [e];
    if (ts.isCallExpression(e)) return fnsOf(e.expression, depth + 1).flatMap(returned).flatMap((r) => objectsOf(r, depth + 1));
    const decl = ts.isIdentifier(e) ? declarationOf(e, e.text)?.decl : undefined;
    return decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer ? objectsOf(decl.initializer, depth + 1) : [];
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
    const members = objectsOf(object, depth).flatMap((o) => o.properties.filter((m) => !!m.name && nameOf(m.name) === property));
    if (!members.length) return undefined;
    const bound: Bound = { fns: [], made: [] };
    for (const m of members) {
      if (ts.isMethodDeclaration(m)) bound.fns.push(m);
      else if (ts.isShorthandPropertyAssignment(m)) merge(bound, boundAt(m.name, property, depth + 1));
      else if (ts.isPropertyAssignment(m)) take(bound, m.initializer, depth + 1);
      else bound.value = true;
    }
    return bound;
  };

  /** Adds what `value` is to what a name or a property holds. */
  const take = (bound: Bound, value: TS.Expression, depth: number): void => {
    const e = unwrap(value);
    const module = loads(e);
    if (isFn(e)) bound.fns.push(e);
    else if (module !== undefined) bound.imported = module;
    else if (ts.isCallExpression(e)) bound.made.push(e);
    else if (ts.isIdentifier(e)) {
      if (e.text !== "undefined" && depth < MEMBER_DEPTH) merge(bound, boundAt(e, e.text, depth + 1));
    } else if (ts.isPropertyAccessExpression(e)) {
      const member = boundMember(e.expression, e.name.text, depth + 1);
      if (member) merge(bound, member);
      else bound.value = true;
    } else if (e.kind !== ts.SyntaxKind.NullKeyword) bound.value = true;
  };

  const cache = new Map<TS.Node, Bound>();
  const boundAt = (from: TS.Node, name: string, depth = 0): Bound => {
    const found = declarationOf(from, name);
    if (!found) return { fns: [], made: [], unseen: true };
    const { decl, scope } = found;
    const cached = ts.isVariableDeclaration(decl) && !ts.isIdentifier(decl.name) ? undefined : cache.get(decl);
    if (cached) return cached;
    const bound: Bound = { fns: [], made: [] };
    cache.set(decl, bound);
    if (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl)) bound.fns.push(decl);
    else if (ts.isImportDeclaration(decl)) bound.imported = (decl.moduleSpecifier as TS.StringLiteral).text;
    else if (ts.isImportEqualsDeclaration(decl)) {
      bound.imported = ts.isExternalModuleReference(decl.moduleReference) && ts.isStringLiteralLike(decl.moduleReference.expression) ? decl.moduleReference.expression.text : "";
    } else if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
      if (decl.initializer) take(bound, decl.initializer, depth);
      if (!(decl.parent.flags & ts.NodeFlags.Const)) for (const value of assigned(decl, scope, name)) take(bound, value, depth);
    } else if (ts.isVariableDeclaration(decl) && decl.initializer) {
      // Destructured: a property of an object the file writes, else part of what a call returned or of a module.
      const element = ts.isObjectBindingPattern(decl.name) ? decl.name.elements.find((el) => ts.isIdentifier(el.name) && el.name.text === name) : undefined;
      const property = element ? nameOf(element.propertyName ?? element.name) : undefined;
      const member = property ? boundMember(decl.initializer, property, depth + 1) : undefined;
      const e = unwrap(decl.initializer);
      const module = loads(e);
      if (member) merge(bound, member);
      else if (module !== undefined) bound.imported = module;
      else if (ts.isCallExpression(e)) bound.made.push(e);
      else bound.value = true;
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

  /** The calls, of another file's functions or globals, that made the value `call` returns. */
  const makers = (call: TS.CallExpression, depth: number): Maker[] => {
    if (depth > DEPTH) return [];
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
      if (fns.length) return { kind: "helper", bodies: fns.map(bodyFor) };
      if (bound.some((b) => b.made.length)) return { kind: "made" };
      if (bound.some((b) => b.imported !== undefined)) return { kind: "imported" };
      return { kind: bound.some((b) => b.value) ? "value" : "unseen" };
    };
    const madeIn = (at: TS.Node, seen: Set<TS.Node>, depth: number): MadeCall[] => {
      const out: MadeCall[] = [];
      if (seen.has(at) || depth > DEPTH) return out;
      seen.add(at);
      const visit = (n: TS.Node): void => {
        if (ts.isCallExpression(n)) {
          const callee = unwrap(n.expression);
          if (ts.isIdentifier(callee)) {
            const bound = boundAt(callee, callee.text);
            if (bound.fns.length) for (const fn of bound.fns) out.push(...madeIn(fn, seen, depth + 1));
            else {
              const by = bound.made.flatMap((c) => makers(c, 0));
              if (by.length) out.push({ name: callee.text, by });
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(at);
      return out;
    };
    const body: ScopedBody = {
      calls: callsUnder(ts, code),
      text: code.getText(),
      means: meaningOf,
      made: () => madeIn(code, new Set(), 0),
    };
    bodies.set(code, body);
    return body;
  };

  let defined: Map<string, Set<TS.Node>> | undefined;
  const definitions = (name: string): number => {
    if (!defined) {
      defined = new Map();
      const add = (n: string, at: TS.Node) => (defined!.get(n) ?? defined!.set(n, new Set()).get(n)!).add(at);
      const visit = (n: TS.Node): void => {
        if (ts.isFunctionDeclaration(n) && n.name && n.body) add(n.name.text, n);
        else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isFn(unwrap(n.initializer))) add(n.name.text, n);
        else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && isFn(unwrap(n.right))) add(n.left.text, n);
        ts.forEachChild(n, visit);
      };
      const [first] = codeOf.values();
      if (first) visit(first.getSourceFile());
    }
    return defined.get(name)?.size ?? 0;
  };

  return {
    calls,
    bodyOf: (call) => {
      const code = codeOf.get(call);
      return code ? bodyFor(code) : undefined;
    },
    definitions,
  };
}
