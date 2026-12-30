/**
 * Store candidates: folders of files that code names, offered to the agent as evidence for a
 * `data-store` model (#1196, #1205). A candidate is not a card the cascade classifies and not an
 * element: it carries what was read (the files in the folder, the code that names it and how) and
 * a suggestion (a FILE_STORE `database` with a `collection` per kind of file), and the agent
 * decides. Nothing here says a folder "is" a data store, and nothing is staged. What the reader
 * could not see (paths built at run time, calls it does not read) is listed under `check`, never
 * counted as absent.
 *
 * Two readers feed the one candidate shape:
 *  - content folders: checked-in non-source files (fixtures, sample projects, data files) that
 *    source code names by path (#1196), from {@link findContentFolders};
 *  - written directories: directories the code writes, with the functions that write and read them
 *    and the lines that digest values to name an entry (the key), from
 *    {@link scanWrittenDirectories} (#1205).
 *
 * Pure: it reads the file list and source text it is given. `codebase_extract` supplies them.
 */
import { changedInRange, type LineRanges } from "../code-changes.js";
import { INFRA_FILE, SOURCE_EXT, VENDOR_EXCLUDE } from "./build.js";
import { TEST_PATH } from "./routes.js";

/** The files the reader looks at: codebase-relative paths and a way to read a source file's text. */
export interface StoreSources {
  /** Every file in the codebase (tracked and untracked, not ignored), POSIX paths. */
  files: readonly string[];
  /** A file's text; undefined when it can't be read. */
  read(file: string): string | undefined;
}

/** What a `since` range changed, to say what of the codebase it touched (#2726). */
export interface RangeLines {
  /** Files added or modified. */
  changed: ReadonlySet<string>;
  /** Files deleted or renamed away. */
  deleted?: readonly string[];
  /** The lines changed in each file. Absent when git couldn't give them: a changed file's every line then counts. */
  hunks?: ReadonlyMap<string, LineRanges>;
}

const lineChanged = (range: RangeLines | undefined, file: string, line: number): boolean =>
  !!range && range.changed.has(file) && (!range.hunks || changedInRange(range.hunks.get(file), line, line));

/** Whether the range removed lines from a file: a removal leaves no line to mark, and may have taken a write, a read or an eviction. */
const linesRemoved = (range: RangeLines | undefined, file: string): boolean => {
  const ranges = range?.hunks?.get(file);
  return !!ranges && ranges !== "all" && ranges.some(([, , removal]) => removal);
};

/** The site marked when the range changed its line. */
const marked = <T extends { file: string; line: number }>(site: T, range: RangeLines | undefined): T & { changedInRange?: true } =>
  lineChanged(range, site.file, site.line) ? { ...site, changedInRange: true } : site;

/** The items the range touched ahead of the rest, each half in its own order: a list cut short, and a `list:` read, give the range's first. */
export function rangeFirst<T>(items: readonly T[], touched: (item: T) => boolean): T[] {
  return [...items.filter(touched), ...items.filter((i) => !touched(i))];
}

/** A source file larger than this is not read (said under `check`). */
const MAX_SOURCE_BYTES = 512 * 1024;

/** References listed on a candidate; the true count is `referencedByTotal`. */
const MAX_REFERENCES = 8;
/** Sample files listed on a candidate or a changed-content group. */
const MAX_SAMPLE = 5;

/** What a line of code does with the path it names. */
export type PathAccess = "reads" | "writes" | "names";

const WRITE_CALL = /\b(write(File|FileSync|Stream)?|createWriteStream|appendFile(Sync)?|mkdir(Sync|p)?|copyFile(Sync)?|rename(Sync)?|writeJson|outputFile|dump|write_text|write_bytes|makedirs|WriteFile|Create|OpenFile|to_csv|to_json|save)\s*\(|\bopen\s*\([^)]*['"][wax]b?\+?['"]/;
const READ_CALL = /\b(read(File|FileSync|Stream|dir|dirSync)?|createReadStream|readJson|readFileSync|exists(Sync)?|access(Sync)?|stat(Sync)?|glob(Sync)?|walk|listdir|iterdir|read_text|read_bytes|load|ReadFile|ReadDir|Open)\s*\(|\bopen\s*\(/;
const PATH_CALL = /\b(join|resolve|Path|readFile|readFileSync|readdir|readdirSync|open|glob|globSync|walk|listdir|iterdir|createReadStream|createWriteStream|writeFile|writeFileSync|ReadFile|WriteFile|ReadDir|existsSync)\b|\bos\.path\b|\bfs\./;
const JOIN_CALL = /\b(?:path\.)?(?:join|resolve)\(([^()]*)\)|\bos\.path\.join\(([^()]*)\)|\bPath\(([^()]*)\)|\bfilepath\.Join\(([^()]*)\)/g;
const STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;

/** One place code names a candidate folder. */
export interface FolderReference {
  file: string;
  line: number;
  /** The string as written. */
  literal: string;
  /** What the line does with it: a read, a write, or only names it. */
  access: PathAccess;
  /** The source line, trimmed. */
  text: string;
  test: boolean;
  /** A `since` range changed this line. */
  changedInRange?: true;
}

/** What one reference names, from the codebase root: which of a folder's files the code that names the folder covers (#2726). */
export interface NamedPath {
  /** The naming file, and whether it is a test. */
  file: string;
  line: number;
  test: boolean;
  /** The path or glob the literal spells: the folder, a file in it, or a path that is not there (yet, or any more). */
  target: string;
}

/** Each candidate folder's references, all of them: a candidate lists only the first few. */
export type FolderNames = Record<string, NamedPath[]>;

/** Kinds of file in a folder and how many of each. */
export interface FileKinds {
  total: number;
  byKind: Record<string, number>;
  sample: string[];
}

/** What the agent could model from a candidate, a suggestion like any other (#1492). */
export interface StoreSuggestion {
  /** The element a rule would suggest: a `database` in the data-store layer. */
  layer: "data-store";
  type: "database";
  attributes: { engine: string; paradigm: "FILE_STORE" };
  /** One `collection` per kind of file; `files` is how many of that kind the folder holds (checked-in folders only). */
  collections: Array<{ name: string; collectionType: "COLLECTION"; files?: number }>;
  note: string;
}

export interface ContentFolderCandidate {
  kind: "content-folder";
  folder: string;
  files: FileKinds;
  referencedBy: FolderReference[];
  referencedByTotal: number;
  /** Test files among the references: what a change to the folder's files can break. */
  testsReferencing: number;
  /** Files of the folder a `since` range changed (absent without one or when none). */
  changedInRange?: { files: number; sample: string[] };
  suggestion: StoreSuggestion;
  /** What the reader could not confirm, for the agent to check. */
  check: string[];
}

export type StoreCandidate = ContentFolderCandidate | WrittenDirectoryCandidate;

/** A file the reader treats as content: not source, not infrastructure a card covers, not vendored. */
function isContent(file: string): boolean {
  return !SOURCE_EXT.test(file) && !INFRA_FILE.test(file) && !VENDOR_EXCLUDE.test(file) && !/(^|\/)\.[^/]+\//.test(file) && !file.startsWith(".");
}

/** The extension, or the file's name when it has none (`Makefile`): the kind of file. */
export function fileKind(file: string): string {
  const base = file.slice(file.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : base.toLowerCase();
}

function kindsOf(files: readonly string[]): FileKinds {
  const byKind: Record<string, number> = {};
  for (const f of files) countKind(byKind, fileKind(f));
  return { total: files.length, byKind, sample: files.slice(0, MAX_SAMPLE) };
}

/** Own entries only: a file with no extension may be called "constructor". */
function countKind(byKind: Record<string, number>, kind: string): void {
  byKind[kind] = (Object.hasOwn(byKind, kind) ? byKind[kind] : 0) + 1;
}

/** `a/b/../c` -> `a/c`; null when it climbs out of the root. */
function normalize(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

/** The part of a literal before a glob character, as a path: `fixtures/a/*.json` -> `fixtures/a`. */
function globFree(literal: string): string {
  const cut = literal.search(/[*?[{]/);
  const head = cut === -1 ? literal : literal.slice(0, cut);
  return cut === -1 ? head : head.slice(0, head.lastIndexOf("/") + 1);
}

/**
 * A string literal as a path, or null when it spells none: a newline or another escape is text, not a
 * separator, and a path needs a name in it — `"/"`, `"."` and `".."` name no folder (#2726).
 */
function literalPath(literal: string): string | null {
  const unescaped = literal.replace(/\\\\/g, "/");
  if (/\\[ntrbfv0ux'"`]/.test(unescaped)) return null;
  const path = unescaped.replace(/\\/g, "/");
  return path.split("/").some((seg) => seg && seg !== "." && seg !== "..") ? path : null;
}

/** A glob as a pattern over a whole path: `*` and `{name}` stay inside a segment, `**` crosses them, `{a,b}` is either. */
function globPattern(glob: string): RegExp {
  const source = glob.replace(/\*\*\/|\*\*|\*|\?|\{[^{}]*\}|\[[^\]]*\]|[.+^$()|\\{}\[\]]/g, (t) => {
    if (t === "**/") return "(?:.*/)?";
    if (t === "**") return ".*";
    if (t === "*") return "[^/]*";
    if (t === "?") return "[^/]";
    if (t.length > 1 && t[0] === "{") return t.includes(",") ? `(?:${t.slice(1, -1).split(",").map((a) => a.replace(/[.+^$()|\\*?]/g, "\\$&")).join("|")})` : "[^/]*";
    if (t.length > 1 && t[0] === "[") return t;
    return `\\${t}`;
  });
  try {
    return new RegExp(`^${source}(?:/.*)?$`);
  } catch {
    return /(?!)/;
  }
}

/** A folder's own documentation: naming its folder does not read it. */
const README = /(^|\/)readme(\.[^/]*)?$/i;

/** Whether what a reference names takes in this file: the file itself, a folder above it, or a glob that matches it. */
function covers(named: NamedPath, file: string): boolean {
  // The path as written first: "app/[id]/data.json" is a folder called "[id]", not a character class.
  if (named.target === file) return true;
  if (!README.test(file) && file.startsWith(named.target + "/")) return true;
  return /[*?[{]/.test(named.target) && globPattern(named.target).test(file);
}

/** Read access of a line: a write call wins (a script that writes also reads its own output). */
export function accessOf(line: string): PathAccess {
  if (WRITE_CALL.test(line)) return "writes";
  if (READ_CALL.test(line)) return "reads";
  return "names";
}

/** The string literals of a line (no template literals with interpolation). */
function literalsOf(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(STRING_LITERAL)) {
    if (m[1] === "`" && m[2].includes("${")) continue;
    out.push(m[2]);
  }
  return out;
}

/** A path a line spells, and the literals it is made of when it is a join call's. */
interface Spelling {
  text: string;
  parts?: string[];
}

/** The path candidates a line spells: each join call's literals together, then each literal alone. */
function pathSpellings(line: string): Spelling[] {
  const spellings: Spelling[] = [];
  for (const m of line.matchAll(JOIN_CALL)) {
    const args = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
    const parts = literalsOf(args);
    if (parts.length > 1) spellings.push({ text: parts.join("/"), parts });
  }
  for (const lit of literalsOf(line)) {
    if (lit.length > 0 && lit.length <= 200 && !/\s/.test(lit)) spellings.push({ text: lit });
  }
  return spellings;
}

/**
 * The content folder a path names, from the codebase root or from the naming file's folder: the
 * folder itself, the folder of a file in it, or, for a path with a slash that is not there yet (a
 * file the code will write), the deepest folder of it that exists. Taken from the naming file's folder,
 * that must be a folder the path itself leads to: `"application/json"` does not name the folder it is
 * written in (#2726). `base` is which of the two it was taken from.
 */
function resolveFolder(bare: string, fileDir: string, filesByDir: Map<string, string[]>, fileSet: Set<string>, slash: boolean): { folder: string; base: string } | null {
  for (const base of ["", fileDir]) {
    const target = normalize(base ? `${base}/${bare}` : bare);
    if (!target) continue;
    if (filesByDir.has(target)) return { folder: target, base };
    if (fileSet.has(target) && target.includes("/")) return { folder: target.slice(0, target.lastIndexOf("/")), base };
    if (slash) {
      let dir = target;
      // A data file beside the naming file ("./old.json", gone now) does lead to that folder.
      const beside = /\.[A-Za-z0-9]{1,8}$/.test(target) && !SOURCE_EXT.test(target) && target.slice(0, target.lastIndexOf("/")) === base;
      while (dir.includes("/")) {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        if (base && !beside && (base === dir || base.startsWith(dir + "/"))) break;
        if (filesByDir.has(dir)) return { folder: dir, base };
      }
    }
  }
  return null;
}

/**
 * Content folders: the folders of checked-in non-source files that source code names by path. A
 * string literal (or the literals of one `join`/`resolve` call) names a folder when, taken from the
 * codebase root or from the naming file's own folder, it is that folder, a file in it, or a glob
 * under it. A one-word literal counts only on a line that does something with paths (a join, a
 * read, a glob), so `"test"` in a log message is not a reference. The folder is the evidence's
 * subject, never a verdict: whether it is a data store is the agent's call.
 *
 * With a `range`, a candidate says what of it the range touched: its files the range changed or
 * deleted (`changedInRange`), and the naming lines the range changed, which come first (#2726).
 */
export function findContentFolders(
  sources: StoreSources,
  range?: RangeLines,
  deadline?: number
): { candidates: ContentFolderCandidate[]; /** Every reference of each candidate, for {@link groupContentChanges}. */ named: FolderNames; unreadable: string[]; /** Source files left unread when the deadline passed. */ notReached: number } {
  const content = sources.files.filter(isContent);
  const filesByDir = new Map<string, string[]>();
  const fileSet = new Set(content);
  for (const f of content) {
    let dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    // The file counts for its folder and every folder above it (but not the root).
    while (dir) {
      (filesByDir.get(dir) ?? filesByDir.set(dir, []).get(dir)!).push(f);
      dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    }
  }
  const byFolder = new Map<string, FolderReference[]>();
  // No prototype: a folder may be called "constructor" or "toString".
  const named: FolderNames = Object.create(null);
  const unreadable: string[] = [];
  let notReached = 0;
  for (const file of sources.files) {
    if (!SOURCE_EXT.test(file) || VENDOR_EXCLUDE.test(file)) continue;
    // A run's budget is the tool's: past it, the rest of the files are counted, not read.
    if (deadline !== undefined && Date.now() > deadline) {
      notReached++;
      continue;
    }
    const text = sources.read(file);
    if (text === undefined) {
      unreadable.push(file);
      continue;
    }
    if (text.length > MAX_SOURCE_BYTES) {
      unreadable.push(file);
      continue;
    }
    const fileDir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 600 || !/["'`]/.test(line)) continue;
      const pathy = PATH_CALL.test(line);
      const seen = new Set<string>();
      // Literals a resolved join call already accounts for are not read again alone.
      const consumed = new Set<string>();
      for (const spelling of pathSpellings(line)) {
        if (!spelling.parts && consumed.has(spelling.text)) continue;
        const path = literalPath(spelling.text);
        if (path === null) continue;
        const bare = globFree(path);
        const slash = bare.includes("/");
        if (!slash && !pathy) continue;
        const found = resolveFolder(bare, fileDir, filesByDir, fileSet, slash);
        if (!found) continue;
        const { folder } = found;
        for (const part of spelling.parts ?? []) consumed.add(part);
        const target = normalize(found.base ? `${found.base}/${path}` : path) ?? folder;
        (named[folder] ??= []).push({ file, line: i + 1, test: TEST_PATH.test(file), target });
        if (seen.has(folder)) continue;
        seen.add(folder);
        (byFolder.get(folder) ?? byFolder.set(folder, []).get(folder)!).push({
          file,
          line: i + 1,
          literal: spelling.text,
          access: accessOf(line),
          text: line.trim().slice(0, 200),
          test: TEST_PATH.test(file),
        });
      }
    }
  }
  const candidates: ContentFolderCandidate[] = [];
  for (const [folder, refs] of byFolder) {
    const files = filesByDir.get(folder)!.slice().sort();
    const changed = range
      ? [...files.filter((f) => range.changed.has(f)), ...(range.deleted ?? []).filter((f) => f.startsWith(folder + "/") && isContent(f))].sort()
      : [];
    const referencedBy = rangeFirst(refs.map((r) => marked(r, range)), (r) => !!r.changedInRange);
    candidates.push({
      kind: "content-folder",
      folder,
      files: kindsOf(files),
      referencedBy: referencedBy.slice(0, MAX_REFERENCES),
      referencedByTotal: refs.length,
      testsReferencing: new Set(refs.filter((r) => r.test).map((r) => r.file)).size,
      ...(changed.length ? { changedInRange: { files: changed.length, sample: changed.slice(0, MAX_SAMPLE) } } : {}),
      suggestion: {
        layer: "data-store",
        type: "database",
        attributes: { engine: "filesystem", paradigm: "FILE_STORE" },
        collections: Object.entries(kindsOf(files).byKind).map(([name, n]) => ({ name: `${name} files`, collectionType: "COLLECTION", files: n })),
        note:
          "A suggestion, not a rule: whether this folder is state the code reads and writes as files (a FILE_STORE database, each kind of file a collection) or only something it happens to name is for you to decide from the code. " +
          "model_add the database and collections, and link the code and tests that access them, if you agree.",
      },
      check: [
        "Paths built at run time, multi-line join calls and paths held in configuration are not read: code that reaches this folder another way is not listed.",
        ...(refs.every((r) => r.access === "names") ? ["Every reference only names the path: read the code to see whether it reads or writes the files."] : []),
      ],
    });
  }
  candidates.sort((a, b) => b.referencedByTotal - a.referencedByTotal || a.folder.localeCompare(b.folder));
  return { candidates, named, unreadable: unreadable.sort(), notReached };
}

/** Changed non-source files of a range, grouped under the folder the agent should check. */
export interface ContentChangeGroup {
  folder: string;
  /** Files added or modified, and files deleted, under the folder. */
  changed: number;
  deleted: number;
  kinds: Record<string, number>;
  sample: string[];
  /** Source files that name the folder (a store candidate's references): what the change may affect. */
  referencedBy?: { files: string[]; total: number; tests: number };
}

/**
 * The files a range changed that extraction reads no cards from (not source, not infrastructure,
 * not DR's own folders), grouped by the content folder they sit in (the deepest candidate folder
 * that holds them and whose naming code covers them, #2726) or else by their own folder. A group's
 * `referencedBy` counts only the references that cover one of its files. They are listed for the agent
 * to check: a content change is never counted as drift, and a run that stages nothing says so with
 * them in view (#1196).
 */
export function groupContentChanges(
  changed: Iterable<string>,
  deleted: Iterable<string>,
  candidates: readonly ContentFolderCandidate[],
  named: FolderNames
): ContentChangeGroup[] {
  const folders = candidates.map((c) => c.folder).sort((a, b) => b.length - a.length);
  const groups = new Map<string, ContentChangeGroup>();
  // Own entries only: a record read back from a saved run has a prototype, and a folder may be called "constructor".
  const namesOf = (folder: string): readonly NamedPath[] => (Object.hasOwn(named, folder) ? named[folder] : []);
  /** Per group folder, the references that cover one of its files. */
  const covering = new Map<string, Set<NamedPath>>();
  const add = (file: string, key: "changed" | "deleted") => {
    if (!isContent(file)) return;
    const own = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    const folder = folders.find((f) => file.startsWith(f + "/") && namesOf(f).some((n) => covers(n, file))) ?? own;
    for (const n of namesOf(folder)) if (covers(n, file)) (covering.get(folder) ?? covering.set(folder, new Set()).get(folder)!).add(n);
    const g = groups.get(folder) ?? { folder: folder || ".", changed: 0, deleted: 0, kinds: {}, sample: [] };
    g[key]++;
    countKind(g.kinds, fileKind(file));
    if (g.sample.length < MAX_SAMPLE) g.sample.push(file);
    groups.set(folder, g);
  };
  for (const f of changed) add(f, "changed");
  for (const f of deleted) add(f, "deleted");
  for (const [folder, g] of groups) {
    const refs = [...(covering.get(folder) ?? [])];
    if (refs.length) {
      g.referencedBy = {
        files: [...new Set(refs.map((r) => r.file))].slice(0, MAX_REFERENCES),
        // Lines, however many paths a line spells.
        total: new Set(refs.map((r) => `${r.file}:${r.line}`)).size,
        tests: new Set(refs.filter((r) => r.test).map((r) => r.file)).size,
      };
    }
  }
  return [...groups.values()].sort((a, b) => b.changed + b.deleted - (a.changed + a.deleted) || a.folder.localeCompare(b.folder));
}

// ---------------------------------------------------------------------------------------------
// Written directories (#1205)
// ---------------------------------------------------------------------------------------------

/** A place in code: a call, an assignment, a line that digests values. */
export interface CodeSite {
  file: string;
  line: number;
  text: string;
  /** A `since` range changed this line. */
  changedInRange?: true;
}

/** A line that takes part in how an entry is named, with how near it is to the writer. */
export interface KeySite extends CodeSite {
  scope: "same function" | "called function" | "nearby lines";
}

/** A `database` (FILE_STORE) with the access pattern and retention the evidence suggests. */
export interface WrittenStoreSuggestion extends StoreSuggestion {
  /** An `accesspattern` on the writer; the agent states its `keyCondition` from `keyDerivation`. */
  accessPattern: { patternType: "UPSERT" | "WRITE"; keyConditionFrom: "keyDerivation" };
  /** A `retentionpolicy` is worth modelling when eviction code exists (its duration is the agent's to read). */
  retentionPolicy: boolean;
}

/** A directory the code writes (#1205). */
export interface WrittenDirectoryCandidate {
  kind: "written-directory";
  /** The directory as the code spells it, variables followed within their file: `app.getPath('userData') / 'cache'`. */
  directory: string;
  /** An OS directory lookup the expression starts from (`app.getPath('userData')`, `os.homedir()`), if any. */
  osDirectory?: string;
  writers: CodeSite[];
  writersTotal: number;
  readers: CodeSite[];
  readersTotal: number;
  /** Lines that digest values (hashes, file size, mtime) in or near a writer: the key derivation as the code says it. */
  keyDerivation: KeySite[];
  /** Lines in a writer's file that delete or expire entries. */
  eviction: CodeSite[];
  changedInRange?: { files: number; sample: string[] };
  suggestion: WrittenStoreSuggestion;
  check: string[];
}

const WRITE_VERBS =
  /\b(?:(writeFile|writeFileSync|createWriteStream|appendFile|appendFileSync|outputFile|writeJson|writeJsonSync|copyFile|copyFileSync|rename|renameSync|mkdir|mkdirSync|mkdirp|makedirs|write_text|write_bytes|WriteFile|MkdirAll)\s*\(|(open)\s*\((?=.*,\s*['"][wxa]b?\+?['"]\s*[,)]))/;
const READ_VERBS =
  /\b(readFile|readFileSync|createReadStream|readdir|readdirSync|readJson|readJsonSync|existsSync|exists|stat|statSync|access|accessSync|listdir|iterdir|glob|globSync|read_text|read_bytes|ReadFile|ReadDir|Stat)\s*\(/;
/** Verbs whose first argument is the directory itself, not a file in it. */
const DIRECTORY_VERBS = /^(mkdir|mkdirSync|mkdirp|makedirs|MkdirAll|readdir|readdirSync|listdir|iterdir|glob|globSync|ReadDir)$/;
const OS_DIRECTORY =
  /getPath\(\s*['"][^'"]+['"]\s*\)|os\.homedir\(\)|os\.tmpdir\(\)|\btmpdir\b|XDG_\w+|user_(?:cache|data|config|state)_dir|UserCacheDir|UserConfigDir|UserHomeDir|Path\.home\(\)|expanduser\([^)]*\)|process\.env\.[A-Z_]+|APPDATA|LOCALAPPDATA|environ(?:\.get)?\(?\[?['"][A-Z_]+['"]/;
const KEY_LINE =
  /createHash|crypto\.|hashlib|\bsha(?:1|256|512)\b|\bmd5\b|\.digest\(|MessageDigest|\bstatSync\b|\bfs\.stat\b|\.stat\(|\.size\b|mtime|st_size|cache_?[Kk]ey|\bhash\(|\bfnv\b|\bxxhash\b/;
const EVICTION_LINE = /\b(unlink|unlinkSync|rmSync|rmdir|rmtree|os\.remove|\.rm\(|maxAge|max_age|ttl|TTL|evict|expire[sd]?|\bLRU\b|prune|purge)\b/;
const FUNCTION_START = /\bfunction\b|=>\s*\{?\s*$|^\s*(?:async\s+)?def\s+\w+|^\s*func\s+|^\s*(?:public|private|protected|static|async|\s)*[\w<>\[\]]+\s+\w+\s*\([^)]*\)\s*(?:throws [\w, ]+)?\{\s*$|^\s*(?:async\s+)?\w+\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/;
const NOT_A_FUNCTION = /^\s*(?:\}\s*)?(?:if|for|while|switch|catch|else|try|with|do)\b/;
const ASSIGN = /^\s*(?:export\s+)?(?:(?:const|let|var|final|val)\s+)?([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+?)\s*;?\s*$/;
const PATH_EXPR = /\b(?:join|resolve|Join)\(|getPath\(|homedir\(|tmpdir|\bPath\(|os\.path|user_(?:cache|data|config|state)_dir|UserCacheDir|XDG_|expanduser|__dirname|process\.env/;
const MAX_SITES = 6;

/** The top-level, comma-separated pieces of an argument list. */
function splitTopLevel(text: string, separator = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && text.startsWith(separator, i)) {
      parts.push(text.slice(start, i).trim());
      start = i + separator.length;
      i += separator.length - 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/** The text between the parentheses opened right after `index` (the `(` at index), balanced; undefined when it doesn't close on the line. */
function balanced(line: string, open: number): string | undefined {
  let depth = 0;
  let quote = "";
  for (let i = open; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return line.slice(open + 1, i);
  }
  return undefined;
}

const norm = (t: string): string => t.replace(/\s+/g, " ").replace(/["`]/g, "'").trim();
const isIdentifier = (t: string): boolean => /^[A-Za-z_][\w.]*$/.test(t);
const isPlainLiteral = (t: string): boolean => /^(['"])[^'"$]*\1$/.test(t);

/**
 * The arguments of a path expression, variables of the same file followed: `join(cacheDir, key)`
 * with `cacheDir = join(app.getPath('userData'), 'cache')` is `[app.getPath('userData'), 'cache', key]`.
 */
function pathArgs(expr: string, vars: Map<string, string>, followed?: Set<string>, depth = 0): string[] {
  const e = expr.trim();
  const call = /^(?:path\.|os\.path\.|filepath\.|Paths\.)?(?:join|resolve|Join|get)\(([\s\S]*)\)$/.exec(e);
  let args: string[];
  if (call) args = splitTopLevel(call[1]);
  else if (/^Path\(([\s\S]*)\)(\s*\/\s*[\s\S]+)?$/.test(e)) args = splitTopLevel(e.replace(/^Path\(([\s\S]*?)\)/, "$1 /"), "/").map((x) => x.replace(/\/\s*$/, "").trim()).filter(Boolean);
  else args = [e];
  if (depth >= 3) return args;
  const out: string[] = [];
  for (const [i, a] of args.entries()) {
    const follows = i === 0 && isIdentifier(a) && vars.has(a);
    if (follows) followed?.add(a);
    const resolved = follows ? pathArgs(vars.get(a)!, vars, followed, depth + 1) : null;
    if (resolved) out.push(...resolved);
    else out.push(a);
  }
  return out;
}

/** The directory a call's path argument lives in: the whole path for a directory verb, else without its last piece when that names an entry. */
function directoryOf(firstArg: string, verb: string, vars: Map<string, string>, followed?: Set<string>): string[] {
  const args = pathArgs(firstArg, vars, followed);
  if (DIRECTORY_VERBS.test(verb)) return args;
  const last = args[args.length - 1];
  // A literal without an extension is a folder; anything else (a variable, a template, a file name) names an entry.
  const entry = args.length > 1 && !(isPlainLiteral(last) && !/\.[A-Za-z0-9]{1,8}['"]$/.test(last));
  return entry ? args.slice(0, -1) : args.length > 1 ? args : [];
}

/** The line range of the function around line `index` (0-based), by indentation; null when none is found. */
function enclosingFunction(lines: string[], index: number): { start: number; end: number } | null {
  const indent = (l: string) => l.length - l.trimStart().length;
  const at = indent(lines[index]);
  for (let i = index - 1; i >= 0 && index - i < 400; i--) {
    const l = lines[i];
    if (!l.trim() || indent(l) >= at) continue;
    if (FUNCTION_START.test(l) && !NOT_A_FUNCTION.test(l)) {
      let end = lines.length - 1;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && indent(lines[j]) <= indent(l)) {
          end = /^\s*[}\])]/.test(lines[j]) ? j : j - 1;
          break;
        }
      }
      return { start: i, end };
    }
    // Keep climbing: a block inside the function.
  }
  return null;
}

/** Digest lines in a range, as sites. */
function keyLines(file: string, lines: string[], from: number, to: number, scope: KeySite["scope"]): KeySite[] {
  const out: KeySite[] = [];
  for (let i = from; i <= to && i < lines.length; i++) {
    if (KEY_LINE.test(lines[i]) && !/^\s*(\/\/|#|\*)/.test(lines[i])) out.push({ file, line: i + 1, text: lines[i].trim().slice(0, 200), scope });
  }
  return out;
}

interface WriteHit {
  site: CodeSite;
  directory: string[];
  lines: string[];
  index: number;
  firstArg: string;
  /** The lines that define the variables the directory was followed through. */
  defined: number[];
}

/**
 * Written directories: directories that source code (not tests) writes, with the code that writes
 * and reads them, the lines that digest values to name an entry, and eviction code. A write
 * counts when its path argument, followed through same-file variables, has a directory part; the
 * writers and readers of one directory are the calls whose directory reads the same. Everything
 * here is the code's own text, not a verdict: whether a directory is a store, and what its key is,
 * is for the agent to read. Writes whose directory the reader cannot place come back in `unplaced`,
 * and paths built at run time are named in each candidate's `check`.
 *
 * With a `range`, the lines it changed are marked and come first, and a directory's `changedInRange`
 * names the files of those lines (#2726).
 */
export function scanWrittenDirectories(
  sources: StoreSources,
  range?: RangeLines,
  deadline?: number
): { candidates: WrittenDirectoryCandidate[]; unplaced: CodeSite[]; notReached: number } {
  const writes = new Map<string, { hits: WriteHit[]; file: Map<string, string[]> }>();
  const reads: Array<{ site: CodeSite; directory: string }> = [];
  const unplaced: CodeSite[] = [];
  const texts = new Map<string, string[]>();
  let notReached = 0;
  for (const file of sources.files) {
    if (!SOURCE_EXT.test(file) || VENDOR_EXCLUDE.test(file) || TEST_PATH.test(file)) continue;
    if (deadline !== undefined && Date.now() > deadline) {
      notReached++;
      continue;
    }
    const text = sources.read(file);
    if (text === undefined || text.length > MAX_SOURCE_BYTES) continue;
    const lines = text.split("\n");
    const vars = new Map<string, string>();
    const definedAt = new Map<string, number>();
    for (const [i, line] of lines.entries()) {
      const m = ASSIGN.exec(line);
      if (m && PATH_EXPR.test(m[2]) && m[2].length < 300) {
        vars.set(m[1], m[2]);
        definedAt.set(m[1], i + 1);
      }
    }
    let any = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 600 || /^\s*(\/\/|#|\*)/.test(line)) continue;
      for (const [re, kind] of [[WRITE_VERBS, "write"], [READ_VERBS, "read"]] as const) {
        const m = re.exec(line);
        if (!m) continue;
        const verb = m[1] ?? m[2];
        const open = m.index + m[0].length - 1;
        const argText = balanced(line, open);
        const firstArg = argText === undefined ? undefined : splitTopLevel(argText)[0];
        if (!firstArg) continue;
        const site = { file, line: i + 1, text: line.trim().slice(0, 200) };
        const followed = new Set<string>();
        const directory = directoryOf(firstArg, verb, vars, followed);
        const defined = [...followed].map((v) => definedAt.get(v)!);
        if (kind === "read") {
          if (directory.length) reads.push({ site, directory: norm(directory.join(" / ")) });
          continue;
        }
        // A path with no directory part or no variable the reader can follow: a bare name, an argument.
        if (!directory.length || (directory.length === 1 && isIdentifier(directory[0]) && !PATH_EXPR.test(directory[0]))) {
          unplaced.push(site);
          continue;
        }
        const key = norm(directory.join(" / "));
        const g = writes.get(key) ?? writes.set(key, { hits: [], file: new Map() }).get(key)!;
        g.hits.push({ site, directory, lines, index: i, firstArg, defined });
        any = true;
      }
    }
    if (any) texts.set(file, lines);
  }
  const candidates: WrittenDirectoryCandidate[] = [];
  for (const [key, g] of writes) {
    const writers = g.hits.map((h) => h.site);
    const readers = reads.filter((r) => r.directory === key).map((r) => r.site);
    const keyDerivation = new Map<string, KeySite>();
    const eviction = new Map<string, CodeSite>();
    for (const h of g.hits) {
      const lines = h.lines;
      const fn = enclosingFunction(lines, h.index);
      const [from, to, scope] = fn ? [fn.start, fn.end, "same function" as const] : [Math.max(0, h.index - 25), h.index + 25, "nearby lines" as const];
      for (const k of keyLines(h.site.file, lines, from, to, scope)) keyDerivation.set(`${k.file}:${k.line}`, k);
      // One level into the functions the writer's function calls, to find a key made in a helper.
      if (fn) {
        const names = new Set<string>();
        for (let i = fn.start; i <= fn.end; i++) for (const c of lines[i].matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) names.add(c[1]);
        for (const name of names) {
          const def = lines.findIndex((l) => new RegExp(`(?:function\\s+${name}\\b|\\bdef\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*=|\\bfunc\\s+${name}\\b)`).test(l));
          if (def < 0 || (def >= fn.start && def <= fn.end)) continue;
          const callee = enclosingFunctionAt(lines, def);
          for (const k of keyLines(h.site.file, lines, callee.start, callee.end, "called function")) keyDerivation.set(`${k.file}:${k.line}`, k);
        }
      }
      lines.forEach((l, i) => {
        if (EVICTION_LINE.test(l) && !/^\s*(\/\/|#|\*)/.test(l)) eviction.set(`${h.site.file}:${i + 1}`, { file: h.site.file, line: i + 1, text: l.trim().slice(0, 200) });
      });
    }
    const os = OS_DIRECTORY.exec(key)?.[0];
    const ranged = <T extends CodeSite>(sites: T[]): T[] => rangeFirst(sites.map((s) => marked(s, range)), (s) => !!s.changedInRange);
    const [writing, reading, keys, evicting] = [ranged(writers), ranged(readers), ranged([...keyDerivation.values()]), ranged([...eviction.values()])];
    // The range touched the directory's code by a line listed, a line that defines its path, or a removal from a file holding one.
    const all = [...writing, ...reading, ...keys, ...evicting];
    const changed = [
      ...new Set([
        ...all.filter((s) => s.changedInRange).map((s) => s.file),
        ...g.hits.filter((h) => h.defined.some((line) => lineChanged(range, h.site.file, line))).map((h) => h.site.file),
        ...all.filter((s) => linesRemoved(range, s.file)).map((s) => s.file),
      ]),
    ];
    const last = g.hits[0].directory[g.hits[0].directory.length - 1];
    candidates.push({
      kind: "written-directory",
      directory: key,
      ...(os ? { osDirectory: os } : {}),
      writers: writing.slice(0, MAX_SITES),
      writersTotal: writers.length,
      readers: reading.slice(0, MAX_SITES),
      readersTotal: readers.length,
      keyDerivation: keys.slice(0, MAX_SITES),
      eviction: evicting.slice(0, MAX_SITES),
      ...(changed.length ? { changedInRange: { files: changed.length, sample: changed.slice(0, MAX_SAMPLE) } } : {}),
      suggestion: {
        layer: "data-store",
        type: "database",
        attributes: { engine: "filesystem", paradigm: "FILE_STORE" },
        collections: [{ name: isPlainLiteral(last) ? last.slice(1, -1) : "files", collectionType: "COLLECTION" }],
        accessPattern: { patternType: keys.length ? "UPSERT" : "WRITE", keyConditionFrom: "keyDerivation" },
        retentionPolicy: eviction.size > 0,
        note:
          "A suggestion, not a rule: whether this directory is state the app keeps as files (a FILE_STORE database, a collection per folder) or a scratch location is for you to decide from the code. " +
          "If you model it, put the key in the writer's accesspattern.keyCondition, written from keyDerivation (the lines that digest values: what the entry is named by decides whether it can move to another machine), " +
          "and add a retentionpolicy only if the eviction lines say how long entries live.",
      },
      check: [
        "Read the writers' code: the key is the lines that digest values near a writer, as text, and this reader does not tell you which values go into it or in what order.",
        "A path part built at run time (a variable the reader cannot follow, configuration) shows as written in the directory; where it points is not known here.",
        ...(os ? [`The directory starts from an OS lookup (${os}): the actual location differs per machine.`] : []),
        ...(!keys.length ? ["No digest or stat line was found near the writers: entries may be named by something the reader does not recognise (a counter, a user-chosen name)."] : []),
        "Writes through helper functions or wrappers (a cache class's set method) are found only at the call that names the directory.",
      ],
    });
  }
  candidates.sort((a, b) => b.writersTotal + b.readersTotal - (a.writersTotal + a.readersTotal) || a.directory.localeCompare(b.directory));
  return { candidates, unplaced: rangeFirst(unplaced.map((u) => marked(u, range)), (u) => !!u.changedInRange), notReached };
}

/** Whether a `since` range touched a candidate: its files, or a line that names, writes, reads or keys it (#2726). */
export function touchedByRange(c: StoreCandidate): boolean {
  return !!c.changedInRange || (c.kind === "content-folder" && c.referencedBy.some((r) => r.changedInRange));
}

/** The function that starts at line `def`, by indentation. */
function enclosingFunctionAt(lines: string[], def: number): { start: number; end: number } {
  const indent = (l: string) => l.length - l.trimStart().length;
  let end = lines.length - 1;
  for (let j = def + 1; j < lines.length; j++) {
    if (lines[j].trim() && indent(lines[j]) <= indent(lines[def])) {
      end = /^\s*[}\])]/.test(lines[j]) ? j : j - 1;
      break;
    }
  }
  return { start: def, end };
}
