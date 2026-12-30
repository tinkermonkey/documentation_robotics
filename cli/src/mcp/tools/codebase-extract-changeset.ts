/**
 * Which changeset a codebase_extract call is about when it names none: the staged as-built record of the same range and plan, so a
 * later run keeps its decisions (#2454), whichever changeset is active; and the plan the call's as-built side is compared with (#2472).
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { extractionOrigin, purposeOf, type ChangesetPurpose } from "../../core/changeset-purpose.js";
import type { Changeset } from "../../core/changeset.js";
import type { StagingAreaManager } from "../../core/staging-area.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { noneWhenShared } from "../../core/changeset-lookup.js";
import { LAST_RUN_FILE, PENDING_FILE, cardsPath, extractDir, readJson, runCallArgs, type StoredCards } from "./codebase-extract-records.js";
import { sameLimit } from "./codebase-extract-limit.js";

/** The purposes of the changesets codebase_extract stages. */
export const EXTRACTION_PURPOSES = new Set<ChangesetPurpose>(["bootstrap", "reconcile", "verification"]);

/** The plan a run's as-built side is compared with. `named` when the call named it. */
export interface PlanInForce {
  id: string;
  name: string;
  named: boolean;
}

/**
 * The plan a call is about: the one it names, else the active changeset when that is a plan, else the plan an active verification record
 * verifies: an as-built record is never read as the plan.
 */
export async function planInForce(projectRoot: string, manager: StagingAreaManager, named?: string): Promise<PlanInForce | null> {
  if (named) {
    const plan = await manager.resolve(named);
    return plan ? { id: plan.id!, name: plan.name, named: true } : null;
  }
  const activeId = await manager.getActiveId();
  const active = activeId ? await manager.load(activeId) : null;
  if (active?.status !== "staged") return null;
  const purpose = await purposeOf(projectRoot, active);
  if (purpose.purpose === "plan") return { id: active.id!, name: active.name, named: false };
  const verified = purpose.purpose === "verification" && purpose.verifies ? await manager.load(purpose.verifies) : null;
  return verified?.status === "staged" ? { id: verified.id!, name: verified.name, named: false } : null;
}

/** A staged as-built record, with its run's record. */
export interface AsBuiltRun {
  id: string;
  name: string;
  record: StoredCards;
  purpose?: ChangesetPurpose;
  /** The plan it is the as-built side of. */
  plan?: string;
}

/** The plan an as-built record is of: the one it says it verifies, else the one its run was compared with. */
function planOf(record: StoredCards | null, changeset: Pick<Changeset, "verifies">): string | undefined {
  return record?.verifies ?? changeset.verifies ?? record?.previousActive?.id;
}

/** The staged as-built records this worktree has a run of, the latest run first; with `landed`, those kept after their plan landed too. */
async function asBuiltRuns(projectRoot: string, manager: StagingAreaManager, landed = false): Promise<AsBuiltRun[]> {
  const out: AsBuiltRun[] = [];
  for (const c of await manager.listMetadata()) {
    if (!c.id || (c.status !== "staged" && !(landed && c.status === "recorded"))) continue;
    const record = await readJson<StoredCards>(cardsPath(projectRoot, c.id));
    if (!record || record.pending) continue;
    const purpose = record.purpose ?? c.purpose;
    const plan = planOf(record, c);
    out.push({ id: c.id, name: c.name, record, ...(purpose ? { purpose } : {}), ...(plan ? { plan } : {}) });
  }
  return out.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
}

/** The as-built record this worktree read last, at whatever commit: staged, or kept after its plan landed (#2904). */
export async function latestRun(projectRoot: string, manager: StagingAreaManager): Promise<AsBuiltRun | null> {
  return (await asBuiltRuns(projectRoot, manager, true))[0] ?? null;
}

/** A ref that names another commit once HEAD moves (`HEAD~1`, `@^`): the same words are then another range. */
export const MOVES_WITH_HEAD = /(^|[^\w/-])(HEAD|@)(?![\w{/-])|^HEAD\b/;

/**
 * The staged as-built record a run with no `changeset` goes on with: the latest of the same range and plan, at whatever commit it was
 * read. None when another plan is in force, when records of several plans fit and none is, or when the call asks for more layers or
 * another purpose than the record has: that is another run, under a name of its own.
 */
export async function changesetForRun(call: {
  projectRoot: string;
  manager: StagingAreaManager;
  head: string | null;
  plan: PlanInForce | null;
  since?: string;
  layers?: readonly string[];
  purpose?: string;
  /** The `files` entries of a since run limited to them (#2444): it goes on only with a record limited to the same. */
  limitedTo?: readonly string[];
  /** The call decides or accepts. */
  decides: boolean;
  isAncestor: (commit: string, of: string) => boolean;
}): Promise<AsBuiltRun | null> {
  const { head, plan, since, layers } = call;
  const runs = await asBuiltRuns(call.projectRoot, call.manager);
  // A decision that names no range, after a run of one, is refused as before (#2675): it isn't taken to mean an older whole-code run.
  if (since === undefined && call.decides && runs[0]?.record.since) return null;
  const fits = runs.filter(({ record, purpose, plan: of }) => {
    if ((record.since ?? undefined) !== since) return false;
    if (!sameLimit(record.limitedTo?.asked, call.limitedTo)) return false;
    if (call.purpose && purpose !== call.purpose) return false;
    if (record.layers && !(layers?.length && layers.every((l) => record.layers!.includes(l)))) return false;
    if (since && MOVES_WITH_HEAD.test(since) && record.gitHead !== head) return false;
    if (!since) return true;
    if (plan) {
      if (of) return of === plan.id;
      // A reconcile is of the whole model, not of this plan. A record that found no plan takes this one (#2667).
      if (purpose === "reconcile") return false;
    }
    // With no plan to tell the work by, a record of another branch has the same words for its range.
    return record.gitHead === head || (!!head && call.isAncestor(record.gitHead, head));
  });
  if (since && !plan && new Set(fits.map((r) => r.plan ?? "")).size > 1) return null;
  return fits[0] ?? null;
}

/**
 * The run a read or a reject of cards that names `since` and no `changeset` is about (#2927): the latest of that range, staged or left
 * waiting, whatever files or layers it was limited to and whichever changeset is active. For a read, one that left nothing, or a record
 * kept after its plan landed when no other fits, too. Runs of the plan in force, and runs that hold the layers and purpose named, come
 * before others. With none, `others` names the runs there are.
 */
export async function runOfRange(call: {
  projectRoot: string;
  manager: StagingAreaManager;
  head: string | null;
  plan: PlanInForce | null;
  since: string;
  layers?: readonly string[];
  purpose?: string;
  rejects: boolean;
  isAncestor: (commit: string, of: string) => boolean;
  /** The merge base of `since` and HEAD, for a range the runs name in other words. */
  baseOf: () => Promise<string | undefined>;
  /** Whether `since` is inside a staged reconcile's range (#2525). */
  extendsRun: (run: { purpose?: string; base?: string; gitHead: string }) => boolean;
}): Promise<{
  changeset?: string;
  others: string[];
  /** Whether one of the runs there are takes this call when it is named. */
  named: boolean;
}> {
  const { projectRoot, manager, head, plan, since, layers, purpose, rejects } = call;
  type Run = Omit<AsBuiltRun, "id"> & { id?: string; last?: boolean };
  const activeId = await manager.getActiveId();
  const landed = new Set((await manager.listMetadata()).filter((c) => c.status === "recorded").map((c) => c.id));
  const kept = (run: Run) => !!run.id && landed.has(run.id);
  const runs: Run[] = await asBuiltRuns(projectRoot, manager, true);
  for (const file of rejects ? [PENDING_FILE] : [PENDING_FILE, LAST_RUN_FILE]) {
    const record = await readJson<StoredCards>(path.join(extractDir(projectRoot), file));
    if (!record || (file === PENDING_FILE && !record.pending)) continue;
    const of = planOf(record, {});
    runs.push({ name: record.changesetName, record, last: file === LAST_RUN_FILE, ...(record.purpose ? { purpose: record.purpose } : {}), ...(of ? { plan: of } : {}) });
  }
  // Work of another branch has the same words for its range: a run of it counts only when it is active or of the plan in force.
  const elsewhere = (run: Run) => {
    const { gitHead } = run.record;
    return !!run.id && run.id !== activeId && !(plan && run.plan === plan.id) && gitHead !== head && !(head && call.isAncestor(gitHead, head));
  };
  const moved = ({ record }: Run) => record.since === since && MOVES_WITH_HEAD.test(since) && record.gitHead !== head;
  // A record kept after its plan landed takes no reject.
  const open = runs.filter((r) => !(rejects && kept(r)));
  const byWords = open.filter((r) => r.record.since === since && !moved(r) && !elsewhere(r));
  // A run that names its range in other words is of this one when it starts at the same merge base.
  const others = open.filter((r) => r.record.base && !byWords.includes(r));
  const base = others.length ? await call.baseOf() : undefined;
  let fits = [...byWords, ...(base ? others.filter((r) => r.record.base === base && !elsewhere(r)) : [])];
  if (!fits.length) {
    fits = open.filter((r) => r.id && !kept(r) && !elsewhere(r) && call.extendsRun({ purpose: r.purpose, base: r.record.base, gitHead: r.record.gitHead }));
  }
  const prefer = (test: (run: Run) => boolean) => {
    const those = fits.filter(test);
    if (those.length) fits = those;
  };
  prefer((r) => !kept(r));
  if (plan) prefer((r) => r.plan === plan.id);
  if (purpose) prefer((r) => r.purpose === purpose);
  if (layers?.length) prefer(({ record }) => !record.layers || layers.every((l) => record.layers!.includes(l)));
  const latest = fits.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt))[0];
  // A run that left nothing, whose name a changeset without its cards has since taken: the default choice reads the run itself.
  if (latest?.last && (await manager.resolve(latest.name).catch(noneWhenShared))) return { others: [], named: true };
  if (latest) return { changeset: !latest.id || (await manager.resolve(latest.name).catch(noneWhenShared)) ? latest.name : latest.id, others: [], named: true };
  const said = runs.map((run) => {
    const why = kept(run) ? ", kept after its plan landed" : moved(run) ? `, when ${since} was another commit` : elsewhere(run) ? ", a commit this branch does not have" : "";
    return `'${run.name}' (${run.record.since ? `since: ${run.record.since}` : "the whole codebase"}, read at ${run.record.gitHead.slice(0, 7)}${why})`;
  });
  return { others: [...new Set(said)], named: open.length > 0 };
}

/**
 * The latest staged record of this range that a `since` run naming no changeset did not go on with (#2914), and why: {@link changesetForRun}
 * passed it over, so the answer says it was not updated. Of this range: read with the same `since` or from the same merge base, at a commit
 * of this branch's own work, the tip it had before a rebase or an amend included.
 */
export async function earlierRecordNotUpdated(call: {
  projectRoot: string;
  manager: StagingAreaManager;
  head: string;
  /** The merge base of this run's since and HEAD. */
  base: string;
  since: string;
  /** The changeset this run writes into, when it has one. */
  current?: string;
  plan: PlanInForce | null;
  layers?: readonly string[];
  purpose?: string;
  limitedTo?: readonly string[];
  /** The record of the whole range a limited run's message already names as unchanged. */
  named?: string;
  isAncestor: (commit: string, of: string) => boolean;
  wasTip: (commit: string) => boolean;
}): Promise<{ name: string; gitHead: string; why: string } | null> {
  const { head, base, since, plan, layers } = call;
  for (const { id, name, record, purpose, plan: of } of await asBuiltRuns(call.projectRoot, call.manager)) {
    if (id === call.current || (record.since !== since && record.base !== base)) continue;
    // With the whole range's record named, an older one of the whole range is one that record took over from.
    if (call.named && !record.limitedTo) continue;
    const inHistory = record.gitHead === head || call.isAncestor(record.gitHead, head);
    // A commit the base already had is another branch's work, unless the record was read from this very base.
    const ofThisWork = inHistory ? record.base === base || record.gitHead === head || !call.isAncestor(record.gitHead, base) : call.wasTip(record.gitHead);
    if (!ofThisWork) continue;
    const why = !sameLimit(record.limitedTo?.asked, call.limitedTo)
      ? record.limitedTo
        ? "it is limited to other files of the range"
        : "it is of the whole range, and this run is limited by files"
      : record.since !== since
        ? `it was read with since: "${record.since}"`
        : call.purpose && purpose !== call.purpose
          ? `it is a ${purpose ?? "plan"} record, not a ${call.purpose} one`
          : record.layers && !(layers?.length && layers.every((l) => record.layers!.includes(l)))
            ? `it covers only the layer(s) ${record.layers.join(", ")}`
            : plan && (of ? of !== plan.id : purpose === "reconcile")
              ? "it is not the as-built record of the plan in force"
              : MOVES_WITH_HEAD.test(since) && record.gitHead !== head
                ? `"${since}" names another range since the commit moved`
                : !inHistory && !(plan && of === plan.id)
                  ? "it was read at a commit that is not in this branch's history (a rebase, an amend, or work merged since)"
                  : "records of more than one plan fit, and no plan is in force to tell which";
    return { name, gitHead: record.gitHead, why };
  }
  return null;
}

/**
 * A default name of a record: the commit or range it was read at, `-files` for a limited run, a number when the name was taken. The only
 * names codebase_extract renames (#2774): a name a person or an agent gave stays.
 */
export const DEFAULT_RECORD_NAME = /^extract-[0-9a-f]{7}(\.\.[0-9a-f]{7}|\+worktree)?(-files)?(-\d+)?$/;

/** The default name of a run's record at `head`: with `base`, the merge base of its since, a range (`+worktree` when it holds no commit). */
export function defaultRecordName(head: string, base: string | undefined, limited: boolean): string {
  // A whole-codebase run and a `since` run at the same commit are different changesets. A range with no commits (only
  // uncommitted edits) is named for the working tree. A limited run is a record of its own (#2444).
  const range = base === undefined ? head.slice(0, 7) : base === head ? `${head.slice(0, 7)}+worktree` : `${base.slice(0, 7)}..${head.slice(0, 7)}`;
  return `extract-${range}${limited ? "-files" : ""}`;
}

/**
 * A record read again at another commit is renamed for what it holds now (#2774), when its name is a default one: `held` is the default
 * name of this run, numbered when another changeset has it. Null when the name stays.
 */
export async function renameRecord(manager: StagingAreaManager, changeset: Changeset, held: string): Promise<Changeset | null> {
  const current = changeset.name;
  if (!DEFAULT_RECORD_NAME.test(current) || current === held || (current.startsWith(`${held}-`) && /^\d+$/.test(current.slice(held.length + 1)))) return null;
  const taken = new Set((await manager.listMetadata()).filter((c) => c.id !== changeset.id).map((c) => c.name));
  let name = held;
  for (let n = 2; taken.has(name); n++) name = `${held}-${n}`;
  // The description codebase_extract wrote names the commit too: one the agent wrote stays.
  const commit = /[0-9a-f]{7}/.exec(held.slice(held.lastIndexOf(".") + 1))?.[0];
  const description = commit ? changeset.description?.replace(/^(As-built extraction of the code at )[0-9a-f]{7}/, `$1${commit}`) : undefined;
  return manager.update(changeset.id!, { name, ...(description && description !== changeset.description ? { description } : {}) });
}

/** The name a record has now, for a default name it had before it was renamed (#2774), else null. */
export async function renamedRecord(projectRoot: string, manager: StagingAreaManager, former: string): Promise<string | null> {
  if (!DEFAULT_RECORD_NAME.test(former) || (await manager.resolve(former).catch(noneWhenShared))) return null;
  return (await asBuiltRuns(projectRoot, manager, true)).find((r) => r.record.formerNames?.includes(former))?.name ?? null;
}

/** The latest as-built record of the plan in force: the run a page, a list or a reject is about when no as-built record is active. */
export async function recordOfPlan(projectRoot: string, manager: StagingAreaManager, plan: PlanInForce | null): Promise<AsBuiltRun | null> {
  return plan ? ((await asBuiltRuns(projectRoot, manager)).find((r) => r.plan === plan.id) ?? null) : null;
}

/** Whether a staged changeset is the as-built side of another plan than the one in force. */
export async function ofAnotherPlan(projectRoot: string, changeset: Pick<Changeset, "id" | "verifies">, plan: PlanInForce | null): Promise<boolean> {
  const record = await readJson<StoredCards>(cardsPath(projectRoot, changeset.id!));
  const of = planOf(record, changeset);
  return !!plan && !!of && of !== plan.id;
}

/** The id of the active changeset when the call's `plan` names it (by name or id), else null: the plan is never the as-built side (#1907). */
export function namedPlanId(plan: string | undefined, active: Changeset): string | null {
  return plan && (plan === active.id || plan === active.name) ? active.id! : null;
}

/**
 * Whether a staged changeset is an as-built record codebase_extract may stage a decide call into when none is named (#1907): one that
 * holds an extraction (its run's record, an extraction purpose, or the description codebase_extract writes), or one still empty that
 * says it is the as-built side (as-built in its name or description). A plan, or an empty changeset that doesn't say, is not.
 */
export async function isAsBuiltRecord(projectRoot: string, changeset: Changeset): Promise<boolean> {
  if (changeset.purpose && EXTRACTION_PURPOSES.has(changeset.purpose)) return true;
  if (existsSync(cardsPath(projectRoot, changeset.id!))) return true;
  if ((await extractionOrigin(projectRoot, changeset)).asBuilt) return true;
  return (changeset.changes?.length ?? 0) === 0 && /as[-\s]?built/i.test(`${changeset.name} ${changeset.description ?? ""}`);
}

/**
 * The refusal of a decision that names no since and would leave the range its as-built record was made with (#2675): read without it, the
 * call covers the whole repository, and a rule that listed a few cards of the range decides every match in it. Null when the call has a range,
 * or the last run had none.
 */
export async function rangeLeftOut(call: {
  projectRoot: string;
  manager: StagingAreaManager;
  head: string;
  changeset: Changeset | null;
  stored: StoredCards | null;
  named: boolean;
  latest: StoredCards | null;
}): Promise<CLIError | null> {
  const { projectRoot, manager, changeset, stored } = call;
  if (stored) return null;
  if (changeset) {
    // Its run's record is gone from this worktree (or it is another checkout's): only a since run verifies or reconciles.
    if (changeset.purpose !== "verification" && changeset.purpose !== "reconcile") return null;
    return new CLIError(
      `'${changeset.name}' was made with since, and this worktree has no record of its run: a decision without since would cover the whole repository. Nothing was read, staged or recorded`,
      ErrorCategory.USER,
      [`Call codebase_extract with changeset: "${changeset.name}" and since (the ref the work started from) to read its range here, then decide`]
    );
  }
  if (call.named) return null;
  const empty = await readJson<StoredCards>(path.join(extractDir(projectRoot), LAST_RUN_FILE));
  const runs = [call.latest, empty].filter((r): r is StoredCards => r?.gitHead === call.head);
  for (const c of await runsAt(projectRoot, manager, call.head)) {
    const record = await readJson<StoredCards>(cardsPath(projectRoot, c.id!));
    if (record) runs.push(record);
  }
  const last = runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!last?.since) return null;
  return new CLIError(
    `The last run here read a range (since: ${last.since}, '${last.changesetName}'): a decision that names no since and no changeset would cover the whole repository instead. Nothing was read, staged or recorded`,
    ErrorCategory.USER,
    [
      `To decide in that run, repeat the call with ${runCallArgs({ changeset: last.changesetName, since: last.since })}`,
      "For the whole repository, run codebase_extract with no since and no decisions first, then decide on its cards",
    ]
  );
}

/**
 * The twin of rangeLeftOut for a run limited by files (#2444), for a decision with since that names neither files nor a changeset.
 * When the latest run of that range, at this commit or one before it, was limited: the active changeset when that run is its own
 * (the decision goes on in it), else a refusal, since without them the decision would cover the whole range. Null when that run was
 * of the whole range, which the decision then goes on as before.
 */
export async function limitLeftOut(call: {
  projectRoot: string;
  manager: StagingAreaManager;
  head: string;
  since: string;
  isAncestor: (commit: string, of: string) => boolean;
}): Promise<{ changeset: string } | null> {
  const { projectRoot, manager, head, since } = call;
  const records = (await asBuiltRuns(projectRoot, manager)).map((run) => run.record);
  for (const file of [PENDING_FILE, LAST_RUN_FILE]) {
    const record = await readJson<StoredCards>(path.join(extractDir(projectRoot), file));
    if (record) records.push(record);
  }
  const ofRange = records
    .filter((r) => r.since === since && (r.gitHead === head || (!MOVES_WITH_HEAD.test(since) && call.isAncestor(r.gitHead, head))))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const [last] = ofRange;
  if (!last?.limitedTo) return null;
  if (last.changesetId && last.changesetId === (await manager.getActiveId())) return { changeset: last.changesetName };
  const whole = ofRange.find((r) => !r.limitedTo && r.changesetId);
  throw new CLIError(
    `The last run of this range was limited by files ('${last.changesetName}', limited to ${last.limitedTo.files.length} file(s) of it): a decision that names neither files nor changeset would cover the whole range instead. Nothing was read, staged or recorded`,
    ErrorCategory.USER,
    [
      `To decide in that run, repeat the call with ${runCallArgs({ changeset: last.changesetName, since: last.since })}`,
      whole
        ? `For the whole range, repeat the call with ${runCallArgs({ changeset: whole.changesetName, since })}`
        : "For the whole range, run codebase_extract with since and no files or decisions first, then decide on its cards",
    ]
  );
}

/** The staged changesets with an extraction run at this commit, the latest run first. */
export async function runsAt(projectRoot: string, manager: StagingAreaManager, head: string): Promise<Changeset[]> {
  const runs = (await asBuiltRuns(projectRoot, manager)).filter((r) => r.record.gitHead === head);
  return (await Promise.all(runs.map((r) => manager.load(r.id)))).filter((c): c is Changeset => !!c);
}

/** The staged as-built record read last at this commit, with when it was read. */
export async function latestRunAt(projectRoot: string, manager: StagingAreaManager, head: string): Promise<{ changeset: Changeset; createdAt: string } | null> {
  const [last] = (await asBuiltRuns(projectRoot, manager)).filter((r) => r.record.gitHead === head);
  const changeset = last ? await manager.load(last.id) : null;
  return changeset ? { changeset, createdAt: last.record.createdAt } : null;
}
