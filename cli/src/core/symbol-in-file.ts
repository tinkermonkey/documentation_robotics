/**
 * What a file's own text says about a symbol the code graph doesn't hold (#2371).
 *
 * The graph has no node for every declaration (a C or TypeScript file-level constant, a language it
 * doesn't parse), so "the graph holds no such symbol" is not evidence that the code lacks it. The
 * file is: one that was read and doesn't name the symbol, or one that is gone. Comments don't count.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { testNamesIn, TITLE_SEPARATOR } from "../analyzers/cards/test-cases.js";
import { docComments, withoutComments } from "./build-evidence.js";
import { routeKey, testTitleFound } from "./code-matcher.js";
import { findSymbolDeclaration, isCFamily } from "./symbol-declaration.js";

export type SymbolInFile =
  /** The file names it: `declares` when one of its lines declares it, not only mentions it. */
  | {
      state: "names";
      line: number;
      declares: boolean;
      /** For a route, only its last fixed path segment was found, which may be another method's route. */
      route?: { segment: string };
    }
  /** The file was read and does not name it. */
  | { state: "lacks" }
  /** The file is not there. */
  | { state: "gone" }
  /** Nothing can be said: the file was not read, or the symbol has no text to look for. */
  | { state: "unread"; why: string };

/** Files whose comments {@link withoutComments} knows. Elsewhere a mention in a comment counts, and the reader judges it. */
const COMMENTED_SOURCE = /\.(?:[cm]?[jt]sx?|c|h|cc|cpp|cxx|hpp|hh|ino|java|go|rs|cs|swift|kt|kts|scala|php|py|rb)$/i;
const JS_SOURCE = /\.[cm]?[jt]sx?$/;
const IDENTIFIER = /^[\p{L}\p{N}_$]+$/u;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wholeWord = (word: string) => new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegExp(word)}(?![\\p{L}\\p{N}_$])`, "u");
const lineAt = (text: string, at: number) => text.slice(0, Math.max(at, 0)).split("\n").length;

export function readSymbolInFile(root: string, file: string, symbol: string): SymbolInFile {
  const abs = path.resolve(root, file);
  const relative = path.relative(path.resolve(root), abs);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { state: "unread", why: "the path is outside the codebase root" };
  }
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { state: "gone" } : { state: "unread", why: `the file could not be read (${code ?? "unknown error"})` };
  }
  const read = lookFor(file, symbol, COMMENTED_SOURCE.test(file) ? withoutComments(file, text) : text, text);
  return read.state === "lacks" ? (declaredInDocComment(file, symbol, text) ?? read) : read;
}

/**
 * A type, or a member of one, that a JavaScript file declares in a doc comment (`@typedef {Object} Order`,
 * `@callback Done`), which TypeScript reads as a declaration: there the comment is the code. Read from the
 * comment's text, since the parser drops the properties that follow another tag.
 */
function declaredInDocComment(file: string, symbol: string, text: string): SymbolInFile | null {
  if (!/\.[cm]?jsx?$/i.test(file) || !/@(?:typedef|callback)\b/.test(text)) return null;
  const parts = symbol.split(/[.#]/);
  if (!parts.every((part) => IDENTIFIER.test(part))) return null;
  const braces = "(?:\\{[\\s\\S]*?\\}\\s*)?";
  // The type's name, which may hold dots (`ns.Order`), then the members asked for, each a property tag or a key of its `{{…}}`.
  for (let split = parts.length; split > 0; split--) {
    const name = escapeRegExp(parts.slice(0, split).join("."));
    const type = new RegExp(`@(?:typedef|callback)\\s+${braces}(?:[\\w$]+[.~#])*${name}(?![\\w$.])`);
    const members = parts
      .slice(split)
      .map(escapeRegExp)
      .map((m) => new RegExp(`@prop(?:erty)?\\s+${braces}\\[?(?:[\\w$\\[\\]]+\\.)*${m}(?![\\w$])|[{,;]\\s*${m}\\??\\s*:`));
    for (const comment of docComments(file, text)) {
      const at = type.exec(comment.text);
      if (at && members.every((member) => member.test(comment.text))) {
        return { state: "names", line: comment.line + lineAt(comment.text, at.index) - 1, declares: true };
      }
    }
  }
  return null;
}

/** The symbol in `code`, the file's `text` as it is to be searched. */
function lookFor(file: string, symbol: string, code: string, text: string): SymbolInFile {
  const found = (at: number, declares = false): SymbolInFile => ({ state: "names", line: lineAt(code, at), declares });

  // A route: the code registers its path, maybe without a router's prefix, so its last fixed segment is what to look for.
  const route = routeKey(symbol);
  if (route) {
    const segment = route
      .slice(route.indexOf(" ") + 1)
      .split("/")
      .filter((s) => s && !/[{}<>:*[\]$]/.test(s))
      .pop();
    if (!segment) return { state: "unread", why: "the route has no fixed path segment to look for in the file's text" };
    // After a `/`, a quote, or the `}` that closes an interpolation (`${base}orders`).
    const hit = new RegExp(`[/"'\`}]${escapeRegExp(segment)}(?![\\w-])`).exec(code);
    if (!hit) return { state: "lacks" };
    return { state: "names", line: lineAt(code, hit.index), declares: false, route: { segment } };
  }

  // A test's title, or any symbol with spaces: the text as written, or a title the test reader finds.
  if (/\s/.test(symbol) || symbol.includes(TITLE_SEPARATOR)) {
    const at = code.indexOf(symbol);
    if (at >= 0) return found(at);
    if (JS_SOURCE.test(file) && testTitleFound(testNamesIn(file, text), symbol)) {
      return found(code.indexOf(symbol.split(TITLE_SEPARATOR).pop()!));
    }
    return { state: "lacks" };
  }

  const parts = symbol.split(/[.#:/]+/).filter(Boolean);
  const name = parts.pop() ?? symbol;
  if (!IDENTIFIER.test(name)) {
    const at = code.indexOf(name);
    return at >= 0 ? found(at) : { state: "lacks" };
  }
  // A member (`Order.cancel`) is only there when its owner is named too.
  if (parts.some((owner) => IDENTIFIER.test(owner) && !wholeWord(owner).test(code))) return { state: "lacks" };
  const declared = findSymbolDeclaration(code, name, { assignments: true, cFamily: isCFamily(file) });
  if (declared !== null) return found(declared, true);
  const mention = wholeWord(name).exec(code);
  return mention ? found(mention.index) : { state: "lacks" };
}
