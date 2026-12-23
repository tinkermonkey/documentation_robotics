/**
 * The dr MCP tools' one argument vocabulary (#2171): the canonical name and shape of each argument
 * many tools take, the other names callers reach for, and a short description of an argument's
 * shape for a refusal to name.
 *
 * - A **fragment** builds the schema of a canonical argument (`changesetArgument`, `elementIdArgument`,
 *   `baseArgument`, `sectionsArgument`, `limitArgument`, `sinceArgument`, `filesArgument`; `detailField` in tools/shared.ts). Every tool
 *   that takes the concept builds its argument from the fragment, and the fragment records the schema
 *   (`vocabularyArgumentOf`), so a contract test can check each tool's argument is the shared one.
 * - A **concept** lists the names one argument goes by (`ARGUMENT_CONCEPTS`), canonical first. A tool
 *   takes one of them (an older tool keeps its own: changeset_unstage's `elementId`, gap_accept's
 *   `element`); the others are read as the one it takes, with an `argumentNotes` line
 *   (strict-schema.ts normalizeToolArguments). Nothing is renamed: tools/list is unchanged.
 */

import { z } from "zod";

/** The canonical arguments: one name and one shape across the tools that take them (#2171). */
export const VOCABULARY_ARGUMENTS = ["changeset", "id", "base", "detail", "sections", "limit", "since", "files"] as const;
export type VocabularyArgument = (typeof VOCABULARY_ARGUMENTS)[number];

/** Which canonical argument a schema was built as. A registry, so it is not sent in tools/list. */
const vocabulary = z.registry<{ argument: VocabularyArgument }>();

/** Records a fragment's schema as the canonical argument it builds. */
export function sharedArgument<T extends z.ZodType>(argument: VocabularyArgument, schema: T): T {
  vocabulary.add(schema, { argument });
  return schema;
}

/**
 * The canonical argument a tool's argument schema was built as (through `.optional()`, `.default()`
 * and `.describe()`, which keep it), or undefined for one no fragment built.
 */
export function vocabularyArgumentOf(schema: z.ZodType | undefined): VocabularyArgument | undefined {
  let current: z.ZodType | undefined = schema;
  for (let depth = 0; current && depth < 5; depth++) {
    const found = vocabulary.get(current)?.argument;
    if (found) return found;
    const def = current._zod.def as { type: string; innerType?: z.ZodType };
    current = def.type === "optional" || def.type === "default" || def.type === "nullable" ? def.innerType : undefined;
  }
  return undefined;
}

/**
 * The names each canonical argument goes by, canonical first. A call that sends one of them to a tool
 * that doesn't take it is read as the name the tool takes (the canonical one when it takes that, else
 * its own, earliest in the list), when the value fits that argument; `read` reshapes a value first
 * (one `section` is a list of one).
 *
 * Only names that mean the same thing wherever they are sent: `name` (a changeset's on changeset_create,
 * an element's on model_add), `path`, and `plan`/`planned` (the plan on changeset_verify, beside the
 * as-built `changeset` on codebase_extract) stay per tool (strict-schema.ts ARGUMENT_SYNONYMS). A tool
 * may take one of these names for something else (changeset_brief's `since` is a brief's revision, not
 * a git ref): a value that doesn't fit is not read as it.
 */
export const ARGUMENT_CONCEPTS: Record<VocabularyArgument, { names: readonly string[]; read?: (value: unknown) => unknown }> = {
  changeset: { names: ["changeset", "changesetId", "changesetName"] },
  id: { names: ["id", "elementId", "element", "elementID"] },
  // A git ref is not base: its name is since (codebase_extract); changeset_merge's string base is its own (#2171).
  base: { names: ["base", "baseOnly", "committed", "committedOnly"] },
  detail: { names: ["detail", "detailLevel", "verbosity"] },
  sections: { names: ["sections", "section"], read: (value) => (typeof value === "string" ? [value] : value) },
  limit: { names: ["limit", "pageSize", "maxResults", "max"] },
  // A git ref (codebase_extract, codebase_verify). changeset_brief's own `since` is a brief's revision, not this one.
  since: { names: ["since"] },
  // A path, folder or glob from the codebase root. codebase_extract's own `files` narrows a re-run and is not this one.
  files: { names: ["files"] },
};

/** The concept a name belongs to, or undefined. */
export function conceptOf(name: string): VocabularyArgument | undefined {
  return VOCABULARY_ARGUMENTS.find((argument) => ARGUMENT_CONCEPTS[argument].names.includes(name));
}

/**
 * The argument a tool takes for the concept `name` belongs to, when the tool doesn't take `name`
 * itself: the canonical one if it takes that, else the first of the concept's names it takes.
 */
export function conceptTarget(name: string, accepted: readonly string[]): string | undefined {
  if (accepted.includes(name)) return undefined;
  const concept = conceptOf(name);
  if (!concept) return undefined;
  return ARGUMENT_CONCEPTS[concept].names.find((candidate) => candidate !== name && accepted.includes(candidate));
}

// ---------------------------------------------------------------------------------------------------
// Fragments

/** `changeset`: the changeset a call acts on, by id or name. Optional (the active changeset) unless `required`. */
export function changesetArgument(description: string, options: { required: true; minLength?: 1 }): z.ZodString;
export function changesetArgument(description: string, options?: { required?: false; minLength?: 1 }): z.ZodOptional<z.ZodString>;
export function changesetArgument(description: string, options: { required?: boolean; minLength?: 1 } = {}): z.ZodType {
  const base = options.minLength ? z.string().min(options.minLength) : z.string();
  return sharedArgument("changeset", options.required ? base.describe(description) : base.optional().describe(description));
}

/** `id` (or the older name a tool keeps, `elementId`, `element`): one element, by id or path. */
export function elementIdArgument(description: string, options: { required: true; minLength?: 1 }): z.ZodString;
export function elementIdArgument(description: string, options?: { required?: false; minLength?: 1 }): z.ZodOptional<z.ZodString>;
export function elementIdArgument(description: string, options: { required?: boolean; minLength?: 1 } = {}): z.ZodType {
  const base = options.minLength ? z.string().min(options.minLength) : z.string();
  return sharedArgument("id", options.required ? base.describe(description) : base.optional().describe(description));
}

/**
 * `base`: true reads the committed model only, not the active changeset's view of it (model_trace;
 * changeset_verify's `against: {base: true}`; the model reads after #2164). A git ref is not base:
 * it goes in `since` (codebase_extract), and a merge base in changeset_merge's own string `base`.
 */
export function baseArgument(description: string) {
  const flag = z.boolean({
    error: (issue) =>
      issue.code === "invalid_type"
        ? "base is true or false: true reads the committed model only, not the active changeset's view. " +
          "A git ref goes in since (codebase_extract, codebase_verify), or in changeset_merge's base for a merge base."
        : undefined,
  });
  return sharedArgument("base", flag.optional().describe(description));
}

/**
 * `sections`: a list of the named parts of the answer. A value the tool doesn't take is refused naming
 * every section it takes, and, for a section another tool has (`summary` on changeset_brief), why
 * this one has none (`notTaken`).
 */
export function sectionsArgument<const V extends readonly [string, ...string[]]>(
  values: V,
  description: string,
  notTaken: Record<string, string> = {}
) {
  const section = z.enum(values, {
    error: (issue) => {
      if (issue.code !== "invalid_value") return undefined;
      const sent = typeof issue.input === "string" ? issue.input : JSON.stringify(issue.input);
      const why = typeof issue.input === "string" && Object.hasOwn(notTaken, issue.input) ? ` (${notTaken[issue.input]})` : "";
      return `sections takes ${values.join(", ")}; '${sent}' is not one of them${why}.`;
    },
  });
  return sharedArgument("sections", z.array(section).optional().describe(description));
}

/** `limit`: how many entries of a list one answer holds. A page size, not a cut-off: the tool says the true total. */
export function limitArgument(description: string) {
  return sharedArgument("limit", z.number().int().positive().optional().describe(description));
}

/** `limit` where 0 is a size too: count the entries and list none (a batch's items that need attention). */
export function countLimitArgument(description: string) {
  return sharedArgument("limit", z.number().int().min(0).optional().describe(description));
}

/**
 * `since`: a git ref (branch, tag or commit) naming where a range starts: the files changed since its merge base with HEAD, plus
 * uncommitted ones (analyzers/code-changes.ts). A local branch behind its upstream is read as asked and the answer's `sinceWarning`
 * names the upstream to pass. Not a revision of a changeset (changeset_brief's own `since`).
 */
export function sinceArgument(description: string) {
  return sharedArgument("since", z.string().min(1).optional().describe(description));
}

/**
 * `files`: a file, a folder or a glob from the codebase root (`cli/src/mcp/`, `cli/src/**\/*.ts`; `*` stays in one folder), or a list of
 * them, that an answer is narrowed to. Matched as codebase_extract's `files` conditions are (analyzers/project-rules.ts filesMatcher).
 */
export function filesArgument(description: string) {
  return sharedArgument("files", z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe(description));
}

// ---------------------------------------------------------------------------------------------------
// Shapes

/**
 * A few words on what an argument takes, for a refusal ("a string", "a list of strings", "one of
 * compact, full", "a string or an object {changeset, base}"), read from its schema.
 */
export function describeShape(schema: z.ZodType | undefined, depth = 0): string {
  if (!schema || depth > 3) return "a value";
  const def = schema._zod.def as {
    type: string;
    innerType?: z.ZodType;
    element?: z.ZodType;
    options?: z.ZodType[];
    entries?: Record<string, string>;
    values?: unknown[];
    shape?: Record<string, z.ZodType>;
    in?: z.ZodType;
    checks?: Array<{ _zod: { def: { check: string; format?: string } } }>;
  };
  switch (def.type) {
    case "optional":
    case "default":
    case "nullable":
    case "readonly":
    case "catch":
      return describeShape(def.innerType, depth);
    case "pipe":
      return describeShape(def.in, depth);
    case "string":
      return "a string";
    case "number": {
      const integer = (def.checks ?? []).some((check) => check._zod.def.format === "safeint" || check._zod.def.check === "number_format");
      return integer ? "a whole number" : "a number";
    }
    case "boolean":
      return "true or false";
    case "literal":
      return (def.values ?? []).map((value) => JSON.stringify(value)).join(" or ");
    case "enum":
      return `one of ${Object.values(def.entries ?? {}).join(", ")}`;
    case "array":
      return `a list of ${plural(describeShape(def.element, depth + 1))}`;
    case "object": {
      const keys = Object.keys(def.shape ?? {});
      const shown = keys.slice(0, 6).join(", ");
      return `an object {${shown}${keys.length > 6 ? ", ..." : ""}}`;
    }
    case "record":
      return "an object";
    case "union": {
      const forms = [...new Set((def.options ?? []).map((option) => describeShape(option, depth + 1)))];
      return forms.join(" or ");
    }
    default:
      return "a value";
  }
}

/** "a string" → "strings", "an object {a, b}" → "objects {a, b}", "one of x, y" → "values from x, y". */
function plural(shape: string): string {
  const single = /^an? (string|whole number|number|object)\b(.*)$/.exec(shape);
  if (single) return `${single[1]}s${single[2]}`;
  if (shape.startsWith("one of ")) return `values from ${shape.slice("one of ".length)}`;
  return `items (${shape})`;
}
