/**
 * What a card's declaration says about who can reach the symbol, and whether it is declared inside
 * another function. Project rules (src/analyzers/project-rules.ts) and the triage groups
 * (src/analyzers/triage.ts) decide on these: "a module-private function is not an element" is the
 * kind of rule a project states once.
 *
 * Read from the declaration, never from the index's `is_exported`: codebase-memory-mcp 0.12.1
 * reports every TypeScript symbol as exported.
 */
import { declarationOf } from "../tier0-rules.js";
import type { SymbolCard } from "./types.js";

/**
 * `exported` / `local`: a top-level declaration other files can, or cannot, import.
 * `public` / `private` / `protected`: a member, by its modifier (or its language's convention).
 */
export type Visibility = "exported" | "local" | "public" | "private" | "protected";

/**
 * The value cards, groups and byKind report for a function declared inside another function (their `visibility` is `nested`, not the
 * declaration's own). A `visibility` condition takes it too, as the cards say it (#2261).
 */
export const NESTED_VISIBILITY = "nested";

/**
 * Whether a card's visibility satisfies a `visibility` condition: one of the listed values is the card's own visibility (`none` for a
 * card with none), or is `nested` and the card is declared inside another function.
 */
export function visibilityMatches(wanted: readonly string[], card: { visibility?: string; nested?: boolean }): boolean {
  return wanted.includes(card.visibility ?? "none") || (!!card.nested && wanted.includes(NESTED_VISIBILITY));
}

export interface TriageFacts {
  visibility?: Visibility;
  /** Declared inside another function or method (a closure, a local helper). */
  nested?: true;
  /**
   * What a function is declared inside, innermost first, each as its card shows it (`name`, or `Class.method`): the functions
   * and methods that nest it, and an exported JS/TS variable whose declaration holds it (`const Board = forwardRef(...)`).
   */
  nestedIn?: string[];
}

type FactsCard = Pick<SymbolCard, "label" | "name" | "file_path" | "source" | "signature" | "start_line" | "end_line"> & Partial<Pick<SymbolCard, "parent_class">>;

const JS = /\.[cm]?[jt]sx?$/i;
const PY = /\.py$/i;
const GO = /\.go$/i;
const JVM = /\.(java|kt|kts|cs|scala)$/i;

/** Labels that are members of a class: their visibility is a modifier, not an export. */
const MEMBER_LABELS: ReadonlySet<string> = new Set(["Method"]);
/** Labels a source file declares: the ones visibility is read for. */
export const DECLARED_LABELS: ReadonlySet<string> = new Set(["Function", "Method", "Class", "Interface", "Type", "Enum", "Trait", "Struct", "Variable"]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether a text has a name as a whole word, in any language. */
export function hasWord(text: string, name: string): boolean {
  return new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`).test(text);
}

/** The text of the balanced `{...}` that starts at `open` (an index of `{`), nested braces blanked, or null when unbalanced. */
function topLevelOfObject(text: string, open: number): string | null {
  let depth = 0;
  let out = "";
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth++;
    if (depth === 1) out += c;
    if (c === "}" && --depth === 0) return out;
  }
  return null;
}

/** Whether `name` appears at the top level of an object literal that follows a match of `before`. */
function inObjectAfter(fileText: string, before: RegExp, name: string): boolean {
  const n = new RegExp(`(?:^|[^\\w$.])${escapeRegExp(name)}(?![\\w$])`);
  for (const m of fileText.matchAll(before)) {
    const body = topLevelOfObject(fileText, (m.index ?? 0) + m[0].length - 1);
    if (body && n.test(body)) return true;
  }
  return false;
}

/**
 * What a JS/TS file holds of the forms that export a name apart from its declaration, found once per file: a form the file
 * doesn't have is not looked for again for each name in it (#2893). Each test is for text the form's pattern cannot match
 * without.
 */
export interface ExportForms {
  /** Each `export {...}` from its `export` to the first `}`: no match of that form reaches past it. */
  braces: string[];
  exportDefault: boolean;
  moduleExports: boolean;
  objectAssign: boolean;
  exportsDot: boolean;
}

export function exportForms(fileText: string): ExportForms {
  const braces: string[] = [];
  for (const m of fileText.matchAll(/export\s*(?:type\s*)?\{/g)) {
    const close = fileText.indexOf("}", m.index + m[0].length);
    // Unclosed (a file cut short): the pattern can still match up to a comma, so the rest is kept.
    braces.push(fileText.slice(m.index, close >= 0 ? close + 1 : fileText.length));
  }
  return {
    braces,
    exportDefault: /export\s+default\s/.test(fileText),
    moduleExports: fileText.includes("module.exports"),
    objectAssign: fileText.includes("Object.assign("),
    exportsDot: fileText.includes("exports."),
  };
}

/**
 * Whether a JS/TS file exports a name apart from its declaration: `export { a, b as c }`,
 * `export default name`, `module.exports = name`, `exports.name = ...` or `module.exports.name = ...`
 * (also `exports.alias = name`). `forms` is {@link exportForms} of the same text, for a caller that asks about several names.
 */
export function exportedElsewhere(fileText: string, name: string, forms: ExportForms = exportForms(fileText)): boolean {
  const n = escapeRegExp(name);
  if (forms.braces.length) {
    const listed = new RegExp(`export\\s*(?:type\\s*)?\\{[^}]*(?:^|[\\s,{])${n}(?:\\s+as\\s+[\\w$]+)?\\s*(?:,|\\})`, "m");
    if (forms.braces.some((block) => listed.test(block))) return true;
  }
  if (forms.exportDefault && new RegExp(`export\\s+default\\s+${n}\\b`).test(fileText)) return true;
  if (forms.moduleExports) {
    if (new RegExp(`module\\.exports\\s*=\\s*${n}\\b`).test(fileText)) return true;
    // `module.exports = { a, b() {}, c: a }` (names at the object's top level)
    if (inObjectAfter(fileText, /module\.exports\s*=\s*\{/g, name)) return true;
    // `module.exports = wrap(name)`
    if (new RegExp(`module\\.exports\\s*=\\s*[\\w$.]+\\(\\s*${n}\\b`).test(fileText)) return true;
  }
  // `Object.assign(module.exports, { a })`
  if (forms.objectAssign && inObjectAfter(fileText, /Object\.assign\(\s*(?:module\.)?exports\s*,\s*\{/g, name)) return true;
  if (!forms.exportsDot) return false;
  return (
    new RegExp(`(?:^|[^\\w$.])(?:module\\.)?exports\\.${n}\\s*=`, "m").test(fileText) ||
    // `exports.alias = name` and `module.exports.alias = name`: exported under another name
    new RegExp(`(?:^|[^\\w$.])(?:module\\.)?exports\\.[\\w$]+\\s*=\\s*${n}(?![\\w$])`, "m").test(fileText)
  );
}

/**
 * Whether a JS/TS file's text exports a name it declares, at the declaration or apart from it ({@link exportedElsewhere}); a member
 * (`member: true`) is exported unless it is `private` or `#name`. Undefined when the text declares no such name.
 */
export function isExportedIn(fileText: string, name: string, member = false): boolean | undefined {
  const n = escapeRegExp(name.replace(/^#/, ""));
  if (member) {
    const declared = [...fileText.matchAll(new RegExp(`^[ \\t]*((?:(?:public|private|protected|static|async|override|readonly|abstract|declare|get|set)[ \\t]+)*)(?:\\*[ \\t]*)?(#?)${n}[ \\t]*[?!]?[ \\t]*[(<=:]`, "gm"))];
    if (!declared.length) return undefined;
    return !declared.some((m) => m[2] === "#" || /\bprivate\b/.test(m[1]));
  }
  const declared = [...fileText.matchAll(new RegExp(`^[ \\t]*(export[ \\t]+(?:default[ \\t]+)?)?(?:(?:declare|async|abstract)[ \\t]+)*(?:function\\b[ \\t]*\\*?|class|interface|type|enum|namespace|const[ \\t]+enum\\b|const|let|var)[ \\t]*${n}(?![\\w$])`, "gm"))];
  if (!declared.length) return undefined;
  return declared.some((m) => !!m[1]) || exportedElsewhere(fileText, name);
}

/**
 * The visibility a Tier-0 rule may go by. A JS/TS declaration with no `export` of its own is `local`
 * only once its file's text has been read: when the text is unavailable (no source root, an
 * unreadable file) "not exported" is unknown, not a fact, so no visibility is given.
 */
export function tier0Visibility(card: Pick<SymbolCard, "file_path">, visibility: Visibility | undefined, textOf: ((file: string) => string | null) | undefined): Visibility | undefined {
  if (visibility === "local" && card.file_path && JS.test(card.file_path) && !(textOf && textOf(card.file_path) !== null)) return undefined;
  return visibility;
}

/**
 * A symbol's visibility from its declaration and its language's rules, or undefined when the
 * language or the label gives none. `fileText` (the whole file) settles a JS/TS declaration that
 * is exported on another line.
 */
export function visibilityOf(card: FactsCard, fileText?: string | null): Visibility | undefined {
  const file = card.file_path ?? "";
  if (!DECLARED_LABELS.has(card.label)) return undefined;
  const declaration = (declarationOf(card.source, card.signature) ?? "").trim();
  const member = MEMBER_LABELS.has(card.label);
  if (JS.test(file)) {
    if (member) {
      if (/^(?:(?:static|async|override|readonly|abstract)\s+)*private\b/.test(declaration) || /^(?:(?:static|async)\s+)*#/.test(declaration) || card.name.startsWith("#")) return "private";
      if (/^(?:(?:static|async|override|readonly|abstract)\s+)*protected\b/.test(declaration)) return "protected";
      return "public";
    }
    if (/^export\b/.test(declaration)) return "exported";
    return fileText && exportedElsewhere(fileText, card.name) ? "exported" : "local";
  }
  if (PY.test(file)) {
    const hidden = card.name.startsWith("_") && !/^__\w+__$/.test(card.name);
    return member ? (hidden ? "private" : "public") : hidden ? "local" : "exported";
  }
  if (GO.test(file)) {
    const upper = /^[A-Z]/.test(card.name);
    return member ? (upper ? "public" : "private") : upper ? "exported" : "local";
  }
  if (JVM.test(file)) {
    const isPrivate = /(^|\s)private\s/.test(declaration);
    const isProtected = /(^|\s)protected\s/.test(declaration);
    if (member) return isPrivate ? "private" : isProtected ? "protected" : "public";
    return isPrivate ? "local" : "exported";
  }
  return undefined;
}

/** The labels of what nests a function, unless a caller names others. */
const FUNCTION_LABELS: ReadonlySet<string> = new Set(["Function", "Method"]);

/**
 * The cards declared inside another function or method of their file: a function whose lines lie
 * within another function's or method's lines. Each with the cards that enclose it, innermost first.
 * `enclosers` are the labels that can hold one.
 */
export function nestedCards<T extends FactsCard>(cards: readonly T[], enclosers: ReadonlySet<string> = FUNCTION_LABELS): Map<T, T[]> {
  const byFile = new Map<string, T[]>();
  for (const c of cards) {
    if (!c.file_path || c.start_line === null || (c.label !== "Function" && !enclosers.has(c.label))) continue;
    (byFile.get(c.file_path) ?? byFile.set(c.file_path, []).get(c.file_path)!).push(c);
  }
  const nested = new Map<T, T[]>();
  const linesOf = (c: T) => (c.end_line ?? c.start_line!) - c.start_line!;
  for (const list of byFile.values()) {
    for (const c of list) {
      if (c.label !== "Function") continue;
      const start = c.start_line!;
      const end = c.end_line ?? start;
      const around = list.filter((o) => {
        if (o === c || !enclosers.has(o.label)) return false;
        const oStart = o.start_line!;
        const oEnd = o.end_line ?? oStart;
        return oStart <= start && oEnd >= end && (oStart < start || oEnd > end);
      });
      if (around.length) nested.set(c, around.sort((x, y) => linesOf(x) - linesOf(y)));
    }
  }
  return nested;
}

/** A function or method as its card names it: `Class.method` for a method, else the name. */
function shownAs(c: FactsCard): string {
  const parent = c.label === "Method" ? c.parent_class?.split(".").pop() : undefined;
  return parent ? `${parent}.${c.name}` : c.name;
}

/**
 * The triage facts of every card: visibility and nesting. `readFile` gives a file's text (relative
 * to the codebase root), or null when it can't be read; it is asked once per JS/TS file that has a
 * declaration with no `export` on its own line.
 */
export function cardFacts<T extends FactsCard>(cards: readonly T[], readFile?: (file: string) => string | null): Map<T, TriageFacts> {
  const nested = nestedCards(cards);
  // A function held by a variable's declaration keeps its visibility, but is grouped with that variable (#2233).
  const heldIn = nestedCards(cards, new Set([...FUNCTION_LABELS, "Variable"]));
  const texts = new Map<string, string | null>();
  const textOf = (file: string): string | null => {
    if (!readFile) return null;
    if (!texts.has(file)) texts.set(file, readFile(file));
    return texts.get(file) ?? null;
  };
  const forms = new Map<string, ExportForms>();
  const formsOf = (file: string, text: string): ExportForms => forms.get(file) ?? forms.set(file, exportForms(text)).get(file)!;
  const out = new Map<T, TriageFacts>();
  for (const c of cards) {
    let visibility = visibilityOf(c);
    // A JS/TS declaration with no export of its own may be exported on another line of its file.
    if (visibility === "local" && c.file_path && JS.test(c.file_path) && !nested.has(c)) {
      const text = textOf(c.file_path);
      if (text && exportedElsewhere(text, c.name, formsOf(c.file_path, text))) visibility = "exported";
    }
    const around = heldIn.get(c);
    const facts: TriageFacts = {
      ...(visibility ? { visibility } : {}),
      ...(nested.has(c) ? { nested: true as const } : {}),
      ...(around ? { nestedIn: around.map(shownAs) } : {}),
    };
    if (facts.visibility || facts.nested || facts.nestedIn) out.set(c, facts);
  }
  return out;
}
