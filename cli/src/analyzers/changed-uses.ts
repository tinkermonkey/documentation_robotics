/**
 * What the code a range changed uses (#2721): the elements whose own code it left alone but whose use by the changed
 * code may have changed. An element is named when the changed code calls it on a changed line, calls it under a
 * condition that changed (for a call made for what it does, also an earlier exit's condition that changed, or a
 * condition that reads what a changed function returns), or runs it as an external program on a
 * changed line. Leads to read, never drift and never staged: most value-returning helpers need no edit.
 *
 * Read from git's changed lines, the files as they are now and the code graph's calls. A call in a JavaScript or
 * TypeScript file is found by its syntax tree; in another language, or in a tree too deep to walk, only a call on a
 * changed line is found. A removed condition leaves nothing to read.
 */

import path from "node:path";
import type * as TS from "typescript";
import type { ChangesetGraph } from "../core/changeset-graph.js";
import type { RenameMap } from "../core/code-matcher.js";
import { withoutComments } from "../core/build-evidence.js";
import { requireTypeScript, scriptKind } from "./cards/js-tests.js";
import { TEST_PATH } from "./cards/routes.js";
import { symbolSpellings, type ExtractionGraph } from "./cards/extract.js";
import { changedInRange } from "./code-changes.js";
import { isMember, resolvedToDefinition } from "./call-evidence.js";
import { allBySymbol, indexExisting, languageFamily, weakCallKeys, type CodeChanges, type ExistingIndex } from "./extraction-plan.js";

export type UseReason = "condition" | "changedLine";

export interface ChangedUse {
  id: string;
  /** The symbol the changed code calls, or `program` it runs. */
  symbol?: string;
  program?: string;
  /** The function or method of the changed code that uses it (its file when in none), and where. */
  via: string;
  viaFile: string;
  line: number;
  why: UseReason;
  /** How many symbols outside test files call it, by the graph: given only for a common helper. */
  callers?: number;
}

/** More callers than this, outside test files, make a callee a common helper: still listed, after the others. */
export const COMMON_CALLERS = 8;

export interface ChangedUsesInput {
  changes: Pick<CodeChanges, "changed" | "hunks" | "hunksError">;
  /** A changed file's text as it is now. */
  textOf: (file: string) => string | null | undefined;
  extraction: Pick<ExtractionGraph, "edges" | "config" | "project" | "symbolLines" | "callerCounts"> & { symbols?: ExtractionGraph["symbols"] };
  graph: ChangesetGraph;
  renames?: RenameMap;
  /**
   * The whole range's changes, when `changes` is only the files a pass reads: whether a callee's own code changed, and
   * which functions a guard may read, are the range's to say.
   */
  range?: Pick<CodeChanges, "changed" | "hunks">;
  /** Files the code index is behind on (normalized): no line of theirs can be placed. */
  stale?: ReadonlySet<string>;
  /** Elements not to name: their own code changed, or the run adds or deletes them. */
  exclude: ReadonlySet<string>;
  layers?: readonly string[];
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;
const CODE = /\.([cm]?[jt]sx?|py|go|rs|java|kt|rb|cs|php|swift)$/i;

/** A call that runs a program named by a string literal, in the languages the graph reads. */
const PROGRAM_CALL =
  /(?:\b(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|execSync|execAsync|execa|Popen|subprocess\.(?:run|call|check_output|check_call)|os\.system|exec\.Command|exec\.CommandContext|Command::new|new ProcessBuilder)|(?<![\w.])exec)\s*\(\s*(?:\[\s*)?(?:ctx\s*,\s*)?["'`]([\w./-]+)/g;

/** The methods that keep a promise's result unused when the call's own is. */
const CHAINED = new Set(["then", "catch", "finally"]);
const LOGICAL = new Set(["&&", "||", "??"]);

/** Method names every built-in value has: a call of one the graph ties to nothing is not read as a changed function's. */
const BUILTIN_METHODS = new Set(
  [Array.prototype, Map.prototype, Set.prototype, String.prototype, Object.prototype, Promise.prototype, RegExp.prototype].flatMap((p) =>
    Object.getOwnPropertyNames(p)
  )
);

/** The lines of one changed file: the changed ones that hold code, and whether a span is touched. */
interface FileLines {
  code: string;
  changed: (line: number) => boolean;
  touched: (start: number, end: number) => boolean;
}

function fileLines(file: string, text: string, ranges: NonNullable<CodeChanges["hunks"]> extends Map<string, infer R> ? R : never): FileLines {
  // Comments are blanked, so a reworded comment is no changed line.
  const code = withoutComments(file, text);
  const lines = code.split("\n");
  const changed = (line: number): boolean =>
    !!lines[line - 1]?.trim() && (ranges === "all" || ranges.some(([a, b, deletion]) => !deletion && a <= line && b >= line));
  const touched = (start: number, end: number): boolean => {
    for (let line = start; line <= end; line++) if (changed(line)) return true;
    // Lines removed from inside the span.
    return ranges !== "all" && ranges.some(([a, , deletion]) => deletion === true && a >= start && a < end);
  };
  return { code, changed, touched };
}

/** A call in the changed files that may make a lead. */
interface CallSite {
  name: string;
  line: number;
  via: string;
  /** Why the site is a lead by itself; a site under a condition that reads changed functions names them instead. */
  why?: UseReason;
  reads: string[];
  /** Its result is unused: the call is made for what it does. */
  discarded: boolean;
}

interface ScriptReading {
  /** Every named function or method whose code the range touched. */
  changedNames: string[];
  sites: CallSite[];
  viaAt: (line: number) => string | undefined;
}

/** The name of a function-like declaration, `Class.method` for a member; null for anything else. */
function declaredName(ts: typeof TS, node: TS.Node): { name: string; qualified: string } | null {
  let name: string | undefined;
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && node.body) name = node.name.getText();
  else if (
    (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
    ts.isIdentifier(node.name)
  ) {
    name = node.name.text;
  }
  if (!name) return null;
  const owner = node.parent && ts.isClassDeclaration(node.parent) ? node.parent.name?.text : undefined;
  return { name, qualified: owner ? `${owner}.${name}` : name };
}

function readScript(file: string, text: string, lines: FileLines): ScriptReading {
  const ts = requireTypeScript();
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const lineAt = (pos: number) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const lineOfStart = (n: TS.Node) => lineAt(n.getStart(source));
  const changedNames: string[] = [];
  const sites: CallSite[] = [];
  const spans: Array<{ qualified: string; start: number; end: number }> = [];

  const calleeName = (call: TS.CallExpression | TS.NewExpression): string | null => {
    const e = call.expression;
    if (ts.isIdentifier(e)) return e.text;
    return ts.isPropertyAccessExpression(e) ? e.name.text : null;
  };

  /** The names a condition calls, itself or through a local it reads. */
  const namesRead = (condition: TS.Node, locals: ReadonlyMap<string, TS.Expression>): string[] => {
    const out: string[] = [];
    const visit = (node: TS.Node, follow: boolean): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        if (name) out.push(name);
      }
      if (follow && ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        const value = locals.get(node.text);
        if (value) visit(value, false);
      }
      ts.forEachChild(node, (child) => visit(child, follow));
    };
    visit(condition, true);
    return out;
  };

  /** Whether a statement leaves the block it is in. */
  const leaves = (s: TS.Statement | undefined): boolean =>
    !!s &&
    (ts.isReturnStatement(s) || ts.isThrowStatement(s) || ts.isContinueStatement(s) || ts.isBreakStatement(s) || (ts.isBlock(s) && leaves(s.statements[s.statements.length - 1])));

  /** The conditions that decide whether an `if`, its `else if`s included, leaves the block: none when no branch does. */
  const exitConditions = (s: TS.IfStatement): TS.Expression[] => {
    const rest = s.elseStatement && ts.isIfStatement(s.elseStatement) ? exitConditions(s.elseStatement) : [];
    return rest.length || leaves(s.thenStatement) || leaves(s.elseStatement) ? [s.expression, ...rest] : [];
  };

  /** The conditions a node runs under (`around`), and those of the earlier `if`s that leave before it is reached (`before`). */
  const conditionsOf = (node: TS.Node): { around: TS.Expression[]; before: TS.Expression[] } => {
    const out: TS.Expression[] = [];
    const before: TS.Expression[] = [];
    for (let child: TS.Node = node, parent = node.parent; parent && !ts.isSourceFile(parent); child = parent, parent = parent.parent) {
      if (ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
        for (const s of parent.statements) {
          if (s === child) break;
          if (ts.isIfStatement(s)) before.push(...exitConditions(s));
        }
      }
      if (ts.isIfStatement(parent) && child !== parent.expression) out.push(parent.expression);
      else if (ts.isConditionalExpression(parent) && child !== parent.condition) out.push(parent.condition);
      else if (
        ts.isBinaryExpression(parent) &&
        child === parent.right &&
        [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)
      ) {
        out.push(parent.left);
      } else if (ts.isCaseClause(parent) && child !== parent.expression) out.push(parent.expression);
      else if (ts.isWhileStatement(parent) && child === parent.statement) out.push(parent.expression);
    }
    return { around: out, before };
  };

  /** Whether nothing uses a call's result: through `await`, a logical or ternary branch, and a promise's `.then` chain. */
  const isDiscarded = (call: TS.Node): boolean => {
    for (let node = call, parent = node.parent; parent; parent = node.parent) {
      if (ts.isExpressionStatement(parent)) return true;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node && CHAINED.has(parent.name.text) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
        node = parent.parent;
      } else if (
        ts.isAwaitExpression(parent) ||
        ts.isVoidExpression(parent) ||
        ts.isParenthesizedExpression(parent) ||
        (ts.isBinaryExpression(parent) && node === parent.right && LOGICAL.has(ts.tokenToString(parent.operatorToken.kind) ?? "")) ||
        (ts.isConditionalExpression(parent) && node !== parent.condition)
      ) {
        node = parent;
      } else return false;
    }
    return false;
  };

  const walk = (node: TS.Node, via: string | undefined, locals: Map<string, TS.Expression>): void => {
    const declared = declaredName(ts, node);
    if (declared) {
      const start = lineOfStart(node);
      const end = lineAt(node.end);
      if (lines.touched(start, end)) changedNames.push(declared.name);
      if (!via) {
        via = declared.qualified;
        locals = new Map();
        spans.push({ qualified: via, start, end });
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const names = ts.isIdentifier(node.name) ? [node.name.text] : node.name.elements.flatMap((e) => (ts.isBindingElement(e) && ts.isIdentifier(e.name) ? [e.name.text] : []));
      for (const name of names) locals.set(name, node.initializer);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = calleeName(node);
      if (name) {
        const line = lineAt(node.expression.end - 1);
        // A call handed a function spans that function's body: only its own line says the call changed.
        const takesFunction = node.arguments?.some((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        let onChanged = lines.changed(line);
        for (let at = line + 1; !onChanged && !takesFunction && at <= lineAt(node.end); at++) onChanged = lines.changed(at);
        const { around, before } = conditionsOf(node);
        const discarded = isDiscarded(node);
        const changed = (c: TS.Expression) => lines.touched(lineOfStart(c), lineAt(c.end));
        // An earlier exit says when a call that was already there happens (a call on a changed line is named for that),
        // and counts only for a call made for what it does: for every call it named far more helpers and no more
        // elements that wanted an edit.
        const conditionChanged = around.some(changed) || (!onChanged && discarded && before.some(changed));
        // What a guard reads counts only for a call made for what it does: a value computed under it is the guard's own branch.
        const reads = discarded ? [...around, ...before].flatMap((c) => namesRead(c, locals)).filter((n) => n !== name) : [];
        const why: UseReason | undefined = conditionChanged ? "condition" : onChanged ? "changedLine" : undefined;
        if (why || reads.length) sites.push({ name, line, via: via ?? file, ...(why ? { why } : {}), reads, discarded });
      }
    }
    ts.forEachChild(node, (child) => walk(child, via, locals));
  };
  walk(source, undefined, new Map());
  return { changedNames, sites, viaAt: (line) => spans.find((s) => s.start <= line && line <= s.end)?.qualified };
}

/** The call sites on the changed lines of a file with no syntax tree here: the graph's callees, found by name. */
function namedSites(file: string, lines: FileLines, names: ReadonlySet<string>): CallSite[] {
  const sites: CallSite[] = [];
  const text = lines.code.split("\n");
  for (const name of names) {
    if (!/^\w+$/.test(name)) continue;
    const call = new RegExp(`\\b${name}\\s*\\(`);
    const definition = new RegExp(`\\b(def|func|fn|function)\\s+(\\([^)]*\\)\\s*)?${name}\\s*\\(`);
    for (let line = 1; line <= text.length; line++) {
      if (!lines.changed(line) || !call.test(text[line - 1]) || definition.test(text[line - 1])) continue;
      sites.push({ name, line, via: file, why: "changedLine", reads: [], discarded: false });
    }
  }
  return sites;
}

/** The programs a file runs on a changed line. */
function programsRun(lines: FileLines): Array<{ program: string; line: number }> {
  const out: Array<{ program: string; line: number }> = [];
  const lineAt = (index: number) => lines.code.slice(0, index).split("\n").length;
  for (const match of lines.code.matchAll(PROGRAM_CALL)) {
    const first = lineAt(match.index);
    const last = lineAt(match.index + match[0].length);
    for (let line = first; line <= last; line++) {
      if (!lines.changed(line)) continue;
      out.push({ program: path.posix.basename(match[1]), line: first });
      break;
    }
  }
  return out;
}

/** The system software element a program is: by its name, else the one named or described as `<program> ...`. */
function programElement(index: ExistingIndex, program: string) {
  const software = index.live.filter((e) => e.layer === "technology" && e.type === "systemsoftware");
  const name = program.toLowerCase();
  const slug = (id: string) => id.slice(id.lastIndexOf(".") + 1);
  return (
    software.find((e) => slug(e.id) === name || e.name.toLowerCase() === name) ??
    software.find((e) => slug(e.id).startsWith(`${name}-`) || (e.description ?? "").toLowerCase().startsWith(`${name},`) || (e.description ?? "").toLowerCase().startsWith(`${name} `))
  );
}

/** An import the graph has no edge for: a file with one may call what no edge says it imports. */
const DYNAMIC_IMPORT = /\bimport\s*\(/;

/**
 * Whether a JS or TS call is matched to another file's function by its name alone: the caller's file imports no such name from there
 * and nothing resolved the call, so it is likely a local function's or a parameter's (#2714). A call of a method says nothing by
 * its imports (its object may come from anywhere), so it is kept.
 */
function matchedByNameAlone(e: ExtractionGraph["edges"][number], project: string): boolean {
  if (e.imported || !e.evidence?.strategy || resolvedToDefinition(e.evidence.strategy)) return false;
  const { file: from } = e.from;
  const { file: to, qualifiedName } = e.to;
  return !!from && !!to && from !== to && SCRIPT.test(from) && SCRIPT.test(to) && !isMember(project, to, qualifiedName);
}

/**
 * The elements the changed code uses ({@link ChangedUse}), one lead each: those under a changed condition first, then
 * the calls made for what they do, then the other calls on changed lines, and the common helpers last. `notComputed`
 * says why there is no reading, when git could not give the changed lines: an empty list would read as none.
 */
export function usedByChanged(input: ChangedUsesInput): { uses: ChangedUse[]; notComputed?: string } {
  const { changes, extraction, exclude } = input;
  if (changes.hunksError) return { uses: [], notComputed: changes.hunksError };
  if (!changes.hunks) return { uses: [] };
  const index = indexExisting(input.graph, { renames: input.renames });
  const layers = input.layers?.length ? new Set(input.layers) : null;
  const weak = weakCallKeys(extraction);

  const files = new Map<string, FileLines>();
  const scripts = new Map<string, ScriptReading>();
  const importsUnseen = new Set<string>();
  for (const file of changes.changed) {
    const ranges = changes.hunks.get(file);
    if (!ranges || !CODE.test(file) || TEST_PATH.test(file)) continue;
    const text = input.textOf(file);
    if (typeof text !== "string") continue;
    const lines = fileLines(file, text, ranges);
    files.set(file, lines);
    if (DYNAMIC_IMPORT.test(text)) importsUnseen.add(file);
    if (!SCRIPT.test(file)) continue;
    try {
      scripts.set(file, readScript(file, text, lines));
    } catch (error) {
      // A tree too deep to walk (a very long expression) is read by name, as a language with no syntax tree is.
      if (!(error instanceof RangeError)) throw error;
    }
  }

  const callsFrom = new Map<string, ExtractionGraph["edges"]>();
  for (const e of extraction.edges) {
    if (e.type !== "CALLS" || !e.from.file || !e.to.file || !files.has(e.from.file)) continue;
    if (weak.has(`${e.from.qualifiedName}\n${e.to.qualifiedName}`)) continue;
    const from = languageFamily(e.from.file);
    const to = languageFamily(e.to.file);
    if (from && to && from !== to) continue;
    if (!importsUnseen.has(e.from.file) && matchedByNameAlone(e, extraction.project)) continue;
    (callsFrom.get(e.from.file) ?? callsFrom.set(e.from.file, []).get(e.from.file)!).push(e);
  }

  const range = input.range ?? changes;
  const behind = (file: string): boolean => !!input.stale?.has(file);
  const symbolsOf = (file: string) => (behind(file) ? undefined : extraction.symbolLines?.get(file));
  /** Whether a symbol's own lines were touched: by the graph's lines, comments aside in a file read here. */
  const ownCodeTouched = (file: string, qualifiedName: string): boolean => {
    const symbol = symbolsOf(file)?.find((s) => s.qualifiedName === qualifiedName);
    if (!symbol || symbol.start === null) return false;
    const read = files.get(file);
    return read ? read.touched(symbol.start, symbol.end ?? symbol.start) : changedInRange(range.hunks?.get(file), symbol.start, symbol.end);
  };
  // The functions whose code changed: in the files read here, and by the graph's lines in the range's others.
  const changedNames = new Set([...scripts.values()].flatMap((s) => s.changedNames));
  for (const file of range.changed) {
    if (files.has(file) || !CODE.test(file) || TEST_PATH.test(file)) continue;
    for (const s of symbolsOf(file) ?? []) if (changedInRange(range.hunks?.get(file), s.start, s.end)) changedNames.add(s.name);
  }

  const leads = new Map<string, ChangedUse & { rank: number }>();
  const offer = (lead: ChangedUse & { rank: number }) => {
    const known = leads.get(lead.id);
    if (!known || lead.rank < known.rank) leads.set(lead.id, lead);
  };
  const named = (id: string, layer: string) => !exclude.has(id) && layer !== "testing" && (!layers || layers.has(layer));

  for (const [file, lines] of files) {
    const calls = callsFrom.get(file) ?? [];
    const reading = scripts.get(file);
    /** Whether a name a guard reads is a changed function's: by the graph's calls from this file, else by the name alone. */
    const readsChanged = (name: string): boolean => {
      const resolved = calls.filter((e) => e.to.name === name);
      if (resolved.length) return resolved.some((e) => ownCodeTouched(e.to.file!, e.to.qualifiedName));
      return changedNames.has(name) && !BUILTIN_METHODS.has(name);
    };
    for (const site of reading ? reading.sites : namedSites(file, lines, new Set(calls.map((e) => e.to.name)))) {
      const why = site.why === "condition" || !site.reads.some(readsChanged) ? site.why : "condition";
      if (!why) continue;
      for (const edge of calls) {
        if (edge.to.name !== site.name) continue;
        const caller = symbolsOf(file)?.find((s) => s.qualifiedName === edge.from.qualifiedName);
        // A call the graph leaves on the file itself has a node with no lines (0 to 0): any line of the file may be its.
        if (caller?.start && caller.end && (site.line < caller.start || site.line > caller.end)) continue;
        const to = edge.to.file!;
        // A changed file the index is behind on can't say whether the callee's own code changed.
        if (TEST_PATH.test(to) || (behind(to) && range.hunks?.has(to)) || ownCodeTouched(to, edge.to.qualifiedName)) continue;
        const spellings = symbolSpellings(edge.to.qualifiedName, edge.to.name, extraction.project);
        const callers = extraction.callerCounts?.get(edge.to.qualifiedName) ?? 0;
        const common = callers > COMMON_CALLERS;
        for (const element of allBySymbol(index, to, spellings)) {
          if (!named(element.id, element.layer)) continue;
          offer({
            id: element.id,
            symbol: element.sourceReference?.locations?.find((l) => l.symbol && spellings.includes(l.symbol))?.symbol ?? edge.to.name,
            via: site.via,
            viaFile: file,
            line: site.line,
            why,
            ...(common ? { callers } : {}),
            rank: (common ? 3 : 0) + (why === "condition" ? 0 : site.discarded ? 1 : 2),
          });
        }
      }
    }
    for (const { program, line } of programsRun(lines)) {
      const element = programElement(index, program);
      if (!element || !named(element.id, element.layer)) continue;
      offer({ id: element.id, program, via: reading?.viaAt(line) ?? file, viaFile: file, line, why: "changedLine", rank: 1 });
    }
  }
  const uses = [...leads.values()]
    .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
    .map(({ rank: _rank, ...use }) => use);
  return { uses };
}
