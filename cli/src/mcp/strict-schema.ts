/**
 * Strict argument schemas for the MCP tools. A tool refuses an argument it doesn't take, at the
 * top level and inside the objects its arrays carry: the SDK would strip an unknown key, so a
 * misnamed argument (`changesetName` for `changeset`, `sourceSymbl` for `sourceSymbol`) silently
 * changed what the call did.
 */

import { z, type ZodRawShape } from "zod";
import { ARGUMENT_CONCEPTS, conceptOf, conceptTarget, describeShape } from "./argument-vocabulary.js";

/**
 * Edit distance between two short strings: insertions, deletions, substitutions, and two neighbouring
 * letters swapped (`detial` is one edit from `detail`, #2171).
 */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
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
 * Names callers reach for that no edit distance finds (#1928, #1973), for one tool: the names that
 * mean the same thing wherever they are sent are the argument vocabulary's concepts
 * (argument-vocabulary.ts ARGUMENT_CONCEPTS: `changesetId` for `changeset`, `elementId` for `id`, ...),
 * read for every tool. These are the ones that hold for some tools only (`name` is a changeset's on
 * changeset_activate and an element's on model_add). Keyed by tool; checked against what the tool
 * accepts, so a stale entry names nothing. The tool reads the name as its canonical one
 * (normalizeToolArguments) and says so in the result's argumentNotes; nothing is renamed, so a call
 * with the canonical name is unchanged.
 *
 * A value is the canonical argument, or `{ to, convert }` when the value's shape differs too.
 */
type Synonym =
  | string
  | { to: string; convert: (value: unknown, sent: Record<string, unknown>) => { to: string; value: unknown; note?: string } | undefined };

/**
 * A name the vocabulary's concepts would read that means something else on this tool, so it is not
 * read (viewer_link's `id` could be an element, a changeset or an annotation, by its target).
 */
const NOT_READ = null;

/**
 * A tool that acts on one changeset: `name` is what changeset_create was given, and `id` the
 * changeset's id (#2171: changeset_activate with `id` was refused). Some of them also take element
 * `ids`; a single `id` is still the changeset, and an element id sent there is refused as a changeset
 * that doesn't exist.
 */
const CHANGESET_TARGET: Record<string, Synonym> = { name: "changeset", id: "changeset" };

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

/**
 * `verbose: true`, what the batch writes and changeset_adopt_source_references took for "every item" before they took the shared
 * `detail` (#2575), is `detail: "full"`; `verbose: false` is the default, `compact`. A value that is not true or false is refused.
 */
const VERBOSE_AS_DETAIL: Synonym = {
  to: "detail",
  convert: (value) =>
    typeof value === "boolean"
      ? { to: "detail", value: value ? "full" : "compact", note: `'verbose: ${value}' was read as 'detail: "${value ? "full" : "compact"}"': detail is compact (the default) or full` }
      : undefined,
};

/**
 * Updates sent as `changes`: a list of objects, or one object with its id, when the call has no id beside them. A list is
 * read whatever its items hold, so a bad item is refused as that item. Anything else (a description of the change, a single
 * update's fields wrapped in `changes`) is refused with both forms (#2474).
 */
const CHANGES_AS_UPDATES: Synonym = {
  to: "updates",
  convert: (value, sent) => {
    if ("id" in sent || "path" in sent) return undefined;
    const items: unknown[] | undefined = Array.isArray(value) ? value : isPlainObject(value) && "id" in value ? [value] : undefined;
    return items?.every(isPlainObject) ? { to: "updates", value: items } : undefined;
  },
};

/**
 * The write tools that take one thing or a list of them (#2474): the list arguments, and both forms as a refusal says them.
 * A tool that gains a list form adds its entry here.
 */
export const ONE_OR_SEVERAL: Record<string, { lists: readonly string[]; forms: string }> = {
  model_add: {
    lists: ["elements", "relationships"],
    forms: "one element as layer, type and name, or several as elements: [{layer, type, name}] (links in relationships: [{source, predicate, target}])",
  },
  model_update: {
    lists: ["updates"],
    forms: "one update as id with the fields to change beside it (description, attributePatch, ...), or several as updates: [{id, and its fields}]",
  },
  model_delete: { lists: ["ids"], forms: 'one element as id, or several as ids: ["..."]' },
  relationship_add: {
    lists: ["relationships"],
    forms: "one relationship as source, predicate and target, or several as relationships: [{source, predicate, target}]",
  },
  relationship_delete: {
    lists: ["relationships"],
    forms: "one relationship as source and target (predicate optional), or several as relationships: [{source, target, predicate}]",
  },
  gap_accept: {
    lists: ["gaps"],
    forms: "one gap as element, direction, predicate, otherType and reason, or several as gaps: [{element, direction, predicate, otherType, reason}]",
  },
  gap_reopen: {
    lists: ["gaps"],
    forms: "one gap as element, direction, predicate and otherType, or several as gaps: [{element, direction, predicate, otherType}]",
  },
  changeset_unstage: {
    lists: ["changes"],
    forms: "one unstage as elementId, or as source and/or target (predicate optional), or several as changes: [{elementId}, {source, predicate, target}]",
  },
};

/** Names a list is sent under, on one of these tools or its neighbours: `changes` on model_add is not `changeset`. */
const LIST_NAMES = new Set(["batch", "items", ...Object.values(ONE_OR_SEVERAL).flatMap((entry) => entry.lists)]);

/** `relationships` on a tool that writes elements: links are another tool's, so its own forms are not the answer (#2474). */
const LINKS_ARE_ELSEWHERE: Record<string, string> = {
  model_update: "links are changed with relationship_add and relationship_delete",
  model_delete: "links are removed with relationship_delete",
};

/** "send one ..., or several as ..." for a tool that takes both forms; undefined for another. */
function formsHint(toolName: string | undefined): string | undefined {
  const entry = toolName ? ONE_OR_SEVERAL[toolName] : undefined;
  return entry ? `send ${entry.forms}` : undefined;
}

const ARGUMENT_SYNONYMS: Record<string, Record<string, Synonym | typeof NOT_READ>> = {
  changeset_commit: CHANGESET_TARGET,
  changeset_commit_preview: CHANGESET_TARGET,
  changeset_show: CHANGESET_TARGET,
  changeset_activate: CHANGESET_TARGET,
  changeset_discard: CHANGESET_TARGET,
  changeset_brief: CHANGESET_TARGET,
  changeset_impact: CHANGESET_TARGET,
  review_open: CHANGESET_TARGET,
  changeset_unstage: { ids: IDS_AS_ELEMENT_ID, name: "changeset" },
  changeset_verify: { from: "against", name: "changeset", plan: "changeset" },
  changeset_adopt_source_references: { from: "against", name: "changeset", plan: "changeset", verbose: VERBOSE_AS_DETAIL },
  changeset_adopt_unplanned: { from: "against", name: "changeset", plan: "changeset" },
  model_add: { verbose: VERBOSE_AS_DETAIL },
  model_update: { changes: CHANGES_AS_UPDATES, path: "id", verbose: VERBOSE_AS_DETAIL },
  model_show: { path: "id" },
  model_trace: { path: "id" },
  model_delete: { path: "id", verbose: VERBOSE_AS_DETAIL },
  relationship_add: { verbose: VERBOSE_AS_DETAIL },
  relationship_delete: { verbose: VERBOSE_AS_DETAIL },
  gap_accept: { type: "otherType" },
  gap_reopen: { type: "otherType" },
  // Its target is an element, a changeset or an annotation: `id` names none of them on its own.
  viewer_link: { id: NOT_READ },
  // Two page sizes: pageSize for its cards, limit for its lists. A maximum asked for is the cards'.
  codebase_extract: { maxResults: "pageSize", max: "pageSize" },
  // Its base is the merge base's git ref, its own meaning (#2171).
  changeset_merge: { mergeBase: "base", baseRef: "base" },
};

/** The argument a tool takes that `key` (which it doesn't take) stands for: its own synonym, else the vocabulary's concept. */
function synonymTarget(toolName: string | undefined, key: string, accepted: readonly string[]): string | undefined {
  const synonym = toolName ? ARGUMENT_SYNONYMS[toolName]?.[key] : undefined;
  if (synonym === NOT_READ) return undefined;
  const to = typeof synonym === "string" ? synonym : synonym?.to;
  if (to && accepted.includes(to)) return to;
  return conceptTarget(key, accepted);
}

/**
 * An argument that is a form of another one, said where the call sent it at the top level (#1965):
 * `code: true` on changeset_verify is `against: {"code": true}`, and the refusal says so.
 */
const VERIFY_AGAINST_HINTS: Record<string, string> = {
  base: 'it is a form of against: pass against: {"base": true} to compare with the base model (with "extracted": true after an extraction landed)',
  extracted: 'it goes inside against: {"base": true, "extracted": true}',
};
const ARGUMENT_HINTS: Record<string, Record<string, string>> = {
  // A plan's purpose is not its intent (#2510): reading `purpose` as `intent` made a call that also sent `description` collide with itself.
  changeset_create: {
    purpose: "a plan's purpose is set when it is made, not by the caller; the change's intent goes in intent (or description), one of them",
  },
  changeset_verify: {
    ...VERIFY_AGAINST_HINTS,
    code: 'it is a form of against: pass against: {"code": true} to read the plan against the code graph, with no as-built changeset',
  },
  changeset_adopt_source_references: VERIFY_AGAINST_HINTS,
  viewer_link: {
    id: "name what to open by its target: element (an element id), changeset (with target: \"changeset\") or annotation (with target: \"annotation\")",
  },
  // A git ref is not model_trace's: its base is true or false (trace the base model, not the changeset's view).
  model_trace: {
    since: "model_trace's base is true or false (trace the committed model rather than the active changeset's view); a git ref goes in since on codebase_extract or codebase_verify, or in changeset_merge's base for a merge base",
  },
  codebase_extract: {
    base: "the git ref codebase_extract and codebase_verify read changes from is since (a branch, tag or commit); base is the true-or-false switch other tools take for reading the committed model",
  },
};

/**
 * A tool that is often sent another tool's arguments (#2297): changeset_update edits the changeset
 * itself, and a call with an element's fields is answered with the calls that change a staged element.
 */
const OTHER_TOOLS_ARGUMENTS: Record<string, { keys: readonly string[]; hint: string }> = {
  changeset_update: {
    keys: ["id", "ids", "elementId", "element", "updates", "changes", "attributes", "attributePatch", "type", "layer", "sourceFile", "sourceSymbol", "newId"],
    hint:
      "changeset_update edits the changeset itself (its name, intent, dependsOn, rebaseline), not a staged element: to change a staged element, " +
      "model_update the element with this changeset (it restages the change); changeset_unstage takes a change out",
  },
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

/**
 * The arguments with nulls removed and synonyms read as the tool's own names, and a note for each
 * synonym read: the tool's own synonyms first, then the argument vocabulary's concepts (a name that
 * means the same argument for every tool). With `shape`, a concept's name is read only when its value
 * fits the argument it is read as (a `since` revision on changeset_brief is not a git ref), else it
 * is refused, naming that argument and its shape.
 */
export function normalizeToolArguments(
  toolName: string,
  args: unknown,
  accepted: string[],
  shape?: ZodRawShape
): { args: unknown; notes: string[] } {
  if (!isPlainObject(args)) return { args, notes: [] };
  const out = withoutNulls(args);
  // An empty rootPath is none: read as a path, it is the server's own working directory (#2312).
  if (out.rootPath === "") delete out.rootPath;
  const notes: string[] = [];
  const synonyms = ARGUMENT_SYNONYMS[toolName] ?? {};
  for (const key of Object.keys(out)) {
    if (accepted.includes(key)) continue;
    const synonym = synonyms[key];
    if (synonym === NOT_READ) continue;
    let read: { to: string; value: unknown; note?: string } | undefined;
    if (synonym) {
      read = typeof synonym === "string" ? { to: synonym, value: out[key] } : synonym.convert(out[key], out);
    } else {
      const to = conceptTarget(key, accepted);
      const concept = conceptOf(key);
      const value = to && concept ? (ARGUMENT_CONCEPTS[concept].read?.(out[key]) ?? out[key]) : undefined;
      const fits = to !== undefined && (!shape?.[to] || z.safeParse(shape[to], value).success);
      read = to && fits ? { to, value } : undefined;
    }
    // Never over the canonical argument the call also sent: the strict refusal names the synonym.
    if (!read || !accepted.includes(read.to) || read.to in out) continue;
    delete out[key];
    out[read.to] = read.value;
    notes.push(read.note ?? `'${key}' was read as '${read.to}': ${toolName} takes '${read.to}'`);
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
 * "did you mean 'x' (its shape) for 'y'?", or undefined when no key has a likely match. A key that wraps
 * the fields of an element (`properties: {description}`) says they are top-level instead; a key
 * that is another tool's argument says which calls take it.
 */
function hintText(accepted: string[], unknown: string[], toolName?: string, shape?: ZodRawShape): string | undefined {
  const wrapper = unknown.find((key) => WRAPPER_NAMES.has(key) && accepted.includes("description") && accepted.includes("attributes"));
  if (wrapper) {
    return (
      `'${wrapper}' is not a field: name, description, type and the source fields (sourceFile, sourceSymbol, ...) ` +
      "are top-level arguments, and the element's attributes go in 'attributes' (all of them) or 'attributePatch' (some)"
    );
  }
  const formOf = toolName ? ARGUMENT_HINTS[toolName] : undefined;
  const form = unknown.find((key) => formOf?.[key]);
  if (form) return `'${form}' is not an argument of its own: ${formOf![form]}`;
  const other = toolName ? OTHER_TOOLS_ARGUMENTS[toolName] : undefined;
  if (other && unknown.some((key) => other.keys.includes(key))) return other.hint;
  // Each of these answers for its own names; another wrong key in the call still gets its nearest match.
  const links = unknown.includes("relationships") && toolName ? LINKS_ARE_ELSEWHERE[toolName] : undefined;
  const rest = links ? unknown.filter((key) => key !== "relationships") : unknown;
  const forms = rest.some((key) => LIST_NAMES.has(key)) ? formsHint(toolName) : undefined;
  const hints = rest
    .filter((key) => !forms || !LIST_NAMES.has(key))
    .map((key) => {
      const meant = synonymTarget(toolName, key, accepted) ?? meantName(key, accepted);
      if (!meant) return undefined;
      return shape?.[meant] ? `'${meant}' (${describeShape(shape[meant] as z.ZodType)}) for '${key}'` : `'${meant}' for '${key}'`;
    })
    .filter((hint): hint is string => hint !== undefined);
  const meant = hints.length > 0 ? `did you mean ${hints.join(", ")}?` : undefined;
  return [links, forms, meant].filter(Boolean).join("; ") || undefined;
}

/** hintText as the parenthesis a refusal's sentence carries, or "". */
function hintFor(accepted: string[], unknown: string[], toolName?: string, shape?: ZodRawShape): string {
  const text = hintText(accepted, unknown, toolName, shape);
  return text ? ` (${text})` : "";
}

/**
 * The message for arguments a tool doesn't take: the argument it takes that was probably meant (by
 * name, or a name the vocabulary or the tool knows for it), with that argument's shape when `shape`
 * is given, and every argument it takes.
 */
export function unknownArgumentsMessage(toolName: string, accepted: string[], unknown: string[], shape?: ZodRawShape): string {
  return `${toolName} doesn't take ${unknown.map((key) => `'${key}'`).join(", ")}${hintFor(accepted, unknown, toolName, shape)}. It takes: ${accepted.join(", ")}.`;
}

// ---------------------------------------------------------------------------------------------------
// The refusal of a refused call, in the shared error shape (#2590)

/** What a refused call is answered with: the sentence, and the suggestions (`error` and `suggestions` of every error result). */
export interface ArgumentRefusal {
  message: string;
  suggestions: string[];
}

/** The issues said in the sentence; the rest are counted. */
const MAX_ISSUES_SAID = 5;

/** `elements[2].name` for the path [`elements`, 2, `name`]. */
function pathText(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, part) => (typeof part === "number" ? `${text}[${part}]` : text ? `${text}.${String(part)}` : String(part)), "");
}

type SchemaDef = { type: string; innerType?: z.ZodType; element?: z.ZodType; options?: z.ZodType[]; shape?: Record<string, z.ZodType> };

/** The schemas `schema` holds at `part` of a path: a list's item, a key of an object, through optionals and every form of a union. */
function schemasAtStep(schema: z.ZodType, part: PropertyKey): z.ZodType[] {
  const def = schema._zod.def as SchemaDef;
  switch (def.type) {
    case "optional":
    case "default":
    case "nullable":
    case "readonly":
      return schemasAtStep(def.innerType!, part);
    case "array":
      return typeof part === "number" ? [def.element!] : [];
    case "union":
      return def.options!.flatMap((option) => schemasAtStep(option, part));
    case "object":
      return typeof part === "string" && def.shape && Object.hasOwn(def.shape, part) ? [def.shape[part]] : [];
    default:
      return [];
  }
}

/** The schemas at `path` inside a tool's arguments (none when the path leads nowhere the schema knows). */
function schemasAt(shape: ZodRawShape, path: readonly PropertyKey[]): z.ZodType[] {
  if (path.length === 0 || typeof path[0] !== "string" || !Object.hasOwn(shape, path[0])) return [];
  let found: z.ZodType[] = [shape[path[0]] as z.ZodType];
  for (const part of path.slice(1)) found = found.flatMap((schema) => schemasAtStep(schema, part));
  return found;
}

/** The objects a schema is, or its optionals and unions hold: what a refused key inside it was sent to. */
function objectShapesIn(schema: z.ZodType): Array<Record<string, z.ZodType>> {
  const def = schema._zod.def as SchemaDef;
  switch (def.type) {
    case "optional":
    case "default":
    case "nullable":
    case "readonly":
      return objectShapesIn(def.innerType!);
    case "union":
      return def.options!.flatMap(objectShapesIn);
    case "object":
      return def.shape ? [def.shape] : [];
    default:
      return [];
  }
}

/** Whether a schema is a union, or an optional one. */
function isUnion(schema: z.ZodType): boolean {
  const def = schema._zod.def as SchemaDef;
  if (def.type === "union") return true;
  return def.innerType !== undefined && isUnion(def.innerType);
}

/** The argument names of a tool, those it can't be called without marked. */
function acceptedWithRequired(shape: ZodRawShape): string {
  return Object.entries(shape)
    .map(([name, schema]) => (z.safeParse(schema as z.ZodType, undefined).success ? name : `${name} (required)`))
    .join(", ");
}

/** A zod issue's own message without its generic opening ("Invalid input: expected string, received number" → "expected string, received number"). */
function plainMessage(message: string): string {
  return message.replace(/^Invalid (?:input|option): /, "").replace(/\.$/, "");
}

/** Whether a schema's own message already says which argument it is about (or which tool). */
function namesArgument(message: string, key: string, toolName: string): boolean {
  return message.startsWith(toolName) || new RegExp(`(^|[^\\w])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w]|$)`).test(message);
}

/**
 * The refusal of a call whose arguments failed the tool's schema, from the (finalized) issues zod
 * found: every kind of refusal, not only an argument the tool doesn't take (a wrong type, a missing
 * required argument, a key a list item doesn't take). The sentence says what was wrong where; the
 * suggestions carry the nearest match for a key that isn't the tool's, what the argument refused
 * takes, and every argument the tool takes (those it can't be called without marked).
 */
export function argumentRefusal(toolName: string, shape: ZodRawShape, issues: readonly z.core.$ZodIssue[]): ArgumentRefusal {
  // What the call has that the tool doesn't take comes first: it is the likeliest cause of the others.
  const found = expandedIssues(issues, []).sort((a, b) => Number(b.code === "unrecognized_keys") - Number(a.code === "unrecognized_keys"));
  const sentences: string[] = [];
  const nearest: string[] = [];
  const shapes: string[] = [];
  found.forEach((issue, index) => {
    const said = index < MAX_ISSUES_SAID;
    const where = pathText(issue.path);
    const last = typeof issue.path[issue.path.length - 1] === "string" ? String(issue.path[issue.path.length - 1]) : where;
    if (issue.code === "unrecognized_keys") {
      if (said) sentences.push(issue.message);
      // The keys of the object they were sent to: the tool's own arguments at the top level, else the item's.
      const objects = issue.path.length === 0 ? [shape as Record<string, z.ZodType>] : schemasAt(shape, issue.path).flatMap(objectShapesIn);
      const keys = objects[0] ? Object.keys(objects[0]) : [];
      const hint = keys.length > 0 ? hintText(keys, issue.keys, issue.path.length === 0 ? toolName : undefined, objects[0]) : undefined;
      if (hint) nearest.push(hint.charAt(0).toUpperCase() + hint.slice(1));
      // An item that may also be something else (a string, a list) says every form it takes. zod hands its refused
      // key here as itself, not as the union's refusal (#2824).
      const at = schemasAt(shape, issue.path)[0];
      if (said && issue.path.length > 0 && keys.length > 0) shapes.push(at && isUnion(at) ? `'${where}' takes ${describeShape(at)}` : `${where} takes: ${keys.join(", ")}`);
      return;
    }
    const message = plainMessage(issue.message);
    const missing = issue.code === "invalid_type" && message.endsWith("received undefined");
    const describe = schemasAt(shape, issue.path)[0];
    if (said) {
      if (missing && where) sentences.push(`${toolName} needs '${where}'.`);
      else if (missing) sentences.push(`${toolName} was called without its arguments.`);
      else if (where && describe && issue.code === "invalid_union" && message === "Invalid input") sentences.push(`${toolName}: '${where}' can't take that value. It takes ${describeShape(describe)}.`);
      else if (!where) sentences.push(message.startsWith(toolName) ? `${message}.` : `${toolName}: ${message}.`);
      // A schema's own message that names the argument already says where it was.
      else sentences.push(namesArgument(message, last, toolName) ? `${message}.` : `${toolName}: '${where}': ${message}.`);
      if (where && describe) shapes.push(missing ? `Send '${where}' as ${describeShape(describe)}` : `'${where}' takes ${describeShape(describe)}`);
    }
  });
  if (found.length > MAX_ISSUES_SAID) sentences.push(`And ${found.length - MAX_ISSUES_SAID} more.`);
  // A list argument, or an item of it, that isn't one: say both forms, since a single one may be what was meant (#2474).
  const lists = ONE_OR_SEVERAL[toolName]?.lists ?? [];
  if (found.some((issue) => issue.code !== "unrecognized_keys" && issue.path.length <= 2 && lists.includes(String(issue.path[0])))) {
    const forms = formsHint(toolName)!;
    const sentence = forms.charAt(0).toUpperCase() + forms.slice(1);
    sentences.push(`${sentence}.`);
    nearest.push(sentence);
  }
  const suggestions = [...nearest, `${toolName} takes: ${acceptedWithRequired(shape)}`, ...shapes];
  return { message: sentences.join(" "), suggestions: [...new Set(suggestions)] };
}

/**
 * The issues of a refusal with every union that said only "Invalid input" replaced by what its
 * closest form refused (the form whose first issue is deepest in the value), at the union's place.
 */
function expandedIssues(issues: readonly z.core.$ZodIssue[], prefix: readonly PropertyKey[]): z.core.$ZodIssue[] {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path];
    if (issue.code !== "invalid_union" || issue.message !== "Invalid input" || !issue.errors?.length) return [{ ...issue, path } as z.core.$ZodIssue];
    const closest = issue.errors.reduce((best, errors) => ((errors[0]?.path.length ?? 0) > (best[0]?.path.length ?? 0) ? errors : best));
    // A form that failed inside the value is the one the caller meant; when every form failed on the value itself (a path
    // sent where a list or a flag goes), no form is closer than another and the union is said as it is.
    return (closest[0]?.path.length ?? 0) > 0 ? expandedIssues(closest, path) : [{ ...issue, path } as z.core.$ZodIssue];
  });
}

/**
 * A strict object inside a tool's arguments (an `elements[]` item, `against`): a key it doesn't
 * take is refused, naming where it was (`what`), the likely match, and the keys it does take.
 */
export function strictItem<T extends ZodRawShape>(
  what: string,
  shape: T,
  /** Arguments of the call itself, which an item doesn't take: the refusal says where they go. */
  ofTheCall: readonly string[] = [],
  /** A sentence after the refusal of a key it doesn't take, such as the other form the value may have. */
  then?: string
) {
  const accepted = Object.keys(shape);
  const placed = (keys: readonly string[]) => {
    const misplaced = keys.filter((key) => ofTheCall.includes(key));
    return misplaced.length ? ` (${misplaced.map((key) => `'${key}'`).join(", ")} ${misplaced.length === 1 ? "is an argument" : "are arguments"} of the call itself: send ${misplaced.length === 1 ? "it" : "them"} beside the list, not inside an item)` : null;
  };
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `${what} doesn't take ${issue.keys.map((key) => `'${key}'`).join(", ")}${placed(issue.keys) ?? hintFor(accepted, issue.keys, undefined, shape)}. It takes: ${accepted.join(", ")}.${then ? ` ${then}` : ""}`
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
