/**
 * A three-way merge of one model YAML file, for git's merge driver (#1937): `dr merge-model`.
 *
 * Git merges a model file line by line, and two branches that land elements next to each other
 * leave conflicts that cut entries in half, or bring back an entry one side removed. This merge
 * reads the three versions (the merge base, ours and theirs) as data instead:
 *
 * - A layer file (`model/NN_layer/<type>.yaml`) by entry key, the element's path (else its id).
 *   `relationships.yaml` by row, keyed by (source, predicate, target).
 * - An entry added or removed on one side only is taken; one changed on one side only takes that
 *   side's version.
 * - An entry both sides changed merges field by field through `mergeFields` (landing-merge.ts):
 *   each top-level key is a field, each key of `attributes` (and of `metadata`) its own. A
 *   metadata stamp both sides moved (`updated_at`, `version`) takes the later, since it is
 *   bookkeeping, not content.
 * - A field both sides changed (or both added) with different values, or an edit on one side
 *   beside a removal on the other, is never decided here: the merge writes that
 *   one entry between git's conflict markers, ours above and theirs below (each with every field
 *   that did merge), writes the rest of the file merged, and reports the conflict so git stops and
 *   the agent decides.
 *
 * An entry is unchanged on a side when its data is deeply equal to the base's; only an entry both
 * sides changed goes to `mergeFields`, where an empty value and a missing one are the same field.
 *
 * The merged file is written the way dr writes it: a layer file per entry over our text, so our
 * unchanged entries keep their bytes and theirs go in their place by key (layer-file-text.ts), and
 * relationships.yaml sorted (relationships-file.ts).
 *
 * A file that isn't a model file (with a path: neither relationships.yaml nor a file in a
 * `NN_layer/` folder, so not the manifest or a landing record), or a text that doesn't read as one
 * (a YAML error, another shape, a row without its key, a key twice with different rows), is not
 * merged here: the result says why, and the caller hands
 * the file to git's line merge, so that fallback lives in one place.
 */

import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import yaml from "yaml";
import { mergeFields, type Fields } from "./landing-merge.js";
import { relationshipKey } from "./model-merge.js";
import { layerFileEntries, layerFileText } from "./layer-file-text.js";
import { relationshipsFileText, sortRelationships, RELATIONSHIPS_HEADER } from "./relationships-file.js";
import { extractRelationshipsHeader } from "./relationship-prune.js";
import { stringifyDrYaml } from "./dr-yaml.js";
import type { Relationship } from "./relationships.js";

type Entry = Record<string, unknown>;

/** One entry left between conflict markers. */
export interface ModelFileConflict {
  /** The entry's key: an element's path (else id), or a row's `source::predicate::target`. */
  key: string;
  /** The fields both sides changed (or added) with different values; empty for an edit beside a removal. */
  fields: string[];
  /** What happened on each side, in a few words: `edited`, `removed`, `added`. */
  ours: "edited" | "removed" | "added";
  theirs: "edited" | "removed" | "added";
}

export type ModelFileMerge =
  | {
      merged: true;
      kind: "layer" | "relationships";
      text: string;
      /** Entries left between conflict markers: none means the merge is clean. */
      conflicts: ModelFileConflict[];
      /** How many entries took something from their side (added, changed or merged in). */
      fromTheirs: number;
    }
  | { merged: false; reason: string };

export interface ModelFileMergeInput {
  base: string;
  ours: string;
  theirs: string;
  /** The file's path in the repository (git's %P), which tells relationships.yaml from a layer file. */
  path?: string;
  /** Labels on the conflict markers. */
  oursLabel?: string;
  theirsLabel?: string;
}

const ATTRIBUTES = "attributes";
const METADATA = "metadata";
/**
 * Metadata stamps both sides move on every edit: the later one wins, since they are bookkeeping,
 * not content (as the landing stamps metadata instead of merging it). Only when both sides hold a
 * stamp of the expected kind; anything else (one side removed it, a string version) is a conflict.
 */
const STAMPS = new Map<string, (a: unknown, b: unknown) => unknown>([
  ["updated_at", (a, b) => (typeof a === "string" && typeof b === "string" ? (a >= b ? a : b) : undefined)],
  ["version", (a, b) => (typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) ? Math.max(a, b) : undefined)],
]);

function isPlainObject(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * An entry's fields: each top-level key, and each key of `attributes` and `metadata` on its own.
 * Not landing-merge's `fieldsOf`, which leaves out what a landing stamps (`metadata` and other
 * keys that aren't content) and reads the source reference into its staged form: a file merge
 * keeps every key of the entry as written.
 */
function fieldsOfEntry(entry: Entry | undefined): Fields {
  const fields: Fields = new Map();
  if (!entry) return fields;
  for (const [key, value] of Object.entries(entry)) {
    if ((key === ATTRIBUTES || key === METADATA) && isPlainObject(value)) {
      for (const [inner, innerValue] of Object.entries(value)) fields.set(`${key}.${inner}`, innerValue);
      continue;
    }
    fields.set(key, value);
  }
  return fields;
}

/** Sets (or, with undefined, removes) one field of an entry, as fieldsOfEntry names it. */
function setField(entry: Entry, name: string, value: unknown): void {
  const dot = name.indexOf(".");
  const group = dot > 0 ? name.slice(0, dot) : "";
  if ((group === ATTRIBUTES || group === METADATA) && !Object.prototype.hasOwnProperty.call(entry, name)) {
    const inner = name.slice(dot + 1);
    const holder = isPlainObject(entry[group]) ? { ...(entry[group] as Entry) } : {};
    if (value === undefined) delete holder[inner];
    else holder[inner] = value;
    if (Object.keys(holder).length === 0 && value === undefined) delete entry[group];
    else entry[group] = holder;
    return;
  }
  if (value === undefined) delete entry[name];
  else entry[name] = value;
}

type EntryMerge =
  | { status: "take"; value: Entry | undefined; fromTheirs: boolean }
  | { status: "conflict"; ours: Entry | undefined; theirs: Entry | undefined; conflict: Omit<ModelFileConflict, "key"> };

/** The three-way merge of one entry (undefined: not in that version). */
function mergeEntry(base: unknown, ours: unknown, theirs: unknown): EntryMerge {
  const o = ours as Entry | undefined;
  const t = theirs as Entry | undefined;
  if (isDeepStrictEqual(ours, theirs)) return { status: "take", value: o, fromTheirs: false };
  if (isDeepStrictEqual(base, ours)) return { status: "take", value: t, fromTheirs: true };
  if (isDeepStrictEqual(base, theirs)) return { status: "take", value: o, fromTheirs: false };

  const side = (value: unknown): "edited" | "removed" | "added" =>
    value === undefined ? "removed" : base === undefined ? "added" : "edited";
  // One side removed what the other changed: the agent decides
  if (ours === undefined || theirs === undefined || !isPlainObject(ours) || !isPlainObject(theirs) || (base !== undefined && !isPlainObject(base))) {
    return { status: "conflict", ours: o, theirs: t, conflict: { fields: [], ours: side(ours), theirs: side(theirs) } };
  }

  // Both changed it: field by field, theirs as the side that lands onto ours
  const merge = mergeFields(fieldsOfEntry(base as Entry | undefined), fieldsOfEntry(theirs), fieldsOfEntry(ours));
  const merged: Entry = structuredClone(ours);
  const theirsFields = fieldsOfEntry(theirs);
  const oursFields = fieldsOfEntry(ours);
  for (const name of merge.plan) setField(merged, name, theirsFields.get(name));
  const conflicts: string[] = [];
  for (const name of merge.conflicts) {
    const stamp = name.startsWith(`${METADATA}.`) ? STAMPS.get(name.slice(METADATA.length + 1)) : undefined;
    const later = stamp?.(oursFields.get(name), theirsFields.get(name));
    if (later !== undefined) setField(merged, name, later);
    else conflicts.push(name);
  }
  if (conflicts.length === 0) return { status: "take", value: merged, fromTheirs: merge.plan.length > 0 };
  const theirsSide: Entry = structuredClone(merged);
  for (const name of conflicts) setField(theirsSide, name, theirsFields.get(name));
  return {
    status: "conflict",
    ours: merged,
    theirs: theirsSide,
    conflict: { fields: conflicts, ours: side(ours), theirs: side(theirs) },
  };
}

function parse(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: yaml.parse(text) ?? null };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message.split("\n")[0] : String(error) };
  }
}

function markers(oursText: string, theirsText: string, oursLabel: string, theirsLabel: string): string {
  const block = (text: string) => (text === "" ? "" : `${text.replace(/\n+$/, "")}\n`);
  return `<<<<<<< ${oursLabel}\n${block(oursText)}=======\n${block(theirsText)}>>>>>>> ${theirsLabel}\n`;
}

interface Merged {
  /** Every entry's result, by key: merged, or left for the agent. */
  results: Map<string, EntryMerge>;
  fromTheirs: number;
}

function mergeEntries(base: Map<string, unknown>, ours: Map<string, unknown>, theirs: Map<string, unknown>): Merged {
  const results = new Map<string, EntryMerge>();
  let fromTheirs = 0;
  const keys = new Set([...ours.keys(), ...theirs.keys(), ...base.keys()]);
  for (const key of keys) {
    const result = mergeEntry(base.get(key), ours.get(key), theirs.get(key));
    if (result.status === "take" && result.fromTheirs) fromTheirs++;
    results.set(key, result);
  }
  return { results, fromTheirs };
}

function conflictsOf(results: Map<string, EntryMerge>): ModelFileConflict[] {
  const conflicts: ModelFileConflict[] = [];
  for (const [key, result] of results) if (result.status === "conflict") conflicts.push({ key, ...result.conflict });
  return conflicts.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function mergeLayerFile(input: Required<Omit<ModelFileMergeInput, "path">>, values: unknown[]): ModelFileMerge {
  const maps: Map<string, unknown>[] = [];
  for (const value of values) {
    if (value !== null && !isPlainObject(value)) return { merged: false, reason: "not a mapping of entries" };
    maps.push(new Map(Object.entries((value as Entry | null) ?? {})));
  }
  const [base, ours, theirs] = maps;
  const { results, fromTheirs } = mergeEntries(base, ours, theirs);

  // The data to write: each merged entry, and each conflicted one as a placeholder in its slot
  const data: Entry = {};
  for (const [key, result] of results) {
    const value = result.status === "take" ? result.value : (result.ours ?? result.theirs);
    if (value !== undefined) data[key] = value;
  }
  const crlf = input.ours.includes("\r\n");
  const oursText = crlf ? input.ours.replace(/\r\n/g, "\n") : input.ours;
  let text = layerFileText(oursText, data);
  const conflicts = conflictsOf(results);
  if (conflicts.length > 0) {
    const cut = layerFileEntries(text);
    if (!cut) return { merged: false, reason: "the merged text can't be cut into one block per entry to mark a conflict" };
    const byKey = new Map(conflicts.map((conflict) => [conflict.key, results.get(conflict.key) as Extract<EntryMerge, { status: "conflict" }>]));
    const entryText = (key: string, value: Entry | undefined) => (value === undefined ? "" : stringifyDrYaml({ [key]: value }));
    text =
      cut.preamble +
      cut.entries
        .map((entry) => {
          const result = byKey.get(entry.key);
          if (!result) return `${entry.text.replace(/\n+$/, "")}\n`;
          // Ours keeps its own bytes when the entry's ours side is unchanged from our file
          const oursSide = result.ours !== undefined && isDeepStrictEqual(result.ours, ours.get(entry.key)) ? entry.text : entryText(entry.key, result.ours);
          return markers(oursSide, entryText(entry.key, result.theirs), input.oursLabel, input.theirsLabel);
        })
        .join("");
  }
  return { merged: true, kind: "layer", text: crlf ? text.replace(/\r?\n/g, "\r\n") : text, conflicts, fromTheirs };
}

function mergeRelationshipsFile(input: Required<Omit<ModelFileMergeInput, "path">>, values: unknown[]): ModelFileMerge {
  const maps: Map<string, unknown>[] = [];
  for (const value of values) {
    if (value !== null && !Array.isArray(value)) return { merged: false, reason: "not a list of relationship rows" };
    const rows = new Map<string, unknown>();
    for (const row of (value as unknown[] | null) ?? []) {
      if (!isPlainObject(row) || typeof row.source !== "string" || typeof row.predicate !== "string" || typeof row.target !== "string") {
        return { merged: false, reason: "a row without a source, predicate and target" };
      }
      const key = relationshipKey(row as { source: string; predicate: string; target: string });
      if (rows.has(key) && !isDeepStrictEqual(rows.get(key), row)) return { merged: false, reason: `two different rows for ${key}` };
      rows.set(key, row);
    }
    maps.push(rows);
  }
  const [base, ours, theirs] = maps;
  const { results, fromTheirs } = mergeEntries(base, ours, theirs);
  const conflicts = conflictsOf(results);
  const header = extractRelationshipsHeader(input.ours.replace(/\r\n/g, "\n"));

  let text: string;
  if (conflicts.length === 0) {
    const rows = [...results.values()].flatMap((result) => (result.status === "take" && result.value ? [result.value] : []));
    text = relationshipsFileText(rows as unknown as Relationship[], header);
  } else {
    // Each row on its own, in the writer's order, a conflicted one between markers in its slot
    // A row's key fields are the same on both sides of a conflict, so either side places it
    const slots = [...results.entries()].flatMap(([key, result]) => {
      const row = result.status === "take" ? result.value : (result.ours ?? result.theirs);
      return row ? [{ key, source: row.source as string, predicate: row.predicate as string, target: row.target as string }] : [];
    });
    const rowText = (row: Entry | undefined) => (row ? stringifyDrYaml([row]) : "");
    const body = sortRelationships(slots)
      .map((slot) => {
        const result = results.get(slot.key) as EntryMerge;
        if (result.status === "take") return rowText(result.value);
        return markers(rowText(result.ours), rowText(result.theirs), input.oursLabel, input.theirsLabel);
      })
      .join("");
    // The header as relationshipsFileText keeps it: no `# Last updated` line
    const kept = header
      .split("\n")
      .filter((line) => !/^# Last updated:/.test(line.trim()))
      .join("\n")
      .replace(/\n+$/, "");
    text = (kept.trim() === "" ? RELATIONSHIPS_HEADER : `${kept}\n\n`) + body;
  }
  const crlf = input.ours.includes("\r\n");
  return { merged: true, kind: "relationships", text: crlf ? text.replace(/\r?\n/g, "\r\n") : text, conflicts, fromTheirs };
}

/** Which model file a repository path is: relationships.yaml, a layer file (`NN_layer/<type>.yaml`), or neither. */
function kindOfPath(file: string): "layer" | "relationships" | undefined {
  const normal = file.replace(/\\/g, "/");
  if (path.posix.basename(normal) === "relationships.yaml") return "relationships";
  if (/(^|\/)\d{2}_[^/]+\/[^/]+\.ya?ml$/.test(normal)) return "layer";
  return undefined;
}

/** Merges one model file's three versions; see the module doc. */
export function mergeModelFile(input: ModelFileMergeInput): ModelFileMerge {
  const full = {
    base: input.base,
    ours: input.ours,
    theirs: input.theirs,
    oursLabel: input.oursLabel ?? "ours",
    theirsLabel: input.theirsLabel ?? "theirs",
  };
  const kind = input.path === undefined ? undefined : kindOfPath(input.path);
  if (input.path !== undefined && !kind) {
    return { merged: false, reason: "not a layer file or relationships.yaml (merged by element or row only)" };
  }
  const values: unknown[] = [];
  for (const [name, text] of [["base", input.base], ["ours", input.ours], ["theirs", input.theirs]] as const) {
    const parsed = parse(text);
    if (!parsed.ok) return { merged: false, reason: `${name} doesn't parse as YAML (${parsed.reason})` };
    values.push(parsed.value);
  }
  const isRelationships = kind !== undefined ? kind === "relationships" : values.some((value) => Array.isArray(value));
  return isRelationships ? mergeRelationshipsFile(full, values) : mergeLayerFile(full, values);
}
