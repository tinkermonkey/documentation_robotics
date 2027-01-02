/**
 * What an upgrade touches outside the model (#1165).
 *
 * `dr upgrade` moves the model to a new spec version, and in the same run installs the spec
 * reference, upgrades the installed integrations (`.claude/`, `.github/`) and adds lines to `.gitignore` and `.prettierignore`. A reviewer has to
 * separate all of that from the migration, so the plan names every one of those files before
 * anything is written, grouped by what it is, and `--model-only` leaves them all out.
 *
 * {@link scanOutsideModel} gathers the groups both `dr upgrade` and the `project_upgrade` MCP tool
 * report (the spec reference, the two ignore files, the commit hook notes, the
 * active-changeset marker left in its old place); `dr upgrade` adds the integrations, which the MCP
 * tool reports on its own (integrationsReport). Nothing here writes.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { GIT_MISSING, ensureDotDrIgnored, keyLinesReason, linkedRulesWarning, type DotDrDecision, type DotDrTrackedChoice } from "./dot-dr-ignore.js";
import { ensurePrettierIgnoresDrFiles } from "./prettier-ignore.js";
import { commitHookNotes } from "./commit-hooks.js";
import type { UpgradeScan } from "./upgrade-plan.js";
import type { IntegrationUpgradePlan } from "../integrations/base-manager.js";
import { getErrorMessage } from "../utils/errors.js";
import { specReferenceWrites, type SpecReferenceWrites } from "../utils/spec-installer.js";
import { CHANGESET_DRIVER_RULES, CHANGESET_DRIVER_SETTING, changesetDriverStatus, modelMergeStatus, MODEL_MERGE_DRIVER } from "./git-attributes.js";
import { hasLegacyActiveMarker, LEGACY_ACTIVE_MARKER_PATH } from "./active-changeset-marker.js";

/** What an upgrade says about the active-changeset marker left in its old place (#1273). */
export const LEGACY_MARKER_NOTE =
  "The active-changeset marker moved to .dr/active-changeset, which is per checkout (git ignores .dr/). " +
  "Applying removes the old file; when this checkout has no marker there, the changeset it names becomes active " +
  "only if it is still staged. git tracked it, so commit its deletion.";

/** An installed integration and what upgrading it would change */
export interface IntegrationPlan extends IntegrationUpgradePlan {
  name: "claude" | "copilot";
  /** "Claude Code", "GitHub Copilot" */
  label: string;
  toVersion: string;
  /** False when the integration is at this dr's version: only its stale entries are reported */
  upgrade: boolean;
}

export interface OutsideModel {
  /**
   * `.dr/`: installed or refreshed by the upgrade. Per-checkout state, not committed, unless the
   * repository tracks files there: then `inGit` names what the install does to them (#2445).
   */
  specReference?: { folder: string; description: string; inGit?: SpecReferenceWrites };
  /**
   * `.gitignore` and git's index: the rule lines the upgrade would write (`add`), the lines about
   * `.dr` already there that they replace (`replace`), the files under `.dr/` it would remove from
   * the index (`untrack`), the untracked files a replaced line hides that git status would show
   * (`unignore`, besides what the spec reference names), or the decision it needs before any of that.
   */
  gitignore?: { path: string; add?: string[]; why?: string; replace?: string[]; untrack?: number; unignore?: string[]; decision?: DotDrDecision };
  /** `.prettierignore`: the entries the upgrade would add, and dr's earlier lines they replace */
  prettierignore?: { path: string; add: string[]; replace?: string[] };
  /** What the project's commit hooks would do to a commit of the files dr writes; dr changes nothing */
  commitHooks?: string[];
  /** The active-changeset marker in its old place, which the upgrade removes (#1273) */
  legacyMarker?: { path: string; note: string };
  /**
   * The model merge driver (#2287): what the upgrade would write so git merges the model files by
   * element and row in this clone. `flagged` is a clone that has the attribute and no (or another)
   * driver registered: its merges fall back to git's line merge until it is. A project with neither is listed to add but not flagged.
   */
  mergeDriver?: { attribute?: string; driver?: string; changesets?: string; flagged: boolean };
  /** Checks that failed; the upgrade goes on without them */
  errors: string[];
}

/** A path relative to the project root, with forward slashes */
function inProject(projectRoot: string, file: string): string {
  const relative = path.relative(projectRoot, file).split(path.sep).join("/");
  return relative.startsWith("..") ? file : relative;
}

/**
 * The files a new ignore rule un-ignores, less what a spec reference install in the same run accounts
 * for: the ones it names among its adds, and whatever else is in .dr/spec/, which it replaces.
 */
export function unignoredBesidesSpec(files: string[] | undefined, installed: SpecReferenceWrites | null | undefined): string[] {
  const all = files ?? [];
  return installed ? all.filter((file) => !file.startsWith(".dr/spec/") && !installed.adds.includes(file)) : all;
}

/**
 * What the scanned upgrade would touch outside the model, apart from the integrations. Writes
 * nothing in the project.
 *
 * @param options.dotDr - the user's choice for files git tracks under `.dr/`, when they gave one
 * @param options.modelOnly - the run writes no ignore rule, so the choice changes nothing it adds
 */
export async function scanOutsideModel(
  projectRoot: string,
  scan: UpgradeScan,
  options: { dotDr?: DotDrTrackedChoice; modelOnly?: boolean } = {}
): Promise<OutsideModel> {
  const outside: OutsideModel = { errors: [] };

  const spec = scan.actions.find((action) => action.type === "spec");
  if (spec) {
    let inGit: SpecReferenceWrites | null = null;
    let unchecked = false;
    try {
      inGit = await specReferenceWrites(projectRoot, { dotDr: options.modelOnly ? undefined : options.dotDr });
    } catch (error) {
      unchecked = true;
      outside.errors.push(`Could not check what git tracks under .dr/: ${getErrorMessage(error)}`);
    }
    outside.specReference = {
      folder: ".dr/",
      description:
        `${spec.description} (v${spec.toVersion}): .dr/spec/ (15 files), .dr/manifest.json, .dr/README.md. ` +
        (inGit
          ? `git tracks ${inGit.tracked} file(s) under .dr/: the install rewrites ${inGit.rewrites.length} of them, ` +
            `removes ${inGit.removes.length}, and adds ${inGit.adds.length} file(s) git doesn't track.`
          : unchecked
            ? "What git tracks under .dr/ couldn't be checked, so the files the install rewrites aren't named."
            : "Per-checkout, not committed."),
      ...(inGit ? { inGit } : {}),
    };
  }

  try {
    const ignore = await ensureDotDrIgnored(projectRoot, { dryRun: true, tracked: options.dotDr });
    const file = inProject(projectRoot, ignore.path);
    if (ignore.gitMissing) outside.errors.push(GIT_MISSING);
    if (ignore.linkedRules) outside.errors.push(linkedRulesWarning(file));
    if (ignore.decision) {
      outside.gitignore = { path: file, decision: ignore.decision };
    } else if (ignore.wouldWrite || ignore.wouldUntrack) {
      const unignore = unignoredBesidesSpec(ignore.unignored, outside.specReference?.inGit);
      outside.gitignore = {
        path: file,
        ...(ignore.wouldWrite ? { add: ignore.wouldWrite } : {}),
        ...(ignore.keyLines ? { why: keyLinesReason(ignore.keyLines, ignore.applied === "keep-tracked") } : {}),
        ...(ignore.replaced?.length ? { replace: ignore.replaced } : {}),
        ...(ignore.wouldUntrack ? { untrack: ignore.wouldUntrack } : {}),
        ...(unignore.length > 0 ? { unignore } : {}),
      };
    }
  } catch (error) {
    outside.errors.push(`Could not check .gitignore: ${getErrorMessage(error)}`);
  }

  try {
    const ignore = await ensurePrettierIgnoresDrFiles(projectRoot, { dryRun: true });
    if (ignore.status === "missing" && ignore.path && ignore.entries?.length) {
      outside.prettierignore = {
        path: inProject(projectRoot, ignore.path),
        add: ignore.entries,
        ...(ignore.replaced?.length ? { replace: ignore.replaced } : {}),
      };
    }
  } catch (error) {
    outside.errors.push(`Could not check .prettierignore: ${getErrorMessage(error)}`);
  }

  const hookNotes = await commitHookNotes(projectRoot);
  if (hookNotes.length > 0) outside.commitHooks = hookNotes;

  if (hasLegacyActiveMarker(projectRoot)) {
    outside.legacyMarker = { path: LEGACY_ACTIVE_MARKER_PATH, note: LEGACY_MARKER_NOTE };
  }

  try {
    const merge = existsSync(path.join(projectRoot, "documentation-robotics", "model"))
      ? await modelMergeStatus(projectRoot)
      : { attribute: true, driver: "no-repo" as const };
    const missingDriver = merge.driver === "missing" || merge.driver === "stale";
    const hasChangesetDriver = merge.driver === "no-repo" || (await changesetDriverStatus(projectRoot)) !== "missing";
    if (!merge.attribute || missingDriver || !hasChangesetDriver) {
      outside.mergeDriver = {
        ...(merge.attribute ? {} : { attribute: "documentation-robotics/.gitattributes" }),
        ...(missingDriver ? { driver: `merge.dr-model.driver = ${MODEL_MERGE_DRIVER}` } : {}),
        ...(hasChangesetDriver ? {} : { changesets: `merge.dr-changeset in .git/config, and in .git/info/attributes: ${CHANGESET_DRIVER_RULES.join(", ")} (to keep it out: git config ${CHANGESET_DRIVER_SETTING} false)` }),
        flagged: merge.attribute && missingDriver,
      };
    }
  } catch (error) {
    outside.errors.push(`Could not check the model merge driver: ${getErrorMessage(error)}`);
  }

  return outside;
}

/** Whether the upgrade would write any file outside the model (a pending decision counts) */
export function touchesOutsideModel(outside: OutsideModel, integrations: IntegrationPlan[] = []): boolean {
  return Boolean(
    outside.specReference ||
      outside.gitignore ||
      outside.prettierignore ||
      outside.mergeDriver ||
      outside.legacyMarker ||
      integrations.some((plan) => plan.upgrade || plan.stale.length > 0 || plan.changed.length > 0)
  );
}

/**
 * How many files of an integration plan are listed by default. The group's heading always gives
 * the true count, and `full` lists every file.
 */
export const INTEGRATION_FILES_SHOWN = 40;

const ACTION_LABEL: Record<IntegrationUpgradePlan["files"][number]["action"], string> = {
  add: "add",
  update: "update",
  overwrite: "overwrite",
  remove: "remove",
};

/**
 * The spec reference as lines for the terminal: its description, then, where git tracks files
 * under .dr/, each file the install rewrites, removes or adds. `full` lists every one.
 */
export function specReferenceLines(
  specReference: NonNullable<OutsideModel["specReference"]>,
  options: { full?: boolean } = {}
): string[] {
  const { description, inGit } = specReference;
  if (!inGit) return [description];
  const files = [
    ...inGit.rewrites.map((file) => `${"rewrite".padEnd(9)} ${file}`),
    ...inGit.removes.map((file) => `${"remove".padEnd(9)} ${file}  (tracked; this dr's spec has no such file)`),
    ...inGit.adds.map((file) => `${"add".padEnd(9)} ${file}  (untracked)`),
  ];
  const listed = options.full ? files : files.slice(0, INTEGRATION_FILES_SHOWN);
  return [
    description,
    ...listed,
    ...(files.length > listed.length
      ? [`...and ${files.length - listed.length} more of ${files.length} file(s); dr upgrade --dry-run --full lists them all`]
      : []),
  ];
}

/**
 * The plan as lines for the terminal: one group per kind of file, each file with what happens to
 * it. `skipped` (with --model-only) words it as what is left alone.
 */
export function outsideModelLines(
  outside: OutsideModel,
  integrations: IntegrationPlan[],
  options: { skipped?: boolean; full?: boolean } = {}
): string[] {
  const lines: string[] = [];
  const group = (title: string, entries: string[]) => {
    if (entries.length === 0) return;
    lines.push(`  ${title}`);
    for (const entry of entries) lines.push(`    ${entry}`);
  };

  if (outside.specReference && !options.skipped) {
    group("Spec reference", specReferenceLines(outside.specReference, options));
  }

  for (const plan of integrations) {
    const entries: string[] = [];
    if (plan.upgrade) {
      const listed = options.full ? plan.files : plan.files.slice(0, INTEGRATION_FILES_SHOWN);
      for (const file of listed) {
        entries.push(
          `${ACTION_LABEL[file.action].padEnd(9)} ${file.path}${file.action === "overwrite" ? "  (edited in this project; the edit is replaced)" : ""}`
        );
      }
      if (plan.files.length > listed.length) {
        entries.push(
          `...and ${plan.files.length - listed.length} more of ${plan.files.length} file(s); dr upgrade --dry-run --full lists them all`
        );
      }
      for (const file of plan.kept) entries.push(`${"keep".padEnd(9)} ${file}  (edited in this project)`);
      entries.push(`${"update".padEnd(9)} ${plan.versionFile}`);
    }
    for (const entry of plan.stale) {
      entries.push(`${"stale".padEnd(9)} ${entry}`);
    }
    if (plan.stale.length > 0) {
      entries.push(
        "(stale: an earlier dr shipped it with exactly these contents; absent from this dr's integration and the version file, so no upgrade updates or removes it; kept unless you remove it: --remove-stale [path...])"
      );
    }
    for (const entry of plan.changed) {
      entries.push(`${"changed".padEnd(9)} ${entry}`);
    }
    if (plan.changed.length > 0) {
      entries.push(
        "(changed: a name an earlier dr used, but not the contents it shipped; kept, and removed only by naming it: --remove-stale <path>)"
      );
    }
    const counts = plan.upgrade
      ? `${plan.fromVersion ?? "unknown"} → ${plan.toVersion}, ${plan.files.length + 1} file(s)`
      : `up to date (v${plan.toVersion})`;
    group(`${plan.label} integration (${plan.folder}/): ${counts}`, entries);
  }

  const ignoreFiles: string[] = [];
  if (outside.gitignore?.add) {
    ignoreFiles.push(`${"add".padEnd(9)} ${outside.gitignore.add.join(", ")} to ${outside.gitignore.path}`);
  }
  if (outside.gitignore?.why) ignoreFiles.push(`${" ".repeat(9)} ${outside.gitignore.why}`);
  if (outside.gitignore?.replace) {
    ignoreFiles.push(
      `${"remove".padEnd(9)} ${outside.gitignore.replace.length} line(s) about .dr that ${outside.gitignore.path} already has: ${outside.gitignore.replace.join(" | ")}`
    );
  }
  if (outside.gitignore?.untrack) {
    ignoreFiles.push(
      `${"untrack".padEnd(9)} ${outside.gitignore.untrack} file(s) under .dr/ from git's index (git rm -r --cached .dr: staged removals, the files stay on disk)`
    );
  }
  const unignore = outside.gitignore?.unignore ?? [];
  const listed = options.full ? unignore : unignore.slice(0, INTEGRATION_FILES_SHOWN);
  for (const file of listed) {
    ignoreFiles.push(`${"unignore".padEnd(9)} ${file}  (untracked; a replaced line hid it from git status)`);
  }
  if (unignore.length > listed.length) {
    ignoreFiles.push(`...and ${unignore.length - listed.length} more of ${unignore.length} file(s); dr upgrade --dry-run --full lists them all`);
  }
  if (outside.gitignore?.decision) {
    ignoreFiles.push(
      `${"decide".padEnd(9)} ${outside.gitignore.path}: git tracks ${outside.gitignore.decision.wouldIgnoreTracked} file(s) under .dr/ (--dot-dr untrack, keep-tracked or skip)`
    );
  }
  if (outside.prettierignore) {
    ignoreFiles.push(`${"add".padEnd(9)} ${outside.prettierignore.add.join(" and ")} to ${outside.prettierignore.path}`);
    if (outside.prettierignore.replace) {
      ignoreFiles.push(
        `${"remove".padEnd(9)} ${outside.prettierignore.replace.length} line(s) an earlier dr wrote to ${outside.prettierignore.path}: ${outside.prettierignore.replace.join(" | ")}`
      );
    }
  }
  group("Ignore files and git's index", ignoreFiles);

  if (outside.mergeDriver) {
    const entries: string[] = [];
    if (outside.mergeDriver.attribute) entries.push(`${"add".padEnd(9)} merge=dr-model to ${outside.mergeDriver.attribute}`);
    if (outside.mergeDriver.driver) {
      entries.push(`${"register".padEnd(9)} the dr-model merge driver in this clone's .git/config (git config is not committed)`);
    }
    if (outside.mergeDriver.flagged) {
      entries.push("(this clone has the attribute and no driver: its merges are git's line merge until it is registered)");
    }
    if (outside.mergeDriver.changesets) {
      entries.push(`${"register".padEnd(9)} the dr-changeset merge driver, which merges a staged changeset's files by element: ${outside.mergeDriver.changesets}`);
    }
    group("Merge drivers", entries);
  }

  if (outside.legacyMarker) {
    group("Old active-changeset marker", [
      `${"remove".padEnd(9)} ${outside.legacyMarker.path}  (now .dr/active-changeset, per checkout; commit the deletion)`,
    ]);
  }

  return lines;
}
