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
  /** The file was read and does not name it. `unowned`: it names the last part, but not what qualifies it (`Order.cancel` with no `Order`). */
  | { state: "lacks"; unowned?: true }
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
  const code = COMMENTED_SOURCE.test(file) ? withoutComments(file, text) : text;
  const read = lookFor(file, symbol, code, text);
  return read.state === "lacks" ? (namedInTypeComment(file, symbol, code, text) ?? read) : read;
}

/**
 * JavaScript declares types in its doc comments (`@typedef`, `@callback` and their properties), which TypeScript
 * reads as declarations: a name found in such a comment is not absent. It is named there, for the agent to read:
 * the comment's text is not parsed for what it declares. A part of the symbol may be in the code instead (the
 * type in a comment, the member in the code), so long as one is in a type comment.
 */
function namedInTypeComment(file: string, symbol: string, code: string, text: string): SymbolInFile | null {
  const TYPE_TAG = /@(?:typedef|callback)\b/;
  if (!/\.[cm]?jsx?$/i.test(file) || !TYPE_TAG.test(text)) return null;
  const comments = docComments(file, text).filter((comment) => TYPE_TAG.test(comment.text));
  const parts = symbol.split(/[.#:/]+/).filter(Boolean);
  const inComment = (part: string) => comments.find((comment) => wholeWord(part).test(comment.text));
  if (!parts.every((part) => IDENTIFIER.test(part) && (inComment(part) || wholeWord(part).test(code)))) return null;
  // The line is that of the last part a type comment names.
  const part = [...parts].reverse().find(inComment);
  if (!part) return null;
  const comment = inComment(part)!;
  return { state: "names", line: comment.line + lineAt(comment.text, wholeWord(part).exec(comment.text)!.index) - 1, declares: false };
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
  if (parts.some((owner) => IDENTIFIER.test(owner) && !wholeWord(owner).test(code))) return wholeWord(name).test(code) ? { state: "lacks", unowned: true } : { state: "lacks" };
  const declared = findSymbolDeclaration(code, name, { assignments: true, cFamily: isCFamily(file) });
  if (declared !== null) return found(declared, true);
  const mention = wholeWord(name).exec(code);
  return mention ? found(mention.index) : { state: "lacks" };
}
