/**
 * The three-way comparison of links (#2866): what one side first found, what it leaves, and what the other has now.
 *
 * Links are known by the elements at their ends, never by dotted ids, so whoever calls this says which elements those
 * are. Neither a plan nor a landing is known here: a landing compares a plan with the base, a merge two models.
 */

import { sameField } from "./landing-merge.js";

/** A link as one side has it: its properties, or null where there is no link. */
export type LinkState = { properties?: Record<string, unknown> } | null;

/** What one side does to a link. */
export interface LinkEdit {
  /** The states it changed the link from, the first it found first. Later ones are what the other side had by then. */
  found: LinkState[];
  leaves: LinkState;
}

/** What a link should be once both sides are in one model, or that they disagree. */
export type LinkOutcome = { state: LinkState; clash?: undefined } | { clash: true };

export const sameLinkState = (one: LinkState, other: LinkState): boolean =>
  one === null || other === null ? one === other : sameField(one.properties, other.properties);

/**
 * What a link should be. A side that left it as it found it did nothing to it, so the other's stands; one that
 * changed it from what the other has now knew of that, so its own does. A link both made is one link, as the other
 * side has it. Anything else is two different changes to one link.
 */
export function compareLink(edit: LinkEdit | undefined, now: LinkState): LinkOutcome {
  if (!edit || sameLinkState(edit.leaves, now)) return { state: now };
  if (edit.found.some((state) => sameLinkState(state, now))) return { state: edit.leaves };
  if (sameLinkState(edit.found[0], edit.leaves)) return { state: now };
  if (edit.found[0] === null && edit.leaves !== null && now !== null) return { state: now };
  return { clash: true };
}
