/**
 * What a plan with no staged change says (#2516).
 *
 * A change with no model effect (a bug fix, a refactor) stages nothing, so changeset_brief and
 * changeset_impact have nothing to show. An agent reads an empty brief as "nothing to check", when
 * the check is the extract at PR time: codebase_extract with since=<the PR's base>, where 0 cards
 * means the change adds nothing to the model. The three answers that can meet an empty plan
 * (changeset_create, changeset_brief, changeset_impact) say it in one wording, from here.
 *
 * Interpretation stays the agent's (#1492): this is a reading of the plan, never a ruling. A card
 * the extract does show is for the agent to read in the code and decide.
 */

import { purposeOf } from "./changeset-purpose.js";
import type { PurposeSubject } from "./changeset-purpose.js";
import { baseRef } from "./reconciliation.js";

/** The call that makes the check, as an agent sends it. */
export interface EmptyPlanCall {
  tool: "codebase_extract";
  arguments: { since: string; rootPath?: string };
}

/** What an answer carries under `emptyPlan`. */
export interface EmptyPlanNote {
  /** What an empty plan means and what the check is. */
  message: string;
  /** The call that makes the check, once the build is committed. Absent when no base branch could be found: the message says what to pass. */
  next?: EmptyPlanCall;
}

/**
 * The `since` placeholder the message uses when the base can't be named. The check passes a git ref:
 * the branch the PR merges into, or the commit the branch left it at.
 */
export const BASE_PLACEHOLDER = "<the PR's base>";

const CHECK =
  "the check is `codebase_extract` with `since=%BASE%`, run once the build is committed: 0 cards means the change adds nothing to the model that extraction can read " +
  "(say so in the PR description), and the files scope.notRead names are yours to read in the diff; a card is for you to read in the code and decide, never drift";

/** Whether a changeset of this purpose is a plan whose empty state the note describes. */
export function isPlanPurpose(purpose: string | undefined): boolean {
  return purpose === undefined || purpose === "plan";
}

/**
 * The note for a plan: `staged` false for one just created, which may still gain changes.
 *
 * @param codeRoot A folder inside the code's git checkout, where the base branch is read from.
 * @param rootPath The call's own rootPath, repeated in `next` so the call works from the same project.
 */
export function emptyPlanNote(codeRoot: string, options: { staged: boolean; rootPath?: string }): EmptyPlanNote {
  const base = baseRef(codeRoot);
  const check = CHECK.replace("%BASE%", base ?? BASE_PLACEHOLDER);
  const message = options.staged
    ? `This plan stages no model change: ${check}. Stage a change with model_add, model_update or relationship_add if the work has a model effect.`
    : `Stage the model changes the work implies. If the plan stays empty, it stages no model change: ${check}.`;
  return {
    message,
    ...(base ? { next: { tool: "codebase_extract" as const, arguments: { since: base, ...(options.rootPath ? { rootPath: options.rootPath } : {}) } } } : {}),
  };
}

/**
 * `{ emptyPlan }` for a staged plan with no change, else `{}`: spread it into an answer. A changeset
 * that is not a plan (an as-built record, a reconcile, DrBot's chat) is never called an empty plan.
 */
export async function emptyPlanFields(
  projectRoot: string,
  changeset: PurposeSubject & { status?: string; changes: readonly unknown[] },
  options: { rootPath?: string } = {}
): Promise<{ emptyPlan?: EmptyPlanNote }> {
  if (changeset.status !== undefined && changeset.status !== "staged") return {};
  if (changeset.changes.length > 0) return {};
  const { purpose } = await purposeOf(projectRoot, changeset);
  if (!isPlanPurpose(purpose)) return {};
  return { emptyPlan: emptyPlanNote(projectRoot, { staged: true, rootPath: options.rootPath }) };
}
