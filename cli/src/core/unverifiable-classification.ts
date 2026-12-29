/**
 * Why a planned element changeset_verify couldn't pair with a built one is unverifiable, not
 * missing (#1371, #1374, #1351, #1319, #2684).
 *
 * "Missing" means the code isn't there. These cases leave an unpaired planned element that the
 * tools can't judge either way, so they go on the unverifiable list with a reason, for the agent
 * to check by reading the code. None is counted in the summary categories:
 *
 * - `rejected-card`: a planned add whose symbol a recorded rejection (or a `none` rule) keeps off
 *   the cards, so extraction staged nothing for it whatever the range did (#2684);
 * - `exists-unchanged`: a planned add whose source reference names a file and symbol the code
 *   declares, in a file the range left alone, so extraction staged no card (#1371);
 * - `existed-before`: the same in a file the range did change: the symbol was declared before the
 *   range, and whether the range changed it is not known (#2684);
 * - `no-source-reference`: a planned delete of an element with no source reference. Extraction
 *   can't tell whether it still exists (#1374);
 * - `file-collection`: a planned data-store collection that is not a table: extraction reads
 *   collections from SQL tables and entity classes, never from a file the code reads and writes
 *   (#1351);
 * - `unindexed-language`: a planned element sourced to files in a language the code index doesn't
 *   read (shell scripts). The agent extracts, models and verifies them by reading the code (#1319).
 *
 * What is left before an element is called missing is {@link unreadSourceReason}: extraction makes no cards
 * from its source files (TOML, JSON, a workflow file), so no as-built record can hold it (#2819).
 *
 * The evidence is the file's text, not the code graph: the index is an aid, and where it can't
 * see, the agent does the work.
 *
 * A planned link can also be one the code can't be searched for: {@link softwareWithoutCode} (#2722).
 */

import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { INDEXED_EXT, SOURCE_EXT, isExtractedFile } from "../analyzers/cards/build.js";
import { codeChangesSince } from "../analyzers/code-changes.js";
import { rejectionIsCertain, rejectionRemedy, rejectionStopped, rejectionText, type RejectionLookup } from "../analyzers/recorded-rejections.js";
import type { SourceReference } from "../types/source-reference.js";
import { withoutComments } from "./build-evidence.js";
import { findSymbolDeclaration, isCFamily } from "./symbol-declaration.js";
import { readSymbolInFile } from "./symbol-in-file.js";

/** A planned element, as far as the classification reads it. */
export interface UnseenCandidate {
  id: string;
  layer: string;
  type: string;
  op: "add" | "update" | "delete";
  attributes?: Record<string, unknown>;
  sourceReference?: SourceReference;
}

export type UnseenKind = "rejected-card" | "exists-unchanged" | "existed-before" | "no-source-reference" | "file-collection" | "unindexed-language";

export interface UnseenClassification {
  kind: UnseenKind;
  reason: string;
}

export interface UnseenResult {
  /** By planned element id. */
  byId: Map<string, UnseenClassification>;
  /** Planned or changed files in a language the code index doesn't read, sorted. */
  unindexedFiles: string[];
  /** Set when the changed files could not be listed. */
  note?: string;
}

/**
 * Whether an element is software the project runs rather than writes (an external program, a service, an
 * external system) and names no code: a link to it that the build doesn't show can't be looked for, since
 * there is no code of its own to find the other end in. With a source reference it names code, and is read as
 * any other element; an element of another kind without one should have one, and verify says so.
 */
export function softwareWithoutCode(element: Pick<UnseenCandidate, "layer" | "type" | "attributes" | "sourceReference">): boolean {
  const external =
    (element.layer === "technology" && (element.type === "systemsoftware" || element.type === "technologyservice")) ||
    (element.layer === "application" && element.type === "applicationcomponent" && element.attributes?.type === "external");
  return external && !element.sourceReference?.locations?.some((l) => l.file);
}

/** Languages the code index doesn't read, by extension: shell and batch scripts. */
const UNINDEXED_LANGUAGES: Record<string, string> = {
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ksh: "shell",
  fish: "shell",
  ps1: "PowerShell",
  psm1: "PowerShell",
  bat: "batch",
  cmd: "batch",
};

/** What the agent is told for every element or file in such a language. */
export const UNINDEXED_INSTRUCTION =
  "the code index doesn't read this language, so extraction and verify can't see it: extract, model and verify it by reading the code";

/** The language of a file the index doesn't read, or undefined. */
export function unindexedLanguage(file: string): string | undefined {
  const ext = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase();
  return ext ? UNINDEXED_LANGUAGES[ext] : undefined;
}

function normalize(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function locationsOf(element: UnseenCandidate): Array<{ file: string; symbol?: string }> {
  return (element.sourceReference?.locations ?? [])
    .filter((l) => typeof l?.file === "string" && l.file.length > 0)
    .map((l) => ({ file: normalize(l.file), ...(l.symbol ? { symbol: l.symbol } : {}) }));
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Lines of `text` that are not comments (a crude cut: line comments and the middle of block comments). */
function codeLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|#(?!!)|\*|\/\*|--)/.test(line))
    .join("\n");
}

/**
 * Whether `text` declares `symbol` (its last dotted segment): after a declaration keyword, with a
 * modifier, or as a method or function header (the parameters, which may run over several lines, then `{`). A call,
 * an assignment, a mention in a comment doesn't count; for a dotted symbol the owner must appear too.
 * `file` says which language: a C file's typed declarations count too.
 */
export function declaresSymbol(text: string, symbol: string, file = ""): boolean {
  const parts = symbol.split(/[.#:]/).filter(Boolean);
  const name = parts.pop();
  if (!name || !/^[\w$]+$/.test(name)) return false;
  // codeLines drops `#` lines, which in C are the macros.
  const cFamily = isCFamily(file);
  const code = cFamily ? withoutComments(file, text) : codeLines(text);
  const owner = parts.pop();
  if (owner && !new RegExp(`\\b${escapeRegExp(owner)}\\b`).test(code)) return false;
  return findSymbolDeclaration(code, name, { cFamily }) !== null;
}

async function readInside(root: string, file: string): Promise<string | undefined> {
  if (/^(?:[A-Za-z]:)?[\\/]/.test(file)) return undefined;
  const abs = path.resolve(root, file);
  if (!abs.startsWith(path.resolve(root) + path.sep)) return undefined;
  try {
    return await readFile(abs, "utf-8");
  } catch {
    return undefined;
  }
}

/** What is at a source location: a file, nothing, or something that is not a file inside the root (a folder, a path outside it). */
function fileAt(root: string, file: string): "file" | "gone" | "other" {
  const abs = path.resolve(root, file);
  if (path.isAbsolute(file) || !abs.startsWith(path.resolve(root) + path.sep)) return "other";
  try {
    return statSync(abs).isFile() ? "file" : "other";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "gone" : "other";
  }
}

/** A YAML file, and a symbol only a resource (`Deployment/web`, not a label such as `CI/CD`) or an environment variable of one has. */
const YAML_FILE = /\.ya?ml$/i;
const RESOURCE_SYMBOL = /^[A-Z]\w*[a-z]\w*\/\S+$/;
const INFRA_SYMBOL = new RegExp(`${RESOURCE_SYMBOL.source}|^[A-Z][A-Z0-9_]*$`);

/** What {@link unreadSourceReason} knows of the build beside the files themselves. */
export interface UnreadSourceContext {
  codebaseRoot: string;
  /** Files the as-built record staged or offered something from: extraction read them, whatever their kind. */
  readFiles?: ReadonlySet<string>;
  /** Files the codebase's `.cbmignore` keeps out of the index, so extraction makes no cards from them, whatever their kind. */
  ignoredFiles?: ReadonlySet<string>;
  /** Source locations (`file#symbol`) of what the plan adds or updates: a delete that names one is a rename, and the code stays. */
  keptLocations?: ReadonlySet<string>;
}

/**
 * Why an element the comparison doesn't show can't be called missing: extraction makes no cards from any of its source
 * files, by the rule extraction itself uses ({@link isExtractedFile}), and at least one is there (#2819). The reason
 * names the files. Undefined when the gap is real, or may be: every file is gone; one is a file extraction reads, or
 * not a file; the element is an operation with a route, which extraction finds by the route whatever file it is
 * sourced to; or a file whose text would name the symbol (code in a language the index reads, a Kubernetes resource)
 * doesn't. A delete is judged the other way round: it is not done when a file still names the symbol, unless the plan
 * gives that same code to another element. A resource (`Deployment/web`) is left for the agent to read, since its kind
 * and its name may be those of two others in the file.
 */
export function unreadSourceReason(element: UnseenCandidate, context: UnreadSourceContext): string | undefined {
  const locations = locationsOf(element);
  if (locations.length === 0) return undefined;
  const { http_method, http_path, method, path: route } = element.attributes ?? {};
  if (element.layer === "api" && element.type === "operation" && (http_method || http_path || method || route)) return undefined;

  const present = new Set<string>();
  const gone = new Set<string>();
  const unnamed: string[] = [];
  for (const { file, symbol } of locations) {
    if ((isExtractedFile(file) && !context.ignoredFiles?.has(file)) || context.readFiles?.has(file)) return undefined;
    const at = fileAt(context.codebaseRoot, file);
    if (at === "other") return undefined;
    (at === "file" ? present : gone).add(file);
    if (at === "gone" || !symbol) continue;
    const { state } = readSymbolInFile(context.codebaseRoot, file, symbol);
    const resource = YAML_FILE.test(file) && RESOURCE_SYMBOL.test(symbol);
    if (element.op === "delete" && state === "names" && !resource && !context.keptLocations?.has(`${file}#${symbol}`)) return undefined;
    if (state !== "lacks") continue;
    const wouldNameIt = SOURCE_EXT.test(file) || INDEXED_EXT.test(file) || (YAML_FILE.test(file) && INFRA_SYMBOL.test(symbol));
    if (element.op !== "delete" && wouldNameIt) return undefined;
    unnamed.push(`${file} doesn't name ${symbol}`);
  }
  if (present.size === 0) return undefined;
  const files = [...present].join(", ");
  const ignored = [...present].filter((file) => isExtractedFile(file));
  const why = [
    ...(ignored.length < present.size ? ["by its rule for source and infrastructure files"] : []),
    ...(ignored.length > 0 ? [`as .cbmignore leaves ${ignored.length < present.size ? ignored.join(", ") : ignored.length > 1 ? "them" : "it"} out of the index`] : []),
  ].join(" and ");
  return (
    `extraction makes no cards from ${files}, ${why}, so ` +
    (element.op === "delete"
      ? `nothing it read shows whether this is gone: read ${files} and check that what it stood for is gone`
      : `the comparison can't show ${element.op === "update" ? "this update" : "it"}: read ${files} and check it against the plan`) +
    (gone.size > 0 ? `. Not there: ${[...gone].join(", ")}` : "") +
    (unnamed.length > 0 ? `. By its text, ${unnamed.join("; ")}` : "")
  );
}

/**
 * Classifies the planned elements verify may not be able to pair. `builtIds` are the ids of the
 * built side: a planned add already built is paired by id and never asked about. Without `since`
 * (the range the build was extracted from) nothing is said to exist unchanged in it.
 */
export async function classifyUnseenElements(
  plan: UnseenCandidate[],
  context: { codebaseRoot: string; since?: string; builtIds: ReadonlySet<string>; /** The recorded rejections, asked by file and symbol. */ rejectionOf?: RejectionLookup }
): Promise<UnseenResult> {
  const byId = new Map<string, UnseenClassification>();
  const unindexed = new Set<string>();
  let note: string | undefined;

  let changes: Awaited<ReturnType<typeof codeChangesSince>> | undefined;
  if (context.since) {
    try {
      changes = await codeChangesSince(context.codebaseRoot, context.since);
    } catch (error) {
      note = `The files changed since ${context.since} could not be listed (${error instanceof Error ? error.message : String(error)}), so code that exists unchanged in the range and the changed files the code index doesn't read are not reported.`;
    }
  }
  const texts = new Map<string, string | undefined>();
  const textOf = async (file: string) => {
    if (!texts.has(file)) texts.set(file, await readInside(context.codebaseRoot, file));
    return texts.get(file);
  };
  /**
   * Whether the code had the symbol before the range: `untouched` when the range left its file
   * alone, `touched` when the file changed too, which says nothing of the symbol itself.
   */
  const declaredBefore = (file: string, symbol: string, text: string): "untouched" | "touched" | null => {
    if (!changes) return null;
    if (!changes.changed.has(file)) return declaresSymbol(text, symbol, file) ? "untouched" : null;
    const before = changes.fileAtBase?.(file);
    return typeof before === "string" && declaresSymbol(before, symbol, file) && declaresSymbol(text, symbol, file) ? "touched" : null;
  };
  /** A rejection that keeps a location's symbol off the cards, while the file still names it: code that is gone stays missing. */
  const rejected = async (locations: Array<{ file: string; symbol?: string }>): Promise<UnseenClassification | null> => {
    for (const l of locations) {
      const rejection = l.symbol ? context.rejectionOf?.(l.file, l.symbol) : undefined;
      const read = rejection ? readSymbolInFile(context.codebaseRoot, l.file, l.symbol!) : undefined;
      if (!rejection || read?.state !== "names") continue;
      return {
        kind: "rejected-card",
        reason:
          `${rejectionStopped(rejection)} its card: ${rejectionText(rejection)}, ${rejectionIsCertain(rejection) ? "so" : "which may be why"} extraction staged nothing for it, whether or not the range changed it. ` +
          `Read the code: if it is this element, ${rejectionRemedy(rejection)}; if it is not an element, drop it from the plan`,
      };
    }
    return null;
  };

  for (const element of plan) {
    if (element.op === "update") continue;
    if (element.op === "add" && context.builtIds.has(element.id)) continue;
    if (element.op === "delete" && !context.builtIds.has(element.id)) continue;
    const locations = locationsOf(element);

    // Files in a language the index doesn't read, that exist: only those are on the list. One that
    // isn't there is not "unseen", it is absent, and the element stays missing.
    const shell = locations.filter((l) => unindexedLanguage(l.file));
    if (shell.length > 0 && shell.length === locations.length) {
      const present = [];
      for (const l of shell) if ((await textOf(l.file)) !== undefined) present.push(l);
      for (const l of present) unindexed.add(l.file);
      if (present.length > 0 || element.op === "delete") {
        const languages = [...new Set(shell.map((l) => unindexedLanguage(l.file)))];
        byId.set(element.id, { kind: "unindexed-language", reason: `its source files are in ${languages.join("/")}: ${UNINDEXED_INSTRUCTION}` });
        continue;
      }
    }

    if (element.op === "delete") {
      if (locations.length === 0) {
        byId.set(element.id, {
          kind: "no-source-reference",
          reason: "no source reference: extraction can't tell whether it still exists. Check in the code that what it stood for is gone",
        });
      }
      continue;
    }

    // A planned add that was not built. A recorded rejection is why, when there is one. Otherwise the
    // code is there only when it was there before the range: one the range wrote that extraction staged
    // no card for is a failure to see, not code that existed.
    const stopped = await rejected(locations);
    if (stopped) {
      byId.set(element.id, stopped);
      continue;
    }
    for (const l of locations) {
      if (!l.symbol) continue;
      const text = await textOf(l.file);
      const before = text === undefined ? null : declaredBefore(l.file, l.symbol, text);
      if (!before) continue;
      byId.set(
        element.id,
        before === "untouched"
          ? {
              kind: "exists-unchanged",
              reason:
                `exists, unchanged in the range: ${l.file} declares ${l.symbol} and the range left the file alone, so extraction staged no ` +
                "card for it. The code is there: check that the element describes it",
            }
          : {
              kind: "existed-before",
              reason:
                `exists from before the range: ${l.file} declares ${l.symbol}, and did before the range. The range changed the file, which says nothing ` +
                "of whether it changed the symbol, and the as-built record has no element for it: check in the code that the element describes it",
            }
      );
      break;
    }
    if (byId.has(element.id)) continue;

    const collectionType = String(element.attributes?.collectionType ?? "").toUpperCase();
    if (element.layer === "data-store" && element.type === "collection" && collectionType && collectionType !== "TABLE") {
      if (!locations.some((l) => /\.(sql|prisma)$/i.test(l.file))) {
        byId.set(element.id, {
          kind: "file-collection",
          reason:
            `a collection that is not a table (${collectionType}), a file say: extraction reads collections from SQL tables and entity ` +
            "classes, so it can't see this one. Check in the code that something reads or writes it; give it the source file and symbol " +
            "that owns its path and verify matches it there",
        });
      }
    }
  }

  const changedUnindexed = changes ? [...changes.changed].filter((f) => unindexedLanguage(f)) : [];
  const unindexedFiles = [...new Set([...unindexed, ...changedUnindexed])].sort();
  return { byId, unindexedFiles, ...(note ? { note } : {}) };
}
