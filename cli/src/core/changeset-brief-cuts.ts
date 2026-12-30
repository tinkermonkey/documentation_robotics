/**
 * The cuts that keep a changeset answer within its size budget (#2699), shared by the default brief,
 * the sections answer and changeset_show: a page of one element's connections, the reviewer's
 * verdicts cut to a share of the answer, a list taken out of a nested object, and the split of a
 * budget between lists that are read by different calls.
 *
 * Nothing here drops anything: every cut names its total, and the answer that makes it names the
 * call that reads the rest.
 */

import type { reviewForAgent } from "./changeset-review.js";
import { largestFitting, pageOf, type Page } from "./paging.js";

/** Element ids one codeTouched entry holds; a file with more is listed in several entries, none dropped. */
export const FILE_IDS_PER_ENTRY = 50;

/**
 * Connections listed of an element whose own text already fills the budget, where listing fewer
 * would not bring the answer under it (as model_show does).
 */
export const OVERSIZED_CONNECTIONS = 25;

/** An element's connections a page at a time: how many it has, and where this page sits in them. */
export interface ConnectionWindow<T> {
  connections: T[];
  connectionTotal: number;
  connectionPage: Page;
}

/**
 * `cap` of an element's connections from `offset`, the ones the changeset stages first. `all` is
 * every connection of the element, whatever else the answer shows, so a page read with other filters
 * is the same page.
 */
export function connectionWindow<T>(all: readonly T[], staged: (connection: T) => boolean, offset: number, cap: number): ConnectionWindow<T> {
  const ordered = [...all.filter(staged), ...all.filter((connection) => !staged(connection))];
  const { items, page } = pageOf(ordered, { offset, limit: Math.max(1, cap) }, 1);
  return { connections: items, connectionTotal: all.length, connectionPage: page };
}

/** The list at a dotted path of an object (`walk.blockedByHub`), when there is one. */
export function arrayAt(object: unknown, path: string): unknown[] | undefined {
  let at = object as Record<string, unknown> | undefined;
  for (const key of path.split(".")) at = at?.[key] as Record<string, unknown> | undefined;
  return Array.isArray(at) ? at : undefined;
}

/** A copy of `object` with each list at `paths` replaced by what `slice` returns for it; the object itself is untouched. */
export function sliceAt<T extends object>(object: T, paths: readonly string[], slice: (list: unknown[], path: string) => unknown[]): T {
  const copy = { ...object } as Record<string, unknown>;
  const copied = new Set<object>([copy]);
  for (const path of paths) {
    const list = arrayAt(object, path);
    if (!list) continue;
    const keys = path.split(".");
    let at = copy;
    for (const key of keys.slice(0, -1)) {
      let next = at[key] as Record<string, unknown>;
      if (!copied.has(next)) {
        next = { ...next };
        copied.add(next);
        at[key] = next;
      }
      at = next;
    }
    at[keys[keys.length - 1]] = slice(list, path);
  }
  return copy as T;
}

/**
 * How many items each list keeps so that together they weigh about `budget`: every list gets the
 * same number of bytes, one that needs less takes only what it needs, and none that has items is
 * left without one. For lists that are each read by their own call, not paged by one offset.
 */
export function shareBudget(lists: readonly (readonly unknown[])[], budget: number, size: (item: unknown) => number): number[] {
  const sums = lists.map((list) => {
    let sum = 0;
    return list.map((item) => (sum += size(item)));
  });
  const takes = (share: number) => sums.map((list) => Math.max(Math.min(1, list.length), list.filter((sum) => sum <= share).length));
  const weight = (share: number) => takes(share).reduce((total, take, i) => total + (take > 0 ? sums[i][take - 1] : 0), 0);
  const most = Math.max(0, ...sums.map((list) => list[list.length - 1] ?? 0));
  return takes(largestFitting(0, most, (share) => weight(share) <= budget));
}

/** The reviewer's verdicts as the brief and changeset_show report them. */
export type AgentReview = NonNullable<ReturnType<typeof reviewForAgent>>;

/** The verdicts cut to fit: counted per verdict, with a page of them, the drop and ask ones first. */
export type CutReview = AgentReview & { counts?: Record<string, number>; page?: Page };

/** The share of an answer the verdicts may take when the call did not ask for them. */
export const REVIEW_SHARE = 1 / 4;

/** The share of a sections answer the delta may take when the call did not name it. */
export const DELTA_SHARE = 1 / 4;

/** The most ids of a long `ids` filter an answer repeats back. */
export const FILTER_IDS_ECHOED = 20;

/**
 * The verdicts whole when they weigh at most `room`; else as many as do, the ones that change what a
 * build does (drop, ask) first, counted per verdict. `changeset_brief sections: ["review"]` pages
 * every one, in the order the review holds them.
 */
export function cutReview(review: AgentReview, room: number, measure: (value: unknown) => number): CutReview {
  if (measure({ review }) <= room) return review;
  const counts: Record<string, number> = {};
  for (const d of review.decisions) counts[d.verdict] = (counts[d.verdict] ?? 0) + 1;
  const ordered = [...review.decisions.filter((d) => d.verdict !== "keep"), ...review.decisions.filter((d) => d.verdict === "keep")];
  const cut = (n: number): CutReview => ({
    ...review,
    counts,
    decisions: ordered.slice(0, n),
    page: { total: ordered.length, returned: n, offset: 0 },
  });
  return cut(largestFitting(Math.min(1, ordered.length), ordered.length, (n) => measure({ review: cut(n) }) <= room));
}

/** The line that names the call for the verdicts a cut review leaves out; undefined when it is whole. */
export function cutReviewNote(review: CutReview | undefined, call: string): string | undefined {
  if (!review?.page) return undefined;
  return (
    `review lists ${review.page.returned} of the reviewer's ${review.page.total} verdicts, the drop and ask ones first ` +
    `(review.counts has each verdict's number): ${call} pages every one.`
  );
}
