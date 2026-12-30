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

/** The names a function's text binds itself: its parameters, and what it assigns. */
function ownNames(body: string): Set<string> {
  const out = new Set<string>();
  const open = body.indexOf("(");
  for (let i = open, depth = 0, start = open + 1; i >= 0 && i < body.length; i++) {
    const c = body[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if ((c === "," && depth === 1) || depth === 0) {
      const name = /^\s*\*{0,2}(\w+)/.exec(body.slice(start, i))?.[1];
      if (name) out.add(name);
      start = i + 1;
      if (depth === 0) break;
    }
  }
  for (const [, name] of body.matchAll(/^[ \t]*(\w+)[ \t]*(?::[^=\n]+)?=(?!=)/gm)) out.add(name);
  for (const [, name] of body.matchAll(/\b(?:as|for)[ \t]+(\w+)\b(?![ \t]*(?:\.|import\b))/g)) out.add(name);
  return out;
}

/**
 * The one Python file a module name names, seen from `from`: a relative name from its folder; else the file whose path ends
 * with it, the nearest to `from` when several do. Undefined when none does, or two are as near.
 */
function moduleFile(module: string, from: string, files: ReadonlySet<string>): string | undefined {
  const [, dots, rest] = /^(\.*)(.*)$/.exec(module)!;
  const parts = rest ? rest.split(".") : [];
  const shapes = (base: string[]) => (base.length ? [`${base.join("/")}.py`, `${base.join("/")}/__init__.py`] : ["__init__.py"]);
  if (dots) {
    const dir = from.split("/").slice(0, -dots.length);
    return shapes([...dir, ...parts]).find((f) => files.has(f));
  }
  const dirs = from.split("/").slice(0, -1);
  const shared = (file: string) => {
    const other = file.split("/");
    let n = 0;
    while (n < dirs.length && dirs[n] === other[n]) n++;
    return n;
  };
  const found = shapes(parts).flatMap((shape) =>
    [...files].filter((f) => {
      if (f !== shape && !f.endsWith(`/${shape}`)) return false;
      // A one-word name (`json`) is this project's module only when the folder it sits in holds the test.
      const root = f.slice(0, -shape.length);
      return parts.length > 1 || from.startsWith(root);
    })
  );
  const best = Math.max(-1, ...found.map(shared));
  const nearest = found.filter((f) => shared(f) === best);
  return nearest.length === 1 ? nearest[0] : undefined;
}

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

  const read = new Map<string, { lines: string[]; imports: Map<string, Binding> } | null>();
  const wanted: Array<Wanted & { file: string }> = [];
  for (const test of tests) {
    const file = test.card.file_path!;
    if (!read.has(file)) {
      const text = textOf(file);
      const code = text === null ? null : pythonCodeOnly(text);
      read.set(file, code === null ? null : { lines: code.split("\n"), imports: importsOf(code, true) });
    }
    const source = read.get(file);
    const start = Number(test.card.start_line);
    const end = Number(test.card.end_line);
    if (!source || !start || !end) continue;
    const body = source.lines.slice(start - 1, end).join("\n");
    const def = body.search(/\bdef[ \t]/);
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
      const target = moduleFile(module, file, files);
      if (target && target !== file) wanted.push({ from: test, module, name, line: start + body.slice(0, call.index).split("\n").length - 1, file: target });
    }
  }
  if (!wanted.length) return [];

  const targets = new Map<string, Array<{ qualifiedName: string; name: string; file: string }>>();
  const list = [...new Set(wanted.map((w) => w.file))].map(cypherString).join(", ");
  for (const [file, qn, name, label] of await graph.rows(`MATCH (n) WHERE n.file_path IN [${list}] RETURN n.file_path, n.qualified_name, n.name, n.label, n.start_line, n.end_line`)) {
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
