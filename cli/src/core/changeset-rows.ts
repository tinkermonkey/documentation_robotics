/**
 * The rows of a changeset's files as text in git has them (#2851): read from a version at some commit, without the folder, the
 * tombstones or the numbering that loading a changeset goes by (staged-changeset-storage.ts).
 */

import type { Change, StagedChange, UnstagedChange } from "./changeset.js";
import { stable } from "./field-values.js";
import { parseChangesetFile } from "./staged-changeset-storage.js";

/** What a row does, whatever its number and whether an older version has dropped its record. */
const doneBy = ({ type, elementId, before, after }: Change) => stable([type, elementId, type === "add" || type === "relationship-add" ? null : (before ?? null), after ?? null]);
/** What tells a row from any other, in whatever version of the plan it is: its time and what it does. */
export const rowKey = (change: Change) => `${change.timestamp}\u0000${doneBy(change)}`;
/** Whether two versions have the same changes in the same order. */
export const sameRows = (one: StagedChange[], other: StagedChange[]) => one.length === other.length && one.every((change, index) => rowKey(change) === rowKey(other[index]));

/** The rows of a changeset's `changes.yaml`, as they stand in it. */
export function readLines(text: string, file: string): StagedChange[] {
  const parsed = text.trim() === "" ? [] : (parseChangesetFile(file, text) ?? []);
  if (!Array.isArray(parsed) || !parsed.every((row) => row && typeof row === "object" && typeof row.type === "string" && typeof row.elementId === "string")) {
    throw new Error(`${file} is not a list of staged changes`);
  }
  return parsed.map((row, index) => (typeof row.sequenceNumber === "number" ? row : { ...row, sequenceNumber: index })) as StagedChange[];
}

/** The changes of a version of the plan, each once and in the order they were made. */
export function readChanges(text: string, file: string): StagedChange[] {
  const rows = readLines(text, file);
  // A line merge can have left a row twice, and two rows with one number: what stands later in the file came later.
  const seen = new Set<string>();
  const once = rows.filter((row) => !seen.has(rowKey(row)) && seen.add(rowKey(row)));
  let last = -1;
  const isInOrder = once.every(({ sequenceNumber }) => sequenceNumber > last && (last = sequenceNumber) >= 0);
  const numbers = once.map(({ sequenceNumber }) => sequenceNumber);
  return isInOrder || new Set(numbers).size < numbers.length ? once : [...once].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
}

/** The entries of a changeset's `unstaged.yaml`. */
export function readUnstaged(text: string, file: string): UnstagedChange[] {
  const parsed = text.trim() === "" ? [] : (parseChangesetFile(file, text) ?? []);
  if (!Array.isArray(parsed)) throw new Error(`${file} is not a list of unstaged changes`);
  return parsed as UnstagedChange[];
}

/** The numbers a changeset's `metadata.yaml` holds that a later change has to come after. */
export function readNumbers(text: string, file: string): { lastSequence?: number; unstagedPrunedThrough?: number } {
  const parsed = (text.trim() === "" ? undefined : parseChangesetFile(file, text)) as Record<string, unknown> | undefined;
  const numberAt = (key: string) => (typeof parsed?.[key] === "number" ? (parsed[key] as number) : undefined);
  return { lastSequence: numberAt("lastSequence"), unstagedPrunedThrough: numberAt("unstagedPrunedThrough") };
}
