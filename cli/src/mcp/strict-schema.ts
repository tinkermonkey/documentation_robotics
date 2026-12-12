/**
 * Strict argument schemas for the MCP tools. A tool refuses an argument it doesn't take, at the
 * top level and inside the objects its arrays carry: the SDK would strip an unknown key, so a
 * misnamed argument (`changesetName` for `changeset`, `sourceSymbl` for `sourceSymbol`) silently
 * changed what the call did.
 */

import { z, type ZodRawShape } from "zod";

/** Edit distance between two short strings (insertions, deletions, substitutions). */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

/**
 * The accepted name an unknown key most likely meant: the same name with or without an `Id`
 * suffix, in any case; one cut short or run on (`extract`); or one a couple of letters away
 * (`sourceSymbl`).
 */
function meantName(key: string, accepted: string[]): string | undefined {
  const lower = key.toLowerCase();
  const exact = accepted.find(
    (name) => name.toLowerCase() === `${lower}id` || `${name.toLowerCase()}id` === lower || name.toLowerCase() === lower
  );
  if (exact) return exact;
  // A name cut short or run on (`extract` for `extracted`, `sections` for `section`).
  const truncated = accepted.find((name) => {
    const n = name.toLowerCase();
    return Math.min(n.length, lower.length) >= 4 && (n.startsWith(lower) || lower.startsWith(n));
  });
  if (truncated) return truncated;
  const allowed = Math.min(2, Math.floor(key.length / 4));
  let best: { name: string; distance: number } | undefined;
  for (const name of accepted) {
    const distance = editDistance(lower, name.toLowerCase());
    if (distance <= allowed && (!best || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}

/**
 * Names callers reach for that no edit distance finds (#1928): the argument another tool, an older
 * release or a neighbouring tool takes for the same thing. Keyed by tool; checked against what the
 * tool accepts, so a stale entry names nothing.
 */
const ARGUMENT_SYNONYMS: Record<string, Record<string, string>> = {
  changeset_create: { purpose: "intent" },
  model_update: { changes: "updates" },
  changeset_verify: { from: "against" },
  changeset_adopt_source_references: { from: "against" },
};

/** " (did you mean 'x' for 'y'?)", or "" when no key has a likely match. */
function hintFor(accepted: string[], unknown: string[], toolName?: string): string {
  const synonyms = (toolName && ARGUMENT_SYNONYMS[toolName]) || {};
  const hints = unknown
    .map((key) => {
      const synonym = synonyms[key];
      const meant = synonym && accepted.includes(synonym) ? synonym : meantName(key, accepted);
      return meant ? `'${meant}' for '${key}'` : undefined;
    })
    .filter((hint): hint is string => hint !== undefined);
  return hints.length > 0 ? ` (did you mean ${hints.join(", ")}?)` : "";
}

/** The message for arguments a tool doesn't take, with the argument that was probably meant. */
export function unknownArgumentsMessage(toolName: string, accepted: string[], unknown: string[]): string {
  return `${toolName} doesn't take ${unknown.map((key) => `'${key}'`).join(", ")}${hintFor(accepted, unknown, toolName)}. It takes: ${accepted.join(", ")}.`;
}

/**
 * A strict object inside a tool's arguments (an `elements[]` item, `against`): a key it doesn't
 * take is refused, naming where it was (`what`), the likely match, and the keys it does take.
 */
export function strictItem<T extends ZodRawShape>(what: string, shape: T) {
  const accepted = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `${what} doesn't take ${issue.keys.map((key) => `'${key}'`).join(", ")}${hintFor(accepted, issue.keys)}. It takes: ${accepted.join(", ")}.`
        : undefined,
  });
}

/**
 * A union that has a strict item among its forms (a string or an item): when the value is an object
 * the item refuses, the answer is the item's own message ("against doesn't take 'extract' ..."), not
 * the union's "Invalid input".
 */
export function itemOrOther<T extends [z.ZodType, z.ZodType, ...z.ZodType[]]>(
  options: T,
  /**
   * What the value is called and the forms it takes, for the refusal when it is missing or none of its
   * forms fits ("against is required: pass a changeset name, or {changeset}, {base} or {code}"). Without it
   * the answer is the union's own "Invalid input", which names neither (#1928).
   */
  expected?: { name: string; forms: string }
) {
  return z.union(options, {
    error: (issue) => {
      if (issue.code !== "invalid_union") return undefined;
      for (const errors of issue.errors ?? []) {
        for (const e of errors) {
          // An item inside a list of them says it itself (its own union answered).
          if (e.message && (e.code === "unrecognized_keys" || (e.code === "invalid_union" && e.message !== "Invalid input"))) return e.message;
        }
      }
      if (!expected) return undefined;
      const { name, forms } = expected;
      return issue.input === undefined
        ? `'${name}' is required: pass ${forms}.`
        : `'${name}' is not one of its forms: pass ${forms}. Got ${JSON.stringify(issue.input)}.`;
    },
  });
}
