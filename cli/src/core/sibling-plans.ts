/**
 * Does a plan staged in another checkout look like the one about to be made here (#1368)? A
 * heuristic over the plan's name, intent and the issues it closes or is for, to word a warning:
 * it suggests, never refuses anything, and a plan it doesn't flag may still be the same work.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import type { SiblingPlan } from "./checkout-types.js";
import { GIT_READ_CONFIG } from "./git-read-config.js";
import { landingSlug } from "./landings.js";

export interface PlanCandidate {
  name: string;
  description?: string;
  /** The branch the plan is made on, when it has one: an issue number in it says what the work is for. */
  branch?: string | null;
}

export interface SiblingPlanMatch {
  plan: SiblingPlan;
  /** Why it looks like the same work, in words: each names the text that matched. */
  reasons: string[];
}

/**
 * Verification and upgrade records are never plans to repeat (#1869): two of them share an
 * `extract-<base>..` name prefix whatever work they record, so they never count as a match.
 */
export const RECORD_PURPOSES = new Set(["verification", "upgrade-record"]);

const NAME_OVERLAP = 0.5;
/** One shared word (viewer, model, export) is no sign of the same work, whatever the name's length. */
const NAME_SHARED_MIN = 2;
/** Intents are long, so they must share a good part of their words (Jaccard), not just the shorter one's. */
const INTENT_JACCARD = 0.4;
/** Words this short or this common say nothing about what a plan is for. */
const STOP_WORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "plan", "add", "adds", "fix", "when", "what", "will", "are", "its"]);

function nameWords(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w)));
}

function sharedWords(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared;
}

function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared / Math.min(a.size, b.size);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** The issue numbers a text cites: `#1368`, `issues/1368`, `issue 1368`. */
export function issueRefs(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?:(?<![\w&])#|issues?\/|\bissues?\s+)(\d{3,5})\b/gi)) found.add(m[1]);
  return found;
}

/** The issue numbers a name or branch carries: `718` in `confirm-dialog-initial-focus-718`, `2024` in `2024-sibling-plan-fix`. */
function slugIssues(slug: string): Set<string> {
  const found = new Set<string>();
  // A date in a name or branch ("reconcile-2026-12-22") is not an issue number.
  const undated = slug.replace(/(?<![0-9])(?:19|20)\d{2}-\d{2}(?:-\d{2})?(?![0-9])/g, " ");
  for (const m of undated.matchAll(/(?<![0-9a-z])(\d{3,5})(?![0-9a-z])/gi)) found.add(m[1]);
  return found;
}

/** A plan's title: its intent's leading markdown heading, when it opens with one. */
function planTitle(description: string | undefined): string | undefined {
  const first = description
    ?.split("\n")
    .find((line) => line.trim() !== "")
    ?.trim();
  const m = first ? /^#{1,6}\s+(.+)$/.exec(first) : null;
  return m?.[1].trim();
}

const CLOSING_LINE = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\b[:\s]+((?:(?:issues?\s+)?#\d{3,5}(?:\s*(?:,|and|&|\/)\s*)?)+)/gi;

/**
 * The issues a plan closes or is for (#2366), each with the text that says so: its name, its
 * branch, its title (a leading heading of the intent) and a closing line of the intent ("Closes
 * #2024"). An issue the intent merely mentions ("#573 will clean self-loops first") is not one of
 * them: two plans citing the same out-of-scope issue are not the same work.
 */
export function planIssues(plan: PlanCandidate): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (numbers: Iterable<string>, where: string) => {
    for (const n of numbers) found.set(n, [...(found.get(n) ?? []), where]);
  };
  add(slugIssues(plan.name), `name "${plan.name}"`);
  if (plan.branch) add(slugIssues(plan.branch), `branch "${plan.branch}"`);
  const title = planTitle(plan.description);
  if (title) add(issueRefs(title), `title "${title}"`);
  for (const m of (plan.description ?? "").matchAll(CLOSING_LINE)) add(issueRefs(m[1]), `closing line "${m[0].trim()}"`);
  return found;
}

const SHARED_WORDS_SHOWN = 6;

function sharedList(a: Set<string>, b: Set<string>): string {
  return [...a].filter((w) => b.has(w)).slice(0, SHARED_WORDS_SHOWN).join(", ");
}

/**
 * Which sibling plans look like the work `candidate` is about to do. A plan that already landed
 * (`plan.landed`) is never the same work: it is a leftover, listed as landed instead. Each reason
 * says which text matched (the name, the issue and where each plan names it, the words the intents
 * share), so the agent can judge it.
 */
export function matchSiblingPlans(candidate: PlanCandidate, plans: SiblingPlan[]): SiblingPlanMatch[] {
  const candName = nameWords(candidate.name);
  const candIntent = nameWords(candidate.description ?? "");
  const candIssues = planIssues(candidate);
  const matches: SiblingPlanMatch[] = [];
  for (const plan of plans) {
    if (plan.purpose && RECORD_PURPOSES.has(plan.purpose)) continue;
    if (plan.landed) continue;
    const reasons: string[] = [];
    const planName = nameWords(plan.name);
    if (plan.name.toLowerCase() === candidate.name.toLowerCase()) {
      reasons.push("the same name");
    } else if (sharedWords(candName, planName) >= NAME_SHARED_MIN && overlap(candName, planName) >= NAME_OVERLAP) {
      reasons.push(`a similar name ("${plan.name}", sharing ${sharedList(candName, planName)})`);
    }
    const theirs = planIssues(plan);
    for (const [number, here] of candIssues) {
      const there = theirs.get(number);
      if (there) reasons.push(`the same issue #${number} (this plan: ${here.join(", ")}; that plan: ${there.join(", ")})`);
    }
    const planIntent = nameWords(plan.description ?? "");
    if (plan.description && candIntent.size >= 4 && jaccard(candIntent, planIntent) >= INTENT_JACCARD) {
      reasons.push(`a similar intent (sharing ${sharedList(candIntent, planIntent)})`);
    }
    if (reasons.length > 0) matches.push({ plan, reasons });
  }
  return matches;
}

/** Where a plan's landing may be recorded: landed changesets by landing slug, with when, read from `where`. */
export interface LandedSource {
  where: string;
  landed: Map<string, string | undefined>;
}

/** When a plan was staged (ms), from its metadata, else the time its id carries. NaN when neither says. */
function stagedAt(plan: SiblingPlan): number {
  const created = plan.created ? Date.parse(plan.created) : NaN;
  if (!Number.isNaN(created)) return created;
  const m = /^changeset-(\d{10,})-/.exec(plan.id);
  return m ? Number(m[1]) : NaN;
}

/**
 * Whether the plan's name is in a landing record (#2024): its landing, in the base branch, in this
 * checkout or in the checkout that holds it. A landing older than the plan is an earlier plan of the
 * same name, not this one. Returns the reason in words, or undefined.
 */
export function landedByRecord(plan: SiblingPlan, sources: LandedSource[]): string | undefined {
  const slug = landingSlug(plan.name);
  const staged = stagedAt(plan);
  for (const { where, landed } of sources) {
    if (!landed.has(slug)) continue;
    const at = landed.get(slug);
    // A landing with no readable time can't be told from an earlier plan of the same name: it is not evidence.
    if (!at || Number.isNaN(Date.parse(at))) continue;
    if (!Number.isNaN(staged) && Date.parse(at) < staged) continue;
    return `its name is in the landings of ${where} (landed ${at.slice(0, 10)})`;
  }
  return undefined;
}

/** A plan whose landing by its branch is asked (#2024). */
export interface BranchLandingCandidate {
  plan: SiblingPlan;
  /** The plan's folder relative to the repository root. */
  planFolder: string;
}

/** What git says of the branches merged into the base, by branch name: the tip and the branch's own commits (from its reflog) with when each was made. */
export interface BranchFacts {
  tip: string;
  commits: Array<{ hash: string; when: number }>;
}

/** Large enough that no listing is cut: a reflog or a changesets folder listing past Node's 1 MB default would read as an empty one. */
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;

/** Git's output split into lines (on NUL for a `-z` listing), or null when the call failed. `input` is passed on stdin. */
function gitLines(repository: string, args: string[], input?: string): string[] | null {
  const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd: repository, encoding: "utf-8", timeout: 30_000, maxBuffer: GIT_OUTPUT_LIMIT, ...(input === undefined ? {} : { input }) });
  return r.status === 0 ? r.stdout.split(args.includes("-z") ? "\0" : "\n").filter(Boolean) : null;
}

/** The facts of those `branches` that are merged into `base`: two git calls, however many branches. */
function mergedBranchFacts(repository: string, base: string, branches: Set<string>): Map<string, BranchFacts> {
  const facts = new Map<string, BranchFacts>();
  for (const line of gitLines(repository, ["for-each-ref", `--merged=${base}`, "--format=%(refname)%09%(objectname)", "refs/heads"]) ?? []) {
    const [ref, tip] = line.split("\t");
    const branch = ref.slice("refs/heads/".length);
    if (branches.has(branch)) facts.set(branch, { tip, commits: [] });
  }
  if (facts.size === 0) return facts;
  // One walk of all the reflogs: `%gD` names the branch each entry is from. A branch deleted since
  // the listing above is skipped (--ignore-missing), not a failure that loses every other branch.
  const refs = [...facts.keys()].map((branch) => `refs/heads/${branch}`);
  for (const line of gitLines(repository, ["log", "-g", "--ignore-missing", "--date=unix", "--format=%H%x09%gD%x09%gs", ...refs, "--"]) ?? []) {
    const [hash, selector = "", subject = ""] = line.split("\t");
    const m = /^refs\/heads\/(.+)@\{(\d+)\}$/.exec(selector);
    if (m && subject.startsWith("commit")) facts.get(m[1])?.commits.push({ hash, when: Number(m[2]) });
  }
  return facts;
}

/**
 * Those of `folders` (relative to the repository root) the base has, in one git call. Null when git
 * can't say. A folder outside the repository (a model kept elsewhere, on another drive included) is
 * in no base, and is not asked about: git refuses the whole call for one such path. `-z` leaves a name
 * unquoted, and both sides are compared in NFC, as git stores a macOS name.
 */
function foldersInBase(repository: string, base: string, folders: string[]): Set<string> | null {
  const inside = folders.filter((f) => !f.startsWith("../") && !path.isAbsolute(f));
  if (inside.length === 0) return new Set();
  const parents = new Set(inside.map((f) => `${path.posix.dirname(f)}/`));
  const listed = gitLines(repository, ["ls-tree", "-z", "--name-only", base, "--", ...parents]);
  if (!listed) return null;
  const held = new Set(listed.map((f) => f.normalize("NFC")));
  return new Set(inside.filter((f) => held.has(f.normalize("NFC"))));
}

/**
 * Why each candidate's plan landed by its branch being merged into `base` (#2024). Three things must
 * hold, because a branch that merely sits at or behind the base is an ancestor of it too:
 * - the branch tip is in the base, and the branch is not the base branch itself;
 * - the branch made a commit of its own after the plan was staged (its reflog says so) and the base
 *   holds that commit: a worktree cut from an older base and left alone has none, and one reset onto
 *   the base after a commit made its commit unreachable from it, so neither plan is landed;
 * - the plan's folder is not in the base: one committed to the base is every checkout's copy of a
 *   plan that is staged there, not this branch's work.
 * A squash-merged branch is no ancestor, so its landing record is the signal there. The reason says
 * what was read; whether the plan's own work went with the merge is for the agent to judge.
 *
 * Git is asked at most four times, however many plans and checkouts there are (#2549).
 */
export function landedByBranches(candidates: BranchLandingCandidate[], repository: string, base: string): Map<BranchLandingCandidate, string> {
  const baseBranch = base.replace(/^origin\//, "");
  const dated = candidates.flatMap((candidate) => {
    const { branch } = candidate.plan;
    const staged = stagedAt(candidate.plan);
    const asked = branch && branch !== baseBranch && !Number.isNaN(staged);
    return asked ? [{ candidate, branch, staged: Math.floor(staged / 1000) }] : [];
  });
  const landed = new Map<BranchLandingCandidate, string>();
  if (dated.length === 0) return landed;
  const facts = mergedBranchFacts(repository, base, new Set(dated.map((d) => d.branch)));
  const after = dated.map((d) => ({ ...d, commits: (facts.get(d.branch)?.commits ?? []).filter((c) => c.when >= d.staged) }));
  const hashes = new Set(after.flatMap((d) => d.commits.map((c) => c.hash)));
  if (hashes.size === 0) return landed;
  // The reflog walk lists only commits git has, so a hash this leaves out is in the base.
  const outside = gitLines(repository, ["rev-list", "--stdin", `^${base}`], `${[...hashes].join("\n")}\n`);
  if (!outside) return landed;
  const notInBase = new Set(outside);
  const merged = after.filter((d) => d.commits.some((c) => !notInBase.has(c.hash)));
  if (merged.length === 0) return landed;
  const inBase = foldersInBase(repository, base, merged.map((d) => d.candidate.planFolder));
  if (!inBase) return landed;
  for (const { candidate, branch } of merged) {
    if (inBase.has(candidate.planFolder)) continue;
    landed.set(candidate, `its branch "${branch}" is merged into ${base} (tip ${facts.get(branch)!.tip.slice(0, 7)}), with commits made after the plan was staged`);
  }
  return landed;
}

/** A checkout the farm lists whose folder is gone. */
export interface GoneCheckout {
  key: string;
  path: string;
  /** `prunable`: git itself says the worktree can be pruned; `missing`: it does not (a locked one, say). */
  state: "missing" | "prunable";
}

/** A checkout whose folder is there but whose changeset folders hold no metadata.yaml: nothing to read. */
export interface EmptyCheckout {
  key: string;
  path: string;
  /** How many changeset folders it has, all without metadata.yaml. */
  folders: number;
}

const CHECKOUTS_NAMED = 5;

function namedCheckouts(keys: string[]): string {
  const shown = keys.slice(0, CHECKOUTS_NAMED).join(", ");
  return keys.length > CHECKOUTS_NAMED ? `${shown} and ${keys.length - CHECKOUTS_NAMED} more` : shown;
}

/**
 * The notes for checkouts the farm lists but no plans could be read from (#2026), one note for the
 * ones whose folder is gone and one for the ones that are scratch shells (changeset folders with no
 * metadata.yaml), each naming the checkouts and how to clear them from the farm: never a line per
 * checkout or per folder. Clearing is the user's call: the notes say what was looked at and what
 * clears it, they remove nothing.
 *
 * @param repository the project's main checkout, where git's worktree calls run
 */
export function staleCheckoutNotes(repository: string, gone: GoneCheckout[], empty: EmptyCheckout[]): string[] {
  const notes: string[] = [];
  if (gone.length > 0) {
    const locked = gone.filter((c) => c.state === "missing");
    notes.push(
      `${gone.length} checkout${gone.length === 1 ? " is" : "s are"} gone (the folder no longer exists), so ${gone.length === 1 ? "its" : "their"} plans were not read: ${namedCheckouts(gone.map((c) => c.key))}. ` +
        `To clear ${gone.length === 1 ? "it" : "them"} from the farm: git -C ${repository} worktree prune.` +
        (locked.length > 0
          ? ` Git does not call ${namedCheckouts(locked.map((c) => c.key))} prunable (probably locked): git -C ${repository} worktree unlock <path> first.`
          : "")
    );
  }
  if (empty.length > 0) {
    notes.push(
      `${empty.length} checkout${empty.length === 1 ? " holds" : "s hold"} no plans to read: ${empty.length === 1 ? "its changeset folders have" : "their changeset folders have"} no metadata.yaml (${empty
        .slice(0, CHECKOUTS_NAMED)
        .map((c) => `${c.key}: ${c.folders} folder${c.folders === 1 ? "" : "s"}`)
        .join("; ")}${empty.length > CHECKOUTS_NAMED ? `; and ${empty.length - CHECKOUTS_NAMED} more` : ""}), so ${empty.length === 1 ? "it has" : "they have"} no plan for the farm to list. ` +
        `Look in ${empty.length === 1 ? "it" : "them"} before clearing: if the checkout is finished with, git -C ${repository} worktree remove --force <path> removes it and deletes its folder.`
    );
  }
  return notes;
}
