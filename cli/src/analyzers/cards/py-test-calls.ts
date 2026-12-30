/**
 * The calls a pytest test makes through an import of its own, read from its text (#2790). The code graph holds no CALLS edge
 * for some of them: a module or function imported inside the test (`from tools import docker as d`; `d.container_logs()`),
 * and a module alias's function whose name another file also defines (`await search.run_search()`). Only a call an import
 * binds is read: the module must be one file of the project, and the name a function or class at its top level.
 */
import path from "node:path";
import type { ExtractedEdge, ExtractedSymbol } from "./extract.js";
import { OTHER_TEST_FILE, TEST_PATH } from "./routes.js";
import type { CardGraph } from "./types.js";

/** What an import bound: a module by its dotted name, or a member of one (which may itself be a submodule). */
interface Binding {
  module: string;
  member?: string;
}

/** A dotted name a test calls, resolved to the module that should hold the function and its name. */
interface Wanted {
  from: ExtractedSymbol;
  module: string;
  name: string;
  line: number;
}

/** The text with comments and string contents blanked, lines kept, so neither reads as code. */
export function pythonCodeOnly(text: string): string {
  return text.replace(/#[^\n]*|("""|''')(?:\\[\s\S]|(?!\1)[\s\S])*(?:\1|$)|(["'])(?:\\[\s\S]|(?!\2)[^\\\n])*\2?/g, (found) => found.replace(/[^\n]/g, " "));
}

const IMPORT = /^([ \t]*)(?:from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|(?:[^\n\\]|\\\n)*)|import[ \t]+((?:[^\n\\]|\\\n)*))/gm;

/** The names the import statements of `code` bind; `topLevel` reads only the ones at the start of a line. */
function importsOf(code: string, topLevel: boolean): Map<string, Binding> {
  const out = new Map<string, Binding>();
  for (const [, indent, from, members, modules] of code.matchAll(IMPORT)) {
    if (topLevel && indent) continue;
    for (const item of (members ?? modules).replace(/[()\\]/g, " ").split(",")) {
      const [, name, alias] = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(item) ?? [];
      if (!name) continue;
      if (from) out.set(alias ?? name, { module: from, member: name });
      else out.set(alias ?? name, { module: name });
    }
  }
  return out;
}

/** The names of a parameter list that starts at `open` in `text`. */
function parameters(text: string, open: number, out: Set<string>): void {
  for (let i = open, depth = 0, start = open + 1; i >= 0 && i < text.length; i++) {
    const c = text[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if ((c === "," && depth === 1) || depth === 0) {
      const name = /^\s*\*{0,2}(\w+)/.exec(text.slice(start, i))?.[1];
      if (name) out.add(name);
      start = i + 1;
      if (depth === 0) break;
    }
  }
}

const balanced = (text: string): boolean => [..."([{"].every((open, i) => text.split(open).length === text.split(")]}"[i]).length);

/**
 * The names a test function's text binds itself: its parameters and those of what it nests, the functions and classes it
 * defines, and what it assigns, loops over or names with `as`. Read generously: a name bound here is never taken for an import.
 */
function ownNames(body: string): Set<string> {
  const out = new Set<string>();
  const all = (text: string) => (text.match(/[A-Za-z_]\w*/g) ?? []).forEach((name) => out.add(name));
  parameters(body, body.indexOf("("), out);
  for (const def of body.slice(1).matchAll(/\b(def|class)[ \t]+(\w+)[ \t]*(\()?/g)) {
    out.add(def[2]);
    if (def[1] === "def" && def[3]) parameters(body, def.index + 1 + def[0].length - 1, out);
  }
  for (const [, names] of body.matchAll(/\blambda\b([^:\n]*):/g)) all(names);
  // `a = `, `a, (b, c) = `, `x = y = `: the targets before each `=`. A line inside an open bracket is a call's argument, not one.
  for (const found of body.matchAll(/^[ \t]*(?![ \t])((?:[\w \t,*()[\]]+(?::[^=\n]+)?=(?!=))+)/gm)) {
    const targets = found[1];
    if (/^(?:if|elif|else|while|try|except|finally|with|for|assert|return)\b/.test(targets) || !balanced(body.slice(0, found.index))) continue;
    for (const part of targets.split("=")) {
      // `seen[key] = 1` binds neither name.
      const names = part.split(":")[0].replace(/\w+[ \t]*\[[^\][]*\]/g, "");
      if (balanced(names)) all(names);
    }
  }
  for (const [, names] of body.matchAll(/\bfor[ \t]+([\w \t,*()[\]]+?)[ \t]+in\b/g)) all(names);
  for (const [, names] of body.matchAll(/\bas[ \t]+(\([^)\n]*\)|\[[^\]\n]*\]|\w+)/g)) all(names);
  for (const [, name] of body.matchAll(/\b(\w+)[ \t]*:=/g)) out.add(name);
  return out;
}

/** The Python files of a project, and where each one-file lookup of them has got to. */
interface Modules {
  files: ReadonlySet<string>;
  byBasename: Map<string, string[]>;
  found: Map<string, string | undefined>;
}

function modulesOf(files: ReadonlySet<string>): Modules {
  const byBasename = new Map<string, string[]>();
  for (const f of files) {
    const base = f.slice(f.lastIndexOf("/") + 1);
    (byBasename.get(base) ?? byBasename.set(base, []).get(base)!).push(f);
  }
  return { files, byBasename, found: new Map() };
}

/**
 * The one Python file a module name names, seen from `from`: a relative name from its folder; else the file whose path ends
 * with it under a folder imports start from (not a package itself), the nearest to `from` when several do. Undefined when
 * none does, or two are as near.
 */
function moduleFile(module: string, from: string, { files, byBasename, found: known }: Modules): string | undefined {
  const dirs = from.split("/").slice(0, -1);
  const key = `${module}\u0000${dirs.join("/")}`;
  if (known.has(key)) return known.get(key);
  const [, dots, rest] = /^(\.*)(.*)$/.exec(module)!;
  const parts = rest ? rest.split(".") : [];
  const shapes = (base: string[]) => (base.length ? [`${base.join("/")}.py`, `${base.join("/")}/__init__.py`] : ["__init__.py"]);
  const answer = (file: string | undefined) => (known.set(key, file), file);
  if (dots) return answer(shapes([...dirs.slice(0, dirs.length + 1 - dots.length), ...parts]).find((f) => files.has(f)));
  const shared = (file: string) => {
    const other = file.split("/");
    let n = 0;
    while (n < dirs.length && dirs[n] === other[n]) n++;
    return n;
  };
  const found = shapes(parts).flatMap((shape) =>
    (byBasename.get(shape.slice(shape.lastIndexOf("/") + 1)) ?? []).filter((f) => {
      if (f !== shape && !f.endsWith(`/${shape}`)) return false;
      const root = f.slice(0, -shape.length);
      // `from mcp.server import …` is a library's, not `app/mcp/server.py`'s: a package's folder is no import root.
      if (root && files.has(`${root}__init__.py`)) return false;
      // A one-word name (`json`) is this project's module only when the folder it sits in holds the test.
      return parts.length > 1 || from.startsWith(root);
    })
  );
  const best = Math.max(-1, ...found.map(shared));
  const nearest = found.filter((f) => shared(f) === best);
  return answer(nearest.length === 1 ? nearest[0] : undefined);
}

const PATCH = /(?<![A-Za-z_])(?:patch(?:\.object)?|setattr)\s*\(/g;

/** The first two arguments of each `patch` and `setattr` call of a text, however they are laid out. */
function patches(raw: string): string[] {
  return [...raw.matchAll(PATCH)].map((found) => raw.slice(found.index + found[0].length, found.index + found[0].length + 200));
}

/**
 * Whether a test replaces what a call names, in its body or its decorators: `patch("…module.name")`, or
 * `patch.object(receiver, "name")` and `setattr(receiver, "name", …)`, where the receiver is the call's own or the module.
 */
function replaced(raw: string, module: string, name: string, receiver: string): boolean {
  const last = module.split(".").pop()!;
  return patches(raw).some((args) => {
    const dotted = /^\s*["']([\w.]+)["']/.exec(args)?.[1];
    if (dotted) return dotted === `${module}.${name}` || dotted.endsWith(`.${last}.${name}`);
    const [, object, attribute] = /^\s*([\w.]+)\s*,\s*["'](\w+)["']/.exec(args) ?? [];
    return attribute === name && (object === receiver || object.split(".").pop() === last);
  });
}

/** How many files one query for their symbols names. */
const FILES_PER_QUERY = 200;

const cypherString = (s: string): string => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** CALLS edges from the pytest tests among `symbols` to the functions and classes their own imports name. */
export async function pythonTestCalls(
  graph: CardGraph,
  symbols: readonly ExtractedSymbol[],
  textOf: (file: string) => string | null
): Promise<ExtractedEdge[]> {
  const tests = symbols.filter((s) => {
    const file = s.card.file_path;
    return !!file && file.endsWith(".py") && (TEST_PATH.test(file) || OTHER_TEST_FILE.test(file)) && /^test/i.test(s.card.name) && (s.card.label === "Function" || s.card.label === "Method");
  });
  if (!tests.length) return [];
  const files = new Set(
    (await graph.rows("MATCH (f:File) RETURN f.file_path")).map(([f]) => f).filter((f): f is string => typeof f === "string" && f.endsWith(".py"))
  );

  const modules = modulesOf(files);

  const read = new Map<string, { lines: string[]; raw: string[]; imports: Map<string, Binding> } | null>();
  const wanted: Array<Wanted & { file: string }> = [];
  for (const test of tests) {
    const file = test.card.file_path!;
    if (!read.has(file)) {
      const text = textOf(file);
      if (text === null) read.set(file, null);
      else {
        const code = pythonCodeOnly(text);
        const imports = importsOf(code, true);
        // A name the file itself defines or assigns at the top is its own, not the import's.
        for (const [, defined, assigned] of code.matchAll(/^(?:(?:async[ \t]+)?(?:def|class)[ \t]+(\w+)|(\w+)[ \t]*=(?!=))/gm)) imports.delete(defined ?? assigned);
        read.set(file, { lines: code.split("\n"), raw: text.split("\n"), imports });
      }
    }
    const source = read.get(file);
    const start = Number(test.card.start_line);
    const end = Number(test.card.end_line);
    if (!source || !start || !end) continue;
    const body = source.lines.slice(start - 1, end).join("\n");
    const def = body.search(/\bdef[ \t]/);
    let top = start - 1;
    // Its decorators, over as many lines as they are written on.
    while (top > 0 && source.raw[top - 1].trim()) top--;
    const raw = source.raw.slice(top, end).join("\n");
    // An import's `as` binds what it imports, not a value of the test's own.
    const own = ownNames(body.slice(Math.max(def, 0)).replace(IMPORT, ""));
    const bindings = new Map([...source.imports, ...importsOf(body, false)]);
    for (const call of body.matchAll(/(?<![\w.])(?<!\bdef[ \t]+)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/g)) {
      const parts = call[1].split(".");
      // The longest bound prefix: `import a.b` binds `a.b.f()`, an alias binds `d.f()`.
      let cut = parts.length;
      while (cut > 0 && !bindings.has(parts.slice(0, cut).join("."))) cut--;
      if (!cut || own.has(parts[0])) continue;
      const bound = bindings.get(parts.slice(0, cut).join("."))!;
      const rest = parts.slice(cut);
      let module: string | undefined;
      let name: string | undefined;
      if (!bound.member) {
        if (rest.length === 1) [module, name] = [bound.module, rest[0]];
      } else if (!rest.length) {
        [module, name] = [bound.module, bound.member];
      } else if (rest.length === 1) {
        // `from pkg import mod` then `mod.f()`: the member is a submodule when the project has the file.
        [module, name] = [bound.module.endsWith(".") ? `${bound.module}${bound.member}` : `${bound.module}.${bound.member}`, rest[0]];
      }
      if (!module || !name) continue;
      if (replaced(raw, module, name, parts.slice(0, -1).join("."))) continue;
      const target = moduleFile(module, file, modules);
      if (target && target !== file) wanted.push({ from: test, module, name, line: start + body.slice(0, call.index).split("\n").length - 1, file: target });
    }
  }
  if (!wanted.length) return [];

  const targets = new Map<string, Array<{ qualifiedName: string; name: string; file: string }>>();
  const asked = [...new Set(wanted.map((w) => w.file))];
  const rows: unknown[][] = [];
  for (let i = 0; i < asked.length; i += FILES_PER_QUERY) {
    const list = asked.slice(i, i + FILES_PER_QUERY).map(cypherString).join(", ");
    rows.push(...(await graph.rows(`MATCH (n) WHERE n.file_path IN [${list}] RETURN n.file_path, n.qualified_name, n.name, n.label, n.start_line, n.end_line`)));
  }
  for (const [file, qn, name, label] of rows) {
    if (typeof file !== "string" || typeof qn !== "string" || typeof name !== "string" || (label !== "Function" && label !== "Class")) continue;
    // At the module's top level: the name before it in the qualified name is the module's (a package's, for __init__.py).
    const owner = qn.split(".").at(-2);
    const stem = path.posix.basename(file, ".py");
    if (owner !== stem && !(stem === "__init__" && owner === path.posix.basename(path.posix.dirname(file)))) continue;
    (targets.get(`${file}\u0000${name}`) ?? targets.set(`${file}\u0000${name}`, []).get(`${file}\u0000${name}`)!).push({ qualifiedName: qn, name, file });
  }

  return wanted.flatMap((w) => {
    const [to, ...more] = targets.get(`${w.file}\u0000${w.name}`) ?? [];
    if (!to || more.length) return [];
    const from = { qualifiedName: w.from.qualifiedName, name: w.from.card.name, file: w.from.card.file_path! };
    return [{ type: "CALLS", from, to, imported: true as const, line: w.line }];
  });
}
