/**
 * How a layer's element file is written (#2286, #2118): per entry, in id order.
 *
 * A layer file (`documentation-robotics/model/NN_layer/<type>.yaml`) is a mapping from each
 * element's key (its path, else its id) to the element. Two branches that each add elements to one
 * layer used to collide at the end of the file, where every new entry went (#1937). In key order,
 * two branches that add different elements change different places in the file, and git merges
 * them.
 *
 * Which writes sort:
 * - A file whose keys are in order, and a new file, stay in order: a new entry is placed by its key.
 * - A file not yet in order is edited in place: a changed entry is rewritten where it is, a removed
 *   one is dropped and a new one is appended. Only the relayout (`dr upgrade --relayout`,
 *   `project_upgrade` with `relayout: true`) reorders a whole file, in a commit of its own.
 * - Either way, an entry whose data did not change keeps its bytes, so a landing never re-lays out
 *   a whole file (an earlier dr's folded strings included): its diff is its own entries. The one
 *   exception is a file dr can't cut into one block per entry (a YAML anchor shared between
 *   entries, a second document) or whose per-entry text would not read back as the data: it is
 *   written whole, as before.
 *
 * Key order is plain code-unit order of the key as written, as relationships.yaml is sorted.
 */

import { isDeepStrictEqual } from "node:util";
import yaml from "yaml";
import { stringifyDrYaml } from "./dr-yaml.js";

/** Key order for layer files: code-unit order, the same on every machine and locale. */
export function compareLayerKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A copy of a layer file's data with its top-level keys in key order. */
export function sortLayerEntries<T>(data: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(data).sort(compareLayerKeys)) sorted[key] = data[key];
  return sorted;
}

/** A line that starts a top-level entry: not indented, not a comment, a sequence item or a document marker. */
const ENTRY_LINE = /^[^\s#\-.]/;

/** The key a top-level entry line names, read from the text: plain, double-quoted or single-quoted. */
function keyOfLine(line: string): string | null {
  const quoted = /^"((?:[^"\\]|\\.)*)"\s*:/.exec(line);
  if (quoted) {
    try {
      return JSON.parse(`"${quoted[1]}"`) as string;
    } catch {
      return null;
    }
  }
  const single = /^'((?:[^']|'')*)'\s*:/.exec(line);
  if (single) return single[1].replace(/''/g, "'");
  const plain = /^([^:#]+?):(?:\s|$)/.exec(line);
  return plain ? plain[1] : null;
}

/**
 * Whether a layer file's top-level keys are in key order, read from its text alone (no parse), so
 * a status check stays cheap on a large file. A file with fewer than two entries is in order.
 */
export function layerKeysInOrder(text: string): boolean {
  let previous: string | null = null;
  for (const line of text.split("\n")) {
    if (!ENTRY_LINE.test(line)) continue;
    const key = keyOfLine(line);
    if (key === null) continue;
    if (previous !== null && compareLayerKeys(previous, key) > 0) return false;
    previous = key;
  }
  return true;
}

interface Block {
  key: string;
  text: string;
}

/**
 * A layer file's text cut into one block per top-level entry (its key line and every line up to the
 * next one), after any leading lines (comments, blank lines), or null when the text is not a plain
 * mapping that cuts that way: a document marker, a flow mapping, an anchor shared between entries,
 * a key repeated, or a block that does not parse to its one entry.
 */
function splitEntries(text: string): { preamble: string; blocks: Block[]; data: Record<string, unknown>[] } | null {
  const lines = text.split("\n");
  // A file that ends with a line break gives a last empty element: keep it with the last block
  let preamble = "";
  const blocks: Block[] = [];
  const data: Record<string, unknown>[] = [];
  let current: string[] | null = null;
  const close = (): boolean => {
    if (!current) return true;
    const blockText = current.join("\n");
    let parsed: unknown;
    try {
      parsed = yaml.parse(blockText);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed);
    if (keys.length !== 1) return false;
    blocks.push({ key: keys[0], text: blockText });
    data.push(parsed as Record<string, unknown>);
    return true;
  };
  for (const line of lines) {
    // A document start before the first entry is kept with the leading lines; any other marker
    // (a second document, an end marker) is not one mapping cut per entry
    if (!current && /^---\s*$/.test(line)) {
      preamble += `${line}\n`;
      continue;
    }
    if (line === "---" || line === "..." || line.startsWith("--- ")) return null;
    if (ENTRY_LINE.test(line)) {
      if (!close()) return null;
      current = [line];
    } else if (current) {
      current.push(line);
    } else {
      preamble += `${line}\n`;
    }
  }
  if (!close()) return null;
  if (new Set(blocks.map((block) => block.key)).size !== blocks.length) return null;
  return { preamble, blocks, data };
}

/**
 * The text of each top-level entry of a layer file by its key, cut without parsing any of it: for
 * reading a few entries of a large file, or finding which ones two versions of it differ in.
 */
export function layerEntryTexts(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  let key: string | null = null;
  let block: string[] = [];
  const close = () => {
    if (key !== null) entries.set(key, block.join("\n").trimEnd());
  };
  for (const line of text.split("\n")) {
    if (ENTRY_LINE.test(line)) {
      close();
      key = keyOfLine(line);
      block = [line];
    } else block.push(line);
  }
  close();
  return entries;
}

/**
 * A layer file's text (LF line breaks) cut into its leading lines and one block of text per
 * top-level entry, in file order, or null when it doesn't cut that way (see splitEntries). The
 * merge driver uses it to put conflict markers around one entry (#1937).
 */
export function layerFileEntries(text: string): { preamble: string; entries: Array<{ key: string; text: string }> } | null {
  const cut = splitEntries(text);
  return cut ? { preamble: cut.preamble, entries: cut.blocks.map((block) => ({ key: block.key, text: block.text })) } : null;
}

/** A value with its undefined fields dropped, as dr's YAML writer leaves them out. */
function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) if (field !== undefined) out[key] = withoutUndefined(field);
  return out;
}

/** A block's text ending in exactly one line break, as the last of a file or before another. */
function asBlock(text: string): string {
  const trimmed = text.replace(/\n+$/, "");
  return `${trimmed}\n`;
}

/**
 * The text of a layer file holding `data` (key to entry), written over the file's current text
 * (`existing`, undefined for a new file) as the module doc says: unchanged entries keep their bytes,
 * changed ones are rewritten in place, new ones are placed by key in a file in key order and
 * appended to one that is not, and a new file is written in key order. When the current text can't
 * be cut into one block per entry, or the result would not parse to `data`, the whole file is
 * written in dr's layout instead: in key order when the file was in order, else in the data's order,
 * with a warning naming `file` (when given), since that write is not per entry. A file with CRLF line
 * breaks is edited as LF and written back with CRLF.
 */
export function layerFileText(existing: string | undefined, given: Record<string, unknown>, file?: string): string {
  // Not a mapping of entries (a hand-edited file): nothing to place by key
  if (!given || typeof given !== "object" || Array.isArray(given)) return stringifyDrYaml(given);
  // As YAML will read it back: a field left undefined is not written
  const data = withoutUndefined(given) as Record<string, unknown>;
  if (existing === undefined || existing.trim() === "") return stringifyDrYaml(sortLayerEntries(data));

  const crlf = existing.includes("\r\n");
  const lineBreaks = (text: string): string => (crlf ? text.replace(/\r?\n/g, "\r\n") : text);
  const cut = splitEntries(crlf ? existing.replace(/\r\n/g, "\n") : existing);
  // Only a file cut per entry is known to be in order: one that can't be cut is written in the data's order
  const inOrder = cut !== null && cut.blocks.every((block, i) => i === 0 || compareLayerKeys(cut.blocks[i - 1].key, block.key) <= 0);
  const whole = (why: string): string => {
    console.warn(`Warning: wrote ${file ?? "a layer file"} whole, not entry by entry: ${why}.`);
    return lineBreaks(stringifyDrYaml(inOrder ? sortLayerEntries(data) : data));
  };
  if (!cut) return whole("its text can't be cut into one block per entry (an anchor shared between entries, a second document, a key dr's text scan does not read)");

  // Each entry the file keeps, where it is: its own bytes when its data is unchanged, else rewritten
  const kept: Block[] = [];
  cut.blocks.forEach((block, i) => {
    if (!Object.prototype.hasOwnProperty.call(data, block.key)) return;
    const value = data[block.key];
    const same = isDeepStrictEqual(cut.data[i][block.key], value);
    kept.push({ key: block.key, text: same ? block.text : stringifyDrYaml({ [block.key]: value }) });
  });
  const known = new Set(cut.blocks.map((block) => block.key));
  const added = Object.keys(data)
    .filter((key) => !known.has(key))
    .sort(compareLayerKeys)
    .map((key) => ({ key, text: stringifyDrYaml({ [key]: data[key] }) }));

  let entries: Block[];
  if (inOrder) {
    // Merge the new entries in by key; the kept ones are already in order
    entries = [];
    let next = 0;
    for (const block of kept) {
      while (next < added.length && compareLayerKeys(added[next].key, block.key) < 0) entries.push(added[next++]);
      entries.push(block);
    }
    entries.push(...added.slice(next));
  } else {
    entries = [...kept, ...added];
  }

  const text = cut.preamble + entries.map((entry) => asBlock(entry.text)).join("");
  let parsed: unknown;
  try {
    parsed = yaml.parse(text);
  } catch {
    return whole("the per-entry text would not parse");
  }
  // An empty data set parses to null; anything else must read back as the data asked for
  if (Object.keys(data).length === 0 ? parsed !== null && parsed !== undefined && !isDeepStrictEqual(parsed, {}) : !isDeepStrictEqual(parsed, data)) {
    return whole("the per-entry text would not read back as the data");
  }
  return lineBreaks(text);
}
