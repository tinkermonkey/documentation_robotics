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
 * Names callers reach for that no edit distance finds (#1928, #1973): the argument another tool, an
 * older release or a neighbouring tool takes for the same thing. Keyed by tool; checked against what
 * the tool accepts, so a stale entry names nothing. The tool reads the name as its canonical one
 * (normalizeToolArguments) and says so in the result's argumentNotes; nothing is renamed, so a call
 * with the canonical name is unchanged.
 *
 * A value is the canonical argument, or `{ to, convert }` when the value's shape differs too.
 */
type Synonym = string | { to: string; convert: (value: unknown, sent: Record<string, unknown>) => { to: string; value: unknown } | undefined };

/** The changeset a tool acts on is `changeset`; `name` is what changeset_create was given, `changesetId` what changeset_brief takes. */
const CHANGESET_TARGET: Record<string, Synonym> = { name: "changeset", changesetId: "changeset" };

/** What a call that sent several `ids` to a tool that takes one `elementId` or a `changes` list meant. */
const IDS_AS_ELEMENT_ID: Synonym = {
  to: "elementId",
  convert: (value, sent) => {
    const ids = typeof value === "string" ? [value] : Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : undefined;
    if (!ids || ids.length === 0) return undefined;
    if (ids.length === 1) return { to: "elementId", value: ids[0] };
    return "changes" in sent ? undefined : { to: "changes", value: ids.map((elementId) => ({ elementId })) };
  },
};

/** A single update sent as the `changes` object (or a list of them): the batch form is a list. */
const CHANGES_AS_UPDATES: Synonym = {
  to: "updates",
  convert: (value) => ({ to: "updates", value: Array.isArray(value) ? value : value !== null && typeof value === "object" ? [value] : value }),
};

const ARGUMENT_SYNONYMS: Record<string, Record<string, Synonym>> = {
  changeset_create: { purpose: "intent" },
  changeset_commit: CHANGESET_TARGET,
  changeset_commit_preview: CHANGESET_TARGET,
  changeset_show: { ...CHANGESET_TARGET, id: "changeset" },
  changeset_activate: { name: "changeset" },
  changeset_discard: { name: "changeset" },
  changeset_brief: { name: "changeset" },
  changeset_impact: { name: "changeset" },
  review_open: CHANGESET_TARGET,
  changeset_unstage: { ids: IDS_AS_ELEMENT_ID, name: "changeset" },
  changeset_verify: { from: "against", name: "changeset", plan: "changeset" },
  changeset_adopt_source_references: { from: "against", name: "changeset", plan: "changeset" },
  model_update: { changes: CHANGES_AS_UPDATES, path: "id" },
  model_show: { path: "id" },
  model_trace: { path: "id" },
  model_delete: { path: "id" },
  gap_accept: { type: "otherType" },
  gap_reopen: { type: "otherType" },
};

/**
 * An argument that is a form of another one, said where the call sent it at the top level (#1965):
 * `code: true` on changeset_verify is `against: {"code": true}`, and the refusal says so.
 */
const VERIFY_AGAINST_HINTS: Record<string, string> = {
  base: 'it is a form of against: pass against: {"base": true} to compare with the base model (with "extracted": true after an extraction landed)',
  extracted: 'it goes inside against: {"base": true, "extracted": true}',
};
const ARGUMENT_HINTS: Record<string, Record<string, string>> = {
  changeset_verify: {
    ...VERIFY_AGAINST_HINTS,
    code: 'it is a form of against: pass against: {"code": true} to read the plan against the code graph, with no as-built changeset',
  },
  changeset_adopt_source_references: VERIFY_AGAINST_HINTS,
};

/**
 * A key inside an object argument that is a top-level argument of the tool (#1973): `view` filters cards, and an agent that looks there for
 * the page size sends `view: {limit}`. Read as the top-level argument, with a note; kept in the object, and refused as before, when the
 * call also sent the top-level one.
 */
const HOISTED_FROM_OBJECT: Record<string, Record<string, Record<string, string>>> = {
  codebase_extract: { view: { limit: "pageSize", pageSize: "pageSize", page: "page" } },
};

/** The result key that says which synonyms a call used, and what it should send next time. */
export const ARGUMENT_NOTES_KEY = "argumentNotes";

/** Where the parse leaves the notes on the arguments it returns, for the registry to put on the result. */
export const ARGUMENT_NOTES = Symbol.for("dr.mcp.argumentNotes");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Without the keys whose value is null. A tool has no argument that means something by null (a
 * `null` inside `attributes` or `attributePatch` does, and is left alone: only the keys of the call
 * and of the items of its lists are read), so an agent that sends `attributePatch: null` for "none" is
 * not refused for a value the field never took.
 */
export function withoutNulls(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === null) continue;
    out[key] = Array.isArray(value) ? value.map((item) => (isPlainObject(item) ? withoutNulls(item) : item)) : value;
  }
  return out;
}

/** The arguments with nulls removed and synonyms read as the tool's own names, and a note for each synonym read. */
export function normalizeToolArguments(
  toolName: string,
  args: unknown,
  accepted: string[]
): { args: unknown; notes: string[] } {
  if (!isPlainObject(args)) return { args, notes: [] };
  const out = withoutNulls(args);
  const notes: string[] = [];
  const synonyms = ARGUMENT_SYNONYMS[toolName] ?? {};
  for (const key of Object.keys(out)) {
    const synonym = synonyms[key];
    if (!synonym || accepted.includes(key)) continue;
    const read =
      typeof synonym === "string"
        ? { to: synonym, value: out[key] }
        : synonym.convert(out[key], out);
    // Never over the canonical argument the call also sent: the strict refusal names the synonym.
    if (!read || !accepted.includes(read.to) || read.to in out) continue;
    delete out[key];
    out[read.to] = read.value;
    notes.push(`'${key}' was read as '${read.to}': ${toolName} takes '${read.to}'`);
  }
  for (const [container, hoist] of Object.entries(HOISTED_FROM_OBJECT[toolName] ?? {})) {
    const inner = out[container];
    if (!accepted.includes(container) || !isPlainObject(inner)) continue;
    let rest = inner;
    for (const [key, to] of Object.entries(hoist)) {
      if (!(key in rest) || to in out || !accepted.includes(to)) continue;
      const { [key]: value, ...others } = rest;
      rest = others;
      out[to] = value;
      notes.push(`'${container}.${key}' was read as '${to}': ${toolName} takes '${to}' as its own argument, not inside ${container}`);
    }
    if (rest !== inner) out[container] = rest;
  }
  return { args: out, notes };
}

/** Names an agent wraps an element's fields in, for a tool that takes them flat (#1942). */
const WRAPPER_NAMES = new Set(["properties", "props", "fields", "values", "data"]);

/**
 * " (did you mean 'x' for 'y'?)", or "" when no key has a likely match. A key that wraps the fields
 * of an element (`properties: {description}`) says they are top-level instead.
 */
function hintFor(accepted: string[], unknown: string[], toolName?: string): string {
  const synonyms = (toolName && ARGUMENT_SYNONYMS[toolName]) || {};
  const wrapper = unknown.find((key) => WRAPPER_NAMES.has(key) && accepted.includes("description") && accepted.includes("attributes"));
  if (wrapper) {
    return (
      ` ('${wrapper}' is not a field: name, description, type and the source fields (sourceFile, sourceSymbol, ...) ` +
      "are top-level arguments, and the element's attributes go in 'attributes' (all of them) or 'attributePatch' (some))"
    );
  }
  const formOf = toolName ? ARGUMENT_HINTS[toolName] : undefined;
  const form = unknown.find((key) => formOf?.[key]);
  if (form) return ` ('${form}' is not an argument of its own: ${formOf![form]})`;
  const hints = unknown
    .map((key) => {
      const synonym = synonyms[key];
      const to = typeof synonym === "string" ? synonym : synonym?.to;
      const meant = to && accepted.includes(to) ? to : meantName(key, accepted);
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
