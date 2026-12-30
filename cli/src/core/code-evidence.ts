/**
 * What the code shows for a plan (#1465): changeset_verify with `against: {code: true}`.
 *
 * A plan that has landed has nothing left to compare an extraction with: extraction stages only what
 * differs from the model, and the plan's elements are in the model now. So the plan is read against
 * the code graph directly. For each planned element that names code, whether the code has that symbol
 * (in its file, or by name elsewhere: it may have moved); for each planned link, whether the code
 * calls from one end's symbol to the other's, directly or through other symbols. It is evidence, never
 * a verdict: the agent reads it and decides what the plan and the code say together.
 */

import type { Plan, PlannedElementChange, VerifyElement } from "./changeset-verify.js";
import { elementLocations, renamedTitleCandidates, testTitleFound, testTitleMatches } from "./code-matcher.js";
import type { ExtractionCoverage } from "./extraction-observability.js";
import type { SymbolInFile } from "./symbol-in-file.js";
import type { StaleLocation } from "./source-reference-adoption.js";
import { codeEvidenceInterpret, type VerifyInterpret } from "./verify-interpret.js";

export interface CodeSite {
  file: string;
  symbol: string;
}

/** Where the code graph holds a symbol; the analyzer's answer, see SymbolHit. */
export interface CodeSymbolHit {
  exact: { file: string; symbol: string; line: number | null } | null;
  elsewhere: string[];
  /** The symbol isn't in its file and the graph holds no code for that file (a configuration file's top-level keys): not an answer. */
  fileHoldsNoCode?: boolean;
}

/** What the code graph can be asked. Implemented by the analyzer. */
export interface CodeProbe {
  symbols(sites: CodeSite[]): Promise<CodeSymbolHit[]>;
  /** What the site's file itself says, asked when the graph doesn't hold the symbol there (#2371): the graph has no node for every declaration. */
  inFile(site: CodeSite): SymbolInFile;
  paths(pairs: Array<{ from: CodeSite; to: CodeSite }>): Promise<Array<string[] | null>>;
  /**
   * The titles of the test cases and suites in each of these files, for the files the analyzer read
   * as test files (a file it didn't read has no entry). A test case is not a node in the code graph,
   * so a test sketch is looked up here, by file and title.
   */
  testTitles?(files: string[]): Promise<Record<string, { cases: string[]; suites: string[] }>>;
  /**
   * What each test case in these files calls in production code, from the graph's call edges and the
   * test text (#2398): the case's title, the symbol it calls and that symbol's file, and the line of the call.
   */
  testCalls?(files: string[]): Promise<Array<{ file: string; title: string; callee: string; calleeQn: string; calleeFile: string | null; line: number | null; by: "byName" | "byLine" | "byFile" }>>;
}

/** Why a planned element can't be looked up in the code graph: the reasons the compact answer groups the unchecked by (#2458). */
export type ElementNotCheckedKind = "noSourceFile" | "noSymbol" | "notIndexed" | "fileNotRead" | "configFile" | "testTitleMissing" | "testFileNotRead" | "staleIndex";
/** Why a planned link can't be looked up as a call path. */
export type LinkNotCheckedKind = "testCase" | "noSymbolEnd" | "notIndexed" | "notACall" | "hook" | "staleIndex";

export interface CodeElementEvidence {
  planned: string;
  op: PlannedElementChange["op"];
  /** What was looked for. */
  site: CodeSite;
  /** found: in its own file. elsewhere: not there, but the name is in other files. absent: its file was read and does not name it (or is gone), and the graph has it nowhere. */
  found: "found" | "elsewhere" | "absent";
  line?: number | null;
  /** For elsewhere: the places with the same name. */
  candidates?: string[];
}

export interface CodeLinkEvidence {
  planned: { source: string; predicate: string; target: string; op: "add" | "delete" };
  /** direct: the source's symbol calls the target's. throughCalls: a path of calls joins them. none: no path found. */
  reach: "direct" | "throughCalls" | "none";
  path?: string[];
  /** For a test case's call (a `tests` link): the line of the call in the test file, when the graph gave one. */
  line?: number | null;
}

export interface CodeEvidenceReport {
  against: { kind: "code"; label: string };
  planned: { label: string; elements: number; relationships: number };
  elements: CodeElementEvidence[];
  /** Planned elements the code can't be asked about: no source file and symbol, or a test sketch the test file's titles don't confirm. */
  elementsNotChecked: Array<{ planned: string; op: PlannedElementChange["op"]; /** Why it can't be looked up, as a kind the compact answer groups by (#2458). */ kind: ElementNotCheckedKind; reason: string; /** The files its source reference names, to read. */ files?: string[]; /** A planned test sketch whose title the file no longer has: the titles there no planned sketch names that it may have been renamed to, as codebase_verify's `renamed_to`. */ renamedTo?: Array<{ file: string; symbol: string; why: "near" | "only-unpaired" }> }>;
  /**
   * The not-checked elements by the file to read for them (#1965): a change to configuration the code
   * graph doesn't hold (Ansible, workflow files, YAML) lands here, one entry per file, so the check is
   * a read of each file against its elements. Reading is the check; a tool that can't look something up
   * never counts it as absent or as drift. `noSourceFile` holds the ids that name no file at all.
   */
  toRead?: Array<{ file: string; elements: string[] }>;
  noSourceFile?: string[];
  relationships: CodeLinkEvidence[];
  /** Planned links with an end the code can't be asked about. */
  relationshipsNotChecked: Array<{ planned: { source: string; predicate: string; target: string; op: "add" | "delete" }; /** Why it can't be looked up, as a kind the compact answer groups by (#2458); `variant` tells apart reasons one kind has several of. */ kind: LinkNotCheckedKind; variant?: string; reason: string }>;
  /** Source locations of the plan's elements the code does not confirm, one per location (#2744): an element found at another of its locations still has them. */
  sourceReferences?: { stale: StaleLocation[]; next: string };
  summary: {
    elements: { found: number; elsewhere: number; absent: number; notChecked: number };
    relationships: { direct: number; throughCalls: number; none: number; notChecked: number };
  };
  note: string;
  /**
   * Set when the index holds source files as they were, not as they are (#2597). Items whose symbol is in such a file are not looked
   * up: they are in the not-checked lists with kind `staleIndex`, never counted as missing. Stale files the plan doesn't name change
   * nothing about the answer and are only named here, with the call that refreshes the index.
   */
  staleIndex?: StaleIndexReport;
  /** What the lookups are, that the judgement is the agent's, and how to start (verify-interpret.ts). */
  interpret: VerifyInterpret;
}

/** The stale files of an index, as the plan meets them: the ones its items name apart from the rest, and the call that refreshes. */
export interface StaleIndexReport {
  /** The call that re-indexes: after it, this call reads the files as they are now. */
  refresh: string;
  /** Stale source files in all. */
  total: number;
  /** The stale files the plan's elements and links name: what the index says of items in them is not confirmed. */
  inPlan: { total: number; first: string[] };
  /** The stale files no item of the plan names: they don't change this answer. */
  outsidePlan: { total: number; first: string[] };
  note: string;
}

/** Files named in a stale-index report before the rest are counted. */
const STALE_FILES_SHOWN = 10;

export const CODE_EVIDENCE_NOTE =
  "This is what the code shows for the plan, not a verdict: the plan is read against the code graph as it is now, so a plan that has " +
  "already landed can be checked. found: the symbol is in the code (a planned delete that is found is still there). elsewhere: it is " +
  "not in its file, but the name is in the other files listed (it may have moved: check). absent: its file was read and does not name " +
  "the symbol (or is gone), and the graph has it nowhere else. The graph does not hold every declaration (a file-level constant, say): a symbol " +
  "it lacks while the file names it is not checked (notIndexed), never absent, and neither is a link with such an end. " +
  "For a link, direct is a call from one end's symbol to the other's, throughCalls a path of calls between them (read it: an incidental " +
  "call is a path too), none no path found. The code graph sees calls, not intent: a link that is not about calls (a goal, an " +
  "ownership, a data flow) can read none and be right; one no code edge maps to (a JSX render) is listed as not checked instead. Read the code for any you are unsure of.";

/** A planned test sketch: its source symbol is a test's title (`describe > it`), not a code symbol. */
/** Test files whose cases are read from their text. */
const JS_TEST_FILE = /\.[cm]?[jt]sx?$/;
const isTestSketch = (e: { layer: string; type: string } | undefined) => e?.layer === "testing" && e.type === "testcasesketch";

/** The call a test case makes to the tested end's symbol (#2398), by the case's title and the callee's name and file. */
function findTestCall(
  rel: { source: string; target: string },
  sketchId: string,
  sitesOf: (id: string) => CodeSite[],
  calls: Array<{ file: string; title: string; callee: string; calleeQn: string; calleeFile: string | null; line: number | null; by: "byName" | "byLine" | "byFile" }>
): { case: string; callee: string; line: number | null } | null {
  const other = sketchId === rel.source ? rel.target : rel.source;
  for (const s of sitesOf(sketchId)) {
    for (const t of sitesOf(other)) {
      // The callee's own qualified name ends with the symbol (`Foo.run`, not another class's `run`), in the file the link names; a call given to the case by the file alone says nothing of this case.
      const hit = calls.find(
        (c) => c.by !== "byFile" && c.file === s.file && (c.title === s.symbol || testTitleMatches(s.symbol, c.title) !== null) && c.calleeFile === t.file && (c.calleeQn === t.symbol || c.calleeQn.endsWith(`.${t.symbol}`))
      );
      if (hit) return { case: `${s.file} > ${hit.title}`, callee: `${t.file}#${t.symbol}`, line: hit.line };
    }
  }
  return null;
}

/** The most sites of one end of a link tried for a call path: each pair is a graph walk. */
const MAX_LINK_SITES = 3;

export interface CodeEvidenceOptions {
  /**
   * The element as the model has it (the plan's projected graph), by id: for an update, its base,
   * whose locations count as the update's own (the one matcher merges them, #2351); for a link's end
   * the plan doesn't change, the element itself.
   */
  lookup?: (id: string) => VerifyElement | undefined;
  /**
   * What extraction can see (the same table changeset_verify against an as-built reads, #2102): a link
   * no code edge turns into (a JSX render is not a call, so `composes` between components) can't be
   * looked up as a call path, so it is not checked rather than read as reach `none`.
   */
  coverage?: Pick<ExtractionCoverage, "relationship"> | null;
  /**
   * The source files the index holds as they were, not as they are, and the call that refreshes it (#2597). A symbol in one of them is
   * not looked up in the graph (it may have moved or gone since): the item is not checked, with the call, never absent. Files the plan
   * doesn't name only show in the report's `staleIndex`.
   */
  stale?: { files: ReadonlySet<string>; refresh: string; note: (touched: string[]) => string };
}

/** A React hook's name: the code graph holds no call edges to these symbols (seen on context-studio, #2102). */
const HOOK_SYMBOL = /^use[A-Z0-9]/;
const JS_FILE = /\.[cm]?[jt]sx?$/;
const isHookSite = (s: CodeSite) => HOOK_SYMBOL.test(s.symbol.split(".").pop() ?? "") && JS_FILE.test(s.file);

/** The items not checked for a stale index, with the call that refreshes it, for the interpret block; undefined when there are none. */
export function staleItemsOf(report: Pick<CodeEvidenceReport, "elementsNotChecked" | "relationshipsNotChecked" | "staleIndex">): { items: number; refresh: string } | undefined {
  const items = report.elementsNotChecked.filter((n) => n.kind === "staleIndex").length + report.relationshipsNotChecked.filter((n) => n.kind === "staleIndex").length;
  return items > 0 && report.staleIndex ? { items, refresh: report.staleIndex.refresh } : undefined;
}

/** What the file's text showed of a symbol, after "the file". A route's path segment is not the route. */
function shownInFile(read: Extract<SymbolInFile, { state: "names" }>): string {
  if (read.route) return `has its path segment "${read.route.segment}" (line ${read.line}), not necessarily for this method`;
  return `${read.declares ? "declares" : "names"} it (line ${read.line})`;
}

/** Why a symbol the graph lacks and its file names is not checked. */
function notIndexedReason(site: CodeSite, read: SymbolInFile, elsewhere: string[], op: PlannedElementChange["op"]): string {
  const at = read.state === "names" ? shownInFile(read) : "names it";
  return (
    `the index holds no symbol "${site.symbol}" in ${site.file}, but the file ${at}: the graph does not record every declaration, so it can't be called absent. ` +
    `Read the file to see whether it is ${op === "delete" ? "still there" : "there as the element says"}${elsewhere.length ? `; the graph has the name in ${elsewhere.join(", ")} too` : ""}`
  );
}

/**
 * Of these link ends, the ones the graph holds no symbol for while a file of theirs names it (or can't be read), each with why:
 * a walk from or to such an end finds no path whatever the code does (#2371).
 */
async function unheldEnds(ids: string[], sitesOf: (id: string) => CodeSite[], probe: CodeProbe): Promise<Map<string, string>> {
  const ends = [...new Set(ids)];
  const sites = ends.flatMap((id) => sitesOf(id));
  const hits = sites.length ? await probe.symbols(sites) : [];
  const out = new Map<string, string>();
  let at = 0;
  for (const id of ends) {
    const mine = sitesOf(id);
    const answers = hits.slice(at, (at += mine.length));
    if (answers.some((a) => a?.exact)) continue;
    for (const site of mine) {
      const read = probe.inFile(site);
      if (read.state !== "names" && read.state !== "unread") continue;
      out.set(
        id,
        read.state === "names"
          ? `the index holds no symbol "${site.symbol}" in ${site.file} (${id}), though the file ${shownInFile(read)}`
          : `the index holds no symbol "${site.symbol}" in ${site.file} (${id}), and ${read.why}`
      );
      break;
    }
  }
  return out;
}

/** Reads the plan against the code graph. Every location of an element is tried, not only the first (#2159), with its base's. */
export async function verifyAgainstCode(plan: Plan, probe: CodeProbe, options: CodeEvidenceOptions = {}): Promise<CodeEvidenceReport> {
  const byId = new Map(plan.elements.map((e) => [e.id, e]));
  /** Every location of an element that names a symbol, as the one matcher reads them. */
  const allSitesOf = (id: string): CodeSite[] => {
    const own = byId.get(id);
    const base = options.lookup?.(id);
    return elementLocations(own ?? base, { base: own ? base : undefined })
      .filter((l) => l.symbol)
      .map((l) => ({ file: l.file, symbol: l.symbol! }));
  };
  // A symbol in a file the index holds stale isn't looked up (#2597): it may have moved or gone since the index read it, and the graph
  // can't say. The sites in current files are looked up as always; what is left of an element with none is not checked.
  const stale = options.stale;
  const isStale = (s: CodeSite) => !!stale?.files.has(s.file);
  const staleSitesOf = (id: string): CodeSite[] => (stale ? allSitesOf(id).filter(isStale) : []);
  const sitesOf = (id: string): CodeSite[] => (stale ? allSitesOf(id).filter((s) => !isStale(s)) : allSitesOf(id));
  const staleFilesOf = (id: string): string[] => [...new Set(staleSitesOf(id).map((s) => s.file))];
  const staleReason = (files: string[]) =>
    `${files.join(", ")} ${files.length === 1 ? "is" : "are"} stale in the index (changed since it was taken), so the graph can't say what is there now: call ${stale!.refresh} to re-index and call changeset_verify again, or read the file`;
  /** Stale files the plan's items name (found or not): what the index says of the items in them is not confirmed. */
  const touchedStale = new Set<string>();
  const report: CodeEvidenceReport = {
    against: { kind: "code", label: "the code as it is now" },
    planned: { label: plan.label, elements: plan.elements.length, relationships: plan.relationships.length },
    elements: [],
    elementsNotChecked: [],
    relationships: [],
    relationshipsNotChecked: [],
    summary: { elements: { found: 0, elsewhere: 0, absent: 0, notChecked: 0 }, relationships: { direct: 0, throughCalls: 0, none: 0, notChecked: 0 } },
    note: CODE_EVIDENCE_NOTE,
    interpret: { rule: "", evidence: [], start: [] },
  };

  const lookups: Array<{ element: PlannedElementChange; sites: CodeSite[] }> = [];
  const sketches: Array<{ element: PlannedElementChange; sites: CodeSite[] }> = [];
  const sketchFile = new Map<string, string>();
  /** Elements with a site in a stale file, and the files: one that isn't found at a current site is not checked, never absent. */
  const staleOfElement = new Map<string, string[]>();
  for (const element of plan.elements) {
    const sites = sitesOf(element.id);
    const staleFiles = staleFilesOf(element.id);
    staleFiles.forEach((f) => touchedStale.add(f));
    if (staleFiles.length) staleOfElement.set(element.id, staleFiles);
    if (sites.length === 0 && staleFiles.length) {
      report.elementsNotChecked.push({ planned: element.id, op: element.op, kind: "staleIndex", reason: staleReason(staleFiles), files: staleFiles });
      report.summary.elements.notChecked++;
      continue;
    }
    // A JS/TS test file's cases are read from its text (the graph has no node for an it() call); any other
    // test sketch (a pytest function or method) is a symbol the graph holds, looked up like any element (#2103).
    const jsSites = sites.filter((s) => JS_TEST_FILE.test(s.file));
    if (jsSites.length && isTestSketch(element)) {
      sketches.push({ element, sites: jsSites });
      sketchFile.set(element.id, jsSites[0].file);
    } else if (sites.length) lookups.push({ element, sites });
    else {
      // A file with no symbol (a workflow file, an Ansible role) can't be looked up in the graph: the file is to read.
      const files = [...new Set(elementLocations(element, { base: options.lookup?.(element.id) }).map((l) => l.file))];
      report.elementsNotChecked.push({
        planned: element.id,
        op: element.op,
        kind: files.length ? "noSymbol" : "noSourceFile",
        reason: files.length
          ? `its source reference names ${files.join(", ")} but no symbol, and the code graph is asked for symbols: read the file for what the element says`
          : "no source file and symbol to look for",
        ...(files.length ? { files } : {}),
      });
      report.summary.elements.notChecked++;
    }
  }
  const flat = lookups.flatMap((l) => l.sites);
  const answers = flat.length ? await probe.symbols(flat) : [];
  let at = 0;
  lookups.forEach(({ element, sites }) => {
    // The answers for this element's sites: found at any of them is found; else what they say together.
    const mine = sites.map((site) => ({ site, hit: answers[at++] }));
    const exact = mine.find((m) => m.hit?.exact);
    const elsewhere = [...new Set(mine.flatMap((m) => m.hit?.elsewhere ?? []))];
    const noCode = mine.find((m) => m.hit?.fileHoldsNoCode);
    const site = (exact ?? noCode ?? mine[0]).site;
    const hit: CodeSymbolHit | undefined = exact?.hit ?? (elsewhere.length ? { exact: null, elsewhere } : noCode?.hit ?? mine[0].hit);
    if (hit?.exact) {
      report.elements.push({ planned: element.id, op: element.op, site, found: "found", line: hit.exact.line });
      report.summary.elements.found++;
    } else if (hit?.fileHoldsNoCode) {
      // A configuration file the graph holds only top-level keys for: the lookup says nothing, so the file is to read (#1965).
      report.elementsNotChecked.push({
        planned: element.id,
        op: element.op,
        kind: "configFile",
        reason: `the code graph holds no code symbols for ${site.file} (a workflow or other configuration file), so "${site.symbol}" can't be looked up there: read the file for what the element says`,
        files: [site.file],
      });
      report.summary.elements.notChecked++;
    } else if (staleOfElement.has(element.id)) {
      // Not at the current sites, but another of its sites is in a stale file: it may be there, so it is not absent or moved.
      const files = staleOfElement.get(element.id)!;
      report.elementsNotChecked.push({ planned: element.id, op: element.op, kind: "staleIndex", reason: `not found at its other locations; ${staleReason(files)}`, files });
      report.summary.elements.notChecked++;
    } else {
      // The graph holds it at none of its locations: what the files say decides what can be claimed.
      const reads = mine.map((m) => ({ site: m.site, read: probe.inFile(m.site) }));
      const named = reads.find((r) => r.read.state === "names" && r.read.declares) ?? (elsewhere.length ? undefined : reads.find((r) => r.read.state === "names"));
      const unread = elsewhere.length ? undefined : reads.find((r) => r.read.state === "unread");
      if (named) {
        report.elementsNotChecked.push({ planned: element.id, op: element.op, kind: "notIndexed", reason: notIndexedReason(named.site, named.read, elsewhere, element.op), files: [named.site.file] });
        report.summary.elements.notChecked++;
      } else if (elsewhere.length) {
        report.elements.push({ planned: element.id, op: element.op, site, found: "elsewhere", candidates: elsewhere });
        report.summary.elements.elsewhere++;
      } else if (unread && unread.read.state === "unread") {
        report.elementsNotChecked.push({
          planned: element.id,
          op: element.op,
          kind: "fileNotRead",
          reason: `the index holds no symbol "${unread.site.symbol}" in ${unread.site.file}, and ${unread.read.why}, so whether it is there is not known: read the file`,
          files: [unread.site.file],
        });
        report.summary.elements.notChecked++;
      } else {
        report.elements.push({ planned: element.id, op: element.op, site, found: "absent" });
        report.summary.elements.absent++;
      }
    }
  });

  // Test sketches: by file and title among the test cases read from the file, never as a code symbol.
  const titles = sketches.length && probe.testTitles ? await probe.testTitles([...new Set(sketches.flatMap((k) => k.sites.map((s) => s.file)))]) : {};
  const pairedTitle = (s: CodeSite, c: string) => c === s.symbol || testTitleMatches(s.symbol, c) !== null;
  const isGone = (sites: CodeSite[]) => !sites.some((s) => !!titles[s.file] && (titles[s.file].suites.includes(s.symbol) || titles[s.file].cases.some((c) => pairedTitle(s, c))));
  // Titles a planned sketch pairs with, as the pairing reads them (trailing, suite and each-template matches too): not a rename's candidates.
  const paired = new Set(sketches.flatMap((k) => k.sites.flatMap((s) => (titles[s.file]?.cases ?? []).filter((c) => pairedTitle(s, c)).map((c) => `${s.file}\0${c}`))));
  const missingIn = new Map<string, number>();
  // A planned delete's title being gone is the expected result, so it neither counts as missing nor gets candidates.
  for (const k of sketches) if (k.element.op !== "delete" && isGone(k.sites) && titles[k.sites[0].file]) missingIn.set(k.sites[0].file, (missingIn.get(k.sites[0].file) ?? 0) + 1);
  for (const { element, sites } of sketches) {
    // The case itself, one under a suite the sketch leaves out, a describe block it names, or an each-template (#2245).
    const foundAt = sites.find((s) => !!titles[s.file] && testTitleFound(titles[s.file], s.symbol));
    if (foundAt) {
      report.elements.push({ planned: element.id, op: element.op, site: foundAt, found: "found", line: null });
      report.summary.elements.found++;
      continue;
    }
    if (staleOfElement.has(element.id)) {
      const files = staleOfElement.get(element.id)!;
      report.elementsNotChecked.push({ planned: element.id, op: element.op, kind: "staleIndex", reason: `no test case with this title in its current files; ${staleReason(files)}`, files });
      report.summary.elements.notChecked++;
      continue;
    }
    const site = sites[0];
    const read = titles[site.file];
    report.summary.elements.notChecked++;
    // Titles in the file no planned sketch names: a renamed test is one of them (#2375), as in codebase_extract and codebase_verify.
    const renamedTo = read && element.op !== "delete"
      ? renamedTitleCandidates(site.symbol, read.cases.filter((c) => !paired.has(`${site.file}\0${c}`)), { onlyMissing: missingIn.get(site.file) === 1 }).map((c) => ({ file: site.file, symbol: c.title, why: c.why }))
      : [];
    report.elementsNotChecked.push({
      planned: element.id,
      op: element.op,
      ...(renamedTo.length ? { renamedTo } : {}),
      kind: read ? "testTitleMissing" : "testFileNotRead",
      reason: read
        ? `${site.file} was read and none of its ${read.cases.length} test cases has this title${renamedTo.length ? `; ${renamedTo.map((c) => `"${c.symbol}"`).join(", ")}, which no planned sketch names, may be it renamed (renamedTo), so read the test` : "; a title built at run time, a renamed test and a deleted one all read this way, so read the file"}`
        : `${site.file} was not read for test titles (only JS/TS test files are), so the test can't be looked up; read the file`,
    });
  }

  const endOf = (id: string) => byId.get(id) ?? options.lookup?.(id);
  const testFiles = [...new Set(plan.relationships.flatMap((r) => [r.source, r.target].filter((id) => isTestSketch(endOf(id))).flatMap((id) => sitesOf(id).map((s) => s.file))))];
  const testCalls = testFiles.length && probe.testCalls ? await probe.testCalls(testFiles) : [];
  const pairs: Array<{ rel: Plan["relationships"][number]; tries: Array<{ from: CodeSite; to: CodeSite }>; staleEnds: string[] }> = [];
  for (const rel of plan.relationships) {
    // Every location of each end, as the matcher reads them (the base's for an update, the model's for an end the plan doesn't change, #2159).
    const fromSites = sitesOf(rel.source).slice(0, MAX_LINK_SITES);
    const toSites = sitesOf(rel.target).slice(0, MAX_LINK_SITES);
    // An end whose symbols are all in stale files: the graph can't be asked for a call path from or to it.
    const staleEnds = [rel.source, rel.target].filter((id) => staleSitesOf(id).length > 0);
    staleEnds.forEach((id) => staleFilesOf(id).forEach((f) => touchedStale.add(f)));
    const noLiveEnd = [rel.source, rel.target].filter((id) => sitesOf(id).length === 0 && staleSitesOf(id).length > 0);
    if (noLiveEnd.length) {
      report.relationshipsNotChecked.push({
        planned: { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op },
        kind: "staleIndex",
        reason: `${noLiveEnd.join(" and ")} ${noLiveEnd.length > 1 ? "have" : "has"} its symbols only in files the index holds stale (${[...new Set(noLiveEnd.flatMap(staleFilesOf))].join(", ")}), so no call path from or to ${noLiveEnd.length > 1 ? "them" : "it"} can be looked up: call ${stale!.refresh} to re-index and call changeset_verify again, or read the code for the link`,
      });
      report.summary.relationships.notChecked++;
      continue;
    }
    const from = fromSites[0];
    const to = toSites[0];
    const sketch = [rel.source, rel.target].filter((id) => isTestSketch(endOf(id)));
    const sourceEl = endOf(rel.source);
    const targetEl = endOf(rel.target);
    const seen = options.coverage && sourceEl && targetEl && !sketch.length ? options.coverage.relationship(sourceEl, rel.predicate, targetEl) : null;
    const testCall = from && to && sketch.length === 1 && rel.op === "add" ? findTestCall(rel, sketch[0], sitesOf, testCalls) : null;
    if (testCall) {
      report.relationships.push({ planned: { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op }, reach: "direct", path: [testCall.case, testCall.callee], line: testCall.line });
      report.summary.relationships.direct++;
    } else if (from && to && sketch.length) {
      report.relationshipsNotChecked.push({
        planned: { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op },
        kind: "testCase",
        reason: `${sketch.join(" and ")} ${sketch.length > 1 ? "are test cases" : "is a test case"}, which the code graph holds no node for: ${sketch.length === 1 && rel.op === "add" && sitesOf(sketch[0]).some((s) => testCalls.some((c) => c.file === s.file)) ? "none of the calls the test file's cases make (read from the file and the graph) is to the other end's symbol, which a helper or a call the graph misses would also read like; " : "no call path from " + (sketch.length > 1 ? "them" : "it") + " can be looked up; "}read the test for the call`,
      });
      report.summary.relationships.notChecked++;
    } else if (from && to && seen && !seen.observable && !seen.inferredFromCall) {
      report.relationshipsNotChecked.push({
        planned: { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op },
        kind: "notACall",
        variant: seen.reason,
        reason: `${seen.reason}, so a call path can't show it either way (a render or a reference is not a call): read the code for the link`,
      });
      report.summary.relationships.notChecked++;
    } else if (from && to) pairs.push({ rel, tries: fromSites.flatMap((f) => toSites.map((t) => ({ from: f, to: t }))), staleEnds });
    else {
      const lacking = [!from ? rel.source : "", !to ? rel.target : ""].filter(Boolean);
      report.relationshipsNotChecked.push({
        planned: { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op },
        kind: "noSymbolEnd",
        reason: `${lacking.join(" and ")} ${lacking.length > 1 ? "have" : "has"} no symbol the code graph can look up (no source file, or a file with no symbol, or a file the graph holds no code for): read the code or files behind each end for the link`,
      });
      report.summary.relationships.notChecked++;
    }
  }
  // The ends' first locations first; the other pairs only for a link they leave without a direct
  // call, so a link costs one search unless its first locations don't answer it.
  const firstTry = pairs.length ? await probe.paths(pairs.map((p) => p.tries[0])) : [];
  const again = pairs.map((p, i) => (firstTry[i]?.length === 2 ? [] : p.tries.slice(1)));
  const otherTries = again.some((t) => t.length) ? await probe.paths(again.flat()) : [];
  let next = 0;
  const walked = pairs.map((pair, i) => {
    // The shortest path any pair of the ends' locations gives.
    const found = [firstTry[i], ...otherTries.slice(next, (next += again[i].length))].filter((p): p is string[] => !!p && p.length > 1);
    return { ...pair, path: found.sort((a, b) => a.length - b.length)[0] ?? null };
  });
  const unheld = await unheldEnds(walked.filter((w) => !w.path).flatMap(({ rel }) => [rel.source, rel.target]), sitesOf, probe);
  walked.forEach(({ rel, staleEnds, path }) => {
    const planned = { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op };
    const hookEnd = path ? [] : [rel.source, rel.target].filter((id) => sitesOf(id).some(isHookSite));
    if (path && path.length > 1) {
      const reach = path.length === 2 ? "direct" : "throughCalls";
      report.relationships.push({ planned, reach, path });
      report.summary.relationships[reach]++;
    } else if (hookEnd.length) {
      report.relationshipsNotChecked.push({
        planned,
        kind: "hook",
        reason: `no call path was found, but ${hookEnd.join(" and ")} ${hookEnd.length > 1 ? "are" : "is"} a hook (use…), and the code graph holds no call edges to hook symbols (an analyzer gap), so the absence says nothing: read the code for the call`,
      });
      report.summary.relationships.notChecked++;
    } else if (staleEnds.length) {
      // No path between the current sites, but an end has another symbol in a stale file the walk never read: the absence says nothing.
      report.relationshipsNotChecked.push({
        planned,
        kind: "staleIndex",
        reason: `no call path was found between the symbols in current files, but ${staleEnds.join(" and ")} ${staleEnds.length > 1 ? "have" : "has"} others in files the index holds stale (${[...new Set(staleEnds.flatMap(staleFilesOf))].join(", ")}): call ${stale!.refresh} to re-index and call changeset_verify again, or read the code for the call`,
      });
      report.summary.relationships.notChecked++;
    } else if (unheld.has(rel.source) || unheld.has(rel.target)) {
      // The walk had no such symbol to start from or to reach, so "no path" says nothing of the code.
      const ends = [rel.source, rel.target].filter((id) => unheld.has(id));
      report.relationshipsNotChecked.push({
        planned,
        kind: "notIndexed",
        reason: `no call path could be looked up: ${ends.map((id) => unheld.get(id)).join("; ")}: read the code for the link`,
      });
      report.summary.relationships.notChecked++;
    } else {
      report.relationships.push({ planned, reach: "none" });
      report.summary.relationships.none++;
    }
  });
  // What to read: every not-checked element under the file that names it (#1965).
  const byFile = new Map<string, string[]>();
  const noFile: string[] = [];
  for (const n of report.elementsNotChecked) {
    // A stale-index item has its own reason and call: it is not a file the graph holds no symbols for.
    if (n.kind === "staleIndex") continue;
    const files = n.files ?? [sketchFile.get(n.planned)].filter((f): f is string => !!f);
    if (files.length === 0) noFile.push(n.planned);
    for (const f of files) byFile.set(f, [...(byFile.get(f) ?? []), n.planned]);
  }
  if (byFile.size) report.toRead = [...byFile].map(([file, elements]) => ({ file, elements }));
  if (noFile.length) report.noSourceFile = noFile;
  if (stale && stale.files.size) {
    const all = [...stale.files].sort();
    const inPlan = all.filter((f) => touchedStale.has(f));
    const outside = all.filter((f) => !touchedStale.has(f));
    report.staleIndex = {
      refresh: stale.refresh,
      total: all.length,
      inPlan: { total: inPlan.length, first: inPlan.slice(0, STALE_FILES_SHOWN) },
      outsidePlan: { total: outside.length, first: outside.slice(0, STALE_FILES_SHOWN) },
      note: stale.note(inPlan),
    };
  }
  report.interpret = codeEvidenceInterpret({ ...report, toRead: report.toRead, noSourceFile: report.noSourceFile, stale: staleItemsOf(report) });
  return report;
}
