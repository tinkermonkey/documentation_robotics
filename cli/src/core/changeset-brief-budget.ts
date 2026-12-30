/**
 * Holds the default compact brief to its size budget (#2699). compactBrief lists the plan's parts
 * with limits on each, and on a large plan the parts together still pass what one answer should
 * weigh. Past the budget, in this order:
 *
 * 1. the reviewer's verdicts keep a share of the answer, the drop and ask ones first;
 * 2. a changed element's connection lines are cut (`connectionTotal` says how many it has), and
 *    when the elements still do not fit, they are counted per type (`changesByType`) instead: a
 *    part of the list would read as the plan;
 * 3. the other lists share what room is left.
 *
 * Every cut list is in `page` with its true length, and `more` names the call that reads it. The
 * description is the author's text and is never cut.
 */

import { deltaLists, type CompactBrief, type CompactChange } from "./changeset-brief-compact.js";
import type { BriefDelta } from "./changeset-brief-delta.js";
import type { ChangesetBrief } from "./changeset-analysis.js";
import { arrayAt, cutReview, cutReviewNote, REVIEW_SHARE, shareBudget, sliceAt, type AgentReview } from "./changeset-brief-cuts.js";
import { largestFitting } from "./paging.js";

/** The share of the budget the changed elements may take, when the rest would take more. */
const CHANGES_SHARE = 0.6;

/** Fewer connection lines than this per element say too little: the elements are then counted per type. */
const FEWEST_CONNECTIONS = 3;

/** intent.more once the budget cuts the intent lists: how many each holds is in `page`. */
const CUT_INTENT_MORE =
  'Lists hold only their first ids: counts has every total. changeset_brief with sections: ["intent"] pages every id (traced: true adds the traced).';

export interface BriefBudget {
  /** Bytes the answer keeps to. */
  budget: number;
  /** Bytes of a value as the caller serialises it. */
  measure: (value: unknown) => number;
  /** The call's arguments that say which changeset, and `since`: repeated in the calls named. */
  callArgs: Record<string, unknown>;
  /** The same brief with the changed elements counted per type. */
  summarised: () => CompactBrief;
  brief: ChangesetBrief;
  delta?: BriefDelta;
  review?: AgentReview;
  /** Fields the caller adds to the answer (the empty plan's, a note): measured with it. */
  extra?: Record<string, unknown>;
}

/** The lists of a compact brief that can be cut, each with the section that reads it whole. */
const LISTS: Array<[path: string, section: string]> = [
  ["changesByType", "changesByType"],
  ["gaps", "gaps"],
  ["acceptedGaps", "acceptedGaps"],
  ["descriptionMentions.unchanged.ids", "descriptionMentions"],
  ["descriptionMentions.notInModel.ids", "descriptionMentions"],
  ["intent.untraced", "intent"],
  ["intent.untracedByType", "intent"],
  ["intent.unanchored", "intent"],
  ["intent.traced", "intent"],
  ["intent.noCatalogRoute.ids", "intent"],
  ["intent.notWalked.ids", "intent"],
  ["unwired.elements", "unwired"],
  ["relationshipChanges", "relationshipChanges"],
  ["codeTouched", "codeTouched"],
  ["neighborFiles", "neighborFiles"],
  ["feedback", "feedback"],
  ["alreadyInBase.elements", "alreadyInBase"],
  ["alreadyInBase.relationships", "alreadyInBase"],
  ["netZero.ids", "summary"],
  ["changeset.drift.overlapping", "drift"],
  ["changeset.drift.baseChanges.elementsChanged", "drift"],
  ["changeset.drift.baseChanges.elementsRemoved", "drift"],
  ...[
    "elements.added",
    "elements.removed",
    "elements.updated",
    "relationships.added",
    "relationships.removed",
    "unstaged",
    "gaps.opened",
    "gaps.closed",
    "acceptedGaps.accepted",
    "acceptedGaps.reopened",
    "intent.newlyTraced",
    "intent.newlyUntraced",
  ].map((list): [string, string] => [`delta.${list}`, "delta"]),
];

/** A list's name in `page`: its path, without the wrappers that are not part of what it is. */
const pageKey = (path: string) => path.replace(/\.ids$/, "").replace(".baseChanges", "");

/** How long a list is in the plan, which the brief may already hold only the first entries of. */
function trueLength(path: string, brief: CompactBrief, list: unknown[], delta?: BriefDelta): number {
  const key = pageKey(path);
  if (key === "netZero") return brief.netZero!.count;
  if (key.startsWith("descriptionMentions.")) return brief.descriptionMentions![key.split(".")[1] as "unchanged" | "notInModel"].count;
  if (key.startsWith("intent.")) return (brief.intent.counts as Record<string, number>)[key.slice("intent.".length)] ?? list.length;
  if (key.startsWith("delta.") && delta) return deltaLists(delta)[key.slice("delta.".length)]?.length ?? list.length;
  if (key.startsWith("changeset.drift.elements")) {
    const counts = brief.changeset.drift?.baseChanges?.counts as Record<string, number> | undefined;
    return counts?.[key.slice("changeset.drift.".length)] ?? list.length;
  }
  return list.length;
}

/** A change with its first `cap` connection lines, the staged ones first, and how many it has. */
function withConnections(change: CompactChange, cap: number): CompactChange {
  if (change.connections.length <= cap) return change;
  const unchanged = (line: string) => line.endsWith(" (base)");
  const ordered = [...change.connections.filter((l) => !unchanged(l)), ...change.connections.filter(unchanged)];
  const sketches = change.testSketches ? change.testSketches.total - change.testSketches.listed : 0;
  return { ...change, connections: ordered.slice(0, cap), connectionTotal: change.connections.length + sketches };
}

/** The changed elements within their share of the budget, or the brief that counts them per type. */
function fitChanges(compact: CompactBrief, rest: Record<string, unknown>, options: BriefBudget): CompactBrief {
  const { budget, measure } = options;
  if (!compact.changes) return compact;
  const share = Math.max(budget * CHANGES_SHARE, budget - measure({ ...compact, changes: [], ...rest }));
  if (measure(compact.changes) <= share) return compact;
  const changes = compact.changes;
  const most = Math.max(0, ...changes.map((c) => c.connections.length));
  const capped = (cap: number) => changes.map((c) => withConnections(c, cap));
  const fits = (cap: number) => measure(capped(cap)) <= share;
  if (most <= FEWEST_CONNECTIONS || !fits(FEWEST_CONNECTIONS)) return options.summarised();
  return { ...compact, changes: capped(largestFitting(FEWEST_CONNECTIONS, most, fits)) };
}

/** The compact brief as it is when it fits its budget, else with the cuts that make it fit. */
export function fitCompactBrief(compact: CompactBrief, options: BriefBudget): CompactBrief & Record<string, unknown> {
  const { budget, measure, delta, review, extra = {} } = options;
  const whole = { ...compact, ...extra, ...(review ? { review } : {}) };
  if (measure(whole) <= budget) return whole;

  const shown = review ? cutReview(review, budget * REVIEW_SHARE, measure) : undefined;
  const rest = { ...extra, ...(shown ? { review: shown } : {}) };
  const base = fitChanges(compact, rest, options);
  const present = LISTS.filter(([path]) => (arrayAt(base, path)?.length ?? 0) > 0);
  const lists = present.map(([path]) => arrayAt(base, path)!);
  const connectionsCut = base.changes?.some((c) => c.connectionTotal !== undefined);

  /** The brief with `room` shared between its lists; a list's one entry heavier than `most` is left to its call. */
  const build = (room: number, most = Number.MAX_SAFE_INTEGER, over = false): CompactBrief & Record<string, unknown> => {
    const takes = shareBudget(lists, room, (item) => measure(item) + 1).map((take, i) =>
      take === 1 && measure(lists[i][0]) > most ? 0 : take
    );
    const out = sliceAt(
      base,
      present.map(([path]) => path),
      (list, path) => list.slice(0, takes[present.findIndex(([p]) => p === path)])
    );
    const cut = present.map(([path, section], i) => ({ path, section, take: takes[i], list: lists[i] })).filter((c) => c.take < c.list.length);
    const totals = Object.fromEntries(cut.map((c) => [pageKey(c.path), trueLength(c.path, base, c.list, delta)]));
    const returned = Object.fromEntries(cut.map((c) => [pageKey(c.path), c.take]));
    const sections = [...new Set(cut.map((c) => c.section))].filter((section) => section !== "changes");
    // Each argument goes in the calls it shapes: the unwired ones add their section to any call that carries them.
    const { since, unwired, unwiredLayers, hubThreshold, maxHops, ...own } = options.callArgs;
    const call = (named: string[]) =>
      `changeset_brief ${JSON.stringify({
        ...own,
        ...(named.includes("delta") ? { since } : {}),
        ...(named.includes("unwired") ? { unwired, unwiredLayers } : {}),
        // The delta traces intent too, so its lists depend on them.
        ...(named.includes("intent") || named.includes("delta") ? { hubThreshold, maxHops } : {}),
        sections: named,
        ...(named.includes("intent") && cut.some((c) => c.path === "intent.traced") ? { traced: true } : {}),
      })}`;
    // The changed elements and the drift's lists can run to thousands: each is read apart, so the other lists' pages stay few.
    const calls: Array<[what: string, named: string[]]> = [
      ["The changed elements, each with its connections", connectionsCut || out.changesByType ? ["changes"] : []],
      ["The other lists", sections.filter((section) => section !== "drift")],
      ["The drift's lists", sections.filter((section) => section === "drift")],
    ];
    const notes = [
      cut.length > 0
        ? (over
            ? "The counts and calls alone pass the size asked for; these lists are cut: "
            : `To keep this answer within ${Math.round(budget / 1024)} KB, these lists are cut: `) +
          `${cut.map((c) => `${pageKey(c.path)} ${c.take} of ${totals[pageKey(c.path)]}`).join(", ")} (targetBytes raises the size).`
        : "",
      connectionsCut ? "A change with connectionTotal lists part of its connections." : "",
      ...calls.filter(([, named]) => named.length > 0).map(([what, named]) => `${what}, a page at a time: ${call(named)}.`),
      cutReviewNote(shown, `changeset_brief ${JSON.stringify({ ...own, sections: ["review"] })}`) ?? "",
    ].filter(Boolean);
    // What the whole lists' own notes say of their first entries is wrong once those lists are cut further.
    const cutUnder = (prefix: string) => cut.some((c) => c.path.startsWith(prefix));
    const stated = cutUnder("delta.")
      ? base.more.replace(/The delta's lists hold their first \d+ entries \(delta\.counts has the full lengths\); /, "page has the delta's full lengths; ")
      : base.more;
    return {
      ...out,
      ...(cutUnder("intent.") && out.intent.more ? { intent: { ...out.intent, more: CUT_INTENT_MORE } } : {}),
      ...(cut.length > 0 ? { page: { offset: 0, totals, returned } } : {}),
      more: [...notes, stated].join(" "),
      ...rest,
    };
  };
  const fitted = build(largestFitting(0, budget, (room) => measure(build(room)) <= budget));
  if (measure(fitted) <= budget) return fitted;
  // One entry can be heavy (an element's whole unwired listing), and the single entries of many lists can pass the
  // budget together: the lists with the heaviest first entries then hold none, and the others are sized again.
  const most = largestFitting(0, Math.floor(budget / 8), (n) => measure(build(0, n)) <= budget);
  // Holding no entry can weigh more than holding a light one (the cut list is then named), so the size is tested at `most`.
  if (measure(build(0, most)) > budget) return build(0, budget / 8, true);
  return build(largestFitting(0, budget, (room) => measure(build(room, most)) <= budget), most);
}
