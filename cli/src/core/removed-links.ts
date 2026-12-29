/**
 * Reads the planned link deletes the built side still has against the code (#2742). Extraction stages no
 * relationship deletes, so the as-built record says nothing of them; but where the range's base called the
 * target from the source, and the source's code makes no such call now, the delete is built.
 */

import { linksWithoutCalls } from "../analyzers/removed-calls.js";
import type { CodeChangesResult } from "../analyzers/code-changes.js";
import { CALL_PATH_LIMITS } from "../analyzers/call-path.js";
import type { BuiltSide, CallPathFinder, Plan, RelationshipMatch, VerifyElement, VerifyRelationship, VerifyReport } from "./changeset-verify.js";
import { elementLocations, type CodeLocation } from "./code-matcher.js";
import { createLinkReader, type CodeRef } from "./link-evidence.js";
import { OUTSIDE_LIMIT_REASON } from "./limited-record.js";
import { readTestsLinks } from "./tests-link-evidence.js";

/** The predicates a call from the source to the target shows by itself, so that its going shows the link gone. */
const SHOWN_BY_A_CALL = new Set(["accesses", "calls", "depends-on", "flows-to", "tests", "triggers", "uses"]);

export interface RemovedLinksInput {
  report: VerifyReport;
  plan: Plan;
  built: BuiltSide;
  changes: CodeChangesResult;
  fileText: (file: string) => string | null;
  root: string;
  /** Asks the code graph for a path of calls; without it a delete is left to check. */
  callPaths?: CallPathFinder;
  /** Which of the symbols the code graph has, as `file#symbol`; null when it can't say. An end it lacks leaves a delete to check. */
  placed?: (symbols: CodeRef[]) => Promise<ReadonlySet<string> | null>;
  /** The links extraction suggests (`source::predicate::target`): their delete is never read as built. */
  suggested?: ReadonlySet<string>;
}

const label = (at: CodeRef) => `${at.file}#${at.symbol}`;
const keyOf = (r: VerifyRelationship) => `${r.source}::${r.predicate}::${r.target}`;

/**
 * Moves each planned delete whose call the range removed to the matches, as a probable one with what shows it.
 * One the code does not settle stays where it is, with what was seen. True when a delete moved.
 */
export async function settleRemovedLinks({ report, plan, built, changes, fileText, root, callPaths, placed, suggested }: RemovedLinksInput): Promise<boolean> {
  const toCheck = report.relationships.deletionsToCheck ?? [];
  // An end extraction can't see leaves the delete unverifiable; the code answers for it all the same.
  // What a limited record's files left out is not read (#2444).
  const unseen = report.relationships.unverifiable.filter((u) => u.op === "delete" && u.reason !== OUTSIDE_LIMIT_REASON);
  const entries = [...toCheck.map((entry) => ({ entry, built: entry.built })), ...unseen.map((entry) => ({ entry, built: entry.planned }))];
  if (entries.length === 0) return false;

  // Where the plan and the build each have an element: a file one of them left behind holds no code of it, and shows nothing.
  const locations = new Map<string, CodeLocation[]>();
  for (const e of [...built.elements, ...plan.elements] satisfies VerifyElement[]) locations.set(e.id, [...(locations.get(e.id) ?? []), ...elementLocations(e)]);
  const locationsOf = (id: string) => locations.get(id) ?? [];
  const symbols = [...locations.values()].flat().flatMap(({ file, symbol }) => (symbol ? [{ file, symbol }] : []));
  const functions = new Set(symbols.map((l) => `${changes.deleted.get(l.file) ?? l.file}#${l.symbol.split(".").pop()}`));
  const methods = new Set(symbols.map((l) => l.symbol));
  const { links } = linksWithoutCalls({
    links: entries.map((e) => e.entry.planned),
    locationsOf: (id) => ({ base: locationsOf(id), now: locationsOf(id) }),
    isElement: (file, name) => functions.has(`${file}#${name}`),
    isMethod: (symbol) => methods.has(symbol),
    changes,
    fileText,
    skip: new Set(),
    root,
  });
  const sketches = new Set([...built.elements, ...plan.elements].filter((e) => e.type === "testcasesketch").map((e) => e.id));
  const gone = new Map(links.map((l) => [keyOf(l), l]));
  const found = entries.flatMap(({ entry, built: held }) => {
    const link = gone.get(keyOf(entry.planned));
    return link ? [{ entry, held, link }] : [];
  });

  const ways = await otherWays(found.map(({ entry }) => entry.planned), { locationsOf, isSketch: (id) => sketches.has(id), fileText, root, callPaths, placed });

  const settled = new Set<unknown>();
  const matches: RelationshipMatch[] = [];
  for (const [n, { entry, held, link }] of found.entries()) {
    const { caller, callee } = link.callAtBase;
    const was = `${caller} called ${callee} at the start of the range and makes no such call now`;
    const known = "path" in entry && entry.path ? `calls still join the ends another way: ${entry.path.join(" -> ")}` : ways[n];
    const bySource = locationsOf(entry.planned.source).some((l) => l.symbol && caller.endsWith(`#${l.symbol}`));
    const open = link.stillUsed
      ? link.stillUsed
      : known !== null
        ? known
        : suggested?.has(keyOf(held))
          ? "extraction suggests the link, so it may still be in the code"
          : !SHOWN_BY_A_CALL.has(entry.planned.predicate) || !bySource
            ? `a call alone does not show that a ${entry.planned.predicate} link is gone`
            : null;
    if (open !== null) {
      entry.reason += `. ${was}, but ${open}`;
      continue;
    }
    settled.add(entry);
    matches.push({ planned: entry.planned, built: held, op: "delete", match: "probable", reason: `${was}, and the code graph shows no other path of calls between the two (looked for ${CALL_PATH_LIMITS.hops} calls and ${CALL_PATH_LIMITS.nodes} symbols deep)` });
  }
  if (settled.size === 0) return false;
  report.relationships.matched.push(...matches);
  report.relationships.unverifiable = report.relationships.unverifiable.filter((u) => !settled.has(u));
  const left = toCheck.filter((d) => !settled.has(d));
  if (left.length) report.relationships.deletionsToCheck = left;
  else delete report.relationships.deletionsToCheck;
  return true;
}

/**
 * For each link, what may still join its ends in the code, or null when the code graph has every place they name and
 * shows no call from one to the other. A test case is no symbol of the graph, so its link is never null: its text says
 * how it may still get there, or that nothing seen leads there, for the agent to check.
 */
async function otherWays(
  links: readonly VerifyRelationship[],
  options: Pick<RemovedLinksInput, "callPaths" | "placed" | "root" | "fileText"> & { locationsOf: (id: string) => CodeLocation[]; isSketch: (id: string) => boolean }
): Promise<Array<string | null>> {
  const { callPaths, placed, root, fileText, locationsOf, isSketch } = options;
  if (links.length === 0) return [];
  if (!callPaths) return links.map(() => "the code graph was not asked whether calls still join the ends another way");
  /** The places an element's code is now: one a move left behind holds none of it. */
  const refs = (id: string): CodeRef[] => {
    const all = new Map(locationsOf(id).flatMap(({ file, symbol }) => (symbol ? [[`${file}#${symbol}`, { file, symbol }] as const] : [])));
    return [...all.values()].filter(({ file, symbol }) => isSketch(id) || fileText(file)?.includes(symbol.split(".").pop()!));
  };
  /** The files an element names without a symbol: any code in them may make the call. */
  const wholeFiles = (id: string) => {
    return [...new Set(locationsOf(id).flatMap(({ file, symbol }) => (!symbol && fileText(file) !== null ? [file] : [])))];
  };
  const ends = links.map((link) => ({ link, from: refs(link.source), to: refs(link.target), test: isSketch(link.source) }));
  const pairs = ends.flatMap(({ from, to, test }, n) => (test ? [] : from.flatMap((f) => to.map((t) => ({ n, from: f, to: t })))));
  const paths = pairs.length ? await callPaths(pairs.map(({ from, to }) => ({ from, to }))) : [];
  const there = pairs.length && placed ? await placed([...new Map(pairs.flatMap((p) => [p.from, p.to]).map((at) => [label(at), at])).values()]) : null;

  const cases = ends.flatMap(({ link, from, to, test }, n) => (test ? from.flatMap((f) => to.map((t) => ({ n, test: f, target: t, targetId: link.target }))) : []));
  const reader = cases.length ? createLinkReader(root, [...new Set(cases.flatMap((c) => [c.test.file, c.target.file]))]) : null;
  const evidence = reader ? await readTestsLinks(cases, reader, { find: callPaths, ...(placed ? { placed } : {}) }) : [];

  return ends.map(({ link, from, to, test }, n) => {
    const whole = [link.source, link.target].flatMap((id) => wholeFiles(id).map((file) => `${id} names the whole of ${file}`))[0];
    if (whole) return `${whole}, whose calls were not looked through`;
    const none = from.length === 0 ? link.source : to.length === 0 ? link.target : null;
    if (none) return `${none} names no symbol that is in the code now, so no other way could be looked for`;
    if (test) {
      const read = evidence.filter((_, i) => cases[i].n === n);
      const says = (read.find((e) => e.reading !== "no-path") ?? read[0]).says;
      return `${says[0].toLowerCase()}${says.slice(1)}`;
    }
    const path = paths.find((p, i) => pairs[i].n === n && p && p.length > 0);
    if (path) return `calls still join the ends another way: ${path.join(" -> ")}`;
    const lacking = [...from, ...to].filter((at) => !there?.has(label(at))).map(label);
    return lacking.length ? `the code graph could not be shown to have ${lacking.join(", ")} as the code is now, so no other way could be looked for` : null;
  });
}
