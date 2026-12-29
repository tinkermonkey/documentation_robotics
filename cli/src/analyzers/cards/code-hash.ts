/**
 * What a symbol's own code was when it was read, so a decision on its card can say later whether
 * that code changed (#2653). Taken from the uncut source, when the cards are built: a card shows at
 * most its first lines, and an edit past them is an edit all the same.
 */
import { createHash } from "node:crypto";

export interface CodeHashes {
  /** The whole source, with indentation and blank lines left out: moving or reformatting a symbol is no change to it. */
  codeHash: string;
  /** The same without the symbol's own name (a test's title): what a renamed symbol keeps. */
  bodyHash: string;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 20);

/** The source's lines trimmed, the blank ones left out. */
function normalised(source: string): string {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

const WORD = /[\w$]/;

/** `text` without `name` wherever it stands as a word of its own (`load` in `load()`, not in `reload()`). */
function withoutName(text: string, name: string): string {
  const parts = text.split(name);
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const inside = (WORD.test(name[0]) && WORD.test(out.at(-1) ?? "")) || (WORD.test(name.at(-1)!) && WORD.test(parts[i][0] ?? ""));
    out += (inside ? name : "\u0000") + parts[i];
  }
  return out;
}

/** The hashes of a symbol's code, or undefined when there is no source to take them from. `name` is the bare name, or a test's title as written. */
export function codeHashes(source: string | null | undefined, name: string): CodeHashes | undefined {
  const text = normalised(source ?? "");
  if (!text) return undefined;
  return { codeHash: hash(text), bodyHash: hash(name ? withoutName(text, name) : text) };
}
