/**
 * Editing part of a description (`model_update`'s descriptionPatch, #2442), so a one-sentence change
 * does not mean sending the whole text again and hoping nothing was mistyped or cut.
 */

import { CLIError, ErrorCategory } from "./errors.js";

/** One edit: replace `oldText` (which occurs exactly once) with `newText`, or `append` text at the end. */
export interface DescriptionEdit {
  oldText?: string;
  newText?: string;
  append?: string;
}

/** Where `part` starts in `text`, every occurrence, overlapping ones included. */
function occurrences(text: string, part: string): number[] {
  const at: number[] = [];
  for (let i = text.indexOf(part); i !== -1; i = text.indexOf(part, i + 1)) at.push(i);
  return at;
}

/** Whether replacing the `oldText` at `at` would write `newText` again over a copy of it already there. */
function alreadyReplaced(text: string, at: number, oldText: string, newText: string): boolean {
  return occurrences(newText, oldText).some((offset) => at >= offset && text.startsWith(newText, at - offset));
}

const quoted = (text: string) => JSON.stringify(text.length > 80 ? `${text.slice(0, 77)}...` : text);

const refuse = (index: number, message: string, hint: string): CLIError =>
  new CLIError(`descriptionPatch[${index}] ${message}`, ErrorCategory.USER, [
    hint,
    'Read the current text with model_show, sections: ["description"]',
  ]);

/**
 * The description with every edit applied, in order, each to what the one before it left. An edit
 * whose result is already there (the same append, or a `newText` that contains its `oldText`) changes
 * nothing, so a call sent again writes nothing twice. Throws for the first edit that cannot apply,
 * before anything is written.
 */
export function applyDescriptionPatch(description: string, edits: readonly DescriptionEdit[]): string {
  let text = description;
  for (const [index, { oldText, newText, append }] of edits.entries()) {
    const replaces = oldText !== undefined || newText !== undefined;
    if (replaces === (append !== undefined) || (replaces && (oldText === undefined || newText === undefined))) {
      throw refuse(index, "takes oldText with newText, or append alone", 'For example {oldText: "two days", newText: "one day"} or {append: " Retries once."}');
    }
    if (append !== undefined) {
      if (!text.endsWith(append)) text += append;
      continue;
    }
    const found = occurrences(text, oldText!);
    if (found.length === 0) {
      const there = newText && text.includes(newText) ? " (newText is in it already: if this edit landed earlier, there is nothing to do)" : "";
      throw refuse(index, `oldText is not in the description${there}: ${quoted(oldText!)}`, "oldText must match the description exactly, whitespace and line breaks included");
    }
    if (found.length > 1) {
      throw refuse(index, `oldText occurs ${found.length} times in the description: ${quoted(oldText!)}`, "Send more of the text around the passage, so that it occurs once");
    }
    const [at] = found;
    if (!alreadyReplaced(text, at, oldText!, newText!)) text = text.slice(0, at) + newText + text.slice(at + oldText!.length);
  }
  return text;
}
