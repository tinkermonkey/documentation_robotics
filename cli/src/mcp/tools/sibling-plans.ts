/**
 * Staged plans in the other checkouts of a project (#1368), for changeset_create and
 * project_status: what the central process's farm knows about a project's worktrees, read now.
 * When the farm can't tell (no project owns the folder, the registry failed), the section says so
 * with the reason; it never shows none in place of "could not look".
 */

import type { SiblingPlan } from "../../core/checkout-types.js";
import type { Changeset } from "../../core/changeset.js";
import { matchSiblingPlans, RECORD_PURPOSES, type PlanCandidate, type SiblingPlanMatch } from "../../core/sibling-plans.js";
import { getErrorMessage } from "../../utils/errors.js";
import { DEFAULT_CENTRAL_DEPS, resolveSessionCheckout, type CentralDeps } from "./central-viewer.js";

export type SiblingPlansSection =
  | {
      status: "ok";
      plans: SiblingPlan[];
      /** What could not be read: an empty `plans` is "none" only without these. */
      notes: string[];
      /** The branch of the checkout asking: an issue number in it says what its plans are for. */
      branch?: string | null;
    }
  | { status: "unavailable"; reason: string };

/** Why the farm can't say what other checkouts of `dir` have staged, with the command that registers its repository (#2457). */
async function noProjectReason(dir: string, deps: Pick<CentralDeps, "openRegistry">): Promise<string> {
  const preview = await (await deps.openRegistry(dir)).previewRegistration(dir).catch(() => null);
  return (
    `No project in the farm owns ${dir}, so the farm can't say what other checkouts of this project have staged.` +
    (preview ? ` Register the repository ${preview.repository} (its worktrees come with it): ${preview.call}` : "")
  );
}

/** The staged plans in the other checkouts of the project `dir` is in. */
export async function collectSiblingPlans(
  dir: string,
  deps: Pick<CentralDeps, "openRegistry"> = DEFAULT_CENTRAL_DEPS
): Promise<SiblingPlansSection> {
  try {
    const session = await resolveSessionCheckout(dir, { deps });
    if (!session) {
      return { status: "unavailable", reason: await noProjectReason(dir, deps) };
    }
    const { ref, checkout } = session.resolved;
    const { plans, notes } = await session.registry.siblingPlans(
      ref.project,
      ref.checkout
    );
    return { status: "ok", plans, notes, branch: checkout.branch };
  } catch (error) {
    return {
      status: "unavailable",
      reason: `The farm could not list other checkouts' plans: ${getErrorMessage(error)}`
    };
  }
}

/** The staged plans of the project's other checkouts as changesets one can read whole (#2409): what changeset_overlaps compares. */
export type SiblingChangesets =
  | {
      status: "ok";
      /** Every staged plan in the other checkouts, records included, one entry per checkout holding it. */
      plans: SiblingPlan[];
      notes: string[];
      /** The plan's changeset, loaded from the checkout that holds it; null when it is gone. */
      load: (plan: SiblingPlan) => Promise<Changeset | null>;
    }
  | { status: "unavailable"; reason: string };

/** The same plan set collectSiblingPlans reads, with a way to load each plan's changes. */
export async function collectSiblingChangesets(
  dir: string,
  deps: Pick<CentralDeps, "openRegistry"> = DEFAULT_CENTRAL_DEPS
): Promise<SiblingChangesets> {
  try {
    const session = await resolveSessionCheckout(dir, { deps });
    if (!session) {
      return { status: "unavailable", reason: await noProjectReason(dir, deps) };
    }
    const { ref } = session.resolved;
    const { plans, notes } = await session.registry.siblingPlans(
      ref.project,
      ref.checkout
    );
    return {
      status: "ok",
      plans,
      notes,
      load: (plan) =>
        session.registry.siblingChangeset(ref.project, plan.checkout, plan.id)
    };
  } catch (error) {
    return {
      status: "unavailable",
      reason: `The farm could not list other checkouts' plans: ${getErrorMessage(error)}`,
    };
  }
}

/**
 * The sibling plan a name or id means: one plan, wherever checkouts hold it (a plan staged in
 * several checkouts is one id). More than one plan under that name is ambiguous: the agent names the id.
 */
export function findSiblingPlan(
  plans: SiblingPlan[],
  ref: string
): { plan: SiblingPlan } | { ambiguous: SiblingPlan[] } | null {
  const hits = plans.filter((p) => p.id === ref || p.name === ref);
  const ids = new Set(hits.map((p) => p.id));
  if (ids.size === 0) return null;
  if (ids.size > 1) return { ambiguous: hits };
  return { plan: hits.find((p) => p.active) ?? hits[0] };
}

/** ", staged 12 days ago" for a plan whose metadata says when it was created, else nothing. */
function planAge(plan: SiblingPlan, now: number): string {
  const created = plan.created ? Date.parse(plan.created) : NaN;
  if (Number.isNaN(created)) return "";
  const days = Math.floor((now - created) / 86_400_000);
  if (days < 1) return ", staged today";
  return `, staged ${days} day${days === 1 ? "" : "s"} ago`;
}

/** A section's sentence, or what to do about it, for the agent planning here. One line per plan, naming the checkouts that hold it. */
export function siblingPlansWarning(matches: SiblingPlanMatch[], now: number = Date.now()): string {
  const byId = new Map<string, { match: SiblingPlanMatch; checkouts: string[] }>();
  for (const match of matches) {
    const held = byId.get(match.plan.id);
    if (held) held.checkouts.push(match.plan.checkout);
    else byId.set(match.plan.id, { match, checkouts: [match.plan.checkout] });
  }
  const lines = [...byId.values()].map(({ match: { plan, reasons }, checkouts }) => {
    const where = checkouts.length === 1 ? `checkout ${checkouts[0]}` : `checkouts ${checkoutNames(checkouts)}`;
    return `"${plan.name}" in ${where}${plan.branch ? ` (branch ${plan.branch})` : ""}${planAge(plan, now)}: ${reasons.join(", ")}`;
  });
  return (
    `A plan that looks like this one is already staged in another checkout: ${lines.join("; ")}. ` +
    "Each match says what matched; judge it by reading the plan (in that checkout's changesets folder, under its path) before planning the same work twice. " +
    "changeset_overlaps with the plan's name compares what it stages with what this plan stages. " +
    "If it is the same work, discard this plan (changeset_discard, with the user's say) and continue there. " +
    "If that checkout is a finished build's leftover (its branch merged, its work landed), clear it there: changeset_discard in that checkout, or remove the worktree (git worktree remove). " +
    "This is a warning: nothing was refused."
  );
}

export { matchSiblingPlans };
export type { PlanCandidate };

/** How many checkouts a listed plan names before it says how many more hold it. */
const CHECKOUTS_SHOWN = 5;

function checkoutNames(checkouts: string[]): string {
  return checkouts.length > CHECKOUTS_SHOWN
    ? `${checkouts.slice(0, CHECKOUTS_SHOWN).join(", ")} and ${checkouts.length - CHECKOUTS_SHOWN} more`
    : checkouts.join(", ");
}

/** A sibling plan as a result lists it: once, with the checkouts that hold it (the first few, and how many in all). */
export type ListedPlan = ReturnType<typeof shortPlan> & { checkouts: string[]; checkoutCount?: number };

/**
 * One entry per plan id (#1617, #2435): a plan staged in a project's many worktrees is one plan, held
 * by many checkouts. The entry is the copy that is a checkout's active changeset, else the first.
 */
export function onePerPlan(plans: SiblingPlan[]): ListedPlan[] {
  const byId = new Map<string, SiblingPlan[]>();
  for (const plan of plans) byId.set(plan.id, [...(byId.get(plan.id) ?? []), plan]);
  return [...byId.values()].map((copies) => {
    const checkouts = copies.map((c) => c.checkout);
    return {
      ...shortPlan(copies.find((c) => c.active) ?? copies[0]),
      checkouts: checkouts.slice(0, CHECKOUTS_SHOWN),
      ...(checkouts.length > CHECKOUTS_SHOWN ? { checkoutCount: checkouts.length } : {}),
    };
  });
}

/**
 * The fields changeset_create adds for the plans staged in other checkouts (#2435): a count and the
 * plans that match this one, not the list. Landed plans and verification or upgrade records are
 * counted, never listed; the call that lists every plan is named. Nothing when there are none and all was read.
 */
export function siblingPlanFields(
  section: SiblingPlansSection,
  matches: SiblingPlanMatch[]
): Record<string, unknown> {
  if (section.status === "unavailable") {
    return { siblingPlans: { status: "unavailable", reason: section.reason } };
  }
  const notes = section.notes.length > 0 ? { siblingPlansNotRead: section.notes } : {};
  if (section.plans.length === 0) return notes;
  const all = onePerPlan(section.plans);
  const matched = new Set(matches.map((m) => m.plan.id));
  const isRecord = (plan: ListedPlan) => !!plan.purpose && RECORD_PURPOSES.has(plan.purpose);
  const listed = all.filter((plan) => matched.has(plan.id));
  const records = all.filter((plan) => !matched.has(plan.id) && isRecord(plan)).length;
  const landed = all.filter((plan) => !matched.has(plan.id) && !isRecord(plan) && plan.landed).length;
  return {
    ...notes,
    siblingPlans: {
      status: "ok",
      total: all.length,
      matching: listed,
      landed,
      records,
      others: all.length - listed.length - landed - records,
      more:
        `${all.length} plan${all.length === 1 ? " is" : "s are"} staged in other checkouts; ` +
        (listed.length === 0 ? "none of them matches this plan, so none is listed. " : `${listed.length} that match${listed.length === 1 ? "es" : ""} this plan ${listed.length === 1 ? "is" : "are"} listed. `) +
        'project_status with list: "siblingPlans" lists every one (landed ones and records included), once each; changeset_overlaps compares what they stage with this plan once it stages something.',
    },
    ...(matches.length > 0 ? { siblingWarning: siblingPlansWarning(matches) } : {}),
  };
}

const DESCRIPTION_SHOWN = 200;

/** A sibling plan as a result lists it: its intent cut short (read it in full in its checkout). */
export function shortPlan(plan: SiblingPlan): Omit<SiblingPlan, "path" | "description"> & { path: string; description?: string } {
  const description = plan.description?.trim();
  return {
    ...plan,
    ...(description
      ? { description: description.length > DESCRIPTION_SHOWN ? `${description.slice(0, DESCRIPTION_SHOWN)}…` : description }
      : {}),
  };
}
