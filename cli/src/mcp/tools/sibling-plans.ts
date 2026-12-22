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

/** The staged plans in the other checkouts of the project `dir` is in. */
export async function collectSiblingPlans(
  dir: string,
  deps: Pick<CentralDeps, "openRegistry"> = DEFAULT_CENTRAL_DEPS
): Promise<SiblingPlansSection> {
  try {
    const session = await resolveSessionCheckout(dir, { deps });
    if (!session) {
      return {
        status: "unavailable",
        reason: `No project in the farm owns ${dir}, so the farm can't say what other checkouts of this project have staged.`,
      };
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
      return {
        status: "unavailable",
        reason: `No project in the farm owns ${dir}, so the farm can't say what other checkouts of this project have staged.`
      };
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

/** A section's sentence, or what to do about it, for the agent planning here. */
export function siblingPlansWarning(matches: SiblingPlanMatch[], now: number = Date.now()): string {
  const lines = matches.map(
    ({ plan, reasons }) =>
      `"${plan.name}" in checkout ${plan.checkout}${plan.branch ? ` (branch ${plan.branch})` : ""}${planAge(plan, now)}: ${reasons.join(", ")}`
  );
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

/** The fields changeset_create adds for the plans staged in other checkouts: nothing when there are none and all was read. */
export function siblingPlanFields(
  section: SiblingPlansSection,
  matches: SiblingPlanMatch[]
): Record<string, unknown> {
  if (section.status === "unavailable") {
    return { siblingPlans: { status: "unavailable", reason: section.reason } };
  }
  const notes = section.notes.length > 0 ? { siblingPlansNotRead: section.notes } : {};
  if (section.plans.length === 0) return notes;
  const listed = listablePlans(section.plans, matches);
  const shown = listed.plans.slice(0, SIBLING_PLANS_SHOWN);
  return {
    ...notes,
    siblingPlans: shown,
    ...(listed.plans.length > shown.length || listed.records > 0
      ? {
          siblingPlansPage: {
            total: listed.plans.length,
            returned: shown.length,
            ...(listed.records > 0 ? { recordsLeftOut: listed.records } : {}),
            more: 'project_status with list: "siblingPlans" pages the rest; records (verification and upgrade records) are never plans to repeat.',
          },
        }
      : {}),
    ...(matches.length > 0 ? { siblingWarning: siblingPlansWarning(matches) } : {}),
  };
}

/** How many sibling plans changeset_create names; project_status pages the rest. */
const SIBLING_PLANS_SHOWN = 10;

/**
 * The plans to name (#1617): one entry per changeset id, naming every checkout that holds it, and
 * no verification or upgrade record (they are never planned again) unless it matched this plan.
 */
function listablePlans(
  plans: SiblingPlan[],
  matches: SiblingPlanMatch[]
): { plans: Array<ReturnType<typeof shortPlan> & { checkouts: string[] }>; records: number } {
  const matched = new Set(matches.map((m) => m.plan.id));
  const byId = new Map<string, { plan: SiblingPlan; checkouts: string[] }>();
  const records = new Set<string>();
  for (const plan of plans) {
    if (plan.purpose && RECORD_PURPOSES.has(plan.purpose) && !matched.has(plan.id)) {
      records.add(plan.id);
      continue;
    }
    const entry = byId.get(plan.id);
    if (entry) entry.checkouts.push(plan.checkout);
    else byId.set(plan.id, { plan, checkouts: [plan.checkout] });
  }
  return {
    plans: [...byId.values()].map(({ plan, checkouts }) => ({ ...shortPlan(plan), checkouts })),
    records: records.size,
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
