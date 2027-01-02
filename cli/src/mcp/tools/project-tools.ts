/**
 * project_init, project_upgrade — onboard a project and move its model to a new spec version
 * from the conversation.
 *
 * project_init mirrors `dr init` without the prompts: the name and the rest are arguments. It
 * installs no per-project integration files (the Claude Code plugin replaces
 * `dr claude install`).
 *
 * project_upgrade mirrors `dr upgrade` for the spec reference and the model. It previews by
 * default: the version path, the element type renames and relationship rewrites the generated
 * migration table makes, anything it can't migrate, and (from a rehearsal on a copy) the model
 * files it would write and the required attributes it would leave empty or derive values for.
 * `apply: true` runs the migration, then reloads and validates the model with the warnings
 * `dr validate` reports, and lists every file it wrote, the model's apart from the rest. Values
 * derived for required attributes are staged in a changeset for review, never written to the base
 * model. Per-project integration files (.claude/, .github/) are reported, with what the dr plugin
 * carries of them, and upgraded only with `upgradeIntegrations` (integrationsReport). Files git
 * tracks under .dr/ are the caller's decision to put to the user (`gitignore`).
 *
 * Both write outside a changeset, so changeset-only mode refuses them (mcp/changeset-only.ts),
 * and DrBot is not given them (coding-agents/drbot-mcp.ts).
 */

import { z } from "zod";
import { AsyncLocalStorage } from "node:async_hooks";
import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { initProject, hasModel } from "../../core/project-init.js";
import {
  assertRepositoryReadable,
  ensureDotDrIgnored,
  dotDrDecisionLines,
  dotDrIgnoreNotes,
  dotDrIgnoreWarnings,
  keyLinesReason,
  DOT_DR_IGNORE_LINE,
  DOT_DR_FILES_SHOWN,
  type DotDrIgnoreResult,
} from "../../core/dot-dr-ignore.js";
import { PRETTIER_IGNORE_BY_HAND, ensurePrettierIgnoresDrFiles } from "../../core/prettier-ignore.js";
import { ensureChangesetMergeRule, ensureModelMergeDriver } from "../../core/git-attributes.js";
import { commitHookNotes } from "../../core/commit-hooks.js";
import { scanOutsideModel, unignoredBesidesSpec, type OutsideModel } from "../../core/upgrade-outside-model.js";
import { retireLegacyActiveMarker, retiredMarkerClause } from "../../core/active-changeset-marker.js";
import {
  countFiles,
  diffFiles,
  filesOutside,
  filesUnder,
  hashFiles,
  rehearseModelUpgrade,
  type FilesChanged,
} from "../../core/upgrade-rehearsal.js";
import type { UpgradeFills } from "../../core/upgrade-fills.js";
import { trackModelWrite } from "../../core/model-write-tracker.js";
import {
  countDroppedRelationships,
  previewDropRecord,
  emptyCatalogDetails,
  previewCatalog,
  scanUpgrades,
  type UpgradeAction,
  type UpgradeScan,
} from "../../core/upgrade-plan.js";
import type { CatalogMigrationResult } from "../../core/catalog-migration.js";
import type { ElementTypeRenameChange } from "../../core/element-type-migration.js";
import {
  summarizeRetiredAttributeChanges,
  type RetiredAttributeChange,
  type StagedRetiredAttributeChange,
} from "../../core/attribute-migration.js";
import {
  summarizeRelationshipChanges,
  type RelationshipRewriteChange,
  type StagedRelationshipRewriteChange,
} from "../../core/relationship-migration.js";
import {
  upgradeModel,
  type ChangesetRebaselineResult,
  type ModelUpgradeOptions,
  type ModelUpgradeResult,
} from "../../core/model-upgrade.js";
import { formatRoutes, type UpgradeDropRecord } from "../../core/upgrade-drop-record.js";
import type { Model } from "../../core/model.js";
import { installSpecReference, specReferenceWrites, type SpecReferenceWrites } from "../../utils/spec-installer.js";
import { findProjectRoot } from "../../utils/project-paths.js";
import { getCliVersion } from "../../utils/spec-version.js";
import { ClaudeIntegrationManager } from "../../integrations/claude-manager.js";
import { CopilotIntegrationManager } from "../../integrations/copilot-manager.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../../utils/errors.js";
import { relayoutModelFiles, relayoutPendingSentence } from "../../core/model-relayout.js";
import { moveManifestVolatileData } from "../../core/manifest-migration.js";
import { rewriteRelationshipsFile } from "../../core/relationships-file-migration.js";
import { removeGeneratedReports } from "../../core/generated-reports.js";
import { isDebug, isVerbose } from "../../utils/globals.js";
import { unfilledRequired, validationSummary, type UnfilledRequired } from "../../core/upgrade-validation.js";
import { currentProjectRoot, whenProjectRootSettled } from "../project-root.js";
import { detailField, clearModelCache, jsonResult, reloadModel, runTool, withProjectWriteLock, type McpToolDefinition } from "./shared.js";
import { withRunningCodeChecked } from "../../utils/running-code.js";

/** The MCP server's stdout carries the protocol: progress lines go to stderr. */
const logToStderr = (message: string): void => {
  process.stderr.write(`[mcp] ${message}\n`);
};

/** --verbose and --debug lines from the shared cores, on stderr. */
const verboseToStderr = (message: string): void => {
  if (isVerbose()) logToStderr(message);
};
const debugToStderr = (message: string): void => {
  if (isDebug()) logToStderr(`[DEBUG] ${message}`);
};

let consoleGuards = 0;
let savedConsole: Pick<Console, "log" | "info" | "debug"> | undefined;

/**
 * Runs fn with console.log, console.info and console.debug sent to stderr. The init and upgrade
 * cores are CLI code: any line one of them prints while this server runs over stdio would land in
 * the JSON-RPC stream. Counted, so overlapping calls restore the console only when the last ends.
 */
export async function withConsoleOnStderr<T>(fn: () => Promise<T>): Promise<T> {
  if (consoleGuards++ === 0) {
    savedConsole = { log: console.log, info: console.info, debug: console.debug };
    const toStderr = (...args: unknown[]) => console.error(...args);
    console.log = toStderr;
    console.info = toStderr;
    console.debug = toStderr;
  }
  try {
    return await fn();
  } finally {
    if (--consoleGuards === 0 && savedConsole) {
      console.log = savedConsole.log;
      console.info = savedConsole.info;
      console.debug = savedConsole.debug;
      savedConsole = undefined;
    }
  }
}

/** A rootPath argument must be absolute: a relative one would resolve against the server's cwd. */
function absoluteRootPath(rootPath: string): string {
  if (!isAbsolute(rootPath)) {
    throw new CLIError(`rootPath must be an absolute path: ${rootPath}`, ErrorCategory.USER, [
      "Pass the absolute path of the project folder",
    ]);
  }
  return resolve(rootPath);
}

/**
 * How many items a list in a project_upgrade result holds by default (relationship rewrites,
 * element renames, elements with empty attributes, orphans). A default, not a cut-off: each list
 * comes with its true count, a shortened one says how many it shows and leaves out and how to get
 * the rest, and `detail: "full"` lists every item.
 */
const MAX_LISTED = 200;

/** The call in progress: whether it asked for every item (`detail: "full"`), and whether it applies. */
const callDetail = new AsyncLocalStorage<{ full: boolean; apply: boolean }>();

const wantsFull = (): boolean => callDetail.getStore()?.full === true;

/**
 * How to get what a shortened list leaves out. A preview can simply be asked again. An apply
 * can't be repeated, so its hint points at what is still there afterwards.
 */
function more(): string {
  return callDetail.getStore()?.apply
    ? 'This list is shortened. git diff of documentation-robotics/ shows every change this apply made; pass detail: "full" with apply: true to get every item in the result.'
    : 'Call project_upgrade again with detail: "full" for every item.';
}

// ---------------------------------------------------------------------------
// project_init
// ---------------------------------------------------------------------------

const initInputSchema = {
  name: z.string().trim().min(1).describe("The model's name, usually the project's."),
  description: z.string().optional().describe("What the model describes."),
  author: z.string().optional().describe("The model's author or owning team."),
  rootPath: z
    .string()
    .optional()
    .describe(
      "Absolute path of the folder to create the model in (documentation-robotics/ goes inside it). Defaults to the project the client has open (its MCP roots); a write needs it in a repository with more than one worktree."
    ),
};

export type ProjectInitArgs = z.infer<z.ZodObject<typeof initInputSchema>>;

/**
 * The folder to create the model in: rootPath, else the folder the client has open (or the one
 * DR_MCP_ROOT_PATH names). Never the server's own working directory, which for a server
 * registered once per user is wherever the client started it.
 */
async function initRoot(rootPath: string | undefined): Promise<string> {
  let root: string;
  if (rootPath !== undefined) {
    root = absoluteRootPath(rootPath);
  } else {
    await whenProjectRootSettled();
    const current = currentProjectRoot();
    if (current.source === "cwd") {
      throw new CLIError(
        "The client has not said which folder is open (no MCP roots), so there is no folder to create the model in.",
        ErrorCategory.USER,
        ["Pass rootPath: the absolute path of the project folder"]
      );
    }
    root = current.root;
  }

  let isDirectory = false;
  try {
    isDirectory = (await stat(root)).isDirectory();
  } catch {
    // Reported below.
  }
  if (!isDirectory) {
    throw new CLIError(`Not a folder: ${root}`, ErrorCategory.NOT_FOUND, [
      "Pass rootPath: the absolute path of an existing project folder",
    ]);
  }
  return root;
}

export async function projectInitHandler(args: ProjectInitArgs): Promise<CallToolResult> {
  return runTool(() => withConsoleOnStderr(async () => {
    const root = await initRoot(args.rootPath);
    if (await hasModel(root)) {
      throw new CLIError(`A DR model already exists in ${root}`, ErrorCategory.USER, [
        'Use the model tools (model_info, model_search) to work with it, or "project_upgrade" to move it to the current spec version',
      ]);
    }

    const result = await initProject(root, {
      name: args.name,
      description: args.description,
      author: args.author,
      logVerbose: verboseToStderr,
      logDebug: debugToStderr,
    });

    // Drop every cached model (and any failed "no model" lookup) so the next call reads the
    // new one, then warm the cache for the folder the model was created in.
    clearModelCache();
    try {
      await reloadModel(args.rootPath);
    } catch (error) {
      // The model was created; the next tool call loads it.
      logToStderr(`after project_init, loading the new model failed: ${getErrorMessage(error)}`);
    }

    const commitHooks = await hookNotes(root);
    const initWarnings = [
      ...(result.gitignore ? dotDrIgnoreWarnings(result.gitignore) : []),
      ...(result.gitignore?.decision
        ? [
            `${dotDrDecisionLines(result.gitignore.decision)[0]} Put the choice to the user, then call project_upgrade with apply: true and gitignore: "untrack", "keep-tracked" or "skip".`,
          ]
        : []),
      ...(result.gitignoreError !== undefined
        ? [`.gitignore was not updated: ${result.gitignoreError}. Before adding /.dr/ to it by hand, check git ls-files .dr: if git tracks files there, ask the user whether to untrack them first, or the rule leaves them tracked and unstageable.`]
        : []),
      ...(result.prettierignoreError !== undefined
        ? [`.prettierignore was not updated: ${result.prettierignoreError}. Ask the user to add ${PRETTIER_IGNORE_BY_HAND} to it.`]
        : []),
      ...commitHooks,
    ];

    return jsonResult({
      status: "created",
      rootPath: result.rootPath,
      model: {
        name: result.name,
        version: result.version,
        specVersion: result.specVersion,
        path: result.modelPath,
      },
      ...(result.gitignore?.added
        ? {
            gitignore: {
              path: result.gitignore.path,
              added: [DOT_DR_IGNORE_LINE, ...(result.gitignore.keyLines ?? [])],
              ...(result.gitignore.keyLines ? { why: keyLinesReason(result.gitignore.keyLines) } : {}),
            },
          }
        : {}),
      ...(result.prettierignore?.status === "added"
        ? { prettierignore: { path: result.prettierignore.path, added: result.prettierignore.entries } }
        : {}),
      ...(initWarnings.length > 0 ? { warnings: initWarnings } : {}),
      next: "The model is empty. Ask the user whether to bootstrap it from the code now (codebase_index, then codebase_extract) or let it grow with each change (changeset_create), and wait for their answer.",
    });
  }));
}

export const projectInitTool: McpToolDefinition<typeof initInputSchema> = {
  name: "project_init",
  description:
    "Create an empty DR model at the current spec version in the project folder (documentation-robotics/), with its spec reference (.dr/). Before calling it, propose a name (usually the project's) and confirm it with the user. Fails if the folder already has a model. Installs no integration files. Writes the git merge rules for the changesets and the model (a .gitattributes in each), a documentation-robotics/.gitignore for dr's temporary files, and registers the model merge driver in this clone. Lists documentation-robotics/ in .prettierignore when the project uses prettier, and warns when a commit hook would get in the way of committing dr's files (a large-file hook that would refuse a changeset's changes.yaml, a prettier hook that still receives the folder).",
  inputSchema: initInputSchema,
  writes: () => true,
  handler: projectInitHandler,
};

// ---------------------------------------------------------------------------
// project_upgrade
// ---------------------------------------------------------------------------

const upgradeInputSchema = {
  apply: z
    .boolean()
    .optional()
    .describe(
      "Apply the migration. Without it the tool only previews: show the preview to the user and apply only when they approve."
    ),
  force: z
    .boolean()
    .optional()
    .describe(
      "Only with apply: true. As `dr upgrade --force`: stamp the new spec version when no migration leads to it (additive spec changes), reinstall the spec reference, and skip migration validation. Use it only when the user approves."
    ),
  gitignore: z
    .enum(["untrack", "keep-tracked", "skip"])
    .optional()
    .describe(
      "Only the user's choice; it is applied with apply: true, and a preview given it names what that apply would change. When git tracks files under .dr/ (the preview's gitignore.wouldIgnoreTracked), an ignore rule alone leaves them tracked and unstageable, so .gitignore and git's index are left alone until this is passed: untrack removes them from git's index and ignores .dr/; keep-tracked ignores the rest of .dr/ and keeps them tracked; skip leaves .gitignore and the index as they are."
    ),
  detail: detailField()
    .describe(
      'compact (default): each long list holds its first items, with its true count, how many it shows and leaves out, and how to get the rest. full: every item of every list. Counts and the validation verdict always cover the whole model, whichever is asked for.'
    ),
  modelOnly: z
    .boolean()
    .optional()
    .describe(
      "Upgrade the model and the .dr/ spec reference and nothing else, previewed and applied alike: no .gitignore or " +
        ".prettierignore lines, no change to git's index (gitignore has no effect), no merge driver, .gitattributes or .gitignore, no " +
        "generated reports removed, and no new changeset (the " +
        "dropped relationships and the values left empty are in the answer instead of a drop record and a fills changeset). " +
        "Staged changesets in step with the model are still re-baselined (their metadata.yaml). Where git tracks files under " +
        ".dr/, installing the spec reference rewrites them: the preview names them (outsideModel.specReferenceInGit)."
    ),
  relayoutOnly: z
    .boolean()
    .optional()
    .describe(
      "Only the relayout (relayout: true), at the spec the model is on: no spec migration, spec reference, relationships.yaml " +
        "rewrite or anything outside the model's element files. For a model that is invalid or far behind the spec, so its files " +
        "are sorted before the migration, in a commit of their own. Implies modelOnly."
    ),
  upgradeIntegrations: z
    .boolean()
    .optional()
    .describe(
      "With apply: true, also bring the project's per-project integration files up to this dr, as dr upgrade does " +
        "(.claude/ from dr claude install, .github/ from dr copilot install; files edited in the project are replaced), " +
        "even when the model is already on this spec. Without apply, the answer's integrations section previews it. " +
        "Pass it only when the user approves."
    ),
  relayout: z
    .boolean()
    .optional()
    .describe(
      "Also sort every model element file whose entries are not in id order, and lay out every one an earlier dr " +
        "wrote (long strings folded at 80 columns) or prettier laid out, as this dr writes them, data unchanged: a step " +
        "of its own, previewed, on a model already on this spec too. The preview's relayout counts those files (unsorted: " +
        "the ones out of order) when it is not passed. Commit it on its own: a landing changes only its own entries."
    ),
  rootPath: z
    .string()
    .optional()
    .describe(
      "Absolute path to the project root containing documentation-robotics/. Defaults to the project the client has open (its MCP roots); a write needs it in a repository with more than one worktree."
    ),
};

export type ProjectUpgradeArgs = z.infer<z.ZodObject<typeof upgradeInputSchema>>;

/** How many paths each list of an integration report shows by default; detail: "full" shows all. */
const INTEGRATION_PATHS_SHOWN = 10;

/** One per-project integration in project_upgrade's answer (#1252). */
interface IntegrationReport {
  /** The integration's folder: .claude (dr claude install) or .github (dr copilot install). */
  folder: string;
  installedVersion?: string;
  /**
   * As dr upgrade decides it: an upgrade is pending only when the installed version differs from
   * this dr's and isn't newer. up-to-date: the same version; nothing to do. upgrade-available: an
   * older version; its upgrade would change the files counted. upgraded: upgradeIntegrations (with
   * apply) changed them. newer: a newer dr installed it, and it is left alone (dr upgrade --force
   * would put this dr's older files in).
   */
  state: "up-to-date" | "upgrade-available" | "upgraded" | "newer";
  /** With an upgrade pending or done: its files by action. */
  files?: Record<"add" | "update" | "overwrite" | "remove", number>;
  /** "<action> <path>" for those files: the first ones, with pathsShown/pathsOmitted/more when cut. */
  paths?: string[];
  /** Files edited in the project that the upgrade would replace (it runs with force, as dr upgrade does). */
  wouldReplace?: string[];
  /** With nothing pending: files edited in the project since they were installed, which nothing touches. */
  kept?: string[];
  /** Leftovers of older layouts the upgrade doesn't touch (dr upgrade offers to remove them). */
  stale?: string[];
  /** For Claude Code: which installed entries the dr plugin also carries and which it doesn't. */
  plugin?: { inPlugin: string[]; notInPlugin: string[]; inPluginCount: number; notInPluginCount: number; more?: string };
  [key: string]: unknown;
}

/** How many names of each kind a sentence spells out. */
const NAMES_SPELLED = 3;

/**
 * Integration paths (".claude/<folder>/<entry>") in words, grouped by folder, from the paths
 * themselves: "skills dr_01_motivation_layer, dr_02_business_layer, dr_03_product_layer and 14
 * more; commands /dr-plan; agents dr-advisor, dr-architect".
 */
function describeEntries(paths: string[]): string {
  const byFolder = new Map<string, string[]>();
  for (const path of paths) {
    const [, folder = "", entry = ""] = path.replace(/\/$/, "").split("/");
    const name = entry.replace(/\.md$/, "");
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), folder === "commands" ? `/${name}` : name]);
  }
  return [...byFolder.entries()]
    .map(([folder, names]) => {
      const rest = names.length - NAMES_SPELLED;
      return `${folder} ${names.slice(0, NAMES_SPELLED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
    })
    .join("; ");
}

/** "a, b, c and 4 more" of a list of paths. */
function someOf(paths: string[]): string {
  const rest = paths.length - NAMES_SPELLED;
  return `${paths.slice(0, NAMES_SPELLED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/**
 * The per-project integration files a project has from `dr claude install` (.claude/) and
 * `dr copilot install` (.github/): for each, whether an upgrade is pending by dr upgrade's rule
 * (the installed version differs from this dr's and isn't newer) and what it would change, or
 * changed when `upgrade` is set (upgradeIntegrations with apply), and for Claude Code which
 * installed entries the dr plugin carries, so the advice is to keep and upgrade the files, or that
 * removing them is safe (#1252). With no version change nothing is pending and nothing is
 * written: files edited in the project are listed as kept. Nothing when there are none, which is
 * the usual case.
 */
async function integrationsReport(
  projectRoot: string,
  options: { upgrade: boolean }
): Promise<{ integrations?: Record<string, unknown> }> {
  const cliVersion = await getCliVersion();
  const reports: Record<string, IntegrationReport | { folder: string; error: string }> = {};
  const notes: string[] = [];
  const managers = [
    { name: "claude", folder: ".claude", manager: new ClaudeIntegrationManager({ projectRoot }) },
    { name: "copilot", folder: ".github", manager: new CopilotIntegrationManager({ projectRoot }) },
  ] as const;

  for (const { name, folder, manager } of managers) {
    try {
      const installed = await manager.loadVersionFile();
      if (!installed) continue;
      // dr upgrade's rule (upgrade.ts): upgrade when the version differs, unless a newer dr installed it.
      const newer = compareVersions(installed.version, cliVersion) > 0;
      const pending = installed.version !== cliVersion && !newer;
      // A pending upgrade runs with force, as dr upgrade runs it: files edited in the project are
      // replaced. With none pending, the plan without force says which edited files stay as they are.
      const plan = await manager.planUpgrade({ force: pending });
      if (!plan) continue;
      const upgrade = options.upgrade && pending;
      if (upgrade) await manager.applyUpgrade({ force: true });

      const report: IntegrationReport = {
        folder,
        installedVersion: installed.version,
        state: newer ? "newer" : upgrade ? "upgraded" : pending ? "upgrade-available" : "up-to-date",
        ...(plan.stale.length > 0 ? { stale: plan.stale } : {}),
      };
      if (pending) {
        const files = { add: 0, update: 0, overwrite: 0, remove: 0 };
        for (const file of plan.files) files[file.action]++;
        const { items: paths, rest } = capped(
          plan.files.map((file) => `${file.action} ${file.path}`),
          INTEGRATION_PATHS_SHOWN
        );
        const replaced = plan.files.filter((file) => file.action === "overwrite").map((file) => file.path);
        Object.assign(report, {
          files,
          paths,
          ...(Object.keys(rest).length > 0 ? { pathsShown: rest.shown, pathsOmitted: rest.omitted, more: rest.more } : {}),
          ...(replaced.length > 0 ? { wouldReplace: replaced } : {}),
        });
        if (replaced.length > 0) {
          notes.push(
            `${replaced.length} file${replaced.length === 1 ? "" : "s"} edited here ${upgrade ? "were" : "would be"} ` +
              `replaced in ${folder}: ${someOf(replaced)}.`
          );
        }
      } else if (plan.kept.length > 0) {
        report.kept = plan.kept;
      }

      if (manager instanceof ClaudeIntegrationManager) {
        const coverage = await manager.pluginCoverage();
        if (coverage) {
          const inPlugin = capped(coverage.inPlugin, INTEGRATION_PATHS_SHOWN);
          const notInPlugin = capped(coverage.notInPlugin, INTEGRATION_PATHS_SHOWN);
          const more = inPlugin.rest.more ?? notInPlugin.rest.more;
          report.plugin = {
            inPlugin: inPlugin.items,
            notInPlugin: notInPlugin.items,
            inPluginCount: coverage.inPlugin.length,
            notInPluginCount: coverage.notInPlugin.length,
            ...(more ? { more } : {}),
          };
          const carried =
            coverage.inPlugin.length > 0
              ? `The dr plugin carries ${coverage.inPlugin.length} of them ` +
                `(${describeEntries(coverage.inPlugin)}), which load twice while both are installed`
              : "The dr plugin carries none of them";
          notes.push(
            `This project has per-project Claude Code files from \`dr claude install\` (.claude/). ${carried}` +
              (coverage.notInPlugin.length > 0
                ? `; it doesn't carry the other ${coverage.notInPlugin.length} ` +
                  `(${describeEntries(coverage.notInPlugin)}), so removing .claude/ would drop them. Keep the files ` +
                  "and keep them current, or remove them once the user no longer wants what only they carry."
                : ", and it carries everything they hold, so the user can remove them.")
          );
        }
      } else {
        notes.push("This project has per-project GitHub Copilot files from `dr copilot install` (.github/).");
      }
      reports[name] = report;
    } catch (error) {
      reports[name] = { folder, error: getErrorMessage(error) };
    }
  }

  const found = Object.values(reports);
  if (found.length === 0) return {};
  const states = found.filter((report): report is IntegrationReport => "state" in report);
  const behind = states.filter((report) => report.state === "upgrade-available").map((report) => report.folder);
  const upgraded = states.filter((report) => report.state === "upgraded").map((report) => report.folder);
  if (upgraded.length > 0) {
    notes.push(
      `Upgraded ${upgraded.join(" and ")} to this dr (${cliVersion}), as dr upgrade does (paths lists every file), ` +
        "so show the user the diff before committing."
    );
  }
  if (behind.length > 0) {
    notes.push(
      `${behind.join(" and ")} ${behind.length === 1 ? "is" : "are"} from an older dr: ` +
        `project_upgrade with apply: true and upgradeIntegrations: true brings ${behind.length === 1 ? "it" : "them"} ` +
        `to ${cliVersion}, as dr upgrade does (paths lists every file it writes), once the user approves.`
    );
  }
  if (states.some((report) => report.state === "newer")) {
    notes.push("A newer dr installed some of these files; they are left alone.");
  }
  if (states.some((report) => report.kept)) {
    notes.push("Files edited here since they were installed (kept) stay as they are: no upgrade is pending.");
  }
  return { integrations: { ...reports, note: notes.join(" ") } };
}

const MODEL_PREFIX = "documentation-robotics/model/";

/** How many files each of modified, added and removed lists by default; see {@link capped}. */
const MAX_FILES_LISTED = 100;

/** The three lists, each shortened on its own; the caller gives the true count of all three. */
function cappedFiles(files: FilesChanged) {
  const modified = capped(files.modified, MAX_FILES_LISTED);
  const added = capped(files.added, MAX_FILES_LISTED);
  const removed = capped(files.removed, MAX_FILES_LISTED);
  const omitted = (modified.rest.omitted ?? 0) + (added.rest.omitted ?? 0) + (removed.rest.omitted ?? 0);
  return {
    modified: modified.items,
    added: added.items,
    removed: removed.items,
    ...(omitted > 0 ? { shown: countFiles(files) - omitted, omitted, more: more() } : {}),
  };
}

/**
 * The files written under documentation-robotics/ between two hashFiles snapshots: the model's
 * (filesModified, files) apart from the rest (otherFiles: changesets, reports), so a reviewer can
 * tell the migration from everything else.
 */
function filesChanged(before: Map<string, string>, after: Map<string, string>) {
  const changed = diffFiles(before, after);
  const model = filesUnder(changed, MODEL_PREFIX);
  const other = filesOutside(changed, MODEL_PREFIX);
  return {
    filesModified: countFiles(model),
    files: cappedFiles(model),
    ...(countFiles(other) > 0
      ? { otherFilesModified: countFiles(other), otherFiles: cappedFiles(other) }
      : {}),
  };
}

/** What the project's commit hooks would do to a commit of the files dr writes; empty when nothing. */
function hookNotes(projectRoot: string): Promise<string[]> {
  return commitHookNotes(projectRoot, { full: wantsFull() });
}

/** How many derived values are listed by default; see {@link capped}. The changeset holds them all. */
const MAX_FILLS_LISTED = 100;

/**
 * The values derived for required attributes (core/upgrade-fills.ts) and the changeset they are
 * staged in for review (`written` false in a preview).
 */
function fillsReport(fills: UpgradeFills | undefined, written: boolean) {
  if (!fills) return {};
  const { items, rest } = capped(fills.fills, MAX_FILLS_LISTED);
  const base = {
    changeset: fills.name,
    values: fills.count,
    elements: fills.elements,
    fills: items.map((fill) => ({
      elementId: fill.elementId,
      attribute: fill.attribute,
      value: fill.value,
      rule: fill.rule,
    })),
    ...rest,
    // Once written, the changeset itself is the complete list
    ...(rest.omitted && written && !fills.error
      ? { more: `changeset_show ${fills.name} lists every staged value.` }
      : {}),
  };
  if (fills.error) {
    return {
      derivedValues: {
        ...base,
        error: `The derived values could not be staged in a changeset: ${fills.error}. They are listed here; nothing was written.`,
      },
    };
  }
  return {
    derivedValues: {
      ...base,
      // A preview's id is the rehearsal copy's: only a written changeset has one to give
      ...(written && fills.id ? { id: fills.id } : {}),
      note: written
        ? "Values derived from each element's own name or description for required attributes it left empty, staged in this changeset (changeset_show). Nothing was written to the base model. Show them to the user; fix or unstage what is wrong (model_update or changeset_unstage, naming this changeset); land it with changeset_commit only when the user asks."
        : "Applying stages these derived values in this changeset for review. Nothing is written to the base model until the user lands it.",
    },
  };
}

/** Values an earlier upgrade staged in a fills changeset that has not landed: not staged a second time. */
function stagedEarlierReport(result: Pick<ModelUpgradeResult, "stagedEarlier"> | undefined) {
  const earlier = result?.stagedEarlier ?? [];
  if (earlier.length === 0) return {};
  return {
    alreadyStaged: {
      note: "Derived values an earlier upgrade staged in these changesets, which have not landed. They are waiting for the user's review there and are not staged again.",
      changesets: earlier.map((entry) => ({ changeset: entry.changeset, values: entry.fills.length })),
    },
  };
}

/** The required attributes no derivation covers, per element. */
function unfilledReport(unfilled: UnfilledRequired[] | undefined) {
  if (!unfilled || unfilled.length === 0) return {};
  const { items, rest } = capped(unfilled);
  return {
    unfilledRequired: {
      note: "Required attributes these elements would leave empty with no value to derive. Fill them in from the code or the user after the upgrade.",
      elementCount: unfilled.length,
      attributeCount: unfilled.reduce((n, item) => n + item.attributes.length, 0),
      elements: items,
      ...rest,
    },
  };
}

/** upgradeModel's options for a scanned model action. */
function modelUpgradeOptions(action: UpgradeAction, force: boolean, modelOnly = false): ModelUpgradeOptions {
  return {
    ...(modelOnly ? { modelOnly: true } : {}),
    fromVersion: action.fromVersion!,
    toVersion: action.toVersion,
    // As `dr upgrade --force`: skip migration validation
    validate: !force,
    catalogOnly: action.catalogOnly,
    versionBumpOnly: action.versionBumpOnly,
  };
}

/**
 * The model step rehearsed on a copy (core/upgrade-rehearsal.ts): the model files it would write,
 * the changeset files, the validation errors the upgraded model would have, the values it would
 * derive and the required attributes it would leave empty.
 */
async function rehearsalReport(projectRoot: string, scan: UpgradeScan, force: boolean, modelOnly = false) {
  const action = scan.actions.find((candidate) => candidate.type === "model");
  if (!action) return {};
  try {
    const { result, modelFiles, otherFiles } = await rehearseModelUpgrade(projectRoot, modelUpgradeOptions(action, force, modelOnly));
    const errors = result.validationErrors;
    return {
      migration: migrationKindReport(scan, modelFiles, otherFiles),
      wouldWrite: {
        note: "From running the migration on a copy of documentation-robotics/. The project was not written.",
        modelFiles: { count: countFiles(modelFiles), ...cappedFiles(modelFiles) },
        ...(countFiles(otherFiles) > 0 ? { changesetFiles: { count: countFiles(otherFiles), ...cappedFiles(otherFiles) } } : {}),
        ...(errors
          ? { validationErrorsAfter: errors.length }
          : { validationError: `The upgraded copy could not be validated: ${result.validationError}` }),
      },
      ...fillsReport(result.fills, false),
      ...stagedEarlierReport(result),
      ...unfilledReport(result.unfilled ?? (errors && !result.fills ? unfilledRequired(errors) : undefined)),
    };
  } catch (error) {
    return { wouldWrite: { error: `Could not rehearse the migration on a copy: ${getErrorMessage(error)}` } };
  }
}

/** How many files the relayout step names before counting the rest. */
const RELAYOUT_FILES_SHOWN = 10;

/**
 * The model files not in id order or not in dr's layout when the call did not ask to lay them out (#1439, #2286): their
 * count, the first of them and the call that does it. Empty when there are none or it was asked.
 */
function relayoutReport(scan: UpgradeScan): { relayout?: Record<string, unknown> & { note: string } } {
  if (scan.relayoutCheckError) {
    return {
      relayout: {
        error: scan.relayoutCheckError,
        note: "The model's files could not be read for the relayout check; the rest of the upgrade is unaffected.",
      },
    };
  }
  const pending = scan.relayout;
  if (!pending || pending.files.length === 0) return {};
  const planned = scan.actions.some((action) => action.type === "relayout");
  const { items, rest } = capped(pending.files, RELAYOUT_FILES_SHOWN);
  return {
    relayout: {
      count: pending.files.length,
      of: pending.total,
      files: items,
      ...rest,
      ...(pending.unsorted.length > 0 ? { unsorted: pending.unsorted.length } : {}),
      ...(pending.skipped.length > 0 ? { leftAlone: pending.skipped } : {}),
      dataUnchanged: true,
      note: planned
        ? `The relayout step sorts and lays out these ${pending.files.length} file(s) as this dr writes them, data unchanged ` +
          "as YAML reads it: each file is written only when its new text parses to the same data. Comments are " +
          "dropped, and a value YAML reads as a number is written as that number (1.10 becomes 1.1). Commit them " +
          "on their own, apart from any plan, so later landings carry only their own changes."
        : `${relayoutPendingSentence(pending)}. project_upgrade with relayout: true (and apply: true, once the user ` +
          "approves) does it now, to commit on its own, apart from any plan.",
    },
  };
}

/**
 * What the migration changes in this model, from the rehearsal (#1435): manifest-only when it
 * writes manifest.yaml and nothing else under documentation-robotics/, so the user can be told
 * plainly that nothing in their model changes but the spec version; else model.
 */
function migrationKindReport(scan: UpgradeScan, modelFiles: FilesChanged, otherFiles: FilesChanged) {
  const manifest = "documentation-robotics/model/manifest.yaml";
  const manifestOnly =
    modelFiles.added.length === 0 &&
    modelFiles.removed.length === 0 &&
    modelFiles.modified.every((file) => file === manifest) &&
    // A staged changeset re-baselined on the upgraded model rewrites its metadata.yaml: its base
    // moved, its changes did not, so project_status, which only knows the migration's steps, says
    // the same kind (#1646). A changeset added or removed is a change to the model's record.
    otherFiles.added.length === 0 &&
    otherFiles.removed.length === 0 &&
    otherFiles.modified.every((file) => /^documentation-robotics\/changesets\/[^/]+\/metadata\.yaml$/.test(file));
  const relayout = scan.actions.find((action) => action.type === "relayout");
  // Files the upgrade writes or deletes outside the model's data: the user is told these too (#1881)
  const alsoWrites = scan.actions
    .filter((action) => action.type === "relationships" || action.type === "reports" || action.type === "manifest")
    .map((action) => action.description);
  return manifestOnly
    ? {
        kind: "manifest-only" as const,
        note:
          "Nothing in the model changes but spec_version in manifest.yaml: no element, relationship or attribute " +
          "is renamed, rewritten, dropped or filled (a staged changeset's base is moved to the upgraded model, which rewrites its metadata.yaml only)." +
          (alsoWrites.length > 0
            ? ` Applying also writes these files, which the diff will show: ${alsoWrites.join("; ")}. Tell the user all of this plainly when asking to apply it (the actions list has the details).`
            : " Tell the user that plainly when asking to apply it.") +
          (relayout ? " The relayout step is separate: it lays out files an earlier dr wrote, data unchanged." : ""),
        ...(alsoWrites.length > 0 ? { alsoWrites } : {}),
      }
    : { kind: "model" as const, note: "The migration changes model files: wouldWrite names them." };
}

/** The choices for files git tracks under .dr/, as the preview and an apply without a choice return them. */
function gitignoreDecision(ignore: DotDrIgnoreResult, projectRoot: string) {
  const decision = ignore.decision!;
  const { items, rest: shortened } = capped(decision.files, DOT_DR_FILES_SHOWN);
  // The rest of this list is in git, not in a diff: name the command that lists it
  const rest = shortened.omitted
    ? { ...shortened, more: 'git ls-files .dr lists them all; project_upgrade with detail: "full" returns them all here.' }
    : shortened;
  return {
    path: join(projectRoot, ".gitignore"),
    wouldIgnoreTracked: decision.wouldIgnoreTracked,
    trackedFiles: items,
    ...rest,
    alreadyIgnored: decision.alreadyIgnored,
    options: decision.options,
    note: 'Neither .gitignore nor the index of git changes until the user chooses. Put the options to them, then call project_upgrade with apply: true and gitignore: "untrack", "keep-tracked" or "skip".',
  };
}

/** The files a choice un-ignores, shortened as the other lists are; nothing where there are none. */
function unignoredList(field: "unignore" | "unignored", files: string[] | undefined) {
  if (!files?.length) return {};
  const { items, rest } = capped(files, DOT_DR_FILES_SHOWN);
  // They aren't in a diff: say what does list them
  const more =
    field === "unignored"
      ? "git status --untracked-files=all .dr lists them all."
      : 'project_upgrade with detail: "full" returns them all here.';
  return { [field]: items, ...(rest.omitted ? { ...rest, more } : {}) };
}

/**
 * Keep .dr/ out of git on apply, with the caller's choice for files git already tracks there.
 * Returns the `gitignore` field of the result (what changed, or the decision still open) and
 * pushes warnings. `installed`: what the same run's spec reference install did, named apart.
 */
async function applyGitignore(
  projectRoot: string,
  choice: ProjectUpgradeArgs["gitignore"],
  warnings: string[],
  installed?: SpecReferenceWrites | null
) {
  try {
    const ignore = await ensureDotDrIgnored(projectRoot, { tracked: choice });
    warnings.push(...dotDrIgnoreWarnings(ignore));
    if (ignore.decision) return { gitignore: gitignoreDecision(ignore, projectRoot) };
    const unignored = unignoredBesidesSpec(ignore.unignored, installed);
    const notes = dotDrIgnoreNotes({ ...ignore, unignored });
    if (notes.length === 0) return {};
    return {
      gitignore: {
        path: ignore.path,
        ...(ignore.added
          ? { added: [...(ignore.keptTracked ? ["/.dr/*", ...ignore.keptTracked] : [DOT_DR_IGNORE_LINE]), ...(ignore.keyLines ?? [])] }
          : {}),
        ...(ignore.applied ? { applied: ignore.applied } : {}),
        ...(ignore.untracked ? { untracked: ignore.untracked } : {}),
        ...(ignore.replaced?.length ? { replaced: ignore.replaced } : {}),
        ...unignoredList("unignored", unignored),
        notes,
      },
    };
  } catch (error) {
    warnings.push(
      `.gitignore was not updated: ${getErrorMessage(error)}. Before adding /.dr/ to it by hand, check git ls-files .dr: if git tracks files there, ask the user whether to untrack them first, or the rule leaves them tracked and unstageable.`
    );
    return {};
  }
}

async function upgradeRoot(rootPath: string | undefined): Promise<string> {
  if (rootPath === undefined) await whenProjectRootSettled();
  const start = rootPath !== undefined ? absoluteRootPath(rootPath) : currentProjectRoot().root;
  const root = await findProjectRoot(start, { withinCheckout: true });
  if (!root || !(await hasModel(root))) {
    throw new CLIError(`No DR model found at ${start}`, ErrorCategory.NOT_FOUND, [
      'Call "project_init" to create one',
    ]);
  }
  return root;
}

/** Whether this call upgrades the per-project integration files: upgradeIntegrations with apply. */
function upgradesIntegrations(args: ProjectUpgradeArgs): boolean {
  return args.apply === true && args.upgradeIntegrations === true && args.modelOnly !== true;
}

function compareVersions(a: string, b: string): number {
  const as = a.split(".").map(Number);
  const bs = b.split(".").map(Number);
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const d = (as[i] || 0) - (bs[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

function formatRelationship(rel: { source: string; predicate: string; target: string }): string {
  return `${rel.source} --[${rel.predicate}]--> ${rel.target}`;
}

/**
 * A list as a result carries it: all of it when it is within the default size or the call asked
 * for `detail: "full"`, else its first `max` items with `rest` saying how many are shown, how many
 * are left out and how to get them. Callers give the true count beside it.
 */
function capped<T>(
  items: T[],
  max: number = MAX_LISTED
): { items: T[]; rest: { shown?: number; omitted?: number; more?: string } } {
  if (wantsFull() || items.length <= max) return { items, rest: {} };
  return { items: items.slice(0, max), rest: { shown: max, omitted: items.length - max, more: more() } };
}

function elementTypeRenames(changes: ElementTypeRenameChange[]) {
  const byType = new Map<string, { fromType: string; toType: string; elements: Array<{ from: string; to: string }> }>();
  for (const change of changes) {
    const key = `${change.fromType}->${change.toType}`;
    const group = byType.get(key) ?? { fromType: change.fromType, toType: change.toType, elements: [] };
    group.elements.push({ from: change.from, to: change.to });
    byType.set(key, group);
  }
  return [...byType.values()].map((group) => {
    const { items, rest } = capped(group.elements);
    return {
      fromType: group.fromType,
      toType: group.toType,
      count: group.elements.length,
      elements: items,
      ...rest,
    };
  });
}

/** Elements (or staged changes) that lose attributes the spec removed from their type */
function retiredAttributeRemovals(changes: Array<RetiredAttributeChange | StagedRetiredAttributeChange>, noun?: string) {
  const { items, rest } = capped(changes);
  return {
    summary: summarizeRetiredAttributeChanges(changes, noun),
    count: changes.length,
    changes: items.map((change) => ({
      element: change.element,
      type: change.specNodeId,
      attributes: change.attributes,
      ...("changeset" in change ? { changeset: change.changeset, stagedAs: change.stagedAs } : {}),
    })),
    ...rest,
  };
}

function relationshipChange(change: RelationshipRewriteChange | StagedRelationshipRewriteChange) {
  const staged = "changeset" in change ? change : undefined;
  return {
    action: change.action,
    before: formatRelationship(change.before),
    ...(change.after ? { after: formatRelationship(change.after) } : {}),
    rules: change.rules,
    ...(staged ? { changeset: staged.changeset, stagedAs: staged.stagedAs } : {}),
    ...(staged?.duplicateOf ? { duplicateOf: staged.duplicateOf } : {}),
  };
}

function relationshipRewrites(changes: RelationshipRewriteChange[], label?: string) {
  const { items, rest } = capped(changes);
  return {
    summary: summarizeRelationshipChanges(changes, label),
    count: changes.length,
    changes: items.map(relationshipChange),
    ...rest,
  };
}

/** What a catalog migration renames and rewrites, and what it drops or fails on. */
function catalogReport(catalog: CatalogMigrationResult["details"], errors: string[]) {
  const dropped = [...catalog.relationshipChanges, ...catalog.stagedRelationshipChanges].filter(
    (change) => change.action === "dropped"
  );
  const droppedByType = countDroppedRelationships(catalog.relationshipChanges);
  return {
    // The model's dropped relationships by predicate and source and target type
    ...(droppedByType.length > 0 ? { droppedByType } : {}),
    elementTypeRenames: elementTypeRenames(catalog.elementTypeChanges),
    ...(catalog.retiredAttributeChanges.length > 0
      ? { retiredAttributes: retiredAttributeRemovals(catalog.retiredAttributeChanges) }
      : {}),
    ...(catalog.stagedRetiredAttributeChanges.length > 0
      ? { stagedRetiredAttributes: retiredAttributeRemovals(catalog.stagedRetiredAttributeChanges, "staged change") }
      : {}),
    relationshipRewrites: relationshipRewrites(catalog.relationshipChanges),
    ...(catalog.stagedRelationshipChanges.length > 0
      ? { stagedRelationshipRewrites: relationshipRewrites(catalog.stagedRelationshipChanges, "staged relationship changes") }
      : {}),
    cannotMigrate: [
      ...dropped.map((change) => ({
        kind: "relationship-dropped",
        relationship: formatRelationship(change.before),
        reason: "The catalog has no replacement for this relationship type; it is removed.",
        ...("changeset" in change ? { changeset: (change as StagedRelationshipRewriteChange).changeset } : {}),
      })),
      ...errors.map((message) => ({ kind: "error", message })),
    ],
  };
}

/**
 * The elements the migration would leave with no relationship and no reference: connected now,
 * and not in the relationships the migration itself produces (`committedRelationshipsAfter`,
 * from its dry run). What `dr validate` reports as orphaned after apply, staged changes aside as
 * in the applied validation. Only elements are reported, under their post-migration ids; a
 * relationship end that names no element is never one. Null when the dry run didn't produce the
 * migrated relationships.
 */
export function predictOrphans(
  model: Pick<Model, "layers" | "getBaseRelationships">,
  catalog: CatalogMigrationResult["details"]
): Array<{ elementId: string; loses: string[] }> | null {
  const after = catalog.committedRelationshipsAfter;
  if (!after) return null;
  // In a dry run the element files aren't renamed yet, so ids may still be the old ones.
  const renamed = new Map(catalog.elementTypeChanges.map((change) => [change.from, change.to]));
  const id = (elementId: string) => renamed.get(elementId) ?? elementId;

  const elements = new Set<string>();
  const referenced = new Set<string>();
  for (const layer of model.layers.values()) {
    for (const element of layer.listElements()) {
      const elementId = id(element.path || element.id);
      elements.add(elementId);
      if ((element.references ?? []).length === 0) continue;
      referenced.add(elementId);
      for (const ref of element.references ?? []) referenced.add(id(ref.target));
    }
  }

  const connectedAfter = new Set(referenced);
  for (const rel of after) {
    connectedAfter.add(id(rel.source));
    connectedAfter.add(id(rel.target));
  }
  const loses = new Map<string, string[]>();
  for (const rel of model.getBaseRelationships()) {
    for (const end of [id(rel.source), id(rel.target)]) {
      if (!elements.has(end) || connectedAfter.has(end)) continue;
      loses.set(end, [...(loses.get(end) ?? []), formatRelationship(rel)]);
    }
  }
  return [...loses.entries()]
    .map(([elementId, lost]) => ({ elementId, loses: lost }))
    .sort((a, b) => a.elementId.localeCompare(b.elementId));
}

/** predictOrphans for the preview, loading the model; says so when it can't predict. */
export async function wouldOrphan(projectRoot: string, catalog: CatalogMigrationResult["details"]) {
  // Any rewrite can orphan an element (one that moves a relationship to other elements, as much
  // as a drop), so it runs whenever the dry run gave the migrated relationships.
  if (!catalog.committedRelationshipsAfter && catalog.relationshipChanges.length === 0) return {};
  try {
    const { Model } = await import("../../core/model.js");
    const orphans = predictOrphans(await Model.load(projectRoot, { lazyLoad: false }), catalog);
    if (orphans === null) {
      return { wouldOrphan: { error: "Could not predict orphaned elements: the dry run didn't produce the migrated relationships." } };
    }
    if (orphans.length === 0) return {};
    const { items, rest } = capped(orphans);
    return {
      wouldOrphan: {
        count: orphans.length,
        note: "These elements lose their last relationship with the dropped ones; validation reports them as orphaned after apply. Relink them, or accept them as they are.",
        elements: items,
        ...rest,
      },
    };
  } catch (error) {
    return { wouldOrphan: { error: `Could not predict orphaned elements: ${getErrorMessage(error)}` } };
  }
}

/**
 * The upgrade record (core/upgrade-drop-record.ts): the staged changeset the dropped relationships
 * are written to on apply (`written` false in a preview), with the dropped types the catalog
 * still links and the relationship types it has between their element types.
 */
function dropRecordReport(record: UpgradeDropRecord | undefined, written: boolean) {
  if (!record) return {};
  const routes = record.byType
    .filter((entry) => entry.routes.length > 0)
    .map((entry) => ({
      dropped: `${entry.sourceType} --[${entry.predicate}]--> ${entry.targetType}`,
      count: entry.count,
      catalogHas: formatRoutes(entry.routes),
    }));
  const base = {
    changeset: record.name,
    relationships: record.count,
    ...(routes.length > 0 ? { routes } : {}),
  };
  if (record.error) {
    return {
      dropRecord: {
        ...base,
        error: `The dropped relationships could not be recorded in a changeset: ${record.error}. They are listed in dropped.`,
      },
    };
  }
  return {
    dropRecord: {
      ...base,
      ...(record.id ? { id: record.id } : {}),
      note: written
        ? "The dropped relationships are recorded in this staged changeset, one staged relationship delete each (changeset_show). It is a record and never lands. To restore one, add a relationship of a type the catalog has now (routes lists them per dropped type) in a changeset of the user's own; discard the record only when the user asks."
        : "Applying records the dropped relationships in this staged changeset, to review and restore from. It never lands. routes lists, per dropped type, the relationship types the catalog still has between the same element types.",
    },
  };
}

/** One application interface as the 0.16.0 step reports it */
type InterfaceListing = { id: string; writes: string; check?: string };

/**
 * Every application interface the 0.16.0 migration changed or left for review. Never shortened: the
 * ones left for review are in no diff, and an apply can't be asked again.
 */
function interfaceReport(interfaces: InterfaceListing[]) {
  if (interfaces.length === 0) return {};
  return { applicationInterfaces: { count: interfaces.length, interfaces } };
}

/** What to say of a gitignore choice passed with modelOnly (relayoutOnly implies it), which takes none. */
function gitignoreNotApplied(args: ProjectUpgradeArgs): string[] {
  return args.modelOnly && args.gitignore
    ? [
        `gitignore: "${args.gitignore}" was not applied: ${args.relayoutOnly ? "relayoutOnly" : "modelOnly"} leaves .gitignore and git's index alone.`,
      ]
    : [];
}

function actionSummary(action: UpgradeAction) {
  return {
    type: action.type,
    description: action.description,
    ...(action.fromVersion ? { from: action.fromVersion } : {}),
    to: action.toVersion,
    ...(action.details?.length ? { details: action.details } : {}),
  };
}

function versions(scan: UpgradeScan) {
  const model = scan.model.state === "found" ? scan.model : undefined;
  return {
    cliVersion: getCliVersion(),
    cliSpecVersion: scan.bundledSpecVersion,
    model: {
      specVersion: model?.specVersion ?? null,
      targetSpecVersion: model?.targetSpecVersion ?? null,
      ...(model?.assumed
        ? {
            assumed: true,
            note:
              `manifest.yaml has no spec_version: read as ${model.specVersion}, as Model.load and project_status ` +
              "read it. The upgrade stamps the version it migrates to.",
          }
        : {}),
    },
    specReference: { installed: scan.installedSpecVersion },
  };
}

function changesetSummary(result: ChangesetRebaselineResult) {
  return {
    rebaselined: result.rebaselined.map((ref) => ref.name),
    ...(result.drifted.length > 0
      ? {
          drifted: result.drifted.map((ref) => ref.name),
          driftedNote:
            "These had drifted from the model before the upgrade and keep their old base. changeset_commit still lands them, and its summary says what the base overlaps; changeset_update with rebaseline: true takes the upgraded model as their base.",
        }
      : {}),
    ...(result.errors.length > 0 ? { errors: result.errors } : {}),
  };
}

/** Why the scan couldn't check the model against the catalog, if it couldn't. */
function catalogCheckErrors(scan: UpgradeScan): string[] {
  return [
    ...(scan.catalogCheckError !== undefined
      ? [`Could not check the model against the catalog: ${scan.catalogCheckError}`]
      : []),
    ...(scan.catalogPreview?.errors ?? []),
  ];
}

/**
 * What applying would touch outside the model (core/upgrade-outside-model.ts): the spec reference,
 * layer reports, the ignore files (or the decision about files git tracks under .dr/) and what a
 * large-file commit hook would do. Empty when it touches nothing there.
 */
/**
 * The active-changeset marker in its old place (#1273): named, with what applying does, in a
 * preview (from the scan); removed by an apply, its changeset moved to .dr/ when the checkout has
 * no marker there (the apply looks for the file itself).
 */
async function legacyMarkerReport(
  projectRoot: string,
  outside: Pick<OutsideModel, "legacyMarker">,
  apply: boolean
): Promise<{ legacyMarker?: Record<string, unknown> }> {
  if (!apply) {
    return outside.legacyMarker
      ? { legacyMarker: { remove: outside.legacyMarker.path, note: outside.legacyMarker.note } }
      : {};
  }
  const retired = await retireLegacyActiveMarker(projectRoot);
  if (!retired) return {};
  return {
    legacyMarker: {
      removed: retired.path,
      ...(retired.movedTo ? { movedTo: retired.movedTo } : {}),
      ...(retired.stale ? { stale: retired.stale } : {}),
      note:
        `Removed: ${retiredMarkerClause(retired)}. The marker is per checkout now, in .dr/active-changeset. ` +
        "git tracked the old file: commit its deletion.",
    },
  };
}

async function outsideModelReport(
  projectRoot: string,
  scan: UpgradeScan,
  modelOnly: boolean,
  dotDr: ProjectUpgradeArgs["gitignore"]
) {
  // As the apply would be called: a gitignore choice already given decides what it adds and asks nothing
  const outside = await scanOutsideModel(projectRoot, scan, { dotDr: modelOnly ? undefined : dotDr, modelOnly });
  let decision: ReturnType<typeof gitignoreDecision> | undefined;
  // modelOnly takes no gitignore choice, so it asks for none
  if (outside.gitignore?.decision && !modelOnly) {
    const ignore = await ensureDotDrIgnored(projectRoot, { dryRun: true });
    if (ignore.decision) decision = gitignoreDecision(ignore, projectRoot);
  }
  const groups = {
    ...(outside.specReference ? { specReference: outside.specReference.description } : {}),
    ...(outside.specReference?.inGit ? { specReferenceInGit: outside.specReference.inGit } : {}),
    ...(outside.gitignore && !outside.gitignore.decision
      ? {
          gitignore: {
            path: outside.gitignore.path,
            ...(outside.gitignore.add ? { add: outside.gitignore.add } : {}),
            ...(outside.gitignore.why ? { why: outside.gitignore.why } : {}),
            ...(outside.gitignore.replace ? { replace: outside.gitignore.replace } : {}),
            ...(outside.gitignore.untrack ? { untrack: outside.gitignore.untrack } : {}),
            ...unignoredList("unignore", outside.gitignore.unignore),
          },
        }
      : {}),
    ...(outside.prettierignore
      ? {
          prettierignore: {
            path: outside.prettierignore.path,
            add: outside.prettierignore.add,
            ...(outside.prettierignore.replace ? { replace: outside.prettierignore.replace } : {}),
          },
        }
      : {}),
    ...(outside.mergeDriver ? { mergeDriver: outside.mergeDriver } : {}),
  };
  return {
    // Top level, where the up-to-date answer and the applied result put it too
    ...(modelOnly ? {} : await legacyMarkerReport(projectRoot, outside, false)),
    ...(Object.keys(groups).length > 0
      ? {
          outsideModel: {
            note: modelOnly
              ? "modelOnly (with apply) writes nothing outside documentation-robotics/model/ but the spec reference (specReference); it leaves the other entries here alone."
              : "What applying also writes outside documentation-robotics/model/. modelOnly: true (with apply) skips all of it except the spec reference.",
            ...groups,
          },
        }
      : {}),
    ...(decision ? { gitignore: decision } : {}),
    ...(outside.commitHooks ? { commitHooks: outside.commitHooks } : {}),
    ...(outside.errors.length > 0 ? { outsideModelErrors: outside.errors } : {}),
  };
}

/**
 * Applying holds the project's write lock from the scan through the reread after it, so no other
 * tool's write lands in the middle of a migration or saves a model read before it over it. A
 * preview only reads, and doesn't take it.
 */
function lockedWhenApplying(args: ProjectUpgradeArgs, fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  return args.apply ? withProjectWriteLock(args.rootPath, fn) : fn();
}

export async function projectUpgradeHandler(args: ProjectUpgradeArgs): Promise<CallToolResult> {
  return callDetail.run({ full: args.detail === "full", apply: args.apply === true }, () => runProjectUpgrade(args));
}

async function runProjectUpgrade(given: ProjectUpgradeArgs): Promise<CallToolResult> {
  const args: ProjectUpgradeArgs = given.relayoutOnly ? { ...given, modelOnly: true, relayout: true } : given;
  return runTool(() => withConsoleOnStderr(() => lockedWhenApplying(args, async () => {
    if (args.force && !args.apply) {
      throw new CLIError("force is only used together with apply: true", ErrorCategory.USER, [
        "Preview without force first, then call project_upgrade with apply: true and force: true when the user approves",
      ]);
    }
    if (args.modelOnly && args.upgradeIntegrations) {
      throw new CLIError(
        "modelOnly writes nothing outside the model, and upgradeIntegrations writes .claude/ and .github/",
        ErrorCategory.USER,
        ["Pass one of them"]
      );
    }
    const projectRoot = await upgradeRoot(args.rootPath);
    // Before anything is read into a plan or written: what git tracks under .dr/ would be unknown
    if (!args.relayoutOnly) assertRepositoryReadable(projectRoot);
    const force = args.force === true;
    const scan = await scanUpgrades(projectRoot, {
      targetBundledSpec: true,
      force,
      relayout: args.relayout === true,
      relayoutOnly: args.relayoutOnly === true,
      modelOnly: args.modelOnly === true,
    });
    const relayoutPending = relayoutReport(scan);

    // A manifest with no spec_version is read as 0.6.0 (scan.model.assumed), so only a project
    // with no model at all stops here
    if (scan.model.state !== "found") {
      throw new CLIError(
        "The project has no model to upgrade (no documentation-robotics/model/manifest.yaml).",
        ErrorCategory.USER,
        ["project_init creates one"]
      );
    }

    // A model ahead of this dr can't be migrated, with or without force.
    const { specVersion, targetSpecVersion } = scan.model;
    if (compareVersions(specVersion, targetSpecVersion) > 0) {
      const message = `The model is at spec v${specVersion}, newer than the v${targetSpecVersion} this dr carries. Update dr to work with it.`;
      if (args.apply) {
        throw new CLIError(message, ErrorCategory.USER, [
          "Install a newer dr (npm install -g @documentation-robotics/cli)",
        ]);
      }
      return jsonResult({ status: "model-newer", rootPath: projectRoot, ...versions(scan), message });
    }

    if (scan.noMigrationPath) {
      const { from, to, available } = scan.noMigrationPath;
      const message = `No migration leads from spec v${from} to v${to}. If the spec change is additive (new types and relationships only), project_upgrade with apply: true and force: true stamps the model with v${to} without changing its data.`;
      if (args.apply) {
        throw new CLIError(message, ErrorCategory.USER, [
          "Call project_upgrade with apply: true and force: true once the user approves stamping the new version",
        ]);
      }
      return jsonResult({
        status: "no-migration-path",
        rootPath: projectRoot,
        ...versions(scan),
        message,
        availableMigrations: available,
      });
    }

    const checkErrors = catalogCheckErrors(scan);
    if (scan.actions.length === 0) {
      if (checkErrors.length > 0) {
        return jsonResult({
          status: "check-failed",
          rootPath: projectRoot,
          ...versions(scan),
          message: `The model is at spec v${specVersion}, but it could not be checked against the catalog, so it may still need catalog changes. Nothing was changed.`,
          errors: checkErrors,
          ...(gitignoreNotApplied(args).length > 0 ? { warnings: gitignoreNotApplied(args) } : {}),
          // Nothing is written while the model can't be checked: an asked-for integration upgrade included.
          ...(upgradesIntegrations(args)
            ? {
                upgradeIntegrations:
                  "Not applied: nothing is written while the model can't be checked. Fix the errors, then call again.",
              }
            : {}),
          ...(await integrationsReport(projectRoot, { upgrade: false })),
        });
      }
      // A model already on this spec still gets what dr upgrade gives it outside the model: the
      // .prettierignore entries and the .dr/ ignore rule. A preview says what is missing, apply
      // adds it; files git tracks under .dr/ wait for the user's choice either way.
      const warnings = gitignoreNotApplied(args);
      const outside = await scanOutsideModel(projectRoot, scan, { dotDr: args.gitignore, modelOnly: args.modelOnly });
      for (const error of outside.errors) console.error(`[mcp] project_upgrade: ${error}`);
      const pending: string[] = [];
      let gitignore: Record<string, unknown> = {};
      let prettierignore: Record<string, unknown> = {};
      let mergeDriver: Record<string, unknown> = {};
      if (args.apply && !args.modelOnly) {
        gitignore = await applyGitignore(projectRoot, args.gitignore, warnings);
        try {
          const ignore = await ensurePrettierIgnoresDrFiles(projectRoot);
          if (ignore.status === "added") prettierignore = { prettierignore: { path: ignore.path, added: ignore.entries } };
        } catch (error) {
          warnings.push(`.prettierignore was not updated: ${getErrorMessage(error)}. Ask the user to add ${PRETTIER_IGNORE_BY_HAND} to it.`);
        }
        mergeDriver = await keepModelMergeable(projectRoot, warnings);
      } else if (!args.modelOnly) {
        if (outside.gitignore && !outside.gitignore.decision) {
          const { path: file, add, unignore, ...rest } = outside.gitignore;
          gitignore = {
            gitignore: {
              path: join(projectRoot, file),
              ...(add ? { missing: add } : {}),
              ...rest,
              ...unignoredList("unignore", unignore),
            },
          };
          const changes = [
            ...(add || rest.replace ? [`${file}'s lines about .dr/`] : []),
            ...(rest.untrack ? [`git's index (${rest.untrack} file(s) under .dr/ removed, kept on disk)`] : []),
            ...(unignore ? [`what git status shows (${unignore.length} untracked file(s) under .dr/ a replaced line hid)`] : []),
          ];
          pending.push(
            args.gitignore
              ? `gitignore: "${args.gitignore}" would change ${changes.join(", ")}`
              : `${file} doesn't ignore .dr/ (dr's per-checkout state)`
          );
        }
        if (outside.prettierignore) {
          prettierignore = {
            prettierignore: { path: join(projectRoot, outside.prettierignore.path), missing: outside.prettierignore.add },
          };
          pending.push(
            `the project uses prettier, which reformats the files dr writes, and ${outside.prettierignore.path} doesn't ignore ${outside.prettierignore.add.join(" and ")}`
          );
        }
        if (outside.mergeDriver) {
          mergeDriver = { mergeDriver: outside.mergeDriver };
          const { attribute, driver } = outside.mergeDriver;
          pending.push(
            !attribute && !driver
              ? "this clone merges staged changesets by line: the dr-changeset merge driver is not registered"
              : outside.mergeDriver.flagged
              ? "this clone has the model's merge=dr-model attribute but no merge driver registered, so its merges are git's line merge"
              : "the model's merge driver (merge=dr-model and its registration in this clone's .git/config) is not set up"
          );
        }
      }
      if (!args.modelOnly && outside.gitignore?.decision && !("gitignore" in gitignore)) {
        const ignore = await ensureDotDrIgnored(projectRoot, { dryRun: true });
        if (ignore.decision) gitignore = { gitignore: gitignoreDecision(ignore, projectRoot) };
      }
      const decisionOpen = Boolean((gitignore.gitignore as { options?: unknown } | undefined)?.options);
      // A choice the preview answered for has to come again with apply
      const choiceAgain = args.gitignore && "gitignore" in gitignore && !decisionOpen ? ` and gitignore: "${args.gitignore}"` : "";
      const legacyMarker = args.modelOnly ? {} : await legacyMarkerReport(projectRoot, outside, args.apply === true);
      const markerPending = !args.apply && "legacyMarker" in legacyMarker;
      return jsonResult({
        status: "up-to-date",
        rootPath: projectRoot,
        ...versions(scan),
        message: args.relayoutOnly
          ? `Nothing to sort or lay out: the element files are in dr's layout. relayoutOnly leaves the spec migration alone${
              scan.model?.state === "found" && scan.model.specVersion !== scan.model.targetSpecVersion
                ? `; the model is at spec v${scan.model.specVersion} and this dr carries v${scan.model.targetSpecVersion}, so a migration is still pending`
                : ""
            }.`
          : `The model is at spec v${specVersion}, the version this dr carries. Nothing to upgrade.`,
        ...gitignore,
        ...prettierignore,
        ...mergeDriver,
        ...legacyMarker,
        ...relayoutPending,
        ...(await integrationsReport(projectRoot, { upgrade: upgradesIntegrations(args) })),
        ...(outside.commitHooks && !args.modelOnly ? { commitHooks: outside.commitHooks } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        // A preview that could not check something doesn't pass for one with nothing to do
        ...(!args.apply && outside.errors.length > 0 ? { outsideModelErrors: outside.errors } : {}),
        ...(pending.length > 0 || decisionOpen || markerPending || relayoutPending.relayout
          ? {
              next: [
                ...(pending.length > 0
                  ? [
                      `${pending.join("; ")}. Calling project_upgrade with apply: true${choiceAgain} ` +
                        `${choiceAgain ? "makes these changes" : "adds the missing lines"}, once the user approves.`,
                    ]
                  : []),
                ...(markerPending
                  ? [
                      "The old active-changeset marker (legacyMarker) is still here: project_upgrade with apply: true " +
                        "removes it, once the user approves.",
                    ]
                  : []),
                ...(decisionOpen
                  ? ['git tracks files under .dr/: put gitignore.options to the user, then call project_upgrade with apply: true and their choice as gitignore.']
                  : []),
                ...(relayoutPending.relayout ? [relayoutPending.relayout.note] : []),
              ].join(" "),
            }
          : {}),
      });
    }

    if (!args.apply) {
      const catalog = await previewCatalog(projectRoot, scan);
      const rehearsal: Awaited<ReturnType<typeof rehearsalReport>> & { migration?: { kind: string } } =
        await rehearsalReport(projectRoot, scan, force, args.modelOnly === true);
      const errors = [...new Set([...checkErrors, ...catalog.errors])];
      const applyWith = args.gitignore && !args.modelOnly ? `apply: true and gitignore: "${args.gitignore}"` : "apply: true";
      return jsonResult(
        {
          status: "preview",
          rootPath: projectRoot,
          ...versions(scan),
          steps: scan.steps,
          actions: scan.actions.map(actionSummary),
          ...catalogReport(catalog.details, errors),
          // modelOnly records no changeset, so the preview names none: the drops are in catalogReport (#2345)
          ...(args.modelOnly
            ? {}
            : dropRecordReport(await previewDropRecord(projectRoot, scan, catalog.details).catch(() => undefined), false)),
          ...(await wouldOrphan(projectRoot, catalog.details)),
          ...rehearsal,
          ...relayoutPending,
          ...(scan.leftAloneReports?.length
            ? {
                leftAlone: {
                  reports: scan.leftAloneReports,
                  note: "modelOnly leaves the generated README and layer reports alone; applying without it removes them.",
                },
              }
            : {}),
          ...(await outsideModelReport(projectRoot, scan, args.modelOnly === true, args.gitignore)),
          ...(gitignoreNotApplied(args).length > 0 ? { warnings: gitignoreNotApplied(args) } : {}),
          ...(await integrationsReport(projectRoot, { upgrade: upgradesIntegrations(args) })),
          next:
            rehearsal.migration?.kind === "manifest-only"
              ? "Nothing has changed. Tell the user the migration changes nothing in their model but its spec version, and what else " +
                `applying writes (migration.note, actions), then call project_upgrade with ${applyWith} when they approve.`
              : `Nothing has changed. Show this to the user; call project_upgrade with ${applyWith} when they approve.`,
        },
        { compact: true }
      );
    }

    // Apply: spec reference first, then the model, as `dr upgrade` does. The model folder is
    // hashed before and after, so the result names every file the migration wrote, added or removed.
    const modelFilesBefore = await hashFiles(projectRoot, "documentation-robotics");
    const applied: Array<Record<string, unknown>> = [];
    const details = emptyCatalogDetails();
    let changesets: ChangesetRebaselineResult | undefined;
    let dropRecord: UpgradeDropRecord | undefined;
    let modelResult: ModelUpgradeResult | undefined;
    // What the spec reference install did to files git tracks: read just before it writes
    let specReferenceInGit: SpecReferenceWrites | null = null;
    let specReferenceUnchecked: string | undefined;
    const interfaces: InterfaceListing[] = [];
    try {
      // One tracked write: the server's other calls don't read the model while it is half migrated.
      // Checked once against the installed CLI before anything is written, and never during it, so a
      // CLI change partway through can't leave the migration half applied (#1427).
      await withRunningCodeChecked(() =>
        trackModelWrite(projectRoot, undefined, async () => {
          for (const action of scan.actions) {
            if (action.type === "spec") {
              const dotDr = args.modelOnly ? undefined : args.gitignore;
              specReferenceInGit = await specReferenceWrites(projectRoot, { dotDr }).catch((error) => {
                specReferenceUnchecked = `Could not check what git tracks under .dr/: ${getErrorMessage(error)}. git status shows what installing the spec reference changed there.`;
                console.error(`[mcp] project_upgrade: ${specReferenceUnchecked}`);
                return null;
              });
              await installSpecReference(projectRoot, true);
              applied.push(actionSummary(action));
            } else if (action.type === "manifest") {
              const moved = await moveManifestVolatileData(projectRoot);
              const landingFiles = moved?.landingFiles.length ?? 0;
              applied.push({
                ...actionSummary(action),
                historyEntries: moved?.historyEntries ?? 0,
                ...(landingFiles > 0
                  ? { commit: `Commit documentation-robotics/model/manifest.yaml with the ${landingFiles} landing file(s) this wrote in model/landings/, in one commit.` }
                  : {}),
              });
            } else if (action.type === "relationships") {
              await rewriteRelationshipsFile(projectRoot);
              applied.push(actionSummary(action));
            } else if (action.type === "reports") {
              const removed = await removeGeneratedReports(projectRoot);
              applied.push({ ...actionSummary(action), files: removed });
            } else if (action.type === "relayout") {
              const relayout = await relayoutModelFiles(projectRoot);
              applied.push({ ...actionSummary(action), files: relayout.files.length });
            } else if (action.type === "model") {
              const result = await upgradeModel(projectRoot, modelUpgradeOptions(action, force, args.modelOnly === true));
              modelResult = result;
              changesets = result.changesets;
              dropRecord = result.dropRecord;
              if (action.versionBumpOnly) {
                applied.push(actionSummary(action));
              }
              for (const step of result.migration?.applied ?? []) {
                // No per-step file count: the migrations count only some of the files they write.
                applied.push({
                  type: "model",
                  from: step.from,
                  to: step.to,
                  description: step.changes?.description ?? step.description,
                });
                const stepDetails = step.changes?.details as Partial<CatalogMigrationResult["details"]> | undefined;
                details.elementTypeChanges.push(...(stepDetails?.elementTypeChanges ?? []));
                details.retiredAttributeChanges.push(...(stepDetails?.retiredAttributeChanges ?? []));
                details.stagedRetiredAttributeChanges.push(...(stepDetails?.stagedRetiredAttributeChanges ?? []));
                details.relationshipChanges.push(...(stepDetails?.relationshipChanges ?? []));
                details.stagedRelationshipChanges.push(...(stepDetails?.stagedRelationshipChanges ?? []));
                interfaces.push(...((step.changes?.details?.applicationInterfaces as InterfaceListing[] | undefined) ?? []));
              }
            }
          }
        })
      );
    } catch (error) {
      if (applied.length === 0) throw error;
      // Part of the plan is already on disk: say what, then what failed.
      return jsonResult(
        {
          status: "partially-applied",
          rootPath: projectRoot,
          applied,
          ...filesChanged(modelFilesBefore, await hashFiles(projectRoot, "documentation-robotics")),
          error: getErrorMessage(error),
          ...(gitignoreNotApplied(args).length > 0 ? { warnings: gitignoreNotApplied(args) } : {}),
          next: "Some changes were written before the failure. Check the model (model_validate) and tell the user.",
        },
        { isError: true, compact: true }
      );
    } finally {
      // Files changed on disk under any cached model, even when a step failed part way.
      clearModelCache();
    }

    const { cannotMigrate, ...rewrites } = catalogReport(details, []);
    const appliedResult = {
      rootPath: projectRoot,
      from: specVersion,
      to: targetSpecVersion,
      applied,
      ...filesChanged(modelFilesBefore, await hashFiles(projectRoot, "documentation-robotics")),
      ...(specReferenceInGit ? { specReferenceInGit } : {}),
      ...interfaceReport(interfaces),
      ...rewrites,
      ...(cannotMigrate.length > 0 ? { dropped: cannotMigrate } : {}),
      ...dropRecordReport(dropRecord, true),
      ...fillsReport(modelResult?.fills, true),
      ...stagedEarlierReport(modelResult),
      ...(changesets ? { changesets: changesetSummary(changesets) } : {}),
    };
    const warnings = [...checkErrors, ...gitignoreNotApplied(args)];
    if (specReferenceUnchecked) warnings.push(specReferenceUnchecked);

    // Outside the model: .dr/ kept out of git (files git already tracks there are the user's
    // choice, #1185) and prettier kept off the files dr writes (#1155, #1246). Not with modelOnly.
    let gitignore: Record<string, unknown> = {};
    let prettierignoreAdded: { path: string; added: string[] } | undefined;
    let appliedMergeDriver: Record<string, unknown> = {};
    let legacyMarker: { legacyMarker?: Record<string, unknown> } = {};
    if (!args.modelOnly) {
      gitignore = await applyGitignore(projectRoot, args.gitignore, warnings, specReferenceInGit);
      try {
        legacyMarker = await legacyMarkerReport(projectRoot, {}, true);
      } catch (error) {
        warnings.push(`The old active-changeset marker was not removed: ${getErrorMessage(error)}`);
      }
      try {
        const ignore = await ensurePrettierIgnoresDrFiles(projectRoot);
        if (ignore.status === "added") prettierignoreAdded = { path: ignore.path!, added: ignore.entries! };
      } catch (error) {
        warnings.push(
          `.prettierignore was not updated: ${getErrorMessage(error)}. Ask the user to add ${PRETTIER_IGNORE_BY_HAND} to it.`
        );
      }
      appliedMergeDriver = await keepModelMergeable(projectRoot, warnings);
    }
    const commitHooks = args.modelOnly ? [] : await hookNotes(projectRoot);

    // The migration is on disk from here: a failure in the follow-up steps is reported with it.
    try {
      const model = await reloadModel(args.rootPath);
      const validation = await validationSummary(
        model,
        undefined,
        [
          ...(modelResult?.fills ? [modelResult.fills] : []),
          ...(modelResult?.stagedEarlier ?? []).map((entry) => ({ name: entry.changeset, fills: entry.fills })),
        ],
        { full: args.detail === "full" }
      );
      const decisionOpen = Boolean((gitignore.gitignore as { options?: unknown } | undefined)?.options);
      return jsonResult(
        {
          status: "applied",
          ...appliedResult,
          to: model.manifest.specVersion,
          validation,
          ...gitignore,
          ...(prettierignoreAdded ? { prettierignore: prettierignoreAdded } : {}),
          ...appliedMergeDriver,
          ...legacyMarker,
          ...(commitHooks.length > 0 ? { commitHooks } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(await integrationsReport(projectRoot, { upgrade: upgradesIntegrations(args) })),
          ...(decisionOpen
            ? {
                next: 'The model is upgraded. git tracks files under .dr/, so .gitignore was left alone: put gitignore.options to the user, then call project_upgrade with apply: true and their choice as gitignore.',
              }
            : {}),
        },
        { compact: true }
      );
    } catch (error) {
      return jsonResult(
        {
          status: "applied-with-errors",
          ...appliedResult,
          followUpError: `The migration was applied, but reloading or validating the model failed: ${getErrorMessage(error)}`,
          ...gitignore,
          ...(prettierignoreAdded ? { prettierignore: prettierignoreAdded } : {}),
          ...appliedMergeDriver,
          ...legacyMarker,
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(await integrationsReport(projectRoot, { upgrade: upgradesIntegrations(args) })),
          next: "Tell the user the model was migrated, then check it with model_reload and model_validate.",
        },
        { compact: true }
      );
    }
  })));
}

export const projectUpgradeTool: McpToolDefinition<typeof upgradeInputSchema> = {
  name: "project_upgrade",
  description:
    "Move the model to the spec version this dr carries. Previews by default: the version path, element type renames, retired attributes removed (retiredAttributes, stagedRetiredAttributes), relationship rewrites, the application interfaces the 0.16.0 step changes or leaves without an interfaceType (in the model action's details; applicationInterfaces in the applied result), anything it can't migrate (the dropped relationships counted by predicate and source and target type in droppedByType), the staged changeset the dropped relationships would be recorded in (dropRecord, with the relationship types the catalog still has between the same element types in routes), the elements the dropped relationships would leave orphaned (wouldOrphan), and, from running the migration on a copy, the model files it would write (wouldWrite), the values it would derive for required attributes (derivedValues) and the required attributes it would leave empty (unfilledRequired). It also lists what applying writes outside the model (outsideModel: spec reference, with specReferenceInGit naming, when git tracks files under .dr/, the tracked files installing it rewrites or removes and the untracked ones git status newly shows (adds); .gitignore and .prettierignore lines (gitignore.why says why a line naming a tier1.json is among them), with what a gitignore choice passed to the preview removes from git's index (untrack), replaces (replace) and, of files already there, un-ignores so git status shows them (unignore); and mergeDriver: the model's merge=dr-model attribute and the driver in this clone's .git/config, flagged when the attribute is there and the driver is not, and the dr-changeset driver with its lines in .git/info/attributes), the active-changeset marker left in its old place (legacyMarker: documentation-robotics/changesets/.active, which apply removes, making the changeset it names active in .dr/ only when that is still staged; even when the model is current), the per-project integration files a project still has from dr claude install or dr copilot install (integrations: for each, whether an older dr installed it and what its upgrade would change, and for .claude/ which installed files the dr plugin also carries, inPlugin, and which only the files carry, notInPlugin; upgradeIntegrations: true with apply upgrades the ones an older dr installed, as dr upgrade does, even when the model is current) and what the repository's commit hooks would do to a commit of dr's files (commitHooks: a large-file hook that would refuse one, a prettier hook that still receives them). A .git that git can't read stops the upgrade before anything is written. apply: true runs the migration, writes the drop record when it dropped any (an upgrade-record changeset: it never lands; the user restores from it by hand), stages the derived values in a changeset, upgrade-fills-<spec version>, for the user to review and land (never written to the base model), then reloads and validates the base model; force: true (with apply) stamps the version when no migration leads to it; modelOnly: true (with apply) writes nothing outside the model but the spec reference, and takes no gitignore choice. The applied result lists the model files written (files) apart from the others (otherFiles), the warnings dr validate reports, and the required attributes still empty (validation.unfilledRequired), per element. Without modelOnly, when git tracks files under .dr/, the result carries gitignore.options and leaves .gitignore and git's index as they are: put them to the user and pass their choice as gitignore with apply: true. migration.kind is manifest-only when the migration writes nothing in the model but spec_version in the manifest: tell the user so, and what else applying writes (migration.alsoWrites: relationships.yaml rewritten, generated reports removed). relayout: true also sorts the element files not in id order and lays out the ones an earlier dr wrote, data unchanged, as a step of its own; without it the result only counts them (relayout, with unsorted for the ones out of order). A landing never does either to a whole file. Long lists hold their first items and say so (shown, omitted, more) beside the true count; detail: \"full\" returns every item.",
  inputSchema: upgradeInputSchema,
  writes: (args) => args.apply === true,
  handler: projectUpgradeHandler,
};

/** The merge rules: the union rule for the changesets folder (#1705) and the model merge driver (#2287). Best effort, a failure is a warning. */
async function keepModelMergeable(projectRoot: string, warnings: string[]): Promise<{ mergeDriver?: { wrote: string[]; driver: string } }> {
  try {
    await ensureChangesetMergeRule(projectRoot);
  } catch (error) {
    warnings.push(
      `The changesets folder's .gitattributes was not written: ${getErrorMessage(error)}. Without it, two branches that stage into one changeset conflict at git merge.`
    );
  }
  try {
    const result = await ensureModelMergeDriver(projectRoot);
    return result ? { mergeDriver: { wrote: result.wrote, driver: result.driver } } : {};
  } catch (error) {
    warnings.push(
      `The model merge driver was not registered: ${getErrorMessage(error)}. Without it, two branches that edit one model file merge by line.`
    );
    return {};
  }
}
