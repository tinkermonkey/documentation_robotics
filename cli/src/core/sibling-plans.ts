/**
 * Does a plan staged in another checkout look like the one about to be made here (#1368)? A
 * heuristic over the plan's name, intent and the issues it closes or is for, to word a warning:
 * it suggests, never refuses anything, and a plan it doesn't flag may still be the same work.
 */

import type { SiblingPlan } from "./checkout-types.js";
import { landingSlug } from "./landings.js";
import { gitOut, isAncestor } from "./reconciliation.js";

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
  for (const m of slug.matchAll(/(?<![0-9a-z])(\d{3,5})(?![0-9a-z])/gi)) found.add(m[1]);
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
    if (at && !Number.isNaN(staged) && Date.parse(at) < staged) continue;
    return `its name is in the landings of ${where}${at ? ` (landed ${at.slice(0, 10)})` : ""}`;
  }
  return undefined;
}

/**
 * Whether the plan's branch is merged into `base` (#2024). Three things must hold, because a branch
 * that merely sits at or behind the base is an ancestor of it too:
 * - the branch tip is in the base, and the branch is not the base branch itself;
 * - the branch gained commits of its own after the plan was staged (its reflog says so): a worktree
 *   cut from an older base and left alone has none, and its plan is work in progress;
 * - the plan's folder is not in the base: one committed to the base is every checkout's copy of a
 *   plan that is staged there, not this branch's work.
 * A squash-merged branch is no ancestor, so its landing record is the signal there.
 *
 * @param planFolder the plan's folder relative to the repository root
 */
export function landedByBranch(plan: SiblingPlan, repository: string, base: string | null, planFolder: string): string | undefined {
  if (!plan.branch || !base || plan.branch === base.replace(/^origin\//, "")) return undefined;
  const tip = gitOut(repository, ["rev-parse", "--verify", "-q", `refs/heads/${plan.branch}^{commit}`]);
  if (!tip || !isAncestor(repository, tip, base)) return undefined;
  const staged = stagedAt(plan);
  if (Number.isNaN(staged)) return undefined;
  const reflog = gitOut(repository, ["reflog", "show", "--date=unix", "--format=%gd%x09%gs", `refs/heads/${plan.branch}`]) ?? "";
  const committed = reflog.split("\n").some((line) => {
    const [ref, subject = ""] = line.split("\t");
    const when = /@\{(\d+)\}$/.exec(ref)?.[1];
    return subject.startsWith("commit") && when !== undefined && Number(when) >= Math.floor(staged / 1000);
  });
  if (!committed) return undefined;
  if (gitOut(repository, ["ls-tree", "--name-only", base, "--", planFolder])) return undefined;
  return `its branch "${plan.branch}" is merged into ${base} (tip ${tip.slice(0, 7)}), with commits made after the plan was staged`;
}
