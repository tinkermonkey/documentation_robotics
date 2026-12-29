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
  /** The links extraction suggests (`source::predicate::target`): their delete is never read as built. */
  suggested?: ReadonlySet<string>;
}

const keyOf = (r: VerifyRelationship) => `${r.source}::${r.predicate}::${r.target}`;

/**
 * Moves each planned delete whose call the range removed to the matches, as a probable one with what shows it.
 * One the code does not settle stays where it is, with what was seen. True when a delete moved.
 */
export async function settleRemovedLinks({ report, plan, built, changes, fileText, root, callPaths, suggested }: RemovedLinksInput): Promise<boolean> {
  const toCheck = report.relationships.deletionsToCheck ?? [];
  // An end extraction can't see leaves the delete unverifiable; the code answers for it all the same.
  const unseen = report.relationships.unverifiable.filter((u) => u.op === "delete");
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
  const gone = new Map(links.map((l) => [keyOf(l), l]));
  const found = entries.flatMap(({ entry, built: held }) => {
    const link = gone.get(keyOf(entry.planned));
    return link ? [{ entry, held, link }] : [];
  });

  /** `null` when the graph was not asked, for a link the call path reading left without an answer. */
  const joined = async (planned: VerifyRelationship): Promise<string[] | null | undefined> => {
    const [from, to] = [planned.source, planned.target].map((id) => locationsOf(id).find((l) => l.symbol));
    if (!callPaths || !from || !to) return undefined;
    return (await callPaths([{ from: { file: from.file, symbol: from.symbol! }, to: { file: to.file, symbol: to.symbol! } }]))[0];
  };

  const settled = new Set<unknown>();
  const matches: RelationshipMatch[] = [];
  for (const { entry, held, link } of found) {
    const { caller, callee } = link.callAtBase;
    const was = `${caller} called ${callee} at the start of the range and makes no such call now`;
    const path = "path" in entry && entry.path ? entry.path : await joined(entry.planned);
    const bySource = locationsOf(entry.planned.source).some((l) => l.symbol && caller.endsWith(`#${l.symbol}`));
    const open = link.stillUsed
      ? link.stillUsed
      : path === undefined
        ? "the code graph was not asked whether calls still join the ends another way"
        : path
          ? `calls still join the ends another way: ${path.join(" -> ")}`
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
