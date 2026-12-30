/**
 * The shapes of changeset_verify's code evidence (`against: {code: true}`) a call can ask for (#2458,
 * #2163), as for the as-built report (changeset-verify.ts `compactVerifyReport`):
 *
 * - compact (default): the counts, the elements and links the graph looked up as lines (what needs a
 *   read first), and what it couldn't look up counted and grouped by why, with the files to read once
 *   per group and the call that lists every one. A plan whose files are Markdown, KiCad or workflow
 *   files has hundreds of those, all for the same few reasons: they are not inlined one by one.
 * - `sections`: those lists whole, as objects, a page each (`limit`, `offset`); with `detail: "full"`
 *   unpaged, as changeset_brief does.
 * - `detail: "full"`: the whole report; with `limit` or `offset`, each of its lists a page (#2885).
 *
 * `ids`, `layers` and `milestone` narrow every form, the counts too, with the whole plan's beside them.
 * What the graph couldn't look up stays "not checked" in every form: it is for the agent to read, never
 * missing and never drift.
 */

import { filterKeeper, fullReportPage, pagedArrays, shownFilter, VERIFY_LIST_LIMIT, VERIFY_SECTION_PAGE_SIZE, type VerifyFilter } from "./changeset-verify.js";
import { staleItemsOf, type CodeEvidenceReport, type CodeElementEvidence, type CodeLinkEvidence, type ElementNotCheckedKind, type LinkNotCheckedKind } from "./code-evidence.js";
import { PagedLists, type MultiListPage } from "./list-page.js";
import { nextPageCall } from "./paging.js";
import { staleLine } from "./source-reference-adoption.js";
import { codeEvidenceInterpret } from "./verify-interpret.js";

/** The sections `against: {code: true}` takes: the lists of the report, each a page of objects. */
export const CODE_GRAPH_SECTIONS = ["elements", "elementsNotChecked", "relationships", "relationshipsNotChecked", "toRead"] as const;
/** `sourceReferences` is a section of the other comparisons too, so it is apart from the graph's own. */
export const CODE_EVIDENCE_SECTIONS = [...CODE_GRAPH_SECTIONS, "sourceReferences"] as const;
export type CodeEvidenceSection = (typeof CODE_EVIDENCE_SECTIONS)[number];

/** Ids shown for a group of not-checked items: the rest are counted, and the section lists them. */
const IDS_PER_GROUP = 5;
/** Files shown for a group: the rest are counted, and `toRead` lists every file with its elements. */
const FILES_PER_GROUP = 8;

const ELEMENT_KIND_TEXT: Record<ElementNotCheckedKind, string> = {
  noSourceFile: "no source file and symbol to look for: read the code or files behind each element for what it says (an intent element has no file: check its links and what it says instead)",
  noSymbol: "the source reference names a file but no symbol, and the code graph is asked for symbols: read the file for what the element says",
  notIndexed: "the index holds no such symbol, but the file names it (the graph does not record every declaration, a file-level constant say), so it can't be called absent: read the file; sections [\"elementsNotChecked\"] gives each one's line",
  fileNotRead: "the index holds no such symbol and the file could not be read for it: read the file",
  configFile: "the code graph holds no code symbols for the file (a workflow or other configuration file), so the symbol can't be looked up there: read the file for what the element says",
  testTitleMissing:
    "the test file was read and none of its test cases has this title (a title built at run time, a renamed test and a deleted one all read this way): read the file; renamedTo, in sections [\"elementsNotChecked\"], names the titles a rename may have gone to",
  testFileNotRead: "the file was not read for test titles (only JS/TS test files are), so the test can't be looked up: read the file",
  staleIndex: "the source file changed after the index was taken, so the graph can't say what is there now: call the refresh in staleIndex, then changeset_verify again, or read the file (never read as missing)",
};

const LINK_KIND_TEXT: Record<LinkNotCheckedKind, string> = {
  testCase: "an end is a test case, which the code graph holds no node for, so no call path from it can be looked up: read the test for the call",
  noSymbolEnd: "an end has no symbol the code graph can look up (no source file, a file with no symbol, or a file the graph holds no code for): read the code or files behind each end for the link",
  notIndexed: "the index holds no symbol for an end whose file names it, so a call path can't show the link either way: read the code for the link",
  notACall: "the link is not a call the graph can show either way (a render or a reference is not a call)",
  hook: "no call path was found, but an end is a hook (use…), and the code graph holds no call edges to hook symbols (an analyzer gap), so the absence says nothing: read the code for the call",
  staleIndex: "an end's symbols are in source files the index holds stale (changed since it was taken), so no call path can be trusted: call the refresh in staleIndex, then changeset_verify again, or read the code for the link",
};

/** What narrowed a report: the filter and what the numbers cover. */
interface CodeEvidenceSubset {
  filter: ReturnType<typeof shownFilter>;
  planned: { elements: number; relationships: number };
  note: string;
}

export type NarrowedCodeEvidence = CodeEvidenceReport & { subset?: CodeEvidenceSubset; wholePlan?: { summary: CodeEvidenceReport["summary"]; planned: CodeEvidenceReport["planned"] } };

const relLine = (r: { source: string; predicate: string; target: string; op?: string }) => `${r.source} --${r.predicate}--> ${r.target}${r.op === "delete" ? " (delete)" : ""}`;

/** The counts of a report's lists, worked out again after a filter. */
function summaryOf(report: Pick<CodeEvidenceReport, "elements" | "elementsNotChecked" | "relationships" | "relationshipsNotChecked">): CodeEvidenceReport["summary"] {
  const count = <T,>(list: T[], pick: (t: T) => boolean) => list.filter(pick).length;
  return {
    elements: {
      found: count(report.elements, (e) => e.found === "found"),
      elsewhere: count(report.elements, (e) => e.found === "elsewhere"),
      absent: count(report.elements, (e) => e.found === "absent"),
      notChecked: report.elementsNotChecked.length,
    },
    relationships: {
      direct: count(report.relationships, (r) => r.reach === "direct"),
      throughCalls: count(report.relationships, (r) => r.reach === "throughCalls"),
      none: count(report.relationships, (r) => r.reach === "none"),
      notChecked: report.relationshipsNotChecked.length,
    },
  };
}

/**
 * The report narrowed to the items the filter keeps (`ids`, `layers`, `milestone`; an item touching
 * any of them stays, a link by either end). The summary is over those items, with the whole plan's in
 * `wholePlan` and what the numbers cover in `subset`. A report no filter narrows is returned as it is.
 */
export function narrowCodeEvidence(report: CodeEvidenceReport, filter: VerifyFilter | undefined): NarrowedCodeEvidence {
  const { keep, narrows } = filterKeeper(filter);
  if (!narrows || !filter) return report;
  const elements = report.elements.filter((e) => keep(e.planned));
  const elementsNotChecked = report.elementsNotChecked.filter((e) => keep(e.planned));
  const relationships = report.relationships.filter((r) => keep(r.planned.source, r.planned.target));
  const relationshipsNotChecked = report.relationshipsNotChecked.filter((r) => keep(r.planned.source, r.planned.target));
  const toRead = report.toRead
    ?.map((t) => ({ file: t.file, elements: t.elements.filter((id) => keep(id)) }))
    .filter((t) => t.elements.length > 0);
  const noSourceFile = report.noSourceFile?.filter((id) => keep(id));
  const stale = report.sourceReferences?.stale.filter((l) => keep(l.planned));
  const planned = {
    elements: elements.length + elementsNotChecked.length,
    relationships: relationships.length + relationshipsNotChecked.length,
  };
  const { toRead: _toRead, noSourceFile: _noSourceFile, sourceReferences, ...rest } = report;
  const narrowedSummary = summaryOf({ elements, elementsNotChecked, relationships, relationshipsNotChecked });
  return {
    ...rest,
    // The interpret block counts what the answer holds: the slice's, not the whole plan's.
    interpret: codeEvidenceInterpret({ summary: narrowedSummary, toRead, noSourceFile, stale: staleItemsOf({ elementsNotChecked, relationshipsNotChecked, staleIndex: report.staleIndex }) }),
    elements,
    elementsNotChecked,
    relationships,
    relationshipsNotChecked,
    ...(toRead?.length ? { toRead } : {}),
    ...(noSourceFile?.length ? { noSourceFile } : {}),
    ...(stale?.length ? { sourceReferences: { stale, next: `(whole plan) ${sourceReferences!.next}` } } : {}),
    summary: narrowedSummary,
    subset: {
      filter: shownFilter(filter),
      planned,
      note:
        `summary is over the ${planned.elements} planned elements and ${planned.relationships} links the filter keeps; ` +
        "wholePlan has the whole plan's, which a slice's completeness does not speak for.",
    },
    wholePlan: { summary: report.summary, planned: report.planned },
  };
}

export interface CompactCodeEvidenceOptions {
  /** `full`: the whole report, or with `sections` those sections unpaged. */
  detail?: "compact" | "full";
  sections?: readonly CodeEvidenceSection[];
  layers?: string[];
  ids?: string[];
  milestone?: VerifyFilter["milestone"];
  limit?: number;
  offset?: number;
  /** The call's own arguments, so the next page is named as an exact call (the same arguments with the next offset). */
  callArgs?: Record<string, unknown>;
}

/** A group of not-checked items that share a reason. */
export interface NotCheckedGroup {
  reason: string;
  count: number;
  /** The first ids (elements) or links (relationships) in it; the section lists every one. */
  first: string[];
  /** Elements: the files to read, once for the group (`filesTotal` is how many there are). */
  files?: string[];
  filesTotal?: number;
}

export interface CompactCodeEvidence {
  detail: "compact";
  against: CodeEvidenceReport["against"];
  planned: CodeEvidenceReport["planned"];
  summary: CodeEvidenceReport["summary"];
  subset?: CodeEvidenceSubset;
  wholePlan?: NarrowedCodeEvidence["wholePlan"];
  /** Set when the index holds files as they were: the files the plan names (its items there are not checked) and the call that refreshes. */
  staleIndex?: CodeEvidenceReport["staleIndex"];
  /** Elements the graph looked up as lines, those that need a read (elsewhere, absent) first. */
  elements: string[];
  /** Links the graph looked up as lines, those with no call path first. */
  relationships: string[];
  /** `planned: file#symbol (why)`: locations the code does not confirm; `sections: ["sourceReferences"]` has each one's call. */
  sourceReferences?: { stale: string[]; next: string };
  /** What it couldn't look up, counted and grouped by why: never missing, never drift. */
  notChecked: { elements: NotCheckedGroup[]; relationships: NotCheckedGroup[]; noSourceFile?: { total: number; first: string[] }; toRead?: { files: number } };
  note: string;
  interpret: CodeEvidenceReport["interpret"];
  page: MultiListPage;
  more: string;
}

/** The sections' answer: the lists asked for, as the report holds them. */
export interface CodeEvidenceSectionsReport {
  detail: "compact";
  against: CodeEvidenceReport["against"];
  planned: CodeEvidenceReport["planned"];
  summary: CodeEvidenceReport["summary"];
  subset?: CodeEvidenceSubset;
  wholePlan?: NarrowedCodeEvidence["wholePlan"];
  staleIndex?: CodeEvidenceReport["staleIndex"];
  sections: CodeEvidenceSection[];
  elements?: CodeElementEvidence[];
  elementsNotChecked?: CodeEvidenceReport["elementsNotChecked"];
  relationships?: CodeLinkEvidence[];
  relationshipsNotChecked?: CodeEvidenceReport["relationshipsNotChecked"];
  toRead?: NonNullable<CodeEvidenceReport["toRead"]>;
  noSourceFile?: string[];
  sourceReferences?: CodeEvidenceReport["sourceReferences"];
  interpret: CodeEvidenceReport["interpret"];
  page: MultiListPage;
  more: string;
}

const siteText = (e: CodeElementEvidence) => `${e.site.file}#${e.site.symbol}`;

function elementLine(e: CodeElementEvidence): string {
  const where = e.found === "found" ? `found at ${siteText(e)}${e.line ? `:${e.line}` : ""}` : e.found === "elsewhere" ? `not in ${e.site.file}, the name is at ${(e.candidates ?? []).join(", ")}` : `${siteText(e)} not in the code graph`;
  return `${e.planned} (${e.op}): ${where}`;
}

function linkLine(r: CodeLinkEvidence): string {
  return `${relLine(r.planned)}: ${r.reach}${r.path ? ` (${r.path.join(" -> ")})` : ""}`;
}

/** Not-checked items under the reason they share, the biggest group first. */
function groupBy<T>(items: T[], keyOf: (t: T) => { key: string; reason: string }, firstOf: (t: T) => string, filesOf?: (t: T) => string[]): NotCheckedGroup[] {
  const groups = new Map<string, { reason: string; items: string[]; files: Set<string> }>();
  for (const item of items) {
    const { key, reason } = keyOf(item);
    const g = groups.get(key) ?? { reason, items: [], files: new Set<string>() };
    g.items.push(firstOf(item));
    for (const f of filesOf?.(item) ?? []) g.files.add(f);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.items.length - a.items.length)
    .map((g) => ({
      reason: g.reason,
      count: g.items.length,
      first: g.items.slice(0, IDS_PER_GROUP),
      ...(filesOf ? { files: [...g.files].slice(0, FILES_PER_GROUP), filesTotal: g.files.size } : {}),
    }));
}

/** How the page window is said: the same words as the as-built report's. */
function pageSentence(pager: PagedLists, callArgs?: Record<string, unknown>): string {
  if (Object.keys(pager.pages).length === 0) return "";
  const next = pager.nextOffset;
  return (
    `Lists are pages of ${pager.limit} from ${pager.offset}; the summary counts are over everything. Not whole here: ${pager.describe()}. ` +
    (next !== undefined
      ? (callArgs
          ? `Next page: ${nextPageCall("changeset_verify", callArgs, next)}; `
          : `For the next page call changeset_verify again with the same arguments and offset: ${next}; `) +
        "limit takes any size, for more at once. "
      : "This is the last page: call again with offset: 0 for the start. ")
  );
}

/** A section list as the page the call asked for, or whole with `detail: "full"`. */
function pagerFor(options: CompactCodeEvidenceOptions, defaultLimit: number): PagedLists {
  // detail: "full" with sections gives them whole (as changeset_brief does): a page as long as anything in the report.
  return new PagedLists(options.detail === "full" ? { limit: Number.MAX_SAFE_INTEGER, offset: 0 } : { limit: options.limit, offset: options.offset }, defaultLimit);
}

/**
 * The answer `against: {code: true}` gives for these options: the whole report (`detail: "full"`), the
 * sections asked for (a page each, or whole with full), or the compact report.
 */
export function compactCodeEvidence(whole: CodeEvidenceReport, options: CompactCodeEvidenceOptions = {}): NarrowedCodeEvidence | CompactCodeEvidence | CodeEvidenceSectionsReport {
  const filter: VerifyFilter = {
    ...(options.layers?.length ? { layers: options.layers } : {}),
    ...(options.ids?.length ? { ids: options.ids } : {}),
    ...(options.milestone ? { milestone: options.milestone } : {}),
  };
  const report = narrowCodeEvidence(whole, Object.keys(filter).length > 0 ? filter : undefined);
  const sections = options.sections?.length ? [...new Set(options.sections)] : undefined;
  if (options.detail === "full" && !sections) {
    if (options.limit === undefined && !options.offset) return report;
    const pager = pagerFor({ ...options, detail: "compact" }, Number.MAX_SAFE_INTEGER);
    const lists = {
      ...pagedArrays(pager, report),
      ...(report.sourceReferences ? { sourceReferences: pagedArrays(pager, report.sourceReferences, "sourceReferences.") } : {}),
    };
    return { ...fullReportPage(pager, options.callArgs), ...lists };
  }

  const header = {
    detail: "compact" as const,
    against: report.against,
    planned: report.planned,
    summary: report.summary,
    ...(report.subset ? { subset: report.subset, wholePlan: report.wholePlan } : {}),
    ...(report.staleIndex ? { staleIndex: report.staleIndex } : {}),
  };

  if (sections) {
    const pager = pagerFor(options, VERIFY_SECTION_PAGE_SIZE);
    // The first answer carried the whole interpret block: this one says how to read what it holds (#2739).
    const interpret = codeEvidenceInterpret({ summary: report.summary, toRead: report.toRead, noSourceFile: report.noSourceFile, stale: staleItemsOf(report) }, { sections });
    const out: CodeEvidenceSectionsReport = { ...header, sections, interpret, page: pager.page(), more: "" };
    for (const name of sections) {
      switch (name) {
        case "elements":
          out.elements = pager.list("elements", report.elements);
          break;
        case "elementsNotChecked":
          out.elementsNotChecked = pager.list("elementsNotChecked", report.elementsNotChecked);
          break;
        case "relationships":
          out.relationships = pager.list("relationships", report.relationships);
          break;
        case "relationshipsNotChecked":
          out.relationshipsNotChecked = pager.list("relationshipsNotChecked", report.relationshipsNotChecked);
          break;
        case "toRead":
          out.toRead = pager.list("toRead", report.toRead ?? []);
          if (report.noSourceFile?.length) out.noSourceFile = pager.list("noSourceFile", report.noSourceFile);
          break;
        case "sourceReferences":
          if (report.sourceReferences) out.sourceReferences = { ...report.sourceReferences, stale: pager.list("sourceReferences.stale", report.sourceReferences.stale) };
          break;
      }
    }
    out.page = pager.page();
    // Whole lists have no page to continue: the limit says how long the longest is, not a size they were cut to.
    if (options.detail === "full") out.page = { ...out.page, limit: Math.max(1, ...Object.values(out.page.totals)) };
    out.more = pageSentence(pager, options.callArgs) || `These sections are whole. sections takes ${CODE_EVIDENCE_SECTIONS.join(", ")}; detail: "full" with no sections gives every list (in pages when large).`;
    return out;
  }

  const pager = new PagedLists({ limit: options.limit, offset: options.offset }, VERIFY_LIST_LIMIT);
  // What needs a read first: a symbol that moved or isn't there, a link with no call path.
  const rank = (e: CodeElementEvidence) => (e.found === "found" ? 1 : 0);
  const elements = pager.list(
    "elements",
    [...report.elements].sort((a, b) => rank(a) - rank(b)).map(elementLine)
  );
  const relationships = pager.list(
    "relationships",
    [...report.relationships].sort((a, b) => Number(a.reach !== "none") - Number(b.reach !== "none")).map(linkLine)
  );
  const notChecked: CompactCodeEvidence["notChecked"] = {
    elements: groupBy(report.elementsNotChecked, (e) => ({ key: e.kind, reason: ELEMENT_KIND_TEXT[e.kind] }), (e) => e.planned, (e) => e.files ?? []),
    relationships: groupBy(
      report.relationshipsNotChecked,
      (r) => ({ key: `${r.kind}\0${r.variant ?? ""}`, reason: r.kind === "notACall" && r.variant ? `${r.variant}, so a call path can't show it either way (a render or a reference is not a call)` : LINK_KIND_TEXT[r.kind] }),
      (r) => relLine(r.planned)
    ),
    ...(report.noSourceFile?.length ? { noSourceFile: { total: report.noSourceFile.length, first: report.noSourceFile.slice(0, IDS_PER_GROUP) } } : {}),
    ...(report.toRead?.length ? { toRead: { files: report.toRead.length } } : {}),
  };
  const unchecked = report.elementsNotChecked.length + report.relationshipsNotChecked.length;
  const sourceReferences = report.sourceReferences && {
    stale: pager.list("sourceReferences.stale", report.sourceReferences.stale.map(staleLine)),
    next: report.sourceReferences.next,
  };
  return {
    ...header,
    elements,
    relationships,
    ...(sourceReferences ? { sourceReferences } : {}),
    notChecked,
    note: report.note,
    interpret: report.interpret,
    page: pager.page(),
    more:
      pageSentence(pager, options.callArgs) +
      (unchecked > 0
        ? `${unchecked} planned item(s) the graph could not be asked about are counted and grouped by why in notChecked, never as missing: sections ["elementsNotChecked"] and ["relationshipsNotChecked"] list each with its reason` +
          (report.toRead?.length ? ', ["toRead"] each file to read with its elements' : "") +
          ". "
        : "") +
      `sections takes ${CODE_EVIDENCE_SECTIONS.join(", ")} (each in full, a page of limit entries; with detail: "full" whole); ids, layers and milestone narrow every form; detail: "full" alone gives every list (in pages when large).`,
  };
}
