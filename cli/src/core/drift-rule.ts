/**
 * The one rule for code drift, shared by project_status (`codeDrift`) and the CI check
 * (`scripts/dr-model-check.mjs`), which imports this file as it is: Node strips the types, with no
 * build step and nothing installed. So this file imports nothing, and uses no TypeScript that needs
 * compiling (enums, parameter properties). Each runs the git calls made here with the settings of
 * `git-read-config.ts` pinned, so the developer's own settings change nothing read. What each reads its records and model from differs;
 * `cli/tests/unit/core/drift-rule.test.ts` runs both on the same repository and fails when they differ (#2352).
 *
 * - Baseline: the code an as-built landing read. The stamp names it twice: `read_commit` is the
 *   commit the extraction read when that differs from `code_commit`, the commit the branch left the
 *   base at (#2079). Count from `read_commit` when the repository has it, else from `code_commit`,
 *   which the base branch always has.
 * - Large: more than MAX_DRIFT_COMMITS commits touched the code since the baseline.
 */

/** Drift past this many commits since the baseline is large: the model needs reconciling. */
export const MAX_DRIFT_COMMITS = 25;

/** Whether `commits` commits since the baseline is large drift. */
export function isLargeCommitDrift(commits: number): boolean {
  return commits > MAX_DRIFT_COMMITS;
}

/** The commits a stamp can be counted from, best first: `read_commit`, then `code_commit`. */
export function driftBaselineCandidates(stamp: { code_commit?: string; read_commit?: string }): string[] {
  const out: string[] = [];
  for (const commit of [stamp.read_commit, stamp.code_commit]) if (commit && !out.includes(commit)) out.push(commit);
  return out;
}

/** The commit to count from: the first candidate the repository has; undefined when it has none. */
export function driftBaseline(stamp: { code_commit?: string; read_commit?: string }, has: (commit: string) => boolean): string | undefined {
  return driftBaselineCandidates(stamp).find(has);
}

/*
 * What counts (#2447, the decision "what counts as reconciled", 2026-12-14): a verified, landed plan reconciles the
 * files its as-built record covers, and the elements on files its range changed that it didn't touch are leads.
 *
 * - The plan's landing (#2566): where its kept verification record (status `recorded`, purpose `verification`) first
 *   reached the line being measured, on that line's first-parent history since the count's start (firstLanded): the
 *   merge that brought it in, or the commit itself when it is on that line (a squash merge, or the branch being
 *   measured). A later branch that carries a copy of the record, in a flattened commit or a merge, never moves it.
 * - Covered file: a changed file the record names in a source reference, or that the landing point brought in (its
 *   range: the diff against its first parent), and that has not changed since the landing point or since the code the
 *   record read (`scope.codeCommit`). Review-fix and merge commits on the plan's branch come before its landing, so they
 *   don't put a file back. Covered files are listed for the agent: `changedAfterRead` when one changed after the read,
 *   `rangeOnly` when the record names no element on it (its elements are leads to check). Never hidden.
 * - Not credited (#2623): a file on which the plan's record adds an element that never reached the model, while the
 *   element's symbol is in the file. The file counts again; the commits the plan's landing reconciled stay out. The record
 *   is the evidence, so it reads the same for a record of any age. An element reached the model when the model has it, when
 *   a commit since the count's start took it out again (a merge that lost it did not decide that), or when the model has
 *   another element for the same source location, new there since the count's start, that the record doesn't add there too. Each is listed for the agent (RecordedNotInModel), also when its symbol is not found.
 * - Version-only (#2624): a package.json or plugin.json change that only moves its `version` is not drift, neither the
 *   file nor the commit (versionOnlyChange).
 * - Commit count: a commit since the baseline counts when it changed at least one file drift still counts: one that
 *   changed since the baseline, is not covered, and is a file drift reads (a merge, by its diff against its first
 *   parent: what it brought into the line). A commit that changed only covered files, files drift doesn't read, or files
 *   that are back as they were at the baseline, doesn't. A plan that reached a file (named or in its range) and no longer
 *   covers it, because the file changed after it landed, still reconciled it through its landing point: a commit at or
 *   before that point doesn't count for that file (reconciledThrough), so one later edit doesn't bring back the plan's
 *   whole build.
 */

/** A commit since the baseline and the files it changed (a merge: against its first parent). */
export interface DriftCommit {
  sha: string;
  files: string[];
}

/**
 * The git log arguments that list the commits since `from` with the files each changed, as parseDriftLog reads them.
 * The commits are the ones `git rev-list --count from..head -- <paths>` counts; a merge lists its first-parent diff.
 */
export function driftLogArgs(from: string, head: string, paths: string[]): string[] {
  return ["-c", "core.quotePath=false", "log", "--format=%x1e%H", "--name-only", "--no-renames", "--diff-merges=first-parent", `${from}..${head}`, "--", ...paths];
}

/**
 * The git log arguments that list the commits on `head`'s first-parent history since `from` that wrote a record's
 * metadata, for firstLanded: a merge is listed by its diff against its first parent (what it brought into the line), and
 * the side branch's own commits, and a copy of the record a later branch carries, are not on that line.
 */
export function landingLogArgs(from: string, head: string, paths: string[]): string[] {
  return ["-c", "core.quotePath=false", "log", "--format=%x1e%H", "--name-only", "--no-renames", "--first-parent", "--diff-merges=first-parent", `${from}..${head}`, "--", ...paths];
}

/** driftLogArgs' output as commits, each with its files. */
export function parseDriftLog(stdout: string): DriftCommit[] {
  const out: DriftCommit[] = [];
  for (const chunk of stdout.split("\x1e")) {
    const lines = chunk.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    out.push({ sha: lines[0], files: lines.slice(1) });
  }
  return out;
}

/**
 * The oldest commit (of landingLogArgs' commits, newest first) that touched each file: where a record first reached the
 * line, which is its landing (#2566).
 */
export function firstLanded(commits: DriftCommit[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const commit of commits) for (const file of commit.files) out.set(file, commit.sha);
  return out;
}

/** The commits that changed at least one file drift still counts, for that commit (#2447). */
export function driftCommits(commits: DriftCommit[], counts: (file: string, sha: string) => boolean): DriftCommit[] {
  return commits.filter((commit) => commit.files.some((file) => counts(file, commit.sha)));
}

/**
 * Whether a commit counts for a drifted file: not when a plan that reached the file landed at or after it (#2447).
 * `points` maps a file to the landing points of the plans that reached it but no longer cover it; `through` maps a point
 * to the commits since the baseline it contains (git rev-list from..point).
 */
export function reconciledThrough(
  points: ReadonlyMap<string, readonly string[]>,
  through: ReadonlyMap<string, ReadonlySet<string>>
): (file: string, sha: string) => boolean {
  return (file, sha) => (points.get(file) ?? []).some((point) => through.get(point)?.has(sha));
}

/** What a plan says of a file: its record names it, or its landing point brought it in, and what changed it since each. */
export interface PlanReach {
  /** Files the record names in a source reference. */
  named: ReadonlySet<string>;
  /** Files the landing point brought in; undefined when unknown. */
  range?: ReadonlySet<string>;
  /** Files changed since the code the record read; undefined when that commit is not here. */
  sinceRead?: ReadonlySet<string>;
  /** Files changed since the landing point; undefined when unknown. */
  sinceLanding?: ReadonlySet<string>;
}

/**
 * Whether a plan covers a changed file: the record names it or its landing point brought it in, and it is unchanged since
 * the landing point or since the code the record read. Undefined when not; otherwise whether it changed after the read
 * (when known) and whether only the range reaches it.
 */
export function planCovers(file: string, reach: PlanReach): { changedAfterRead: boolean; rangeOnly: boolean } | undefined {
  const named = reach.named.has(file);
  if (!named && !reach.range?.has(file)) return undefined;
  const unchangedSinceRead = !!reach.sinceRead && !reach.sinceRead.has(file);
  const unchangedSinceLanding = !!reach.sinceLanding && !reach.sinceLanding.has(file);
  if (!unchangedSinceRead && !unchangedSinceLanding) return undefined;
  return { changedAfterRead: !!reach.sinceRead?.has(file), rangeOnly: !named };
}

/** Runs git and returns its output; undefined when it failed (a commit that is not here, a file that is not there). */
export type DriftGit = (args: string[]) => Promise<string | undefined>;

/** A manifest a release moves the version of. */
export function isVersionedManifest(file: string): boolean {
  return /(^|\/)(package|plugin)\.json$/.test(file);
}

/** Whether two readings of a manifest differ only in the top-level `version` (#2285, #2624); false when either isn't JSON. */
export function onlyVersionDiffers(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined || before === after) return false;
  const rest = (text: string) => JSON.stringify({ ...JSON.parse(text), version: undefined });
  try {
    return rest(before) === rest(after);
  } catch {
    return false;
  }
}

/** Whether a manifest changed between two commits only in its `version`. An added or deleted one did not. */
export async function versionOnlyChange(git: DriftGit, from: string, to: string, file: string): Promise<boolean> {
  if (!isVersionedManifest(file)) return false;
  return onlyVersionDiffers(await git(["show", `${from}:${file}`]), await git(["show", `${to}:${file}`]));
}

/** The files of `files` that changed between two commits only in their `version`. */
export async function versionOnlyFiles(git: DriftGit, from: string, to: string, files: Iterable<string>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const file of files) if (await versionOnlyChange(git, from, to, file)) out.add(file);
  return out;
}

/** An element an as-built record adds, with the places in the code it names (files from the repository's top). */
export interface RecordedElement {
  id: string;
  locations: Array<{ file: string; symbol?: string }>;
}

/** A plan's kept as-built record, as the rule reads it. */
export interface PlanRecord {
  /** The record's name. */
  name: string;
  /** The name of the plan it verifies. */
  plan: string;
  /** The code the record read (`scope.codeCommit`). */
  codeCommit: string;
  /** Where the record first reached the line being measured (firstLanded); undefined when not since the count's start. */
  landing?: string;
  /** Every file the record names in a source reference. */
  named: ReadonlySet<string>;
  /** The files of its range the record read, when it was limited to some (`scope.limitedTo`, #2444): it covers no other. */
  limitedTo?: ReadonlySet<string>;
  /** The elements it adds. */
  adds: RecordedElement[];
  /** The elements it deletes. */
  deletes: string[];
  /** When the record was last written (its `modified`): a kept rule judges it only when decided since. */
  modified?: string;
  /** What became of the files of its range (recordedFiles); absent when the record doesn't say. */
  files?: RecordedFiles;
}

/**
 * What a record says became of the files of its range (#2695), as extraction.json's `files` holds it. The range's other
 * files were read and every card on them decided. A record without it doesn't say: unknown, never all decided.
 */
export interface RecordedFiles {
  /** The files with cards the run left open, each with their symbols. */
  undecided: Array<{ file: string; symbols: string[] }>;
  /** The files the run read nothing from. */
  notRead: string[];
  /** The commit the range starts at (extraction.json's `base`): with the record's codeCommit, it says which files the range has. */
  base?: string;
}

/** What a record's extraction.json says of its range's files; undefined when it says nothing (an older record) or can't be read. */
export function recordedFiles(json: string | undefined): RecordedFiles | undefined {
  if (!json) return undefined;
  try {
    const { files, base } = JSON.parse(json) as { files?: Partial<RecordedFiles>; base?: unknown };
    if (!Array.isArray(files?.undecided) || !Array.isArray(files.notRead)) return undefined;
    return {
      undecided: files.undecided.filter((entry) => typeof entry?.file === "string" && Array.isArray(entry.symbols)),
      notRead: files.notRead,
      ...(typeof base === "string" && /^[0-9a-f]{7,40}$/.test(base) ? { base } : {}),
    };
  } catch {
    return undefined;
  }
}

/** A kept rule that one symbol of one file is not an element (#2695), and when that was decided. */
export interface NotElementRule {
  file: string;
  symbol: string;
  at: string;
}

/**
 * The rules of extraction-rules.yaml that say exactly one symbol of one file is not an element, as `reject` with
 * `keep: true` writes them, read without a parser (the CI script has nothing installed). A rule with any other condition,
 * an undated one, or one written in another YAML form is left out by both readers: what it covers stays listed.
 */
export function notElementRules(yaml: string | undefined): NotElementRule[] {
  const out: NotElementRule[] = [];
  const text = (yaml ?? "").replace(/\r\n/g, "\n");
  // The rules are the list's own items: a deeper "- " is a list in a rule, or a line of its reason.
  const [, list = "", item = ""] = /^rules:[^\n]*\n((?: *(?:#[^\n]*)?\n)*( *)- [\s\S]*)/m.exec(text) ?? [];
  for (const rule of list.split(new RegExp(`^(?=${item}- )`, "m")).filter((part) => part.startsWith(`${item}- `))) {
    const fields = new Map<string, string | undefined>();
    const lines = rule.replace("-", " ").split("\n");
    const indentOf = (line: string) => /^ */.exec(line)![0].length;
    const top = indentOf(lines[0]);
    let section = "";
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim() || /^ *#/.test(lines[i])) continue;
      const indent = indentOf(lines[i]);
      if (indent < top) break; // past the list
      const [, key = lines[i], value] = /^ *([A-Za-z0-9]+):(?: +(\S.*))?$/.exec(lines[i]) ?? [];
      if (indent === top) section = key;
      const name = indent === top ? key : `${section}.${key}`;
      if (value === undefined) {
        fields.set(name, undefined);
        continue;
      }
      const scalar = [/^["']/.test(value) ? value : value.replace(/ +#.*$/, "")];
      while (i + 1 < lines.length && lines[i + 1].trim() && indentOf(lines[i + 1]) > indent) scalar.push(lines[++i]);
      fields.set(name, yamlScalar(scalar));
    }
    const where = [...fields.keys()].filter((name) => name.startsWith("where."));
    const [file, symbol, at] = [fields.get("where.file"), exactSymbol(fields.get("where.symbol")), fields.get("decided.at")];
    if (fields.get("as") === "none" && where.length === 2 && file && symbol && /^\d{4}-\d\d-\d\d/.test(at ?? "")) out.push({ file, symbol, at: at! });
  }
  return out;
}

/** The symbol a pattern matches when it matches only that one (`^Class\\.method$`); undefined for any other pattern. */
export function exactSymbol(pattern: string | undefined): string | undefined {
  const inner = /^\^(.+)\$$/s.exec(pattern ?? "")?.[1];
  // A `{id}` written unescaped is literal text too: a route rule written by hand spells it that way.
  if (!inner || /[.*+?^${}()|[\]\\]/.test(inner.replace(/\\[^A-Za-z0-9]|\{[A-Za-z_]\w*\}/g, ""))) return undefined;
  return inner.replace(/\\(.)/gs, "$1");
}

/**
 * A `METHOD /path` symbol with its parameters unnamed (`{id}`, `:id`) and no trailing slash; null for any other symbol.
 * A `:` inside a segment (`/files:batch`) is part of the path, so two such routes stay apart (#2930).
 */
export function unnamedRoute(symbol: string): string | null {
  const route = /^([A-Z]+) (\/\S*)$/.exec(symbol);
  return route && `${route[1]} ${route[2].replace(/\{[^}]*\}/g, "{}").replace(/(?<![\w}]):[A-Za-z_]\w*/g, "{}").replace(/\/+$/, "") || "/"}`;
}

/**
 * Whether a kept rule, decided since the record was written, says the symbol is not an element. A later record that names
 * the symbol again was made knowing the code as it is then, so it wins over the rule and the symbol is listed.
 */
function judgedSince(rules: readonly NotElementRule[], record: PlanRecord, file: string, symbol: string | undefined): boolean {
  const written = Date.parse(record.modified ?? "");
  const route = symbol === undefined ? null : unnamedRoute(symbol);
  return rules.some((rule) => rule.file === file && (rule.symbol === symbol || (route !== null && unnamedRoute(rule.symbol) === route)) && Date.parse(rule.at) >= written);
}

/** What the rule asks of the model: its element ids, and the ids at each source location (sourceKey). */
export interface ModelIndex {
  ids: ReadonlySet<string>;
  sources: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The index of elements given with the places in the code they name. */
export function indexModel(elements: Iterable<RecordedElement>): ModelIndex {
  const ids = new Set<string>();
  const sources = new Map<string, Set<string>>();
  for (const { id, locations } of elements) {
    ids.add(id);
    for (const { file, symbol } of locations) {
      const key = sourceKey(file, symbol);
      sources.set(key, (sources.get(key) ?? new Set()).add(id));
    }
  }
  return { ids, sources };
}

/** A source location as ModelIndex.sources holds it; with no symbol, the whole file. */
export function sourceKey(file: string, symbol?: string): string {
  return `${file}#${symbol ?? ""}`;
}

/** A route's key with its parameters unnamed and no trailing slash, as core/code-matcher.ts routeKey reads it (this file imports nothing); null for no route. */
function routeSource(key: string): string | null {
  const route = /^(.*?#[A-Z]+) (\/\S*)$/.exec(key);
  return route && `${route[1]} ${route[2].replace(/\{[^}]*\}|:[A-Za-z_]\w*/g, "{}").replace(/\/+$/, "") || "/"}`;
}

/** Whether a source is there; a route also under another spelling: a card says `GET /a/{id}` where an element says `GET /a/:id`. */
function hasSource(sources: ReadonlyMap<string, unknown>, key: string): boolean {
  if (sources.has(key)) return true;
  const route = routeSource(key);
  return route !== null && [...sources.keys()].some((source) => routeSource(source) === route);
}

/** A changed file a verified, landed plan covers (#2025, #2447): the plan, and what the agent should check of it. */
export interface PlanCoverage {
  plan: string;
  /** The file changed after the code the record read, before the plan landed (a review fix, a merge): covered, for the agent to check. */
  changedAfterRead: boolean;
  /** The plan's range changed it but its record names no element on it: the elements sourced there are leads to check. */
  rangeOnly: boolean;
  /** Whether the record's run read the file as it is now (#2695): with rangeOnly, true is "read, adds nothing" and false "nobody read it". Absent when the record doesn't say. */
  read?: boolean;
}

/** A symbol a landed plan's as-built record left undecided (#2695), for the agent to read and decide. */
export interface LeftUndecided {
  file: string;
  symbol: string;
  plan: string;
  record: string;
}

/** An element a plan's as-built record adds on a file, that never reached the model (#2623), for the agent to read. */
export interface RecordedNotInModel {
  id: string;
  file: string;
  /** The symbols of the file the record gives it: what a kept `reject` names when it is not an element (#2695). Absent when it names the whole file. */
  symbols?: string[];
  plan: string;
  record: string;
  /** The file's text no longer has the element's symbol by name: it is listed, and doesn't hold back the file's credit. */
  symbolNotFound?: true;
  /** Git could not say whether the model had it since the count's start (a time limit, say): listed, and doesn't hold the credit back. */
  historyNotRead?: true;
}

export interface RecordsCoverage {
  covered: Map<string, PlanCoverage>;
  /** A file a plan reached but no longer covers, to the landing points that reconciled it through (reconciledThrough). */
  reached: Map<string, string[]>;
  recordedNotInModel: RecordedNotInModel[];
  leftUndecided: LeftUndecided[];
}

/** Where the rule measures, and the kept rules that say what is not an element. */
export interface DriftOptions {
  modelDir: string;
  from: string;
  head: string;
  notElements?: readonly NotElementRule[];
}

/**
 * Whether the file's text has the element's symbol: a test's own title, or the last part of a name as a whole word. Read
 * as text, so it is evidence, not proof (a title built from two strings is not found; a name in a comment is).
 */
function hasSymbol(text: string | undefined, symbol: string | undefined): boolean {
  if (text === undefined) return false;
  if (!symbol) return true;
  const plain = (value: string) => value.replace(/\\/g, "");
  const title = symbol.split(" > ").pop()!;
  if (/\s/.test(title)) return plain(text).includes(plain(title));
  const name = escaped(title.split(".").pop()!);
  return name !== "" && new RegExp(`(?<![\\p{L}\\p{N}_$])${name}(?![\\p{L}\\p{N}_$])`, "u").test(text);
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/**
 * What the model's history since `from` says of ids it lacks at `head`: the ones whose newest commit took them out. An id
 * whose newest commit added it was lost in a merge, which shows no diff here. Undefined when git could not say.
 */
async function takenOut(git: DriftGit, ids: string[], options: { modelDir: string; from: string; head: string }): Promise<Set<string> | undefined> {
  // --full-history: a side branch that left the model file as it found it is still where an element came and went. No
  // filter by id: matching many ids costs git more than the whole diff, and past a few hundred it refuses the pattern.
  const log = await git(["log", "-p", "-U0", "--no-color", "--no-textconv", "--format=%x1e%H", "--full-history", "--topo-order", `${options.from}..${options.head}`, "--", options.modelDir]);
  if (log === undefined) return undefined;
  const wanted = new Set(ids);
  const last = new Map<string, boolean>();
  for (const commit of log.split("\x1e").slice(1)) {
    const here = new Map<string, boolean>();
    for (const [, sign, id] of commit.matchAll(/^([+-])([^\s:]+):/gm)) if (wanted.has(id)) here.set(id, sign === "+" || here.get(id) === true);
    for (const [id, added] of here) if (!last.has(id)) last.set(id, added);
  }
  return new Set([...last].filter(([, added]) => !added).map(([id]) => id));
}

/** What a YAML scalar says, given its lines: plain, quoted, or folded over several. */
function yamlScalar(lines: string[]): string {
  const [first, ...rest] = lines.map((line) => line.trim());
  if (/^[>|][-+]?$/.test(first)) return rest.join(" ");
  if (first.startsWith('"')) {
    // a line that ends in a backslash joins the next with no space; the next may open with an escaped space
    const joined = rest.reduce((text, line) => (/(^|[^\\])(\\\\)*\\$/.test(text) ? text.slice(0, -1) + line.replace(/^\\ /, " ") : `${text} ${line}`), first);
    try {
      return JSON.parse(joined);
    } catch {
      return joined.slice(1, -1);
    }
  }
  const text = [first, ...rest].join(" ");
  return text.startsWith("'") ? text.slice(1, -1).replace(/''/g, "'") : text;
}

/** The value on a YAML line, unquoted. */
export function yamlValue(text: string): string {
  return yamlScalar([text]);
}

/**
 * The source locations in a piece of YAML, read without a parser (the CI script has nothing installed): each run of
 * `file:` and `symbol:` keys, in either order.
 */
export function yamlLocations(yaml: string): Array<{ file: string; symbol?: string }> {
  const out: Array<{ file?: string; symbol?: string }> = [];
  const lines = yaml.split(/\r?\n/);
  let open: { file?: string; symbol?: string } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const match = /^([ \t]*)(-[ \t]+)?(file|symbol):[ \t]*(\S.*)$/.exec(lines[i]);
    if (!match) {
      open = undefined;
      continue;
    }
    const [, indent, dash = "", key, value] = match;
    const folded = [value];
    while (i + 1 < lines.length && lines[i + 1].trim() && /^[ \t]*/.exec(lines[i + 1])![0].length > indent.length + dash.length) folded.push(lines[++i]);
    if (!open || dash || key in open) out.push((open = {}));
    const said = yamlScalar(folded);
    // as project_status reads a path: no leading ./, forward slashes
    open[key as "file" | "symbol"] = key === "file" ? said.replace(/\\/g, "/").replace(/^\.\//, "") : said;
  }
  return out.filter((location): location is { file: string; symbol?: string } => location.file !== undefined);
}

/**
 * The source locations of the entries of `ids` in the model at a commit. An id it lacks is left out; undefined when git
 * could not say. The files named for the elements' types are read
 * first, the others only for an id not found there.
 */
async function locationsAt(git: DriftGit, ids: string[], commit: string, modelDir: string): Promise<Map<string, Array<{ file: string; symbol?: string }>> | undefined> {
  const out = new Map<string, Array<{ file: string; symbol?: string }>>();
  if (ids.length === 0) return out;
  const tree = await git(["ls-tree", "-r", "-z", "--name-only", commit, "--", modelDir]);
  if (tree === undefined) return undefined;
  const all = tree.split("\0").filter((file) => file.endsWith(".yaml"));
  const types = new Set(ids.map((id) => id.split(".")[1]));
  const own = (file: string) => types.has(file.split("/").pop()!.replace(/\.yaml$/, "").replace(/[-_]/g, ""));
  const wanted = new Set(ids);
  for (const file of [...all.filter(own), ...all.filter((file) => !own(file))]) {
    if (out.size === wanted.size) break;
    const text = await git(["show", `${commit}:${file}`]);
    if (text === undefined) return undefined;
    for (const entry of text.split(/^(?=[^\s#])/m)) {
      const id = /^([^\s:]+):\s*$/.exec(entry.split("\n", 1)[0])?.[1];
      if (id && wanted.has(id)) out.set(id, yamlLocations(entry));
    }
  }
  return out;
}

/** The elements landed records add that never reached the model (#2623), one entry per file each names, less those a kept rule decided since are none (#2695). */
export async function elementsNotInModel(
  git: DriftGit,
  records: readonly PlanRecord[],
  model: ModelIndex,
  options: DriftOptions
): Promise<RecordedNotInModel[]> {
  const deleted = new Set(records.flatMap((record) => (record.landing ? record.deletes : [])));
  // For each element the model lacks, the elements it has for the same code: this one renamed, or merged into it, unless
  // the record adds both there (then only one landed).
  const missing: Array<{ record: PlanRecord; element: RecordedElement; others: Array<{ id: string; at: RecordedElement["locations"][number] }> }> = [];
  for (const record of records) {
    if (!record.landing) continue; // landed before the count's start: the baseline accounts for it
    const recorded = indexModel(record.adds);
    for (const element of record.adds) {
      if (element.locations.length === 0 || model.ids.has(element.id) || deleted.has(element.id)) continue;
      if (element.locations.every((at) => judgedSince(options.notElements ?? [], record, at.file, at.symbol))) continue;
      const others = element.locations.flatMap((at) => {
        const key = sourceKey(at.file, at.symbol);
        return [...(model.sources.get(key) ?? [])].filter((id) => !recorded.sources.get(key)?.has(id)).map((id) => ({ id, at }));
      });
      missing.push({ record, element, others });
    }
  }
  if (missing.length === 0) return [];
  // One the model already had for that code when the count started is not the new element under another name. The model
  // names files from the project's folder, a location here from the repository's top.
  const before = await locationsAt(git, [...new Set(missing.flatMap((m) => m.others.map((o) => o.id)))], options.from, options.modelDir);
  const had = (id: string, at: { file: string; symbol?: string }) =>
    (before?.get(id) ?? []).some((l) => (at.file === l.file || at.file.endsWith(`/${l.file}`)) && at.symbol === l.symbol);
  const left = missing.filter(({ others }) => others.length === 0 || (before ? others.every(({ id, at }) => had(id, at)) : true));
  if (left.length === 0) return [];
  const out = await takenOut(git, [...new Set(left.map(({ element }) => element.id))], options);
  const entries: RecordedNotInModel[] = [];
  const texts = new Map<string, string | undefined>();
  for (const { record, element, others } of left) {
    if (out?.has(element.id)) continue;
    const read = out !== undefined && (before !== undefined || others.length === 0);
    const seen = new Set<string>();
    for (const { file } of element.locations) {
      if (seen.has(file)) continue;
      seen.add(file);
      if (!texts.has(file)) texts.set(file, await git(["show", `${options.head}:${file}`]));
      const found = element.locations.some((l) => l.file === file && hasSymbol(texts.get(file), l.symbol));
      const symbols = [...new Set(element.locations.flatMap((l) => (l.file === file && l.symbol ? [l.symbol] : [])))];
      entries.push({
        id: element.id,
        file,
        ...(symbols.length > 0 ? { symbols } : {}),
        plan: record.plan,
        record: record.name,
        ...(found ? {} : { symbolNotFound: true as const }),
        ...(read ? {} : { historyNotRead: true as const }),
      });
    }
  }
  return entries;
}

/** The files that recorded elements keep from being credited: those whose text still has the element's symbol. */
export function filesNotCredited(entries: Iterable<RecordedNotInModel>): Set<string> {
  return new Set([...entries].filter((entry) => !entry.symbolNotFound && !entry.historyNotRead).map((entry) => entry.file));
}

/**
 * The symbols landed records left undecided (#2695) that nothing settled since: not an element's in the model, not one the
 * record itself adds (elementsNotInModel says those), not judged by a kept rule since, and still in the code when the file
 * changed after the read.
 */
async function symbolsLeftUndecided(git: DriftGit, records: readonly PlanRecord[], model: ModelIndex, options: DriftOptions): Promise<LeftUndecided[]> {
  const out = new Map<string, LeftUndecided>();
  for (const record of records) {
    if (!record.landing) continue; // landed before the count's start: the baseline accounts for it
    if (!record.files?.undecided.length) continue;
    const added = indexModel(record.adds).sources;
    // Undefined when the clone lacks the commit the record read (a squash merge leaves it out): any file may differ then.
    const changed = (await git(["diff", "--name-only", "--no-renames", "-z", record.codeCommit, options.head, "--"]))?.split("\0");
    for (const { file, symbols } of record.files.undecided) {
      if (record.limitedTo && !record.limitedTo.has(file)) continue;
      let left = symbols.filter((symbol) => {
        const key = sourceKey(file, symbol);
        return !hasSource(model.sources, key) && !hasSource(added, key) && !judgedSince(options.notElements ?? [], record, file, symbol);
      });
      if (left.length > 0 && (!changed || changed.includes(file))) {
        const text = await git(["show", `${options.head}:${file}`]);
        const gone = text === undefined && (await git(["ls-tree", "--name-only", options.head, "--", file])) === "";
        // A test's title or a route is not always in the text as it is written, so one not found there is still listed.
        left = left.filter((symbol) => !gone && (text === undefined || /\s/.test(symbol) || hasSymbol(text, symbol)));
      }
      for (const symbol of left) {
        const key = sourceKey(file, symbol);
        if (!out.has(key)) out.set(key, { file, symbol, plan: record.plan, record: record.name });
      }
    }
  }
  return [...out.values()];
}

/**
 * What the records cover of the changed `files`, measured at `head`: the rule above, for each record in turn. A file
 * with a recorded element still in its code and not in the model, or with symbols a record left undecided, is reached,
 * never covered, whichever plan reached it.
 */
export async function coveredByRecords(
  git: DriftGit,
  records: readonly PlanRecord[],
  files: Iterable<string>,
  model: ModelIndex,
  options: DriftOptions
): Promise<RecordsCoverage> {
  const covered = new Map<string, PlanCoverage>();
  const reached = new Map<string, string[]>();
  const wanted = [...files];
  const diff = async (from: string, to: string, paths: string[] = []) => {
    const out = await git(["diff", "--name-only", "--no-renames", "-z", from, to, "--", ...paths]);
    return out === undefined ? undefined : new Set(out.split("\0").filter(Boolean));
  };
  // One order for both readers, whichever way each lists its records: they name the same plan for a file.
  const ordered = [...records].sort((a, b) => (`${a.plan}\0${a.name}\0${a.codeCommit}` < `${b.plan}\0${b.name}\0${b.codeCommit}` ? -1 : 1));
  const recordedNotInModel = await elementsNotInModel(git, ordered, model, options);
  const leftUndecided = await symbolsLeftUndecided(git, ordered, model, options);
  const held = filesNotCredited(recordedNotInModel);
  for (const { file } of leftUndecided) held.add(file);
  const toCheck = (c: PlanCoverage) => Number(c.rangeOnly) * 4 + Number(c.changedAfterRead) * 2 + Number(c.read === false);
  for (const record of ordered) {
    const { landing, limitedTo } = record;
    const within = (set: ReadonlySet<string>) => (limitedTo ? new Set([...set].filter((f) => limitedTo.has(f))) : set);
    const named = within(record.named);
    const landed = landing ? await diff(`${landing}^`, landing) : undefined;
    const range = landed && within(landed);
    const candidates = wanted.filter((file) => named.has(file) || range?.has(file));
    if (candidates.length === 0) continue;
    const sinceRead = await diff(record.codeCommit, options.head, candidates);
    const sinceLanding = landing ? await diff(landing, options.head, candidates) : undefined;
    // The files the record's own range has: of the others, its landing may have brought in, it says nothing.
    const ranged = record.files?.base ? await diff(record.files.base, record.codeCommit, candidates) : undefined;
    const notRead = new Set(record.files?.notRead);
    for (const file of candidates) {
      const covers = held.has(file) ? undefined : planCovers(file, { named, range, sinceRead, sinceLanding });
      const known = covered.get(file);
      if (covers) {
        // The plan that says most of the file: one that names it, read as it is now, before one whose landing brought it in.
        const says = !!ranged?.has(file) && !!sinceRead && !sinceRead.has(file);
        const coverage = { plan: record.plan, ...covers, ...(says ? { read: !notRead.has(file) } : {}) };
        if (!known || toCheck(coverage) < toCheck(known)) covered.set(file, coverage);
      } else if (landing) reached.set(file, [...(reached.get(file) ?? []), landing]);
    }
  }
  for (const file of covered.keys()) reached.delete(file);
  return { covered, reached, recordedNotInModel, leftUndecided };
}

/**
 * The commits less what they only moved the version of (#2624): the manifest leaves the commit's files, and a commit with
 * nothing else leaves the list. One git call finds the changes whose every line names a version, and only those are read.
 */
export async function withoutVersionBumps(git: DriftGit, commits: DriftCommit[], from: string, head: string): Promise<DriftCommit[]> {
  const manifests = [...new Set(commits.flatMap((commit) => commit.files))].filter(isVersionedManifest);
  if (manifests.length === 0) return commits;
  const log = await git(["-c", "core.quotePath=false", "log", "-p", "-U0", "--no-color", "--no-textconv", "--no-renames", "--no-prefix", "--format=%x1e%H", "--diff-merges=first-parent", `${from}..${head}`, "--", ...manifests]);
  const likely = new Map<string, string[]>();
  for (const chunk of (log ?? "").split("\x1e").slice(1)) {
    const [head, ...diffs] = chunk.split(/^diff --git /m);
    for (const diff of diffs) {
      const file = /^\+\+\+ (.+?)\t?$/m.exec(diff)?.[1];
      const changed: string[] = diff.slice(Math.max(diff.indexOf("\n@@"), 0)).match(/^[+-].*$/gm) ?? [];
      // a line taken out and put back the same is only the newline at the file's end
      const lines = changed.filter((line) => !changed.includes(`${line[0] === "+" ? "-" : "+"}${line.slice(1)}`));
      if (file && lines.length > 0 && lines.every((line) => line.includes('"version"'))) likely.set(head.trim(), [...(likely.get(head.trim()) ?? []), file]);
    }
  }
  const out: DriftCommit[] = [];
  for (const commit of commits) {
    const bumped = await versionOnlyFiles(git, `${commit.sha}^`, commit.sha, likely.get(commit.sha) ?? []);
    const files = commit.files.filter((file) => !bumped.has(file));
    if (bumped.size === 0 || files.length > 0) out.push({ ...commit, files });
  }
  return out;
}

/** The commits since `from` that changed a file drift counts (`drifted`), less those a plan's landing reconciled for that file. */
export async function countDriftCommits(
  git: DriftGit,
  commits: DriftCommit[],
  drifted: ReadonlySet<string>,
  reached: ReadonlyMap<string, readonly string[]>,
  from: string
): Promise<DriftCommit[]> {
  const through = new Map<string, Set<string>>();
  for (const point of new Set([...reached.values()].flat())) {
    const out = await git(["rev-list", `${from}..${point}`]);
    if (out !== undefined) through.set(point, new Set(out.split("\n").filter(Boolean)));
  }
  const reconciled = reconciledThrough(reached, through);
  return driftCommits(commits, (file, sha) => drifted.has(file) && !reconciled(file, sha));
}
