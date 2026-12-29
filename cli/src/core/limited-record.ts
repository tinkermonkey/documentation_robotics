/**
 * changeset_verify against an as-built record that codebase_extract limited to some of its range's files (`files` with `since`,
 * #2444). The record read only those files, so it says nothing of the others: a planned item it can't place in them is neither
 * missing, nor matched by what was already in the model, nor a deletion that wasn't done. Each is unverifiable, with that reason.
 */

import { sourceFiles } from "./changeset-matching.js";
import type { BuiltSide, Plan, VerifyElement, VerifyRelationship, VerifyReport } from "./changeset-verify.js";

/** Why an item of a limited record is unverifiable. */
export const OUTSIDE_LIMIT_REASON =
  "the as-built record was limited by files to part of its range, and this item's code is not among them (or its source reference names no file), " +
  "so the record says nothing of it: read the code, or verify against a record of the whole range";

/**
 * Moves what a limited record can't judge to unverifiable, and returns how many items moved. The caller recounts the summary.
 *
 * A match stands on an element with a source file among the record's, or one the record itself staged that names no file. A "missing"
 * or "not done" stands only when every file the item names is among them.
 */
export function applyRecordLimit(report: VerifyReport, plan: Plan, built: BuiltSide, limitedTo: readonly string[]): number {
  const inLimit = new Set(limitedTo);
  const named = new Map<string, Set<string>>();
  for (const element of [...plan.elements, ...built.elements, ...(built.changedElements ?? [])] as VerifyElement[]) {
    const files = named.get(element.id) ?? named.set(element.id, new Set()).get(element.id)!;
    for (const file of sourceFiles(element)) files.add(file);
  }
  const filesOf = (id: string) => [...(named.get(id) ?? [])];
  const allIn = (id: string) => filesOf(id).length > 0 && filesOf(id).every((f) => inLimit.has(f));
  const someIn = (id: string) => filesOf(id).some((f) => inLimit.has(f));
  const stagedElements = new Set((built.changedElements ?? []).map((e) => e.id));
  const linkKey = (r: VerifyRelationship) => JSON.stringify([r.source, r.predicate, r.target]);
  const stagedLinks = new Set((built.changedRelationships ?? []).map(linkKey));
  const planned = new Map(plan.elements.map((e) => [e.id, e]));
  let moved = 0;

  /** Keeps the items the record can speak for; hands the others to `drop`. */
  const keep = <T>(items: T[], stands: (item: T) => boolean, drop: (item: T) => void): T[] =>
    items.filter((item) => {
      if (stands(item)) return true;
      moved++;
      drop(item);
      return false;
    });
  const unseenElement = (id: string) => {
    const element = planned.get(id);
    if (!element) return;
    report.elements.unverifiable.push({ planned: id, layer: element.layer, type: element.type, name: element.name, op: element.op, reason: OUTSIDE_LIMIT_REASON });
  };
  const e = report.elements;
  const matchStands = (m: { built: string }) => someIn(m.built) || (filesOf(m.built).length === 0 && stagedElements.has(m.built));
  e.matched = keep(e.matched, matchStands, (m) => unseenElement(m.planned));
  e.divergent = keep(e.divergent, matchStands, (m) => unseenElement(m.planned));
  e.missing = keep(e.missing, (m) => allIn(m.planned), (m) => unseenElement(m.planned));
  e.deletionsNotDone = keep(e.deletionsNotDone, (d) => allIn(d.built), (d) => unseenElement(d.planned));

  const r = report.relationships;
  const outside: typeof r.unverifiable = [];
  const unseenLink = (link: VerifyRelationship, op: "add" | "delete") => outside.push({ planned: link, op, reason: OUTSIDE_LIMIT_REASON });
  const linkStands = (m: { planned: VerifyRelationship; built: VerifyRelationship }) =>
    stagedLinks.has(linkKey(m.built)) || [m.built.source, m.built.target, m.planned.source, m.planned.target].some(someIn);
  const bothIn = (link: VerifyRelationship) => allIn(link.source) && allIn(link.target);
  r.matched = keep(r.matched, linkStands, (m) => unseenLink(m.planned, m.op));
  r.divergent = keep(r.divergent, linkStands, (m) => unseenLink(m.planned, m.op));
  r.missing = keep(r.missing, (m) => bothIn(m.planned), (m) => unseenLink(m.planned, "add"));
  // Listed to check already: past the limit, the build not showing it says nothing at all.
  r.unverifiable = keep(r.unverifiable, (u) => !u.notFoundInBuild || bothIn(u.planned), (u) => unseenLink(u.planned, u.op));
  r.deletionsNotDone = keep(r.deletionsNotDone, (d) => bothIn(d.planned), (d) => unseenLink(d.planned, "delete"));
  // These lists too say the build doesn't show a link, so they stand on the rule of a missing one. A suggested link stays:
  // the record's own run suggested it.
  r.testsToCheck = keep(r.testsToCheck ?? [], (m) => bothIn(m.planned), (m) => unseenLink(m.planned, "add"));
  r.callPathsToCheck = keep(r.callPathsToCheck ?? [], (m) => bothIn(m.planned), (m) => unseenLink(m.planned, "add"));
  r.deletionsToCheck = keep(r.deletionsToCheck ?? [], (d) => bothIn(d.planned), (d) => unseenLink(d.planned, "delete"));
  r.unverifiable.push(...outside);
  for (const list of ["testsToCheck", "callPathsToCheck", "deletionsToCheck"] as const) if (!r[list]!.length) delete r[list];
  return moved;
}

/** Said first in the report's notes: what the report is, and isn't, a check of. */
export function limitedRecordNote(files: readonly string[], moved: number): string {
  return (
    `This as-built record was limited by files to ${files.length} file(s) of its range (the changeset's scope.limitedTo), so this is not a check of the whole plan's build: ` +
    `${moved} planned item(s) it can't place in those files are unverifiable, not missing and not matched.`
  );
}
