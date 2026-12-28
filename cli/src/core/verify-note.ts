/**
 * What a plan was last checked against (#2432): every changeset_verify of a plan leaves a note in
 * the plan's changeset folder (`last-verify.yaml`, committed with the plan), and the landing reads
 * it. A verify is also what ties an as-built record that names no plan to the one it was compared
 * with (#2625).
 *
 * Nothing here holds a landing back: the warnings say what has not been checked and what to run.
 */

import { access, readFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { atomicWrite } from "../utils/file-io.js";
import { getErrorMessage } from "../utils/errors.js";
import { branchMayChangeCode } from "./branch-changes.js";
import type { Changeset } from "./changeset.js";
import type { VerifyReport } from "./changeset-verify.js";
import type { CodeEvidenceReport } from "./code-evidence.js";
import { baseRef } from "./reconciliation.js";
import type { StagingAreaManager } from "./staging-area.js";

export const VERIFY_NOTE_FILE = "last-verify.yaml";

/** How much of what a plan stages (elements and links) a verify found in the build. */
export interface VerifyCounts {
  /** Found, whether or not as planned. */
  built: number;
  missing: number;
  /** What the comparison could not see, for the agent to check. */
  unverifiable: number;
}

export type VerifyOutcome = VerifyCounts | { failed: string };

export type VerifyNote = {
  version: 1;
  /** What the plan was compared with: an as-built record's name, the code graph or the base model. */
  against: string;
  at: string;
} & (VerifyCounts | { failed: string });

export function countsOfReport(summary: VerifyReport["summary"]): VerifyCounts {
  const { elements: e, relationships: r } = summary;
  return {
    built: e.matched + e.probable + r.matched + r.probable,
    missing: e.missing + r.missing,
    unverifiable: e.unverifiable + r.unverifiable,
  };
}

export function countsOfCodeEvidence(summary: CodeEvidenceReport["summary"]): VerifyCounts {
  const { elements: e, relationships: r } = summary;
  return {
    built: e.found + e.elsewhere + r.direct + r.throughCalls,
    missing: e.absent + r.none,
    unverifiable: e.notChecked + r.notChecked,
  };
}

/** The verify ran and saw nothing of the plan: an empty as-built record, or one of another build. */
function foundNothing(counts: VerifyCounts): boolean {
  return counts.missing > 0 && counts.built === 0 && counts.unverifiable === 0;
}

function stagesSomeOf(record: Changeset, plan: Changeset): boolean {
  const planned = new Set(plan.changes.map((c) => c.elementId));
  return record.changes.some((c) => planned.has(c.elementId));
}

function changesetDir(rootPath: string, changesetId: string): string {
  return path.join(rootPath, "documentation-robotics", "changesets", changesetId);
}

/** The plan's note, or null when it has none or it can't be read. */
export async function readVerifyNote(rootPath: string, changesetId: string): Promise<VerifyNote | null> {
  try {
    const note = yaml.parse(await readFile(path.join(changesetDir(rootPath, changesetId), VERIFY_NOTE_FILE), "utf-8"));
    return note?.version === 1 && typeof note.against === "string" ? (note as VerifyNote) : null;
  } catch {
    return null;
  }
}

/** Writes the note, leaving the file alone when it would say nothing new (only `at` differs). */
async function writeVerifyNote(rootPath: string, changesetId: string, note: VerifyNote): Promise<void> {
  const dir = changesetDir(rootPath, changesetId);
  await access(path.join(dir, "metadata.yaml"));
  const last = await readVerifyNote(rootPath, changesetId);
  if (last && JSON.stringify({ ...last, at: "" }) === JSON.stringify({ ...note, at: "" })) return;
  await atomicWrite(path.join(dir, VERIFY_NOTE_FILE), yaml.stringify(note));
}

/** A part lands as a changeset of its own (createPart): what its plan was checked against goes with it. */
export async function copyVerifyNote(rootPath: string, fromId: string, toId: string): Promise<void> {
  const note = await readVerifyNote(rootPath, fromId);
  if (note) await writeVerifyNote(rootPath, toId, note);
}

/**
 * Records a verify of `planned`, and returns what the verify's answer should say about it. A staged
 * plan gets the note. An as-built record that names no plan is tied to this one when something of the
 * plan is in it: the comparison matched it, or both stage the same element (a landed plan's record
 * compares as nothing, its elements being in the base). A plan that already landed takes its records
 * as kept ones. Never fails the verify: a note that can't be written is said instead.
 */
export async function noteVerify(args: {
  manager: StagingAreaManager;
  rootPath: string;
  planned: Changeset;
  /** The as-built changeset compared with; absent for the code graph or the base model. */
  asBuilt?: Changeset;
  against: string;
  outcome: VerifyOutcome;
}): Promise<string[]> {
  const { manager, rootPath, planned, asBuilt, outcome } = args;
  const notes: string[] = [];
  try {
    if (!["plan", "chat"].includes((await manager.purposeOf(planned)).purpose)) return notes;
    const record = asBuilt ? await manager.purposeOf(asBuilt) : undefined;
    // Another plan's record, or another plan: not a check of this plan's build.
    if (record && (["plan", "chat"].includes(record.purpose) || (record.verifies && record.verifies !== planned.id))) return notes;

    const untied = asBuilt?.status === "staged" && record?.purpose === "verification" && !record.verifies;
    if (untied && !("failed" in outcome) && (outcome.built > 0 || stagesSomeOf(asBuilt, planned))) {
      await manager.declarePurpose(asBuilt.id!, { ...record, verifies: planned.id! });
      notes.push(`The as-built record "${asBuilt.name}" named no plan: it is now tied to "${planned.name}".`);
    }

    if (planned.status === "staged") {
      await writeVerifyNote(rootPath, planned.id!, { version: 1, against: args.against, at: new Date().toISOString(), ...outcome });
    } else if (planned.status === "committed" && asBuilt) {
      // The plan landed first: its record is kept now, as the landing would have kept it.
      const kept = await manager.recordVerificationsOf(planned);
      if (kept.length > 0) notes.push(`"${planned.name}" has landed, so ${kept.length} as-built record(s) of it are now kept: commit their folders under documentation-robotics/changesets/.`);
    }
  } catch (error) {
    notes.push(`This verify could not be noted on the plan (${getErrorMessage(error)}), so landing it will say it has no verify on record.`);
  }
  return notes;
}

/**
 * The warnings for a plan about to land: no verify on record, or a last one that failed or found
 * nothing (#2432), and as-built records that name no plan and that the landing can't tie (#2625).
 * Nothing about verifying when the branch changes no code: there is no build to check.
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
  if (!untied.tie) {
    for (const record of untied.records) {
      warnings.push(
        `Warning: the as-built record "${record.name}" names no plan and landing can't tell that it is this one's, so it stays staged ` +
          `and gets no drift credit. If it is, tie it: changeset_verify ${JSON.stringify({ changeset: changeset.name, against: record.name })}.`
      );
    }
  }

  if (changeset.changes.length === 0 || !branchMayChangeCode(codebaseRoot)) return warnings;
  const note = await readVerifyNote(rootPath, changeset.id!);
  if (note && !("failed" in note) && !foundNothing(note)) return warnings;

  const last = note && `the last verify of "${changeset.name}" (against ${note.against}, ${note.at.slice(0, 10)})`;
  const what = !note
    ? `"${changeset.name}" has no verify on record, so nothing says the build matches it.`
    : "failed" in note
      ? `${last} failed: ${note.failed}.`
      : `${last} found none of what it plans.`;
  const since = baseRef(codebaseRoot) ?? "<the base branch>";
  warnings.push(
    `Warning: ${what} Once the code is committed: codebase_extract ${JSON.stringify({ since, plan: changeset.name })}, then ` +
      `changeset_verify ${JSON.stringify({ changeset: changeset.name })} (for code extraction can't read, against: {"code": true}). ` +
      "This does not hold the landing."
  );
  return warnings;
}

/** What a landed plan was checked against, for the landing's answer; undefined when there is nothing to name. */
export async function verifiedWith(rootPath: string, changesetId: string): Promise<(VerifyCounts & { against: string; at: string }) | undefined> {
  const note = await readVerifyNote(rootPath, changesetId);
  if (!note || "failed" in note || foundNothing(note)) return undefined;
  const { version: _version, ...named } = note;
  return named;
}
