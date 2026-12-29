/**
 * Where code a range moved went (#2381): the files of the range that declare a symbol now and did not
 * at its base. A declaration is read from the text, so an import or a re-export left behind in the old
 * file is not one. Evidence for the agent: nothing is matched on it.
 */

import { TEST_FILE, withoutComments } from "../core/build-evidence.js";
import { findSymbolDeclaration, isCFamily } from "../core/symbol-declaration.js";
import type { CodeChangesResult } from "./code-changes.js";

/** A name, or a dotted one (`Store.save`): what can be looked for as a declaration. A route or a test title can't. */
export const DECLARABLE = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a file's text declares a symbol: every part of a dotted one (the class and its member).
 * `assignments` also counts `name:` and `name =` at the start of a line, for asking whether a file
 * still has the symbol in any form.
 */
export function declaresSymbol(file: string, text: string, symbol: string, assignments = false): boolean {
  const parts = symbol.split(".");
  if (!parts.every((part) => text.includes(part))) return false;
  const code = withoutComments(file, text);
  return parts.every(
    (part) =>
      findSymbolDeclaration(code, part, { assignments, cFamily: isCFamily(file) }) !== null ||
      // CommonJS declares by assigning a function or a class to an export; assigning a name to one passes it on.
      new RegExp(`(?<![\\w$])exports\\.${escape(part)}\\s*=\\s*(?:async\\s+)?(?:function\\b|class\\b|\\(|[\\w$]+\\s*=>)`).test(code)
  );
}

export interface DeclaredNowInput {
  changes: Pick<CodeChangesResult, "changed" | "deleted" | "fileAtBase">;
  fileText?: (file: string) => string | null | undefined;
  /** The symbols the graph lists in each file: it sees declarations a text scan doesn't (an object's member). */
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
  return [...changes.changed]
    .filter((file) => {
      if (file === from || (TEST_FILE.test(file) && !TEST_FILE.test(from))) return false;
      const listed = input.fileSymbols.get(file)?.has(symbol);
      const now = listed ? null : fileText?.(file);
      if (!listed && (!now || !declaresSymbol(file, now, symbol))) return false;
      const old = renamedFrom.get(file) ?? file;
      if (input.holdsBase && !input.holdsBase(old)) return false;
      const before = changes.fileAtBase!(old);
      return !before || !declaresSymbol(file, before, symbol);
    })
    .sort();
}
