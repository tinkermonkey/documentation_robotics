/**
 * An MCP tool call an answer names, as a command a shell can run (#2902). The tools name their next
 * calls in the MCP's terms (`changeset_brief {"sections":["gaps"],"offset":5}`, `project_status
 * with list: "x", offset: 10`); a CLI face reads them here (`toolCallsIn`) and writes each as its
 * command (`commandForCall`), from the command's own arguments and options, so an option added to a
 * command is one a named call can use with nothing else to keep in step.
 */

import { isDeepStrictEqual } from "node:util";
import type { Command, Option } from "commander";

/** A call found in a text, from `start` to `end`. */
export interface ToolCall {
  tool: string;
  start: number;
  end: number;
  /** Absent when an argument is a shorthand or a placeholder, so the call can't be run as written. */
  args?: Record<string, unknown>;
  /** `with the same ids` (or `from`): that argument is the one the answering call was given. */
  sameAs?: "ids" | "from";
}

/** A value a call writes that stands for one the reader has to fill in: `<its name>`. */
const PLACEHOLDER = /^<[^>]*>$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Where the bracketed text that opens at `start` ends (exclusive), brackets in strings skipped; -1 when it doesn't. */
function closingBracket(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if (c === "{" || c === "[") {
      depth++;
    } else if ((c === "}" || c === "]") && --depth === 0) {
      return i + 1;
    }
  }
  return -1;
}

/** JSON, or JSON with its keys left unquoted (`{changeset: "x"}`); undefined for anything else. */
function readJson(source: string): unknown {
  for (const candidate of [source, source.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')]) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // The next spelling, if any.
    }
  }
  return undefined;
}

/**
 * What can follow the quote that closes a value: punctuation, then the line's end, or a space after
 * which the next quote on the line opens one. A quote that follows a word there closes this value
 * instead.
 */
const AFTER_VALUE = /^[).;:,\]}!?]*(?:$|\n|[ \t](?![^"\n]*[^\s(:=\[{"]"))/;

/** One argument's value in a call written as prose, from `at`: undefined `value` when it can't be read. */
function readValue(text: string, at: number, afterEquals: boolean): { value: unknown; end: number } | undefined {
  const first = text[at];
  if (first === '"') {
    // Taken as written, but for an escaped quote: a sentence doesn't escape a path's backslashes.
    const quoted = /^"((?:\\"|[^"])*)"/.exec(text.slice(at));
    if (!quoted) return undefined;
    const end = at + quoted[0].length;
    // A quote that isn't followed as a value is, closed nothing (a name or a path with a quote in
    // it): where the value ends can't be told, so the call is kept to the end of the line.
    if (!AFTER_VALUE.test(text.slice(end))) {
      const line = text.indexOf("\n", end);
      return { value: undefined, end: line < 0 ? text.length : line };
    }
    return { value: quoted[1].replace(/\\"/g, '"'), end };
  }
  if (first === "[" || first === "{") {
    const end = closingBracket(text, at);
    return end < 0 ? undefined : { value: readJson(text.slice(at, end)), end };
  }
  if (first === "<") {
    const end = text.indexOf(">", at);
    return end < 0 ? undefined : { value: undefined, end: end + 1 };
  }
  const literal = /^(?:true|false|-?\d+)(?![\w:-]|\.\d)/.exec(text.slice(at));
  if (literal) return { value: JSON.parse(literal[0]) as unknown, end: at + literal[0].length };
  // A bare word is a value only after `=` (`since=origin/main`): after `: ` it is prose.
  const bare = afterEquals ? /^[^\s,;()]+?(?=\.?(?:[\s,;()]|$))/.exec(text.slice(at)) : null;
  return bare ? { value: bare[0], end: at + bare[0].length } : undefined;
}

/** `key: value, key: value and key: value` from `at`: undefined when no such pair is there. */
function readPairs(text: string, at: number): Pick<ToolCall, "args" | "end"> | undefined {
  const args: Record<string, unknown> = {};
  let readable = true;
  let end = -1;
  for (let position = at; ; ) {
    const key = /^([a-zA-Z]+)(: |=)/.exec(text.slice(position));
    const read = key && readValue(text, position + key[0].length, key[2] === "=");
    if (!key || !read) break;
    if (read.value === undefined) readable = false;
    else args[key[1]] = read.value;
    end = read.end;
    const rest = text.slice(end);
    const separator = /^(?:, and |, | and )(?=[a-zA-Z]+(?:: |=))/.exec(rest);
    // An argument this can't read follows: a line without it would do something else, so the call
    // is kept, with what follows it in the sentence.
    const same = /^(?:,? and |, )the same \w+(?: or \w+)?/.exec(rest);
    if (same) return { end: end + same[0].length };
    if (!separator) break;
    position = end + separator[0].length;
    const next = /^([a-zA-Z]+)(: |=)/.exec(text.slice(position))!;
    if (!readValue(text, position + next[0].length, next[2] === "=")) {
      return { end: position + /^[^.;()\n]*/.exec(text.slice(position))![0].length };
    }
  }
  return end < 0 ? undefined : { ...(readable ? { args } : {}), end };
}

/** The call whose tool name ends at `at`: `{…}`, `with key: value` or `(key: value)`. A name alone is no call. */
function readCall(text: string, at: number): Omit<ToolCall, "tool" | "start"> | undefined {
  if (text.startsWith(" {", at)) {
    const end = closingBracket(text, at + 1);
    if (end < 0) return undefined;
    const value = readJson(text.slice(at + 1, end));
    const same = /^ with the same (ids|from)\b/.exec(text.slice(end));
    return {
      end: end + (same?.[0].length ?? 0),
      ...(isRecord(value) ? { args: value } : {}),
      ...(same ? { sameAs: same[1] as "ids" | "from" } : {}),
    };
  }
  if (text.startsWith(" with ", at)) return readPairs(text, at + " with ".length);
  if (text.startsWith(" (", at)) {
    const pairs = readPairs(text, at + " (".length);
    // `(status: "all" lists every one)` is a hint about an argument, not a call with it.
    if (pairs && text[pairs.end] === ")") return { ...pairs, end: pairs.end + 1 };
    // A value whose end can't be told runs to the line's: the call is kept, not dropped as a hint.
    if (pairs && !pairs.args && (pairs.end === text.length || text[pairs.end] === "\n")) return pairs;
  }
  return undefined;
}

/**
 * The quoted parts of a sentence, as `[from, to)`: a name or a path someone else chose, which is not
 * the answer's own words. A `'` opens one only where a word starts, so an apostrophe doesn't.
 */
export function quotedSpans(text: string): Array<[number, number]> {
  const spans = /(?<=^|[\s([{:=])(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*')(?=$|[\s.,;:)\]}!?])/g;
  return Array.from(text.matchAll(spans), (match) => [match.index, match.index + match[0].length]);
}

/** Every call a text names with its arguments, in order. A tool it names without any, or inside quotes, is not one. */
export function toolCallsIn(text: string, isTool: (word: string) => boolean): ToolCall[] {
  const calls: ToolCall[] = [];
  const quoted = quotedSpans(text);
  const names = /[a-z0-9]+(?:_[a-z0-9]+)+/g;
  for (let match = names.exec(text); match; match = names.exec(text)) {
    const [tool] = match;
    const at = match.index;
    const own = isTool(tool) && !quoted.some(([from, to]) => from < at && at < to);
    const call = own ? readCall(text, at + tool.length) : undefined;
    if (!call) continue;
    calls.push({ tool, start: match.index, ...call });
    names.lastIndex = call.end;
  }
  return calls;
}

/** A word as a POSIX shell reads it back unchanged; undefined for one that would not stay on the line. */
export function shellWord(value: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) return undefined;
  // A leading `=` is expanded by zsh.
  if (/^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * A name as a suggestion quotes it: in double quotes while a shell reads that back unchanged, else
 * as `shellWord` writes it.
 */
export function quotedName(value: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[^"$`\\!\x00-\x1f\x7f]*$/.test(value) ? `"${value}"` : (shellWord(value) ?? "<its name>");
}

/** Whether the command line names a command that takes the project as `--model`. */
export function takesModel(program: Command, commandLine: string): boolean {
  let command = program;
  for (const word of commandLine.split(" ").slice(1)) {
    if (word.startsWith("-")) break;
    const sub = command.commands.find((candidate) => candidate.name() === word);
    if (!sub) break;
    command = sub;
  }
  return command.options.some((option) => option.attributeName() === "model");
}

/** The argument names a command's positional argument takes, beside its own. */
const ARGUMENT_NAMES: Readonly<Record<string, readonly string[]>> = {
  changeset: ["changesetId"],
  planned: ["changeset", "changesetId"],
  name: ["changeset"],
};

/** `element-id` as the tools spell it: `elementId`. */
const camelCase = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** Whether giving the option these words makes the command read the value the call has. */
function readsAs(option: Option, words: string[], value: unknown): boolean {
  try {
    let read: unknown = option.defaultValue;
    for (const word of words) {
      if (option.parseArg) read = option.parseArg(word, read);
      else read = option.variadic ? [...((read as string[] | undefined) ?? []), word] : word;
    }
    // A list option given one value reads it as a list of one.
    return isDeepStrictEqual(read, value) || isDeepStrictEqual(read, [value]);
  } catch {
    return false;
  }
}

/** The words that give a command one argument through its option (and `--no-` form), or undefined. */
function optionWords(named: readonly Option[], value: unknown): string[] | undefined {
  const positive = named.find((option) => !option.negate);
  const negated = named.find((option) => option.negate);
  const takesValue = positive !== undefined && (positive.required || positive.optional);
  if (typeof value === "boolean") {
    if (takesValue) return undefined;
    if (value) return positive ? [positive.long!] : [];
    if (negated) return [negated.long!];
    // A flag left off says false only while nothing else sets it.
    return positive?.defaultValue === undefined ? [] : undefined;
  }
  if (!takesValue) return undefined;
  const items = Array.isArray(value) ? value : [value];
  if (items.some((item) => typeof item === "object" || PLACEHOLDER.test(String(item)))) return undefined;
  // A list as one comma-separated value, else the option repeated: whichever the command reads back.
  const spellings = Array.isArray(value) ? [[items.join(",")], items.map(String)] : [[String(value)]];
  const spelled = spellings.find((words) => readsAs(positive, words, value));
  const flag = positive.long!;
  return spelled?.flatMap((word) => (positive.optional ? [`${flag}=${word}`] : [flag, word]));
}

/**
 * The command line that makes a tool's call: `commandLine` (the tool's command, with any fixed flags,
 * from the tool-to-command table) with the call's arguments as that command's arguments and options.
 * `rootPath` is `--model`; `root` is given to the command when the call names none and the command
 * takes one. Undefined when the command can't take every argument, or lacks one it needs: a line
 * that fails, or that does something else, is worse than none.
 */
export function commandForCall(
  program: Command,
  commandLine: string,
  args: Record<string, unknown>,
  root?: string
): string | undefined {
  const [binary, ...words] = commandLine.split(" ");
  let command = program;
  let depth = 0;
  for (; depth < words.length && !words[depth].startsWith("-"); depth++) {
    const sub = command.commands.find((candidate) => candidate.name() === words[depth]);
    if (!sub) return undefined;
    command = sub;
  }
  const fixed = words.slice(depth);

  const left = new Map(Object.entries(args).filter(([, value]) => value !== undefined && value !== null));
  // `against` is one argument of the tool and two options of the command.
  const against = left.get("against");
  if (against !== undefined) {
    if (!isRecord(against)) return undefined;
    left.delete("against");
    for (const [key, value] of Object.entries(against)) left.set(key === "changeset" ? "against" : key, value);
  }
  const model = left.get("rootPath") ?? (command.options.some((o) => o.attributeName() === "model") ? root : undefined);
  left.delete("rootPath");
  if (model !== undefined) left.set("model", model);

  const positionals: string[] = [];
  let skipped = false;
  for (const argument of command.registeredArguments) {
    const own = camelCase(argument.name());
    const key = [own, ...(ARGUMENT_NAMES[own] ?? [])].find((name) => left.has(name));
    if (key === undefined) {
      if (argument.required) return undefined;
      skipped = true;
      continue;
    }
    const value = left.get(key);
    left.delete(key);
    for (const item of argument.variadic && Array.isArray(value) ? value : [value]) {
      // A later argument after an unfilled one would be read as the unfilled one.
      if (skipped || typeof item !== "string" || item.startsWith("-") || PLACEHOLDER.test(item)) return undefined;
      positionals.push(item);
    }
  }

  const options: string[] = [];
  for (const [key, value] of left) {
    const named = command.options.filter((option) => option.attributeName() === key);
    if (named.length === 0 || named.some((option) => fixed.includes(option.long!))) return undefined;
    const given = optionWords(named, value);
    if (!given) return undefined;
    options.push(...given);
  }
  if (command.options.some((option) => option.mandatory && !left.has(option.attributeName()))) return undefined;
  // `verify` refuses without something to compare with, which commander doesn't know.
  if (command.name() === "verify" && command.options.some((o) => o.long === "--against") && !left.has("against") && !left.has("base")) {
    return undefined;
  }

  const line = [binary, ...words.slice(0, depth), ...positionals, ...fixed, ...options].map(shellWord);
  return line.includes(undefined) ? undefined : line.join(" ");
}
