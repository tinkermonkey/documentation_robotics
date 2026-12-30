/**
 * What a plan was last checked against (#2432): every changeset_verify of a plan's build leaves a
 * note in the plan's changeset folder (`last-verify.yaml`, committed with the plan), and the landing
 * reads it. A verify is also what ties an as-built record that names no plan to the one it was
 * compared with (#2625).
 *
 * The note says what was judged (a hash of each staged element and link), so a plan that grew after
 * its verify isn't read as verified. It is rewritten only when the result differs. Nothing here holds a landing back:
 * the warnings say what has not been checked and what to run.
 */

import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { chatMode } from "../coding-agents/chat-guard.js";
import { atomicWrite } from "../utils/file-io.js";
import { getErrorMessage } from "../utils/errors.js";
import { branchMayChangeCode } from "./branch-changes.js";
import type { Changeset } from "./changeset.js";
import type { VerifyReport } from "./changeset-verify.js";
import type { CodeEvidenceReport } from "./code-evidence.js";
import { baseRef, gitOut } from "./reconciliation.js";
import type { StagingAreaManager } from "./staging-area.js";

export const VERIFY_NOTE_FILE = "last-verify.yaml";

/** How much of what a plan stages (elements and links) a verify found in the build. */
export interface VerifyCounts {
  /** Found, whether or not as planned. */
  built: number;
  missing: number;
  /** What the comparison could not see, for the agent to check. */
  unverifiable: number;
  /** Of `unverifiable`, the planned links the build could have shown and doesn't: any may be a gap (#2803). Absent when there are none. */
  notFoundInBuild?: number;
}

/** A verify's counts, or that it ran and failed. */
export type VerifyOutcome = VerifyCounts | "failed";

export interface VerifiedAgainst {
  kind: "changeset" | "code" | "base";
  /** The as-built changeset's id, when `kind` is "changeset". */
  id?: string;
  name: string;
  /** The as-built record was limited by files to part of its range (#2444). */
  limited?: true;
}

export type VerifyNote = {
  version: 1;
  against: VerifiedAgainst;
  /** When this result was first noted: a later verify that finds the same leaves it. */
  at: string;
  /** The code's HEAD at `at`; absent outside git. */
  commit?: string;
  /** A short hash of each element and link the plan staged when it was verified (judgedKey). */
  judged: string[];
  /** The plan the verify was of, when the note was carried to a part of it. */
  of?: string;
} & (VerifyCounts | { failed: true });

export function countsOfReport(summary: VerifyReport["summary"]): VerifyCounts {
  const { notFoundInBuild } = summary.relationships;
  const counts: VerifyCounts = { built: 0, missing: 0, unverifiable: 0, ...(notFoundInBuild ? { notFoundInBuild } : {}) };
  for (const c of [summary.elements, summary.relationships]) {
    counts.built += c.matched; // the probable ones among them
    counts.missing += c.missing + c.deletionsNotDone;
    counts.unverifiable += c.unverifiable + (c.testsToCheck ?? 0) + (c.suggestedToCheck ?? 0) + (c.callPathsToCheck ?? 0) + (c.deletionsToCheck ?? 0);
  }
  return counts;
}

export function countsOfCodeEvidence(report: CodeEvidenceReport): VerifyCounts {
  const { elements, relationships } = report.summary;
  const counts = { built: 0, missing: 0, unverifiable: elements.notChecked + relationships.notChecked };
  // A planned delete is built when the code no longer has it; the same name elsewhere says neither.
  for (const e of report.elements) {
    if (e.op === "delete" && e.found === "elsewhere") counts.unverifiable++;
    else if ((e.found === "absent") === (e.op === "delete")) counts.built++;
    else counts.missing++;
  }
  for (const r of report.relationships) {
    if ((r.reach === "none") === (r.planned.op === "delete")) counts.built++;
    else counts.missing++;
  }
  return counts;
}

/**
 * What one staged element or link is judged as: its id alone, so an edit folded into it (a
 * description, a source reference adopted after the verify) is not a new thing to verify.
 */
function judgedKey(elementId: string): string {
  return createHash("sha256").update(elementId).digest("hex").slice(0, 10);
}

function judgedKeys(plan: Changeset): string[] {
  return [...new Set(plan.changes.map((c) => judgedKey(c.elementId)))].sort();
}

/**
 * The verify ran and found nothing of what it could see: an empty as-built record, or one of another
 * build. What it can't see (a plan's requirement or goal is always unverifiable) doesn't count for it.
 */
function foundNothing(counts: VerifyCounts): boolean {
  return counts.missing > 0 && counts.built === 0;
}

function stagesSomeOf(record: Changeset, plan: Changeset): boolean {
  const planned = new Set(plan.changes.map((c) => c.elementId));
  return record.changes.some((c) => planned.has(c.elementId));
}

function changesetDir(rootPath: string, changesetId: string): string {
  return path.join(rootPath, "documentation-robotics", "changesets", changesetId);
}

function isNote(value: unknown): value is VerifyNote {
  const note = value as Partial<Record<string, unknown>> | null;
  if (!note || note.version !== 1 || typeof note.at !== "string" || !Array.isArray(note.judged)) return false;
  const against = note.against as Partial<VerifiedAgainst> | undefined;
  if (typeof against?.name !== "string") return false;
  if (note.notFoundInBuild !== undefined && typeof note.notFoundInBuild !== "number") return false;
  return note.failed === true || ["built", "missing", "unverifiable"].every((key) => typeof note[key] === "number");
}

/**
 * The plan's note; null when it has none, "unreadable" when the file is there and this dr can't
 * read it (merge conflict markers, or a later version's).
 */
export async function readVerifyNote(rootPath: string, changesetId: string): Promise<VerifyNote | "unreadable" | null> {
  let text: string;
  try {
    text = await readFile(path.join(changesetDir(rootPath, changesetId), VERIFY_NOTE_FILE), "utf-8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  try {
    const note: unknown = yaml.parse(text);
    return isNote(note) ? note : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** What a note found: everything but when and at which commit. */
function resultOf(note: VerifyNote): string {
  const { at: _at, commit: _commit, ...result } = note;
  return JSON.stringify(result);
}

/**
 * Writes the note, leaving the file alone when the result is the one it holds (#2864): the file is
 * tracked, and committing it moves HEAD, so a note that followed the time or the commit was never
 * clean after a verify.
 */
async function writeVerifyNote(rootPath: string, changesetId: string, note: VerifyNote): Promise<void> {
  const dir = changesetDir(rootPath, changesetId);
  await access(path.join(dir, "metadata.yaml"));
  const last = await readVerifyNote(rootPath, changesetId);
  if (last && last !== "unreadable" && resultOf(last) === resultOf(note)) return;
  await atomicWrite(path.join(dir, VERIFY_NOTE_FILE), yaml.stringify(note));
}

/** A part lands as a changeset of its own (createPart): what its plan was checked against goes with it, named as the plan's. */
export async function copyVerifyNote(rootPath: string, plan: { id: string; name: string }, partId: string): Promise<void> {
  const note = await readVerifyNote(rootPath, plan.id);
  if (note && note !== "unreadable") await writeVerifyNote(rootPath, partId, { ...note, of: note.of ?? plan.name });
}

/**
 * Records a verify of `planned`, and returns what the verify's answer should say about it. A staged
 * plan gets the note. An as-built record that names no plan is tied to this one when something of the
 * plan is in it: the comparison matched it, or both stage the same element (a landed plan's record
 * compares as nothing, its elements being in the base). A record that names another plan is still a
 * check of this one. A plan that already landed takes its records as kept ones. A read-only chat
 * writes nothing. Never fails the verify: a note that can't be written is said instead.
 */
export async function noteVerify(args: {
  manager: StagingAreaManager;
  rootPath: string;
  codebaseRoot: string;
  planned: Changeset;
  /** The as-built changeset compared with, or that the plan was read against the code graph or the base model. */
  against: Changeset | "code" | "base";
  outcome: VerifyOutcome;
}): Promise<string[]> {
  const { manager, rootPath, planned, against, outcome } = args;
  const notes: string[] = [];
  try {
    if (!["plan", "chat"].includes((await manager.purposeOf(planned)).purpose)) return notes;
    const asBuilt = typeof against === "string" ? undefined : against;
    const record = asBuilt ? await manager.purposeOf(asBuilt) : undefined;
    if (record && ["plan", "chat"].includes(record.purpose)) {
      return [`"${asBuilt!.name}" is a plan, not an as-built record, so this is not noted as a check of the build of "${planned.name}".`];
    }
    if (chatMode() === "read-safe") {
      return [`This chat only reads, so the verify is not noted on "${planned.name}": verify it from a session that can write, before it lands.`];
    }

    const untied = asBuilt?.status === "staged" && record?.purpose === "verification" && !record.verifies;
    if (untied && outcome !== "failed" && (outcome.built > 0 || stagesSomeOf(asBuilt, planned))) {
      await manager.declarePurpose(asBuilt.id!, { ...record, verifies: planned.id! });
      notes.push(`The as-built record "${asBuilt.name}" named no plan: it is now tied to "${planned.name}".`);
    }

    if (planned.status === "staged") {
      const commit = gitOut(args.codebaseRoot, ["rev-parse", "HEAD"]);
      await writeVerifyNote(rootPath, planned.id!, {
        version: 1,
        against: asBuilt
          ? { kind: "changeset", id: asBuilt.id!, name: asBuilt.name, ...(asBuilt.scope?.limitedTo ? { limited: true as const } : {}) }
          : { kind: against as "code" | "base", name: against === "code" ? "the code graph" : "the base model" },
        at: new Date().toISOString(),
        ...(commit ? { commit } : {}),
        judged: judgedKeys(planned),
        ...(outcome === "failed" ? { failed: true as const } : outcome),
      });
    } else if (planned.status === "committed" && asBuilt && outcome !== "failed") {
      // The plan landed first: its record is kept now, as the landing would have kept it.
      // Only the records that name it: a verify infers nothing about the others.
      const kept = await manager.recordVerificationsOf(planned, { tieUnnamed: false });
      if (kept.length > 0) notes.push(`"${planned.name}" has landed, so ${kept.length} as-built record(s) of it are now kept: commit their folders under documentation-robotics/changesets/.`);
    }
  } catch (error) {
    notes.push(`This verify could not be noted on the plan (${getErrorMessage(error)}), so landing it will say it has no verify on record.`);
  }
  return notes;
}

/**
 * The warnings for a plan about to land: no verify on record, a last one that failed, found nothing
 * or can't be read, or changes staged since it (#2432), and what becomes of as-built records that
 * name no plan (#2625). Nothing about verifying when the branch changes no code: there is no build
 * to check.
 */
export async function landingVerifyWarnings(args: {
  manager: StagingAreaManager;
  rootPath: string;
  codebaseRoot: string;
  changeset: Changeset;
}): Promise<string[]> {
  const { manager, rootPath, codebaseRoot, changeset } = args;
  if (!["plan", "chat"].includes((await manager.purposeOf(changeset)).purpose)) return [];
  const warnings: string[] = [];

  const untied = await manager.untiedRecords(changeset);
  for (const record of untied.records) {
    warnings.push(
      untied.tie
        ? `The as-built record "${record.name}" names no plan: landing ties it to "${changeset.name}", the only plan this branch lands.`
        : `Warning: the as-built record "${record.name}" names no plan and landing can't tell that it is this one's, so it stays staged ` +
            `and gets no drift credit. If it is, tie it: changeset_verify ${JSON.stringify({ changeset: changeset.name, against: record.name })}.`
    );
  }

  if (changeset.changes.length === 0 || !branchMayChangeCode(codebaseRoot)) return warnings;
  const note = await readVerifyNote(rootPath, changeset.id!);
  // A part is verified as its plan: it is gone after a preview, and has nothing to verify after a landing.
  const planName = (await manager.partOf(changeset.name)) ?? changeset.name;
  const name = `"${planName}"`;
  let what: string | undefined;
  if (!note) what = `${name} has no verify on record, so nothing says the build matches it.`;
  else if (note === "unreadable") {
    what = `${name} has a ${VERIFY_NOTE_FILE} this dr can't read (merge conflict markers, or written by a newer dr), so nothing says the build matches it.`;
  } else {
    const last = `the last verify of ${note.of ? `"${note.of}"` : name} (against ${note.against.name}, its result first found ${note.at.slice(0, 10)})`;
    const judged = new Set(note.judged);
    const since = judgedKeys(changeset).filter((key) => !judged.has(key)).length;
    if ("failed" in note) what = `${last} failed.`;
    else if (foundNothing(note)) what = `${last} found none of what it plans.`;
    else if (note.built === 0 && note.notFoundInBuild) what = `${last} found none of its links in the build, and nothing showed whether the code has them: read the ones it lists as notFoundInBuild.`;
    else if (since > 0) what = `${since} element(s) or link(s) were staged in ${name} after ${last}, so it did not check them.`;
    else if (note.against.limited) what = `${last} was of a record limited by files to part of its range, so it did not check the rest of the build.`;
  }
  if (!what) return warnings;

  const since = baseRef(codebaseRoot) ?? "<the base branch>";
  warnings.push(
    `Warning: ${what} Once the code is committed: codebase_extract ${JSON.stringify({ since, plan: planName })}, then ` +
      `changeset_verify ${JSON.stringify({ changeset: planName })} (for code extraction can't read, against: {"code": true}). ` +
      "This does not hold the landing."
  );
  return warnings;
}

/** What a landed plan was checked against, for the landing's answer; undefined when there is nothing to name. */
export async function verifiedWith(
  rootPath: string,
  changesetId: string
): Promise<(VerifyCounts & { against: string; at: string; of?: string }) | undefined> {
  const note = await readVerifyNote(rootPath, changesetId);
  if (!note || note === "unreadable" || "failed" in note || foundNothing(note)) return undefined;
  const { built, missing, unverifiable, notFoundInBuild, at, of } = note;
  return { against: note.against.name, at, built, missing, unverifiable, ...(notFoundInBuild ? { notFoundInBuild } : {}), ...(of ? { of } : {}) };
}
