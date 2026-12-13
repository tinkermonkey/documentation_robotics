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

import type { Plan, PlannedElementChange } from "./changeset-verify.js";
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
  paths(pairs: Array<{ from: CodeSite; to: CodeSite }>): Promise<Array<string[] | null>>;
  /**
   * The titles of the test cases and suites in each of these files, for the files the analyzer read
   * as test files (a file it didn't read has no entry). A test case is not a node in the code graph,
   * so a test sketch is looked up here, by file and title.
   */
  testTitles?(files: string[]): Promise<Record<string, { cases: string[]; suites: string[] }>>;
}

export interface CodeElementEvidence {
  planned: string;
  op: PlannedElementChange["op"];
  /** What was looked for. */
  site: CodeSite;
  /** found: in its own file. elsewhere: not there, but the name is in other files. absent: nowhere found. */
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
}

export interface CodeEvidenceReport {
  against: { kind: "code"; label: string };
  planned: { label: string; elements: number; relationships: number };
  elements: CodeElementEvidence[];
  /** Planned elements the code can't be asked about: no source file and symbol, or a test sketch the test file's titles don't confirm. */
  elementsNotChecked: Array<{ planned: string; op: PlannedElementChange["op"]; reason: string; /** The files its source reference names, to read. */ files?: string[] }>;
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
  relationshipsNotChecked: Array<{ planned: { source: string; predicate: string; target: string; op: "add" | "delete" }; reason: string }>;
  summary: {
    elements: { found: number; elsewhere: number; absent: number; notChecked: number };
    relationships: { direct: number; throughCalls: number; none: number; notChecked: number };
  };
  note: string;
  /** What the lookups are, that the judgement is the agent's, and how to start (verify-interpret.ts). */
  interpret: VerifyInterpret;
}

export const CODE_EVIDENCE_NOTE =
  "This is what the code shows for the plan, not a verdict: the plan is read against the code graph as it is now, so a plan that has " +
  "already landed can be checked. found: the symbol is in the code (a planned delete that is found is still there). elsewhere: it is " +
  "not in its file, but the name is in the other files listed (it may have moved: check). absent: the graph has no such symbol. " +
  "For a link, direct is a call from one end's symbol to the other's, throughCalls a path of calls between them (read it: an incidental " +
  "call is a path too), none no path found. The code graph sees calls, not intent: a link that is not about calls (a goal, an " +
  "ownership, a data flow) can read none and be right. Read the code for any you are unsure of.";

/** A planned test sketch: its source symbol is a test's title (`describe > it`), not a code symbol. */
const isTestSketch = (e: { layer: string; type: string } | undefined) => e?.layer === "testing" && e.type === "testcasesketch";

function siteOf(element: { sourceReference?: { locations?: Array<{ file: string; symbol?: string }> } } | undefined): CodeSite | null {
  const location = element?.sourceReference?.locations?.find((l) => l.file && l.symbol);
  return location ? { file: location.file, symbol: location.symbol! } : null;
}

/** Reads the plan against the code graph. */
export async function verifyAgainstCode(plan: Plan, probe: CodeProbe): Promise<CodeEvidenceReport> {
  const byId = new Map(plan.elements.map((e) => [e.id, e]));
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

  const lookups: Array<{ element: PlannedElementChange; site: CodeSite }> = [];
  const sketches: Array<{ element: PlannedElementChange; site: CodeSite }> = [];
  const sketchFile = new Map<string, string>();
  for (const element of plan.elements) {
    const site = siteOf(element);
    if (site && isTestSketch(element)) {
      sketches.push({ element, site });
      sketchFile.set(element.id, site.file);
    } else if (site) lookups.push({ element, site });
    else {
      // A file with no symbol (a workflow file, an Ansible role) can't be looked up in the graph: the file is to read.
      const files = [...new Set((element.sourceReference?.locations ?? []).map((l) => l.file).filter(Boolean))];
      report.elementsNotChecked.push({
        planned: element.id,
        op: element.op,
        reason: files.length
          ? `its source reference names ${files.join(", ")} but no symbol, and the code graph is asked for symbols: read the file for what the element says`
          : "no source file and symbol to look for",
        ...(files.length ? { files } : {}),
      });
      report.summary.elements.notChecked++;
    }
  }
  const hits = lookups.length ? await probe.symbols(lookups.map((l) => l.site)) : [];
  lookups.forEach(({ element, site }, i) => {
    const hit = hits[i];
    if (hit?.exact) {
      report.elements.push({ planned: element.id, op: element.op, site, found: "found", line: hit.exact.line });
      report.summary.elements.found++;
    } else if (hit?.fileHoldsNoCode) {
      // A configuration file the graph holds only top-level keys for: the lookup says nothing, so the file is to read (#1965).
      report.elementsNotChecked.push({
        planned: element.id,
        op: element.op,
        reason: `the code graph holds no code symbols for ${site.file} (a workflow or other configuration file), so "${site.symbol}" can't be looked up there: read the file for what the element says`,
        files: [site.file],
      });
      report.summary.elements.notChecked++;
    } else if (hit && hit.elsewhere.length > 0) {
      report.elements.push({ planned: element.id, op: element.op, site, found: "elsewhere", candidates: hit.elsewhere });
      report.summary.elements.elsewhere++;
    } else {
      report.elements.push({ planned: element.id, op: element.op, site, found: "absent" });
      report.summary.elements.absent++;
    }
  });

  // Test sketches: by file and title among the test cases read from the file, never as a code symbol.
  const titles = sketches.length && probe.testTitles ? await probe.testTitles([...new Set(sketches.map((k) => k.site.file))]) : {};
  for (const { element, site } of sketches) {
    const read = titles[site.file];
    if (read?.cases.includes(site.symbol)) {
      report.elements.push({ planned: element.id, op: element.op, site, found: "found", line: null });
      report.summary.elements.found++;
      continue;
    }
    report.summary.elements.notChecked++;
    report.elementsNotChecked.push({
      planned: element.id,
      op: element.op,
      reason: read
        ? `${site.file} was read and none of its ${read.cases.length} test cases has this title; a title built at run time, a renamed test and a deleted one all read this way, so read the file`
        : `${site.file} was not read for test titles (only JS/TS test files the analyzer indexed are), so the test can't be looked up; read the file`,
    });
  }

  const pairs: Array<{ rel: Plan["relationships"][number]; from: CodeSite; to: CodeSite }> = [];
  for (const rel of plan.relationships) {
    const from = siteOf(byId.get(rel.source));
    const to = siteOf(byId.get(rel.target));
    const sketch = [rel.source, rel.target].filter((id) => isTestSketch(byId.get(id)));
    if (from && to && sketch.length) {
      report.relationshipsNotChecked.push({
        planned: { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op },
        reason: `${sketch.join(" and ")} ${sketch.length > 1 ? "are test cases" : "is a test case"}, which the code graph holds no node for, so no call path from ${sketch.length > 1 ? "them" : "it"} can be looked up; read the test for the call`,
      });
      report.summary.relationships.notChecked++;
    } else if (from && to) pairs.push({ rel, from, to });
    else {
      const lacking = [!from ? rel.source : "", !to ? rel.target : ""].filter(Boolean);
      report.relationshipsNotChecked.push({
        planned: { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op },
        reason: `${lacking.join(" and ")} ${lacking.length > 1 ? "have" : "has"} no symbol the code graph can look up (no source file, or a file with no symbol, or a file the graph holds no code for): read the code or files behind each end for the link`,
      });
      report.summary.relationships.notChecked++;
    }
  }
  const paths = pairs.length ? await probe.paths(pairs.map(({ from, to }) => ({ from, to }))) : [];
  pairs.forEach(({ rel }, i) => {
    const path = paths[i];
    const planned = { source: rel.source, predicate: rel.predicate, target: rel.target, op: rel.op };
    if (path && path.length > 1) {
      const reach = path.length === 2 ? "direct" : "throughCalls";
      report.relationships.push({ planned, reach, path });
      report.summary.relationships[reach]++;
    } else {
      report.relationships.push({ planned, reach: "none" });
      report.summary.relationships.none++;
    }
  });
  // What to read: every not-checked element under the file that names it (#1965).
  const byFile = new Map<string, string[]>();
  const noFile: string[] = [];
  for (const n of report.elementsNotChecked) {
    const files = n.files ?? [sketchFile.get(n.planned)].filter((f): f is string => !!f);
    if (files.length === 0) noFile.push(n.planned);
    for (const f of files) byFile.set(f, [...(byFile.get(f) ?? []), n.planned]);
  }
  if (byFile.size) report.toRead = [...byFile].map(([file, elements]) => ({ file, elements }));
  if (noFile.length) report.noSourceFile = noFile;
  report.interpret = codeEvidenceInterpret({ ...report, toRead: report.toRead, noSourceFile: report.noSourceFile });
  return report;
}
