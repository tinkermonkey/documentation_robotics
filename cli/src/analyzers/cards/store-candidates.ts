/**
 * Store candidates: folders of files that code names, offered to the agent as evidence for a
 * `data-store` model (#1196, #1205). A candidate is not a card the cascade classifies and not an
 * element: it carries what was read (the files in the folder, the code that names it and how) and
 * a suggestion (a FILE_STORE `database` with a `collection` per kind of file), and the agent
 * decides. Nothing here says a folder "is" a data store, and nothing is staged. What the reader
 * could not see (paths built at run time, calls it does not read) is listed under `check`, never
 * counted as absent.
 *
 * The reader here finds content folders: checked-in non-source files (fixtures, sample projects,
 * data files) that source code names by path (#1196).
 *
 * Pure: it reads the file list and source text it is given. `codebase_extract` supplies them.
 */
import { INFRA_FILE, SOURCE_EXT, VENDOR_EXCLUDE } from "./build.js";
import { TEST_PATH } from "./routes.js";

/** The files the reader looks at: codebase-relative paths and a way to read a source file's text. */
export interface StoreSources {
  /** Every file in the codebase (tracked and untracked, not ignored), POSIX paths. */
  files: readonly string[];
  /** A file's text; undefined when it can't be read. */
  read(file: string): string | undefined;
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
}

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
  /** One `collection` per kind of file; `files` is how many of that kind the folder holds. */
  collections: Array<{ name: string; collectionType: "COLLECTION"; files: number }>;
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

export type StoreCandidate = ContentFolderCandidate;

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
  for (const f of files) byKind[fileKind(f)] = (byKind[fileKind(f)] ?? 0) + 1;
  return { total: files.length, byKind, sample: files.slice(0, MAX_SAMPLE) };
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
 * file the code will write), the deepest folder of it that exists.
 */
function resolveFolder(bare: string, fileDir: string, filesByDir: Map<string, string[]>, fileSet: Set<string>, slash: boolean): string | null {
  for (const target of [normalize(bare), normalize(fileDir ? `${fileDir}/${bare}` : bare)]) {
    if (!target) continue;
    if (filesByDir.has(target)) return target;
    if (fileSet.has(target) && target.includes("/")) return target.slice(0, target.lastIndexOf("/"));
    if (slash) {
      let dir = target;
      while (dir.includes("/")) {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        if (filesByDir.has(dir)) return dir;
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
 */
export function findContentFolders(
  sources: StoreSources,
  changedFiles?: ReadonlySet<string>,
  deadline?: number
): { candidates: ContentFolderCandidate[]; unreadable: string[]; /** Source files left unread when the deadline passed. */ notReached: number } {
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
        const bare = globFree(spelling.text.replace(/\\/g, "/"));
        const slash = bare.includes("/");
        if (!slash && !pathy) continue;
        const folder = resolveFolder(bare, fileDir, filesByDir, fileSet, slash);
        if (!folder) continue;
        for (const part of spelling.parts ?? []) consumed.add(part);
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
    const changed = changedFiles ? files.filter((f) => changedFiles.has(f)) : [];
    candidates.push({
      kind: "content-folder",
      folder,
      files: kindsOf(files),
      referencedBy: refs.slice(0, MAX_REFERENCES),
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
  return { candidates, unreadable: unreadable.sort(), notReached };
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
 * that holds them) or else by their own folder. They are listed for the agent to check: a content
 * change is never counted as drift, and a run that stages nothing says so with them in view
 * (#1196).
 */
export function groupContentChanges(
  changed: Iterable<string>,
  deleted: Iterable<string>,
  candidates: readonly ContentFolderCandidate[] = []
): ContentChangeGroup[] {
  const folders = candidates.map((c) => c.folder).sort((a, b) => b.length - a.length);
  const groups = new Map<string, ContentChangeGroup>();
  const add = (file: string, key: "changed" | "deleted") => {
    if (!isContent(file)) return;
    const own = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    const folder = folders.find((f) => file.startsWith(f + "/")) ?? own;
    const g = groups.get(folder) ?? { folder: folder || ".", changed: 0, deleted: 0, kinds: {}, sample: [] };
    g[key]++;
    g.kinds[fileKind(file)] = (g.kinds[fileKind(file)] ?? 0) + 1;
    if (g.sample.length < MAX_SAMPLE) g.sample.push(file);
    groups.set(folder, g);
  };
  for (const f of changed) add(f, "changed");
  for (const f of deleted) add(f, "deleted");
  for (const [folder, g] of groups) {
    const c = candidates.find((x) => x.folder === folder);
    if (c) {
      g.referencedBy = {
        files: [...new Set(c.referencedBy.map((r) => r.file))],
        total: c.referencedByTotal,
        tests: c.testsReferencing,
      };
    }
  }
  return [...groups.values()].sort((a, b) => b.changed + b.deleted - (a.changed + a.deleted) || a.folder.localeCompare(b.folder));
}
