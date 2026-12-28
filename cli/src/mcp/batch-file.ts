/**
 * The `file` argument of the batch write tools (model_add, relationship_add, model_update).
 *
 * A large batch written inline costs the agent its size twice: once to write the arguments and
 * once more when a harness echoes them. With `file` the agent's script writes the batch to disk
 * and the tool reads it from there.
 *
 * The format is the same for every tool that takes `file`: one JSON object holding the tool's own
 * list arguments under their own names.
 *
 *   model_add          {"elements": [...], "relationships": [...]}
 *   relationship_add   {"relationships": [...]}
 *   model_update       {"updates": [...]}
 *
 * The items are validated exactly as the inline lists are (the same schemas), a key the tool has
 * no list for is refused, and `file` cannot be combined with an inline list. A relative path is
 * read from the project root the call addresses (`rootPath` when it is sent), not from the
 * server's working directory.
 *
 * The file must be inside that project root, with links resolved. The server reads it with its
 * own permissions, and the caller is not always someone with the server's filesystem (the HTTP
 * transport, a gateway): a tool that reads any path would say which files exist, how large they
 * are and what their keys are called. A path outside the root is refused before it is looked at.
 */

import { lstat, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z, type ZodRawShape } from "zod";
import { CLIError, ErrorCategory, getErrorMessage } from "../utils/errors.js";
import { acceptShortenedIdsInFile } from "./shortened-ids.js";
import { unknownArgumentsMessage, withoutNulls } from "./strict-schema.js";

/** The largest batch file read. A batch near this size is better sent as several. */
export const MAX_BATCH_FILE_BYTES = 64 * 1024 * 1024;

export const BATCH_FILE_DESCRIPTION =
  "Path to a JSON file holding the batch, instead of sending the lists inline. The file must be inside the " +
  "project: a path relative to the project root (rootPath's project when that is sent), or an absolute path " +
  "under it; .dr/ is a good place for it (git ignores .dr/). Use it for a large batch written by a script, so the " +
  `items are not copied into the call. A file may be up to ${MAX_BATCH_FILE_BYTES / (1024 * 1024)} MB; split a larger batch.`;

/** Whether `target` is `root` or a path under it (both absolute). */
function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  // Compare segments: a file named "..notes.json" is inside.
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Where `relative` (a path under `realRoot`) really is, following links one segment at a time
 * without ever looking at anything outside the root: each segment is examined only once the path
 * so far is known to be inside it, and a link whose target leaves the root is not followed.
 */
async function locateInside(
  realRoot: string,
  relative: string,
  /** The root as the caller spelled it, when that is itself reached through a link (macOS: /var is /private/var). */
  root: string = realRoot
): Promise<{ path: string } | "outside" | "missing"> {
  const pending = relative.split(path.sep);
  let current = realRoot;
  let links = 0;
  while (pending.length > 0) {
    const segment = pending.shift()!;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      current = path.dirname(current);
      if (!isInside(realRoot, current)) return "outside";
      continue;
    }
    const next = path.join(current, segment);
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return "missing";
      throw error;
    }
    if (info.isSymbolicLink()) {
      if (++links > 40) return "outside";
      const target = await readlink(next);
      const absolute = path.resolve(current, target);
      const base = isInside(realRoot, absolute) ? realRoot : isInside(root, absolute) ? root : undefined;
      if (base === undefined) return "outside";
      pending.unshift(...path.relative(base, absolute).split(path.sep));
      current = realRoot;
      continue;
    }
    current = next;
  }
  return { path: current };
}

/** Where the first JSON syntax error is, for a message an agent can act on without the file's text. */
export interface JsonErrorPosition {
  offset: number;
  line: number;
  column: number;
  /** What was found there, e.g. `'}'` or `the end of the file`. */
  found: string;
  /** What JSON allows there. */
  expected: string;
}

/**
 * Finds the first syntax error in `text` read as JSON, or null when it is valid. JSON.parse says
 * what is wrong but not reliably where (and one runtime quotes the document back), so this walks
 * the text itself.
 */
export function locateJsonError(text: string): JsonErrorPosition | null {
  let i = 0;
  const fail = (offset: number, expected: string): JsonErrorPosition => {
    const before = text.slice(0, offset);
    const line = before.split("\n").length;
    const column = offset - (before.lastIndexOf("\n") + 1) + 1;
    const found = offset >= text.length ? "the end of the file" : `'${text[offset]}'`;
    return { offset, line, column, found, expected };
  };
  const skip = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t")) i++;
  };
  const string = (): JsonErrorPosition | null => {
    i++; // opening quote
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') {
        i++;
        return null;
      }
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) return fail(i, "a \\u escape with four hex digits");
          i += 6;
        } else if (next !== undefined && '"\\/bfnrt'.includes(next)) {
          i += 2;
        } else {
          return fail(i, "a valid escape (\\\", \\\\, \\/, \\b, \\f, \\n, \\r, \\t or \\uXXXX)");
        }
        continue;
      }
      if (ch < " ") return fail(i, "no raw control character inside a string (escape a line break as \\n)");
      i++;
    }
    return fail(i, "a closing '\"'");
  };
  const value = (): JsonErrorPosition | null => {
    skip();
    const ch = text[i];
    if (ch === "{") {
      i++;
      skip();
      if (text[i] === "}") {
        i++;
        return null;
      }
      for (;;) {
        skip();
        if (text[i] !== '"') return fail(i, "a property name in double quotes");
        const key = string();
        if (key) return key;
        skip();
        if (text[i] !== ":") return fail(i, "':' after the property name");
        i++;
        const member = value();
        if (member) return member;
        skip();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return null;
        }
        return fail(i, "',' or '}'");
      }
    }
    if (ch === "[") {
      i++;
      skip();
      if (text[i] === "]") {
        i++;
        return null;
      }
      for (;;) {
        const item = value();
        if (item) return item;
        skip();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return null;
        }
        return fail(i, "',' or ']'");
      }
    }
    if (ch === '"') return string();
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 400));
    if (literal) {
      i += literal[0].length;
      return null;
    }
    return fail(i, "a value (an object, a list, a string in double quotes, a number, true, false or null)");
  };

  const error = value();
  if (error) return error;
  skip();
  return i < text.length ? fail(i, "the end of the file (one JSON value only)") : null;
}

/**
 * Reads a batch file and returns its lists, validated with the tool's own item schemas.
 *
 * @param tool the tool's name, for the messages
 * @param file the `file` argument as sent
 * @param projectRoot the root of the project the call addresses; a relative `file` is read from it
 * @param lists the tool's list arguments (name → the same zod schema the inline argument has)
 * @param changeset the changeset the call names, whose elements the file's ids may mean
 */
export async function readBatchFile<Shape extends ZodRawShape>(
  tool: string,
  file: string,
  projectRoot: string,
  lists: Shape,
  changeset?: string
): Promise<z.infer<z.ZodObject<Shape>>> {
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, file);
  const names = Object.keys(lists);
  const shapeHint = `The file is one JSON object: {${names.map((name) => `"${name}": [...]`).join(", ")}}`;
  // One answer for every path that leads outside the root, directly or through a link, whether or
  // not anything is there: nothing outside the root is looked at.
  const outside = () =>
    new CLIError(`${tool}: ${file} is outside the project root (${root}); a batch file must be inside it`, ErrorCategory.USER, [
      `Write the file under the project root, for example ${path.join(root, ".dr", "batch.json")} (git ignores .dr/), and pass that path`,
    ]);
  if (!isInside(root, resolved)) throw outside();
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    throw new CLIError(`${tool}: cannot read the project root ${root}: ${getErrorMessage(error)}`, ErrorCategory.USER);
  }
  let located: Awaited<ReturnType<typeof locateInside>>;
  try {
    located = await locateInside(realRoot, path.relative(root, resolved), root);
  } catch (error) {
    throw new CLIError(`${tool}: cannot read ${resolved}: ${getErrorMessage(error)}`, ErrorCategory.USER);
  }
  if (located === "outside") throw outside();
  const missing = () =>
    new CLIError(`${tool}: no file at ${resolved}`, ErrorCategory.USER, [
      path.isAbsolute(file) ? "Check the path, or write the file first" : `A relative path is read from the project root (${root})`,
    ]);
  if (located === "missing") throw missing();
  const real = located.path;

  let size: number;
  try {
    const info = await stat(real);
    if (!info.isFile()) {
      throw new CLIError(`${tool}: ${resolved} is not a file`, ErrorCategory.USER, ["Pass the path of a JSON file"]);
    }
    size = info.size;
  } catch (error) {
    if (error instanceof CLIError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw missing();
    throw new CLIError(`${tool}: cannot read ${resolved}: ${getErrorMessage(error)}`, ErrorCategory.USER);
  }
  if (size > MAX_BATCH_FILE_BYTES) {
    const bytes = (n: number) => n.toLocaleString("en-US");
    throw new CLIError(
      `${tool}: ${resolved} is ${bytes(size)} bytes; a batch file can be at most ${bytes(MAX_BATCH_FILE_BYTES)} bytes ` +
        `(${MAX_BATCH_FILE_BYTES / (1024 * 1024)} MB)`,
      ErrorCategory.USER,
      ["Split the batch into several files and call the tool once for each"]
    );
  }

  let text: string;
  try {
    text = await readFile(real, "utf8");
  } catch (error) {
    throw new CLIError(`${tool}: cannot read ${resolved}: ${getErrorMessage(error)}`, ErrorCategory.USER);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // The locator recurses with the nesting: a file of nothing but "[" would overflow it.
    let at: JsonErrorPosition | null = null;
    try {
      at = locateJsonError(text);
    } catch {
      at = null;
    }
    throw new CLIError(
      at
        ? `${tool}: ${resolved} is not valid JSON: at line ${at.line}, column ${at.column}, found ${at.found} where JSON needs ${at.expected}`
        : `${tool}: ${resolved} is not valid JSON`,
      ErrorCategory.USER,
      [shapeHint]
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const what = Array.isArray(parsed) ? "a list" : parsed === null ? "null" : `a ${typeof parsed}`;
    throw new CLIError(`${tool}: ${resolved} holds ${what}, not a JSON object`, ErrorCategory.USER, [
      Array.isArray(parsed) && names.length > 0 ? `Wrap the list: {"${names[0]}": [...]}` : shapeHint,
    ]);
  }

  // A null is absent in a file as it is in a call (#1968).
  parsed = withoutNulls(parsed as Record<string, unknown>);
  const unknown = Object.keys(parsed as Record<string, unknown>).filter((key) => !names.includes(key));
  if (unknown.length > 0) {
    throw new CLIError(
      unknownArgumentsMessage(`${tool}'s file`, names, unknown),
      ErrorCategory.USER,
      [shapeHint, "Other arguments (rootPath, detail) go in the call, not the file"]
    );
  }
  if (names.every((name) => (parsed as Record<string, unknown>)[name] === undefined)) {
    throw new CLIError(`${tool}: ${resolved} has none of ${names.map((name) => `"${name}"`).join(", ")}`, ErrorCategory.USER, [
      shapeHint,
    ]);
  }

  const optional = Object.fromEntries(
    Object.entries(lists).map(([name, schema]) => [name, (schema as z.ZodType).optional()])
  ) as ZodRawShape;
  const checked = z.strictObject(optional).safeParse(parsed);
  if (!checked.success) {
    const issues = checked.error.issues;
    // Every malformed item is named: grouped by what is wrong with it, so a mistake a script made
    // on each of 5,000 items is one line with its positions, and none is left out.
    const byMessage = new Map<string, string[]>();
    for (const issue of issues) {
      byMessage.set(issue.message, [...(byMessage.get(issue.message) ?? []), formatIssuePath(issue.path)]);
    }
    // An item with three problems is one item: count items by their place in a list.
    const items = new Set(issues.map((issue) => formatIssuePath(issue.path.slice(0, 2)))).size;
    throw new CLIError(
      `${tool}: ${resolved} has ${items} item${items === 1 ? "" : "s"} the tool can't read` +
        `${issues.length > items ? ` (${issues.length} problems)` : ""}; nothing was staged`,
      ErrorCategory.USER,
      [...byMessage].map(([message, paths]) => `${paths.join(", ")}: ${message}`)
    );
  }
  // An id the file's author derived from a long name is read as the stored one, as in a call (#2248).
  await acceptShortenedIdsInFile(checked.data, projectRoot, changeset);
  return checked.data as z.infer<z.ZodObject<Shape>>;
}

/** `elements[3].name` for a zod issue path. */
function formatIssuePath(issuePath: PropertyKey[]): string {
  return issuePath.reduce<string>(
    (out, part) => (typeof part === "number" ? `${out}[${part}]` : out ? `${out}.${String(part)}` : String(part)),
    ""
  );
}
