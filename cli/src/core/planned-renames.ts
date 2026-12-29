/**
 * The renames in a plan (#2742). `model_update` with a new id stages the old element's delete, the new
 * element's add and, for each of its links, a delete and an add with that end replaced. Read one by one
 * they look like work the build never did: extraction renames nothing, so the as-built side still has the
 * old id and its links. Read together they are one change.
 *
 * The add keeps the deleted element's `created_at`, so equal times make a candidate, but elements staged in
 * one call share a time too: where several fit, the code named, the links moved and the description single
 * a pair out, and a tie is left as the deletes and adds it is staged as. Links alone don't say which of more
 * deletes than adds was renamed: the plan may give the new id a link of an element it does delete.
 */

import { isDeepStrictEqual } from "node:util";
import type { Plan, PlannedElementChange, PlannedRelationshipChange, VerifyRelationship } from "./changeset-verify.js";

/** A link a rename moved, under the new id. */
export interface RenamedLink extends VerifyRelationship {
  /** It is compared with the build as well: a renamed test case sketch's `tests` link, which its test can show. */
  compared?: true;
}

/** One planned rename of an element's id. */
export interface PlannedRename {
  from: string;
  to: string;
  /** The links it moved. */
  links: RenamedLink[];
  /** What shows that the delete and the add are one rename. */
  reason: string;
  /** Code (`file#symbol`) the old id named and the new one doesn't, which is still there: perhaps left behind. */
  stillInCode?: string[];
}

export interface PlannedRenames {
  renames: PlannedRename[];
  /** Deletes and adds that share a created date with nothing to say which became which. */
  unpaired: Array<{ from: string; candidates: string[] }>;
}

const keyOf = (r: VerifyRelationship) => `${r.source}::${r.predicate}::${r.target}`;

/** The locations both name, or nothing when either names no code. */
function sharesCode(a: PlannedElementChange, b: PlannedElementChange): boolean {
  const places = (e: PlannedElementChange) => (e.sourceReference?.locations ?? []).map((l) => `${l.file}#${l.symbol ?? ""}`);
  const there = new Set(places(b));
  return places(a).some((place) => there.has(place));
}

export function plannedRenames(plan: Pick<Plan, "elements" | "relationships">): PlannedRenames {
  const groups = new Map<string, { deletes: PlannedElementChange[]; adds: PlannedElementChange[] }>();
  for (const element of plan.elements) {
    if (!element.createdAt || element.op === "update") continue;
    let group = groups.get(element.createdAt);
    if (!group) groups.set(element.createdAt, (group = { deletes: [], adds: [] }));
    (element.op === "delete" ? group.deletes : group.adds).push(element);
  }

  const byOp = (op: PlannedRelationshipChange["op"]) => plan.relationships.filter((r) => r.op === op);
  const deletedLinks = byOp("delete");
  const addedLinks = byOp("add");
  const createdAt = new Map(plan.elements.map((e) => [`${e.op} ${e.id}`, e.createdAt]));
  /** The other end of a moved link stays as it is, unless it is renamed too. */
  const sameEnd = (before: string, after: string) => {
    if (before === after) return true;
    const time = createdAt.get(`delete ${before}`);
    return !!time && time === createdAt.get(`add ${after}`);
  };
  const moved = (from: string, to: string) =>
    deletedLinks.filter((d) =>
      addedLinks.some(
        (a) =>
          a.predicate === d.predicate &&
          ((d.source === from && a.source === to && (sameEnd(d.target, a.target) || (d.target === from && a.target === to))) ||
            (d.target === from && a.target === to && sameEnd(d.source, a.source)))
      )
    ).length;

  const pairs: Array<{ from: PlannedElementChange; to: PlannedElementChange; reason: string }> = [];
  const unpaired: PlannedRenames["unpaired"] = [];
  for (const { deletes, adds } of groups.values()) {
    if (!deletes.length || !adds.length) continue;
    const left = { deletes: [...deletes], adds: [...adds] };
    const take = (from: PlannedElementChange, to: PlannedElementChange, reason: string) => {
      pairs.push({ from, to, reason });
      left.deletes.splice(left.deletes.indexOf(from), 1);
      left.adds.splice(left.adds.indexOf(to), 1);
    };
    const evidence: Array<[(from: PlannedElementChange, to: PlannedElementChange) => number, string]> = [
      [(from, to) => Number(sharesCode(from, to)), "it names the same code"],
      [(from, to) => (left.deletes.length > left.adds.length ? 0 : moved(from.id, to.id)), "its links moved to the new id"],
      [(from, to) => Number(!!from.description && from.description === to.description && isDeepStrictEqual(from.attributes, to.attributes)), "its description and attributes are the same"],
    ];
    for (const [score, reason] of evidence) {
      // The best for each other, with no equal: anything less is a guess.
      const only = <T>(items: T[], of: (item: T) => number): T | undefined => {
        const best = Math.max(0, ...items.map(of));
        const top = best > 0 ? items.filter((item) => of(item) === best) : [];
        return top.length === 1 ? top[0] : undefined;
      };
      for (const from of [...left.deletes]) {
        const to = only(left.adds, (add) => score(from, add));
        if (to && only(left.deletes, (del) => score(del, to)) === from) take(from, to, `the added element was created when the deleted one was, and ${reason}`);
      }
    }
    if (left.deletes.length === 1 && left.adds.length === 1) {
      take(left.deletes[0], left.adds[0], "the added element was created when the deleted one was, and no other fits");
    }
    if (left.adds.length > 0) for (const { id } of left.deletes) unpaired.push({ from: id, candidates: left.adds.map((a) => a.id) });
  }

  const renamedTo = new Map(pairs.map(({ from, to }) => [from.id, to.id]));
  const typeOf = new Map(pairs.map(({ to }) => [to.id, to.type]));
  const added = new Set(addedLinks.map(keyOf));
  const now = (id: string) => renamedTo.get(id) ?? id;
  const linksOf = new Map<string, RenamedLink[]>();
  for (const link of deletedLinks) {
    const owner = [link.source, link.target].find((id) => renamedTo.has(id));
    const after = { source: now(link.source), predicate: link.predicate, target: now(link.target) };
    if (!owner || !added.has(keyOf(after))) continue;
    const compared = link.predicate === "tests" && typeOf.get(after.source) === "testcasesketch";
    linksOf.set(owner, [...(linksOf.get(owner) ?? []), { ...after, ...(compared ? { compared: true as const } : {}) }]);
  }
  return {
    renames: pairs.map(({ from, to, reason }) => ({ from: from.id, to: to.id, links: linksOf.get(from.id) ?? [], reason })),
    unpaired,
  };
}
