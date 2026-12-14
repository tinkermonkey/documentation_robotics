/**
 * The one detector for whether code declares a symbol (#2149).
 *
 * Two checks asked it, each with a pattern of its own: `declaredSymbol` (descriptionOnly, in
 * build-evidence.ts) and `declaresSymbol` (the unverifiable classification). A line-bound member
 * pattern in one of them missed `async create(` with its parameters on the lines after, and said
 * the method "is not declared there". Both now call this.
 *
 * Only a declaration counts: a keyword then the name, a member with a modifier, or a method header
 * (the name, its parameter list, which may run over several lines, then `{`). A call, an import, a
 * mention in a quoted string or a comment is not one. The caller removes comments first (it knows
 * the file's language).
 */

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MODIFIERS =
  "public|private|protected|static|async|export|override|readonly|final|abstract|get|set|pub";
const KEYWORDS =
  "def|function\\*?|class|interface|type|enum|const|let|var|fn|func|struct|trait|object|val|record|namespace|module|impl|protocol|data";

export interface DeclarationOptions {
  /**
   * Also count a line that starts with the name and then `:` or `=` (an object or interface member,
   * a module-level assignment). Off, `foo = compute()` is not a declaration of `foo`.
   */
  assignments?: boolean;
}

/**
 * The index of `name` in its first declaration in `code`, or null when `code` declares none. `name` is
 * a bare identifier; a qualified symbol is the caller's to split (and to check its owner).
 */
export function findSymbolDeclaration(
  code: string,
  name: string,
  options: DeclarationOptions = {}
): number | null {
  if (!/^[\w$]+$/.test(name)) return null;
  const n = escapeRegExp(name);
  const modifiers = `(?:(?:${MODIFIERS})\\s+)`;
  const forms = [
    // A keyword, then the name.
    `\\b(?:${KEYWORDS})\\s+(${n})(?![\\w$])`,
    // A member with a modifier: `async create(`, `private readonly x:`.
    `^[ \\t]*${modifiers}+(${n})\\s*[(<=:]`,
    // A method header: the name, its parameters (nested parentheses two deep, over as many lines as they take), then an optional return type and `{`.
    // Right after `)`, so a call that chains (`create(x).then(() => {`) is not a header.
    `^[ \\t]*${modifiers}*(${n})[ \\t]*(?:<[^>\\n]*>)?\\((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*\\)\\s*(?::[^;\\n]*)?\\{`,
    ...(options.assignments
      ? [`^[ \\t]*${modifiers}*(${n})[ \\t]*[:=](?!=)`]
      : [])
  ];
  let first: number | null = null;
  for (const form of forms) {
    const hit = new RegExp(form, "md").exec(code);
    const at = hit?.indices?.[1]?.[0];
    if (at !== undefined && (first === null || at < first)) first = at;
  }
  return first;
}
