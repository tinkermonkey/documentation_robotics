/**
 * Every hint an answer carries is a call its tool accepts (#2460). A hint is found two ways:
 *
 * - **A call object**: any object in a JSON answer whose `tool` names a registered tool, with its
 *   arguments in `args` or `arguments`. A ready call (a `takeBuilt` call, a refusal's call) is parsed
 *   whole through the schema the server registers the tool with (registeredInputSchema): it has every
 *   argument it needs. A step that only points at a tool (project_status's `nextStep`, `then` and
 *   `also`) may leave out what the agent supplies (`changeset_create` without `name`), so it is
 *   checked like prose: only the names and values it gives (#2576).
 * - **A call in prose**: a registered tool's name followed by `with` and `name: value` pairs
 *   (`project_status with list: "stagedChangesets", offset: 50`), in any string of the answer, or in
 *   an error's text. Prose leaves out what the agent fills in, so only what it names is checked: each
 *   name is one the tool takes (or reads as one: a synonym), and each literal value (a JSON string,
 *   number, true or false, list or object) fits it. A placeholder (`<count>`, `...`) is not checked.
 */
import { registeredInputSchema, registeredTools } from "../../../../src/mcp/tool-registry.js";

const tools = new Map(registeredTools().map((tool) => [tool.name, tool]));
const toolNames = [...tools.keys()].sort((a, b) => b.length - a.length);
const TOOL_IN_PROSE = new RegExp(`\\b(${toolNames.join("|")})\\b`, "g");

export interface Hint {
  /** Where in the answer it was: a JSON path, with `(prose)` for a call read from a string. */
  at: string;
  tool: string;
  args: Record<string, unknown>;
  /** A call read from prose: only the names and literal values it gives are checked. */
  prose: boolean;
  /** A step that points at a tool (nextStep, then, also): checked like prose. */
  pointer: boolean;
  /** The hint as the answer gives it (the sentence for prose), for a failure to print. */
  text: string;
}

/** Every hint in an answer's text: its JSON (when it is JSON) and every string in it, or the text itself. */
export function hintsIn(text: string): Hint[] {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return proseCalls(text, "$");
  }
  const found: Hint[] = [];
  const walk = (value: unknown, at: string) => {
    if (typeof value === "string") {
      found.push(...proseCalls(value, at));
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach((item, i) => walk(item, `${at}[${i}]`));
    const o = value as Record<string, unknown>;
    if (typeof o.tool === "string" && tools.has(o.tool)) {
      const args = (isObject(o.args) ? o.args : isObject(o.arguments) ? o.arguments : {}) as Record<string, unknown>;
      const pointer = POINTER_AT.test(at);
      found.push({ at, tool: o.tool, args, prose: false, pointer, text: JSON.stringify({ tool: o.tool, args }).slice(0, 300) });
    }
    for (const [key, child] of Object.entries(o)) {
      // The call object's own arguments are checked as a call, not read again as prose.
      if ((key === "args" || key === "arguments") && typeof o.tool === "string") continue;
      walk(child, `${at}.${key}`);
    }
  };
  walk(answer, "$");
  return found;
}

/** Where project_status puts a step that points at a tool: `nextStep`, and its `then` and `also`. */
const POINTER_AT = /\.(nextStep|then|also)(\[\d+\])?$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The calls a sentence names: `<tool> with a: 1, b: "x"`. A tool named without `with` is no call. */
export function proseCalls(text: string, at: string): Hint[] {
  const found: Hint[] = [];
  for (const match of text.matchAll(TOOL_IN_PROSE)) {
    const tool = match[1];
    let rest = text.slice(match.index! + tool.length);
    // `tool {"a": 1}` or `tool({"a": 1})`: the arguments as an object.
    let args: Record<string, unknown>;
    const asObject = /^\s*\(?\s*(?=\{)/.exec(rest);
    // `tool with a: 1`, `tool again with the same arguments and a: 1`, or `tool a: 1` (`codebase_extract reject: [...]`).
    const withArgs = /^\s+(?:again\s+)?with\s+(?:the same arguments(?:,\s*|\s+and\s+|\s+plus\s+))?|^\s+(?=[A-Za-z][A-Za-z0-9_]*:\s)/.exec(rest);
    if (asObject) {
      const [raw] = readValue(rest.slice(asObject[0].length));
      const value = raw === undefined ? PLACEHOLDER : literal(raw);
      if (!isObject(value)) continue;
      args = value;
    } else if (withArgs) {
      args = readPairs(rest.slice(withArgs[0].length));
    } else {
      continue;
    }
    if (Object.keys(args).length === 0) continue;
    const start = Math.max(0, match.index! - 20);
    found.push({ at: `${at} (prose)`, tool, args, prose: true, pointer: false, text: text.slice(start, match.index! + 160) });
  }
  return found;
}

/** A value prose gives that is no literal: the agent fills it in. */
export const PLACEHOLDER = Symbol("placeholder");

/** `a: 1, b: "x" and c: [..]`: the pairs at the start of `text`, values parsed as JSON where they are literals. */
function readPairs(text: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  let rest = text;
  for (;;) {
    const key = /^([A-Za-z][A-Za-z0-9_]*):\s*/.exec(rest);
    if (!key) break;
    rest = rest.slice(key[0].length);
    const [raw, after] = readValue(rest);
    if (raw === undefined) break;
    args[key[1]] = literal(raw);
    rest = after;
    const sep = /^(\s*,\s*|\s+and\s+|\s*\+\s*)/.exec(rest);
    if (!sep) break;
    rest = rest.slice(sep[0].length);
  }
  return args;
}

/** The raw text of one value at the start of `text` (balanced brackets, a quoted string, or a word), and what follows. */
function readValue(text: string): [string | undefined, string] {
  const open = text[0];
  if (open === '"') {
    const end = /^"(?:[^"\\]|\\.)*"/.exec(text);
    return end ? [end[0], text.slice(end[0].length)] : [undefined, text];
  }
  if (open === "[" || open === "{" || open === "<") {
    const close = open === "[" ? "]" : open === "{" ? "}" : ">";
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === "\\") i++;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') quoted = true;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) return [text.slice(0, i + 1), text.slice(i + 1)];
    }
    return [undefined, text];
  }
  const word = /^[^\s,;)]+/.exec(text);
  if (!word) return [undefined, text];
  // A sentence's full stop is not part of the value.
  const value = word[0].replace(/[.:]+$/, "");
  return [value, text.slice(value.length)];
}

function literal(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return PLACEHOLDER;
  }
}

/** What is wrong with a hint as a call to its tool, or undefined when its tool takes it. */
export function hintProblem(hint: Hint): string | undefined {
  const tool = tools.get(hint.tool)!;
  const schema = registeredInputSchema(tool.name, tool.inputSchema);
  const sent: Record<string, unknown> = {};
  const placeholders: string[] = [];
  for (const [key, value] of Object.entries(hint.args)) {
    if (value === PLACEHOLDER) placeholders.push(key);
    sent[key] = value === PLACEHOLDER ? undefined : value;
  }
  // A placeholder's name is still checked: it is sent with a value of the field's own shape, when one fits.
  const result = schema.safeParse(withStandIns(sent, placeholders, tool.inputSchema));
  if (result.success) return undefined;
  const issues = result.error.issues.filter((issue) => {
    if (!hint.prose && !hint.pointer) return true;
    // Prose and a pointing step leave out what the agent fills in: a missing argument, or one a placeholder stands for, is not its fault.
    if (issue.code === "unrecognized_keys") return true;
    const top = issue.path[0];
    return typeof top === "string" && top in sent && !placeholders.includes(top) && sent[top] !== undefined;
  });
  if (issues.length === 0) return undefined;
  return issues.map((issue) => `${issue.path.join(".") || "(call)"}: ${issue.message}`).join("; ");
}

/** The arguments with each placeholder's key given a value its field takes, so only its name is checked. */
function withStandIns(sent: Record<string, unknown>, placeholders: string[], shape: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sent)) if (value !== undefined) out[key] = value;
  for (const key of placeholders) {
    const field = shape[key] as { safeParse?: (v: unknown) => { success: boolean } } | undefined;
    // A name the tool doesn't take is sent as is, so the strict schema refuses it.
    if (!field?.safeParse) {
      out[key] = "placeholder";
      continue;
    }
    const fits = STAND_INS.find((candidate) => field.safeParse!(candidate).success);
    if (fits !== undefined) out[key] = fits;
  }
  return out;
}

const STAND_INS: unknown[] = ["placeholder", 1, true, ["placeholder"], {}, [{}]];

export type { ContractFailure as HintFailure } from "./contract-gaps.js";
import type { ContractFailure } from "./contract-gaps.js";

/**
 * The hints in one answer that their tool refuses, keyed `hints <tool>` for the tool whose answer
 * carries them (`call` is the call's name, `<tool>` or `<tool> <label>`), with `suffix` after the tool.
 */
export function hintFailures(call: string, text: string, suffix = ""): ContractFailure[] {
  const tool = call.split(" ")[0];
  const failures: ContractFailure[] = [];
  const seen = new Set<string>();
  for (const hint of hintsIn(text)) {
    const problem = hintProblem(hint);
    if (!problem) continue;
    const detail = `${call} at ${hint.at}: ${hint.tool} ${problem} in ${JSON.stringify(hint.text)}`;
    if (seen.has(detail)) continue;
    seen.add(detail);
    failures.push({ key: `hints ${tool}${suffix}`, detail });
  }
  return failures;
}

/** The arguments of a call as one comparable string: the same set of arguments, `offset: 0` being the start either way. */
function argumentsKey(args: Record<string, unknown>): string {
  const entries = Object.entries(args).filter(([key, value]) => value !== undefined && !(key === "offset" && value === 0));
  return JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * The hints in one answer that send the same call again (#2595): a hint to the tool that answered, whose arguments laid over the call's own
 * change nothing, is a next-page call that repeats its offset (a `limit: 0` page holds nothing, so the page after it starts where it did) and
 * reads the same page forever. `sent` is the call's arguments as the tool received them.
 */
export function repeatFailures(call: string, sent: Record<string, unknown>, text: string): ContractFailure[] {
  const tool = call.split(" ")[0];
  const failures: ContractFailure[] = [];
  for (const hint of hintsIn(text)) {
    if (hint.tool !== tool) continue;
    const args = Object.fromEntries(Object.entries(hint.args).filter(([, value]) => typeof value !== "symbol"));
    if (argumentsKey({ ...sent, ...args }) !== argumentsKey(sent)) continue;
    failures.push({ key: `hints ${tool}`, detail: `${call} at ${hint.at}: ${hint.tool} repeats the call that gave it (${JSON.stringify(sent).slice(0, 200)}), so it never moves on: ${JSON.stringify(hint.text)}` });
  }
  return failures;
}
