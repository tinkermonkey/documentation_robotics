/**
 * The collectors behind project_status. Each one reports one section from local files and git,
 * independently of the others: a collector that fails reports its own error and the rest still
 * answer. A new section (the checkout, the viewer link, indexing progress) is one more collector.
 *
 * Nothing here touches the network or starts the code analyzer.
 */

import { countStagedChanges } from "../../core/changeset-summary.js";
import { unsortedLayerFiles } from "../../core/model-relayout.js";
import { finishModelMergeSteps, modelMergeConflicts, type ModelMergeConflicts } from "../../core/model-merge-conflicts.js";
import { acceptedGapInfo } from "../../validators/accepted-gap-info.js";
import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { Model } from "../../core/model.js";
import type { Changeset } from "../../core/changeset.js";
import type { BaseRead } from "../../core/changeset-base-index.js";
import { driftDetail, driftStatus, type DriftDetail } from "../../core/changeset-drift-status.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { MigrationRegistry, type MigrationKind } from "../../core/migration-registry.js";
import { StagedChangesetStorage } from "../../core/staged-changeset-storage.js";
import { readIndexMeta, readSession } from "../../analyzers/session-state.js";
import { modelView } from "./model-view.js";
import { specReferenceNotice, specReferenceStanding } from "../../utils/spec-installer.js";
import { compareSpecVersions, getCliBundledSpecVersion, getCliVersion, getModelSpecVersion } from "../../utils/spec-version.js";
import { fileExists, readFile } from "../../utils/file-io.js";
import { existsSync } from "node:fs";
import {
  activeMarkerPath,
  ACTIVE_MARKER_RELATIVE,
  LEGACY_ACTIVE_MARKER_RELATIVE,
  legacyActiveMarkerPath,
  readActiveMarker,
} from "../../core/active-changeset-marker.js";
import type { ProjectListCheckout, ProjectListEntry } from "../../core/checkout-types.js";
import {
  currentMcpSession,
  describeCheckout,
  noModelAtRootMessage,
  PROJECT_ROOT_SOURCE_TEXT,
  type BridgeCli,
  type ProjectRootSource,
} from "../project-root.js";
import { onePerPlan, type ListedPlan } from "./sibling-plans.js";
import { DEFAULT_CENTRAL_DEPS, runningCentralLink, type CentralDeps, type SessionCheckout } from "./central-viewer.js";
import { failureSuperseded, readIndexJob } from "../../analyzers/index-job.js";
import { getErrorMessage } from "../../utils/errors.js";
import {
  describeRunningCodeDrift,
  describeStaleProcess,
  PACKAGE_ROOT,
  readInstalledCli,
  RESTART_DR_PROCESS,
  installedChangedSince,
  restartAdvice,
  runningCodeBaseline,
  runningCodeDrift,
  type InstalledCli,
} from "../../utils/running-code.js";
import { servingInfo, type ServingInfo } from "../../utils/serving-mode.js";
import { indexProbe, installedAnalyzer, isIndexedSource, judgeIndex, readWorktreeSnapshot, type GitRunner } from "./codebase-shared.js";
import {
  baseConflictsWarning,
  mergedAfterLanding,
  mergedAfterLandingNote,
  planConflictsWithBase,
  type MergedAfterLanding,
} from "../../core/branch-model-changes.js";
import { cbmIgnored } from "../../analyzers/range-coverage.js";
import { isExtractionChangeset } from "./codebase-extract.js";
import { parse as parseYaml } from "yaml";
import { baseRefWarning } from "../../analyzers/code-changes.js";
import { baseRef, extractionOrigin, readReconciledStamp } from "../../core/reconciliation.js";
import { STALE_NEXT_STEP, staleStagedChangeset, type GitReader, type StaleStaged } from "../../core/stale-changesets.js";
import {
  countDriftCommits,
  coveredByRecords,
  driftBaselineCandidates,
  driftLogArgs,
  filesNotCredited,
  firstLanded,
  indexModel,
  isVersionedManifest,
  landingLogArgs,
  onlyVersionDiffers,
  parseDriftLog,
  versionOnlyFiles,
  withoutVersionBumps,
  type DriftCommit,
  type DriftGit,
  type ModelIndex,
  type PlanCoverage,
  type PlanRecord,
  type RecordedNotInModel,
  type RecordsCoverage,
} from "../../core/drift-rule.js";
import { filesMatcher, loadProjectRules } from "../../analyzers/project-rules.js";
import { allowedActions, purposeOf, isRecordPurpose, type ChangesetAction, type ChangesetPurpose } from "../../core/changeset-purpose.js";
import { BASE_INDEX_FILE } from "../../core/changeset-base-index.js";
import type { ReconciledStamp } from "../../types/index.js";
import { tier1Brief, type Tier1Brief, type Tier1StatusOptions } from "../../analyzers/classifier/status.js";

/** How the project root was chosen. */
export type RootResolution = "rootPath" | "DR_MCP_ROOT_PATH" | "mcp-roots" | "cwd";

/** What every collector gets: where the project is, and shared, lazily loaded resources. */
export interface StatusContext {
  /** The directory the call resolved to (the `rootPath` argument, or the served root). */
  root: string;
  resolvedBy: RootResolution;
  /** The directory holding documentation-robotics/, at or above `root`; null when there is none. */
  projectRoot: string | null;
  /** documentation-robotics/model/ when its manifest.yaml exists; null when there is no model. */
  modelDir: string | null;
  /** The loaded model, shared by every collector (and with the other tools through the cache). */
  model(): Promise<Model>;
  git: GitRunner;
  /** The installed analyzer's version, or null (defaults to the binary's `--version`). */
  analyzerVersion?: (analyzer: string) => Promise<string | null>;
  /** How Tier 1's state is read (default `process.env` and git); tests pass their own environment. */
  tier1?: Tier1StatusOptions;
  /** The CLI on disk where this process was loaded from (default: its package.json, read now). */
  installedCli?: () => Promise<InstalledCli | null>;
  /** What was installed when this process started (default: runningCodeBaseline); tests pass their own. */
  runningCodeBaseline?: () => Promise<InstalledCli | null>;
  /**
   * When this process started, ms since the epoch (default: from process.uptime(), which a test
   * pins so what it expects doesn't depend on how old the test process is, #2271).
   */
  startedAt?: number;
  /** This session's dr mcp bridge (default: the session the call runs in); null: none. Tests pass their own. */
  bridge?: BridgeCli | null;
  /**
   * Which staged changesets get their base drift described in full (what changed in the base and
   * what overlaps). Describing costs a pass over the model per changeset, and the status opens
   * every session, so by default only the active one is; the others get the state, what a landing
   * does and the call that describes them. `all` is what the `stagedChangesets` list uses.
   */
  describeDrift?: "active" | "all";
  /**
   * The farm and the checkout this call resolves to: null when no farm could be read, `resolved`
   * null when no project owns the folder. Loaded once, shared by the checkout and viewer sections.
   */
  session?: () => Promise<StatusSession | null>;
  /** How the viewer section reads the server record (tests pass their own). */
  central?: Pick<CentralDeps, "findRunningServer" | "cliVersion">;
}

/** The registry a status call opened, and the checkout it resolved to, if any. */
export interface StatusSession {
  registry: SessionCheckout["registry"];
  resolved: SessionCheckout["resolved"] | null;
}

/** A section a collector could not produce. */
export interface ErrorSection {
  status: "error";
  error: string;
}

// ---------------------------------------------------------------------------------------------
// git

// The read-only git runner lives with the index freshness rule (codebase-shared.ts), which uses it too.
export { runGit, type GitResult, type GitRunner } from "./codebase-shared.js";

/** NUL-separated git output (`-z`) as a list. */
function splitZ(stdout: string): string[] {
  return stdout.split("\0").filter((entry) => entry.length > 0);
}

/** `dir` with symlinks resolved, as git reports paths (macOS's /var is /private/var). */
async function real(dir: string): Promise<string> {
  try {
    return await realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** The top of the git work tree holding `dir`, or why there is none. */
async function gitTopLevel(git: GitRunner, dir: string): Promise<{ top: string } | { reason: string }> {
  if (!(await fileExists(dir))) return { reason: `${dir} does not exist` };
  const result = await git(["rev-parse", "--show-toplevel"], dir);
  if (result.ok) return { top: await real(result.stdout.trim()) };
  if (result.missing) return { reason: "git is not installed" };
  return { reason: `${dir} is not in a git repository` };
}

// ---------------------------------------------------------------------------------------------
// model

export type ModelSection =
  | { status: "absent"; reason: string; /** How many checkouts with a model are registered under the root (#1925). */ registeredCheckouts?: number; /** The fix, first in nextStep (#1723): names the root, its source and the registered checkouts under it. */ fix: string }
  | {
      status: "present";
      path: string;
      name?: string;
      elements?: number;
      /** Open flagged accepted gaps (#1713): known missing connections, one RED FLAG line each. Absent when there are none. */
      flaggedGaps?: { count: number; items: Array<{ element: string; message: string }> };
      /**
       * Layer files whose entries are not in id order (#2286): a landing edits them in place, but two
       * branches that add elements to one collide where it ends. Absent when every file is in order.
       */
      layout?: { unsorted: number; note: string };
      /**
       * Model files a git merge left with conflict markers (#2240): such a file doesn't parse, so the
       * model reads without its elements. `steps` says how to finish the merge; nextStep gives them first.
       */
      mergeConflicts?: ModelMergeConflicts & { steps: string };
      /** Layer files that didn't parse for another reason (#2240): their elements are missing from the model until each is fixed. */
      unparsedFiles?: Array<{ file: string; error: string }>;
      loadError?: string;
    };

const SOURCE_OF: Record<Exclude<RootResolution, "rootPath">, ProjectRootSource> = {
  DR_MCP_ROOT_PATH: "env",
  "mcp-roots": "client-roots",
  cwd: "cwd",
};

export async function collectModel(ctx: StatusContext): Promise<ModelSection> {
  if (!ctx.modelDir) {
    const from = ctx.resolvedBy === "rootPath" ? "the rootPath of this call" : PROJECT_ROOT_SOURCE_TEXT[SOURCE_OF[ctx.resolvedBy]];
    const session = currentMcpSession();
    const checkouts = await session.checkoutsUnder(ctx.root);
    return {
      status: "absent",
      fix: noModelAtRootMessage(ctx.root, from, checkouts, session.callerCwd ?? process.cwd()),
      registeredCheckouts: checkouts.length,
      reason: ctx.projectRoot
        ? `${path.join(ctx.projectRoot, "documentation-robotics")} has no model/manifest.yaml`
        : `no documentation-robotics/ folder at or above ${ctx.root}`,
    };
  }
  const section: ModelSection = { status: "present", path: ctx.modelDir };
  try {
    const model = await ctx.model();
    section.name = model.manifest.name;
    section.elements = [...model.layers.values()].reduce((sum, layer) => sum + layer.listElements().length, 0);
    const { flagged } = acceptedGapInfo(model);
    if (flagged.length > 0) {
      section.flaggedGaps = { count: flagged.length, items: flagged.map((f) => ({ element: f.elementId, message: f.message })) };
    }
  } catch (error) {
    section.loadError = getErrorMessage(error);
  }
  const projectRoot = path.dirname(path.dirname(ctx.modelDir));
  try {
    const conflicts = await modelMergeConflicts(projectRoot);
    if (conflicts) section.mergeConflicts = { ...conflicts, steps: finishModelMergeSteps(conflicts) };
  } catch {
    // The check is advice: a model folder it can't read leaves the section without it
  }
  try {
    const conflicted = new Set(section.mergeConflicts?.files ?? []);
    const unparsed = (await ctx.model()).unparsedLayerFiles().filter((u) => !conflicted.has(u.file.split(path.sep).join("/")));
    if (unparsed.length > 0) section.unparsedFiles = unparsed.map((u) => ({ file: u.file, error: u.error.split("\n")[0] }));
  } catch {
    // A model that doesn't load says so in loadError
  }
  try {
    // A file with conflict markers reads as out of order; the merge, not a relayout, is its fix.
    const conflicted = new Set(section.mergeConflicts?.files ?? []);
    const unsorted = (await unsortedLayerFiles(projectRoot)).filter((file) => !conflicted.has(file.split(path.sep).join("/")));
    if (unsorted.length > 0) {
      section.layout = {
        unsorted: unsorted.length,
        note:
          `${unsorted.length} layer file(s) are not in id order, so two branches that add elements to one collide where ` +
          "it ends. The relayout sorts them, data unchanged, as a commit of its own: preview it, then apply it once the " +
          "user approves (project_upgrade with relayout: true, or dr upgrade --relayout). A landing never sorts a file.",
      };
    }
  } catch {
    // The order check is advice: a folder it can't read leaves the section without it
  }
  return section;
}

// ---------------------------------------------------------------------------------------------
// spec version

export type SpecSection = {
  /** current: same as the bundled spec; behind: project_upgrade moves it; ahead: the bundled spec is older than the model. */
  status: "current" | "behind" | "ahead" | "no-model";
  model: string | null;
  /** The spec version the running CLI bundles. It is a spec version, not the CLI's own (that is server.version). */
  bundledSpec: string;
  upgradeNeeded: boolean;
  /**
   * When behind: whether the CLI has a migration path to its spec, and its steps. kind is
   * manifest-only when every step only stamps the version: nothing in the model changes but
   * spec_version in manifest.yaml (#1435); project_upgrade's preview confirms it for this model.
   */
  migration?: { available: boolean; steps: string[]; kind?: MigrationKind };
  reason?: string;
  /** Set when the manifest names no spec version and `model` is the assumed one. */
  assumed?: true;
  note?: string;
  /**
   * The checkout's `.dr/spec` copy of the spec, for tools that read it (#2105): per-checkout, not committed, and
   * never read by dr's own validation. installed: it is the spec this dr carries; missing: a fresh clone or
   * worktree has none; stale: it is for another spec version (`version`, null when its manifest is unreadable).
   * `note` is there only when the copy is behind the model's spec: the line model_validate gives too.
   */
  reference?: { state: "installed" | "missing" | "stale"; version?: string | null; note?: string };
};

export async function collectSpec(ctx: StatusContext): Promise<SpecSection> {
  const section = await collectSpecVersions(ctx);
  if (!ctx.projectRoot || section.status === "no-model") return section;
  try {
    const standing = await specReferenceStanding(ctx.projectRoot);
    const note = specReferenceNotice(standing, "mcp", section.model ?? undefined);
    return {
      ...section,
      reference: {
        state: standing.state,
        ...(standing.state !== "missing" && standing.version ? { version: standing.version } : {}),
        ...(note ? { note } : {}),
      },
    };
  } catch {
    // The reference is advice: a folder that can't be read leaves the section without it
    return section;
  }
}

async function collectSpecVersions(ctx: StatusContext): Promise<SpecSection> {
  const bundledSpec = getCliBundledSpecVersion();
  if (!ctx.modelDir) return { status: "no-model", model: null, bundledSpec, upgradeNeeded: false };

  const declared = await getModelSpecVersion(ctx.modelDir);
  // A manifest without spec_version is read as 0.6.0 by Model.load and dr upgrade; say the same.
  const modelVersion = declared ?? ASSUMED_SPEC_VERSION;
  const assumed = declared
    ? {}
    : { assumed: true as const, note: `manifest.yaml has no spec_version; assumed ${ASSUMED_SPEC_VERSION}, as dr upgrade does` };

  const order = compareVersions(modelVersion, bundledSpec);
  if (order === 0) return { status: "current", model: modelVersion, bundledSpec, upgradeNeeded: false, ...assumed };
  if (order > 0) {
    // "Ahead" has two causes with different fixes: the CLI on disk is too old (update it), or it is
    // new enough and this server process predates its upgrade (restart the server).
    const stale = staleServer(await collectServer(ctx).catch(() => null));
    const restart = stale?.installed.spec && compareVersions(stale.installed.spec, modelVersion) >= 0;
    return {
      status: "ahead",
      model: modelVersion,
      bundledSpec,
      upgradeNeeded: false,
      reason: restart
        ? `the model is on spec ${modelVersion}, newer than the ${bundledSpec} this dr server is running, but the dr CLI installed ` +
          `now (${stale.installed.version}) carries ${stale.installed.spec}. ${restartServer(stale.changedAt ? { reason: "rewritten" } : null)}; the CLI needs no update`
        : `the model is on spec ${modelVersion}, newer than this CLI's ${bundledSpec}; update the dr CLI. ${restartServer()}`,
      ...assumed,
    };
  }

  const registry = new MigrationRegistry();
  const steps = registry.getMigrationPath(modelVersion, bundledSpec);
  const reaches = steps.length > 0 && steps[steps.length - 1].toVersion === bundledSpec;
  const kind = reaches ? registry.migrationKind(modelVersion, bundledSpec) : null;
  return {
    status: "behind",
    model: modelVersion,
    bundledSpec,
    upgradeNeeded: true,
    migration: {
      available: reaches,
      steps: steps.map((step) => `${step.fromVersion} → ${step.toVersion}`),
      ...(kind ? { kind } : {}),
    },
    ...(reaches ? {} : { reason: `no migration path from ${modelVersion} to ${bundledSpec}` }),
    ...assumed,
  };
}

/** The spec version Model.load and dr upgrade read when the manifest names none. */
const ASSUMED_SPEC_VERSION = "0.6.0";

/** -1, 0 or 1, comparing dotted numeric versions part by part (utils/spec-version.ts). */
export const compareVersions = compareSpecVersions;

// ---------------------------------------------------------------------------------------------
// the dr server answering this call

/** The CLI found on disk: its version, the spec version it bundles (null when that can't be read) and when its files last changed. */
export type { InstalledCli } from "../../utils/running-code.js";
export { readInstalledCli };

/** The dr server process that answered: after the dr tools reconnect, a new pid means it restarted (#1362). */
interface ServerProcessInfo {
  pid: number;
  /** When the process started (ISO). */
  startedAt: string;
  /**
   * What answers this session (#2042): this process in process (a `dr mcp` started from a binary other
   * than the installed dr, or DR_MCP_IN_PROCESS=1), or the shared DR process the installed dr's `dr mcp`
   * bridges to. With the CLI version and the spec it bundles (spec.bundledSpec).
   */
  serving?: ServingInfo;
  /**
   * The `dr mcp` bridge this session came through (#2227): a stdio process of its own per session,
   * which keeps the code it started with until the client reconnects it. Absent for a session that
   * didn't come through one (in process, or connected to /mcp directly).
   */
  bridge?: BridgeSection;
}

/** This session's `dr mcp` bridge, against the process it talks to and the dr installed where it was loaded from. */
export type BridgeSection =
  | {
      status: "current";
      version: string;
      /** The dr installed where the bridge was loaded from, when it said. */
      installed?: string;
    }
  | {
      /**
       * Older than the process it talks to or than the dr installed where it was loaded from, or from
       * before CLI 0.23.0 (version null: it doesn't say). It runs its old code until the client
       * reconnects the dr MCP server; the process answers the tools, so this matters only for what the
       * bridge itself does (handing over, reconnecting).
       */
      status: "behind";
      version: string | null;
      installed?: string;
      note: string;
    };

const SEMVER = /^\d+\.\d+\.\d+/;

/** Whether version `a` is older than `b`, when both read as versions. */
function olderThan(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && SEMVER.test(a) && SEMVER.test(b) && compareVersions(a, b) < 0;
}

/** The bridge part of the server section, from the session the call runs in; undefined when it came through none. */
export function collectBridge(bridge: BridgeCli | undefined = currentMcpSession().bridge, processVersion: string = getCliVersion()): BridgeSection | undefined {
  if (!bridge) return undefined;
  const installed = bridge.installed ?? undefined;
  const reconnect =
    "Reconnect the dr MCP server in the client (/mcp in Claude Code) or start a new session to run the installed one.";
  if (bridge.version === null) {
    return {
      status: "behind",
      version: null,
      note: `This session's dr mcp bridge is from before CLI 0.23.0 (it doesn't say its version) and runs the code it started with. ${reconnect}`,
    };
  }
  const newest = olderThan(processVersion, installed) ? installed! : processVersion;
  if (olderThan(bridge.version, newest)) {
    return {
      status: "behind",
      version: bridge.version,
      ...(installed ? { installed } : {}),
      note: `This session's dr mcp bridge runs CLI ${bridge.version}, older than CLI ${newest}, and keeps that code until the client reconnects it. ${reconnect}`,
    };
  }
  return { status: "current", version: bridge.version, ...(installed ? { installed } : {}) };
}

/**
 * The CLI code of the checkout being served, when that checkout is the dr repository itself (#1588):
 * the server answering is the installed build, which can be older than the checkout's own code.
 */
export interface CheckoutCode {
  /** The checkout's cli/ folder. */
  path: string;
  /** `version` in the checkout's cli/package.json. */
  version: string;
  /** The last commit on the checkout's HEAD that touched cli/src or cli/package.json; null when git can't say. */
  lastChange: { sha: string; date: string; subject: string } | null;
}

export type ServerSection = ServerProcessInfo &
  (
    | {
        /**
         * The process answering is the CLI found in `comparedWith`, the package folder it was loaded
         * from. A newer dr installed somewhere else (another node version's global folder, say) is
         * not looked for, so this does not mean nothing newer is installed.
         */
        status: "current";
        version: string;
        comparedWith: string;
        /** When the build differs from the package.json it was loaded with (bumped without a rebuild): what to do. */
        note?: string;
        /**
         * Set when the served checkout is the dr repository and this process is not its code: the
         * checkout's cli/ version and last change, which this process was not found to be older than.
         */
        checkoutCode?: CheckoutCode;
      }
    | {
        /**
         * The served checkout is the dr repository, and its cli/ code is ahead of this server: a
         * newer version in cli/package.json, or a commit to cli/ after this process started. The
         * tools answering here can differ from the checkout's (a removed field, a missing tool).
         */
        status: "behind-checkout";
        version: string;
        comparedWith: string;
        checkoutCode: CheckoutCode;
        /** What differs and what to do, in a sentence: shown as it is. */
        note: string;
      }
    | {
        /**
         * The CLI on disk changed after this server process started (another version, or the same
         * version installed or built again), so the session is still talking to the old code. Fixed
         * by restarting the DR process (dr serve --restart), not by updating the CLI.
         */
        status: "stale";
        version: string;
        /** The package folder this process was loaded from, where the installed CLI was read. */
        comparedWith: string;
        installed: { version: string; spec: string | null };
        /** When the installed files changed, when that is what gave it away. */
        changedAt?: string;
        /** "bridge": the newer CLI is the one this session's dr mcp was loaded from, another install than `comparedWith` (#2227). */
        installedSeenBy?: "bridge";
        /** What happened and what to do, in a sentence: shown as it is. */
        note: string;
      }
    | { status: "unknown"; version: string; comparedWith: string; reason: string }
  );

/** How a session gets the installed CLI's server (no tool does it), for the process answering: read at call time. */
export function restartServer(drift?: { reason: "rewritten" | "version" } | null): string {
  return restartAdvice(process.env, drift);
}

/** The central process's wording, kept for callers that name it. */
export const RESTART_SERVER = RESTART_DR_PROCESS;

/**
 * Whether this server process is the CLI that is installed (utils/running-code.ts): the version on
 * disk where it was loaded from differs from the one it was built with, or the installed files were
 * written after it started. Either way the process answers with the old code, and the old bundled
 * spec, until it is restarted. Also names the process (pid, start time), so an agent can tell after
 * the dr tools reconnect whether it is still the same one (#1362).
 */
export async function collectServer(ctx: StatusContext): Promise<ServerSection> {
  const bridgeCli = ctx.bridge !== undefined ? (ctx.bridge ?? undefined) : currentMcpSession().bridge;
  const section = bridgeInstalledNewer(await collectServerSection(ctx), bridgeCli);
  const bridge = collectBridge(bridgeCli, section.version);
  // In process, the package folder is the one `comparedWith` already names: said once.
  const { packageRoot, ...serving } = servingInfo();
  const folder = packageRoot !== undefined && packageRoot !== section.comparedWith ? { packageRoot } : {};
  return { ...section, serving: { ...serving, ...folder }, ...(bridge ? { bridge } : {}) } as ServerSection;
}

/**
 * A process that reads itself as current, while this session's bridge found a newer dr installed where
 * it was loaded from (#2227): two installs (another node version's global folder, a plugin's own copy),
 * and the one the session's bridge runs is newer than the process. That is stale too: `dr serve
 * --restart`, run from that dr, starts the process on it.
 */
function bridgeInstalledNewer(section: ServerSection, bridge: BridgeCli | undefined): ServerSection {
  if (section.status !== "current" || !bridge?.installed || !olderThan(section.version, bridge.installed)) return section;
  const { note: _note, checkoutCode: _code, ...rest } = section;
  return {
    ...rest,
    status: "stale",
    installed: { version: bridge.installed, spec: null },
    installedSeenBy: "bridge",
    note:
      `${describeStaleProcess()} runs CLI ${section.version}, and this session's dr mcp was loaded from an install of CLI ` +
      `${bridge.installed} (another install than the process's own, ${section.comparedWith}). ` +
      `${restartServer()}, run with that dr, to answer from CLI ${bridge.installed}.`,
  };
}

async function collectServerSection(ctx: StatusContext): Promise<ServerSection> {
  const section = await collectInstalledServer(ctx);
  if (section.status !== "current") return section;
  const checkoutCode = await readCheckoutCode(ctx);
  if (!checkoutCode) return section;
  const startedAt = Date.parse(section.startedAt);
  const order = compareVersions(checkoutCode.version, section.version);
  const lastChange = checkoutCode.lastChange;
  // Git records a commit's date in whole seconds, so a commit made in the second the server
  // started can't be told from one made before it, and counts as before: only a commit dated
  // after the start is newer.
  const newerCommit = lastChange !== null && Date.parse(lastChange.date) > startedAt;
  // How to make the tools answer from this checkout's code: the plugin starts the installed `dr`.
  const runBuild =
    `To run this checkout's build instead: npm run build, then npm install -g . in ${checkoutCode.path} ` +
    "(that replaces the installed dr for every session and project), then run dr serve --restart (it hands the shared DR process over without cutting other sessions' work). " +
    `Or, without touching the installed dr, point the client's dr MCP server at \`node ${path.join(checkoutCode.path, "dist", "cli.js")} mcp\`: a dr mcp that is not the installed dr serves in process with this checkout's own code.`;
  if (order > 0 || (order === 0 && newerCommit)) {
    const why =
      order > 0
        ? `this checkout's cli/ is ${checkoutCode.version}, this server ${section.version}`
        : `this checkout's cli/ changed in ${lastChange!.sha.slice(0, 7)} (${lastChange!.date}), after this server started (${section.startedAt})`;
    return {
      status: "behind-checkout",
      version: section.version,
      comparedWith: section.comparedWith,
      pid: section.pid,
      startedAt: section.startedAt,
      checkoutCode,
      note:
        `This dr server answers from CLI ${section.version} installed at ${section.comparedWith}, not this checkout's code, and it is behind it: ${why}. ` +
        `Its tools can differ from the checkout's (a field removed or added, a tool missing). ${runBuild}`,
    };
  }
  // The checkout's cli/ is an older version than the one answering (a branch from before the last
  // bump): say which answered, and don't point at a build, since installing this one would replace
  // the newer installed dr for every session.
  if (order < 0) {
    const mismatch =
      `This dr server answers from CLI ${section.version}, newer than this checkout's code (${checkoutCode.version}): ` +
      "its tools can differ from the checkout's. Merging the base branch brings the checkout up to that version.";
    return { ...section, checkoutCode, note: section.note ? `${section.note} ${mismatch}` : mismatch };
  }
  return { ...section, checkoutCode };
}

/**
 * The cli/ code of the served checkout, when that checkout is the dr repository and this process
 * was not loaded from it; null otherwise (any other project, or the server is that code).
 */
export async function readCheckoutCode(ctx: StatusContext): Promise<CheckoutCode | null> {
  const root = ctx.projectRoot ?? ctx.root;
  const cliDir = path.join(root, "cli");
  const manifest = path.join(cliDir, "package.json");
  if (!(await fileExists(manifest))) return null;
  let version: string;
  try {
    const parsed = JSON.parse(await readFile(manifest)) as { name?: unknown; version?: unknown };
    if (parsed.name !== "@documentation-robotics/cli" || typeof parsed.version !== "string") return null;
    version = parsed.version;
  } catch {
    return null;
  }
  if ((await real(cliDir)) === (await real(PACKAGE_ROOT))) return null;
  const log = await ctx.git(["log", "-1", "--format=%H%x09%cI%x09%s", "--", "cli/src", "cli/package.json"], root);
  let lastChange: CheckoutCode["lastChange"] = null;
  if (log.ok) {
    const [sha, date, ...subject] = log.stdout.trim().split("\t");
    if (sha && date) lastChange = { sha, date, subject: subject.join("\t") };
  }
  return { path: cliDir, version, lastChange };
}

async function collectInstalledServer(ctx: StatusContext): Promise<ServerSection> {
  const version = getCliVersion();
  const installed = await (ctx.installedCli ?? readInstalledCli)();
  const comparedWith = PACKAGE_ROOT;
  const startedAt = ctx.startedAt ?? Date.now() - process.uptime() * 1000;
  const processInfo = { pid: process.pid, startedAt: new Date(startedAt).toISOString() };
  if (!installed) {
    return {
      status: "unknown",
      version,
      comparedWith,
      ...processInfo,
      reason: `the CLI's package.json could not be read under ${PACKAGE_ROOT}`,
    };
  }
  // Against what was installed when this process started, as the write guard compares (#1427):
  // drift already there then (a checkout bumped without a rebuild) is a rebuild to do, not a
  // restart, and the guard lets writes through.
  const baseline = await (ctx.runningCodeBaseline ?? runningCodeBaseline)();
  const drift = installedChangedSince(baseline, installed, version);
  if (!drift) {
    const atStart = await runningCodeDrift({ installed: baseline, running: version, startedAt });
    return {
      status: "current",
      version,
      comparedWith,
      ...processInfo,
      ...(atStart?.reason === "version"
        ? {
            note:
              `This build of the dr CLI is ${version}, but its package.json said ${atStart.installed.version} when this ` +
              "process started: rebuild the CLI (a restart runs the same build).",
          }
        : {}),
    };
  }
  return {
    status: "stale",
    version,
    comparedWith,
    ...processInfo,
    installed: { version: installed.version, spec: installed.spec },
    ...(drift.reason === "rewritten" ? { changedAt: drift.changedAt } : {}),
    note: `${describeRunningCodeDrift(drift)}. ${restartServer(drift)}.`,
  };
}

/** The section when it says the server is stale, else undefined. */
export function staleServer(section: ServerSection | ErrorSection | null | undefined): Extract<ServerSection, { status: "stale" }> | undefined {
  return section?.status === "stale" ? section : undefined;
}

// ---------------------------------------------------------------------------------------------
// changesets

/**
 * `landing` for a changeset whose drift blocks a commit (the core's `blocksCommit`). Since #2072 that
 * is the one case drift refuses: an update to an element the base edited since, where the plan and
 * the base both changed the same field. Nothing overrides it (there is no force): the plan's change
 * to those fields is restaged on the base's. The sentence that explains it is landingSentence in
 * project-status.ts.
 */
export const LANDING_WHEN_DRIFT_BLOCKS = "refused-on-conflict";

/**
 * How the base model moved under a staged changeset, and what that does to landing it. The state
 * and whether it blocks are changeset-drift-status.ts's answer, the one a commit acts on; nothing
 * is decided here. Absent from an entry whose base is as it was (`none`) and from a record, which
 * never lands (`not-applicable`).
 */
export interface ChangesetDriftEntry {
  /**
   * content-free: the base changed, but nothing this changeset stages against. drifted: the base
   * overlaps a staged change, or there is no base index to tell. unknown: it could not be checked.
   */
  state: "content-free" | "drifted" | "unknown";
  /**
   * What a landing does about it, from the core's `blocksCommit`. refused-on-conflict: the plan and
   * the base both changed a field of an element (the overlap names it), so changeset_commit and the
   * viewer's Apply refuse until the plan's change is restaged on the base's. allowed-with-warning:
   * it lands, and an update to an element the base edited merges only the fields the plan changed.
   * unknown: the drift check failed, so this could not be told either (a
   * changeset with no base snapshot has nothing to check and reads allowed, as the core says).
   */
  landing: "allowed" | "allowed-with-warning" | typeof LANDING_WHEN_DRIFT_BLOCKS | "unknown";
  /** Set when the changeset has no usable record of the base it was staged against: what changed can't be named. */
  baseIndex?: "not-recorded" | "unreadable";
  /**
   * How many base elements and relationships changed since the changeset was created. Zero counts
   * are left out. In the status, on the active changeset only; `next` or the `stagedChangesets`
   * list gives it for any other.
   */
  baseChanges?: Partial<Record<BaseChangeCount, number>>;
  /** For `drifted`: how many of the changeset's own staged changes the base now overlaps, and the first few. */
  overlapping?: { elements: number; relationships: number; first: string[] };
  /** Why it could not be told (state unknown, or drifted with no base index). */
  reason?: string;
  /** For `drifted` and `unknown`: the call that lists what moved and what overlaps. */
  next?: { tool: "changeset_brief"; args: { changeset: string; sections: ["drift"] } };
}

export type BaseChangeCount = "elementsAdded" | "elementsRemoved" | "elementsChanged" | "relationshipsAdded" | "relationshipsRemoved";

/** How many overlapping changes an entry names; changeset_brief with sections: ["drift"] lists them all. */
const MAX_OVERLAPS_NAMED = 3;

/**
 * The entry's `drift` from the core's answer, or undefined when there is nothing to say. Given the
 * summary alone (DriftStatus), it carries the state, what a landing does and the call for the
 * rest; given the detail, the counts and the overlaps too.
 */
function driftEntry(changeset: Changeset, detail: DriftDetail): ChangesetDriftEntry | undefined {
  if (detail.state === "none" || detail.state === "not-applicable") return undefined;
  const next = { tool: "changeset_brief" as const, args: { changeset: changeset.id, sections: ["drift"] as ["drift"] } };
  if (detail.state === "unknown") {
    // Two unknowns. With no base snapshot there is nothing to compare, and the core says a commit
    // is not blocked. A check that failed may fail the same way in a commit: not "allowed".
    return { state: "unknown", landing: changeset.baseSnapshot ? "unknown" : "allowed", reason: detail.message, next };
  }
  const counts = detail.baseChanges?.counts;
  const baseChanges = counts
    ? (Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0)) as Partial<Record<BaseChangeCount, number>>)
    : undefined;
  const common = {
    ...(detail.baseIndex && detail.baseIndex !== "recorded" ? { baseIndex: detail.baseIndex } : {}),
    ...(baseChanges ? { baseChanges } : {}),
  };
  if (detail.state === "content-free") return { state: "content-free", landing: "allowed", ...common };

  const elements = detail.overlapping?.elements ?? [];
  const relationships = detail.overlapping?.relationships ?? [];
  const first = [
    ...elements.map((e) => `${e.id} (${e.reason})`),
    ...relationships.map((r) => `${r.source} ${r.predicate} ${r.target} (${r.reason})`),
  ].slice(0, MAX_OVERLAPS_NAMED);
  return {
    state: "drifted",
    // The core's answer, so what a landing refuses for is reported as it is.
    landing: detail.blocksCommit ? LANDING_WHEN_DRIFT_BLOCKS : "allowed-with-warning",
    ...common,
    ...(detail.overlapping ? { overlapping: { elements: elements.length, relationships: relationships.length, first } } : {}),
    // Only what could not be told: with a base index and overlaps named, the counts say it.
    ...(detail.warnings?.length ? { reason: detail.warnings.join(" ") } : {}),
    next,
  };
}

export interface ChangesetEntry {
  id: string;
  name: string;
  /** Staged changes by operation; `total` counts them all. */
  changes: Record<string, number> & { total: number };
  /**
   * Whether the base model changed under what the changeset stages since it was created (drift
   * state `drifted`); null when that can't be told. `drift` says what moved and what a landing does.
   */
  baseDrifted: boolean | null;
  /** Set when the base's hash changed since the changeset was created, or drift could not be checked. */
  drift?: ChangesetDriftEntry;
  /** What it is for (changeset-purpose.ts): declared, or inferred for an older changeset. */
  purpose: ChangesetPurpose;
  /** For a verification record: the id of the plan it verifies. */
  verifies?: string;
  /** The moves its state allows: a verification record is discarded or kept, never committed. */
  actions: ChangesetAction[];
  /**
   * Set when codebase_extract staged it: the as-built side of a verify (or a keep-as-built
   * catch-up), not a plan.
   */
  asBuilt?: true;
  /** For an as-built changeset, the plan its run was compared with. */
  previousActive?: { id: string; name: string };
  /**
   * Set when it looks left behind (#2452): staged long ago, committed where the base holds it (or on no
   * branch) and never landed, with who staged it and what was read. Evidence for the agent: nothing
   * was decided; `staleNext` on the section says what the moves are.
   */
  stale?: StaleStaged;
}

export type ChangesetsSection =
  | { status: "no-model" }
  | {
      status: "ok";
      active: ChangesetEntry | null;
      /** How many changesets are staged, the active one included; `staged` lists the first. */
      stagedTotal: number;
      /** The changesets still staged, the active one included. */
      staged: ChangesetEntry[];
      /** How many of them are stale (#2452), counted over the whole list; each says so in its `stale`. */
      staleTotal?: number;
      /** What to do about stale ones, said once. */
      staleNext?: string;
      /** Set when `staged` shows only its first entries: where the part shown sits in the whole list. */
      pages?: ShortenedPages;
      /** With `pages`: what is shown, of how many, and the call for the rest. */
      more?: string;
      committed: number;
      /** Verification records whose plan landed: kept in git, not staged work. */
      recorded: number;
      discarded: number;
      /** Set when base drift could not be checked. */
      driftUnknown?: string;
      /**
       * Changeset folders that could not be read (a file with conflict markers, a landed-part record
       * that isn't one): they are in none of the counts or lists here, and say which file to fix.
       */
      unreadable?: { id: string; error: string }[];
      /**
       * Committed or recorded changesets whose folder under documentation-robotics/changesets/ git
       * doesn't track yet (#1367): a landing's files go in the PR with the code, this folder included.
       */
      untracked?: UntrackedChangesets;
      /** The pre-#1218 marker, documentation-robotics/changesets/.active, when it is still on disk or in git. */
      legacyMarker?: LegacyMarkerState;
      /**
       * Plans this branch landed since it left its base, with their kept as-built records (#2101): what a
       * review of the branch's PR reads. Absent when none did, or on a checkout with no base branch.
       */
      landedOnBranch?: LandedOnBranch;
      /** What the base branch changed that the active plan changes too, so that they will conflict (#2349). */
      baseConflicts?: string;
    };

/** A plan landed on this branch and the as-built verification record kept for it, when there is one. */
export interface LandedPlan {
  id: string;
  name: string;
  /** The kept as-built record of its verification (status recorded), the latest one. */
  record?: { id: string; name: string };
}

/** The plans this branch landed since it left its base branch. */
export interface LandedOnBranch {
  /** The base branch (origin's default branch, else origin/main, origin/master, main, master). */
  base: string;
  /** Where the branch left the base: what `codebase_extract since` reads from for its PR. */
  mergeBase: string;
  plans: LandedPlan[];
  /** Set when `base` is a local branch behind its upstream: the shared `sinceWarning` of codebase_extract and codebase_verify (#2546). */
  sinceWarning?: string;
  /** A merge brought model changes in after a plan landed, and what of its text names what the plan deleted (#2634). */
  mergedAfter?: MergedAfterLanding & { mentionsTotal?: number; note: string };
}

/** What landings wrote that git would leave out of the commit (#1367, #2324). */
export interface UntrackedChangesets {
  /** The landed changeset folders git doesn't track, relative to the project root. */
  folders: string[];
  /** The landing records in model/landings/ that are not committed: how many, and the first of them. */
  records?: { total: number; files: string[] };
  /** What it means and what to do. */
  note: string;
}

/** The changesets folder, relative to the project root. */
const CHANGESETS_DIR = "documentation-robotics/changesets";

/** Where the landing records are, relative to the project root. */
const LANDINGS_DIR = "documentation-robotics/model/landings";

/** How many landing records project_status names: an upgrade writes one for every old landing. */
const RECORDS_NAMED = 10;

/** A kept verification or upgrade record: it never lands, so its base index is never committed. */
function isRecord(changeset: Changeset): boolean {
  return changeset.status === "recorded" || (changeset.purpose !== undefined && isRecordPurpose(changeset.purpose));
}

/** The lines of a git listing that are paths under `dir`; git quotes a path with unusual characters. */
function pathsUnder(dir: string, stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim().replace(/^"|"$/g, ""))
    .filter((file) => file.startsWith(`${dir}/`));
}

/**
 * The landing records that are staged, changed or untracked, sorted: a landing's record goes in the
 * commit that lands the changeset. Empty when git can't say.
 */
async function uncommittedLandingRecords(git: GitRunner, projectRoot: string): Promise<string[]> {
  // ls-files and --relative print paths relative to the project root, wherever it sits in the repository
  const [worktree, index] = await Promise.all([
    git(["ls-files", "--others", "--modified", "--deleted", "--exclude-standard", "--", LANDINGS_DIR], projectRoot),
    git(["diff", "--cached", "--name-only", "--relative", "--", LANDINGS_DIR], projectRoot),
  ]);
  return [...new Set([worktree, index].flatMap((result) => (result.ok ? pathsUnder(LANDINGS_DIR, result.stdout) : [])))].sort();
}

/** "a, b, c and 4 more" */
function firstThree(files: string[]): string {
  return `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`;
}

/**
 * Landed (committed or recorded) changesets whose folder git shows as untracked, and landing records
 * not committed: the landing wrote the model but what says it landed would be left out of the commit.
 * Null when there are none, or when git can't say (never a guess). A staged changeset's folder is
 * untracked too, until its PR.
 */
export async function collectUntrackedLandings(
  ctx: Pick<StatusContext, "projectRoot" | "git">,
  changesets: Changeset[]
): Promise<UntrackedChangesets | null> {
  if (!ctx.projectRoot) return null;
  const landedChangesets = changesets.filter((c) => c.status === "committed" || c.status === "recorded");
  const landed = new Set(landedChangesets.map((c) => c.id));
  // A record's index stays out of git by design (#2298, #2303): its untracked base-index.json is not a file to add (#2326).
  const keepsIndexOut = new Set(landedChangesets.filter(isRecord).map((c) => c.id));
  const folders = new Set<string>();
  if (landed.size > 0) {
    // ls-files prints paths relative to the project root, wherever the project sits in the repository
    // (git status prints them from the repository's root).
    const status = await ctx.git(["ls-files", "--others", "--exclude-standard", "--", CHANGESETS_DIR], ctx.projectRoot);
    for (const file of status.ok ? pathsUnder(CHANGESETS_DIR, status.stdout) : []) {
      const [id, ...inside] = file.slice(CHANGESETS_DIR.length + 1).split("/");
      if (!id || !landed.has(id)) continue;
      if (keepsIndexOut.has(id) && inside.join("/") === BASE_INDEX_FILE) continue;
      folders.add(`${CHANGESETS_DIR}/${id}`);
    }
  }
  const records = await uncommittedLandingRecords(ctx.git, ctx.projectRoot);
  const list = [...folders].sort();
  if (list.length === 0 && records.length === 0) return null;
  const said = [
    ...(records.length > 0
      ? [`${records.length} landing record(s) in ${LANDINGS_DIR}/ are not committed (${firstThree(records.map((file) => path.basename(file)))}).`]
      : []),
    ...(list.length > 0 ? [`${list.length} landed changeset folder(s) are not tracked by git (${firstThree(list)}).`] : []),
  ];
  return {
    folders: list,
    ...(records.length > 0 ? { records: { total: records.length, files: records.slice(0, RECORDS_NAMED) } } : {}),
    note: `${said.join(" ")} Commit them with the model files so the PR shows what landed: git add documentation-robotics.`,
  };
}

/**
 * The plans this branch landed since it left its base, from git: a changeset folder added or changed
 * since the merge base (committed, staged or still untracked) whose changeset is a landed plan, each
 * with the latest as-built record that verifies it (#2101). Undefined when there is none, when there is
 * no base branch, or when git can't say. Evidence for the agent: it names what to read, decides nothing.
 */
export async function collectLandedOnBranch(
  ctx: Pick<StatusContext, "projectRoot" | "git">,
  changesets: Changeset[]
): Promise<LandedOnBranch | undefined> {
  const projectRoot = ctx.projectRoot;
  if (!projectRoot || !changesets.some((c) => c.status === "committed")) return undefined;
  const base = baseRef(projectRoot);
  if (!base) return undefined;
  const merge = await ctx.git(["merge-base", "HEAD", base], projectRoot);
  if (!merge.ok || !merge.stdout.trim()) return undefined;
  const mergeBase = merge.stdout.trim();
  const [changed, untracked] = await Promise.all([
    ctx.git(["diff", "--name-only", "--relative", "-z", mergeBase, "--", CHANGESETS_DIR], projectRoot),
    ctx.git(["ls-files", "--others", "--exclude-standard", "-z", "--", CHANGESETS_DIR], projectRoot),
  ]);
  if (!changed.ok || !untracked.ok) return undefined;
  const touched = new Set<string>();
  for (const file of [...splitZ(changed.stdout), ...splitZ(untracked.stdout)]) {
    const [id] = file.startsWith(`${CHANGESETS_DIR}/`) ? file.slice(CHANGESETS_DIR.length + 1).split("/") : [];
    if (id) touched.add(id);
  }
  const plans: LandedPlan[] = [];
  for (const changeset of changesets) {
    if (changeset.status !== "committed" || !touched.has(changeset.id)) continue;
    // A bootstrap or reconcile landing is an as-built record of its own, and an upgrade is never a plan.
    if ((await purposeOf(projectRoot, changeset)).purpose !== "plan") continue;
    const records = changesets
      .filter((other) => other.status === "recorded" && other.verifies === changeset.id)
      .sort((a, b) => b.created.localeCompare(a.created));
    const record = records[0];
    plans.push({ id: changeset.id, name: changeset.name, ...(record ? { record: { id: record.id, name: record.name } } : {}) });
  }
  if (plans.length === 0) return undefined;
  const sinceWarning = baseRefWarning(projectRoot, base);
  const found = await mergedAfterLanding(projectRoot, mergeBase, changesets.filter((c) => plans.some((plan) => plan.id === c.id)));
  return {
    base,
    mergeBase,
    plans,
    ...(sinceWarning ? { sinceWarning } : {}),
    // The note names the first three; the list, the first ten
    ...(found
      ? {
          mergedAfter: {
            ...found,
            mentions: found.mentions.slice(0, RECORDS_NAMED),
            ...(found.mentions.length > RECORDS_NAMED ? { mentionsTotal: found.mentions.length } : {}),
            note: mergedAfterLandingNote(found),
          },
        }
      : {}),
  };
}

/**
 * The active-changeset marker from before #1218, documentation-robotics/changesets/.active, which
 * git tracked: every clone shared it. The marker is per checkout now, in .dr/active-changeset,
 * which git ignores. Reported while the old file is on disk or git still tracks it (#1273).
 */
export interface LegacyMarkerState {
  /** The old marker, relative to the project root. */
  path: string;
  /** Whether the file is in the working tree. */
  onDisk: boolean;
  /** Whether git tracks it (in the index or in HEAD); null when git can't say. */
  tracked: boolean | null;
  /**
   * Whether it decides the active changeset here: it does only while .dr/active-changeset doesn't
   * exist. Once .dr/ has a marker (an empty one means none), the old file is never read.
   */
  inUse: boolean;
  /** The changeset it names, by name when there is one with its id. */
  names?: string;
  /** What it means and what to do, in a sentence or two. */
  note: string;
}

/** The old marker's state, or null when it is neither on disk nor in git (the usual case). */
export async function collectLegacyMarker(
  ctx: Pick<StatusContext, "projectRoot" | "git">,
  nameOf: (id: string) => string | undefined = () => undefined
): Promise<LegacyMarkerState | null> {
  if (!ctx.projectRoot) return null;
  const file = legacyActiveMarkerPath(ctx.projectRoot);
  const onDisk = existsSync(file);
  // The index (a file not yet deleted there) or HEAD (a deletion not yet committed).
  const listed = async (args: string[]): Promise<boolean | null> => {
    const result = await ctx.git(args, ctx.projectRoot!);
    return result.ok ? result.stdout.trim() !== "" : null;
  };
  const inIndex = await listed(["ls-files", "--", LEGACY_ACTIVE_MARKER_RELATIVE]);
  const inHead =
    inIndex === null ? null : await listed(["ls-tree", "--name-only", "HEAD", "--", LEGACY_ACTIVE_MARKER_RELATIVE]);
  const tracked = inIndex === null ? null : inIndex || inHead === true;
  if (!onDisk && !tracked) return null;

  const inUse = onDisk && !existsSync(activeMarkerPath(ctx.projectRoot));
  let id: string | undefined;
  if (onDisk) {
    try {
      id = (await readFile(file)).trim() || undefined;
    } catch {
      // Unreadable: said as on disk, naming nothing.
    }
  }
  const names = id ? nameOf(id) ?? id : undefined;
  const where =
    `${LEGACY_ACTIVE_MARKER_RELATIVE} is the active-changeset marker from before the marker moved to ` +
    `${ACTIVE_MARKER_RELATIVE} (per checkout; git ignores .dr/)`;
  const reads = inUse
    ? ` This checkout has no ${ACTIVE_MARKER_RELATIVE}, so dr still reads the old file` +
      `${names ? `: "${names}" is active because of it` : ""}, and every clone shares it.`
    : onDisk
      ? ` dr no longer reads it here: ${ACTIVE_MARKER_RELATIVE} decides.`
      : "";
  const todo = tracked
    ? onDisk
      ? ` git still tracks it: remove it with git rm ${LEGACY_ACTIVE_MARKER_RELATIVE} and commit the deletion.`
      : " It is gone from this checkout but git still tracks it: commit its deletion " +
        `(git rm ${LEGACY_ACTIVE_MARKER_RELATIVE}).`
    : tracked === null
      ? " git couldn't say whether it tracks it: delete it, and if git tracks it, commit the deletion."
      : " git doesn't track it: delete it.";
  return {
    path: LEGACY_ACTIVE_MARKER_RELATIVE,
    onDisk,
    tracked,
    inUse,
    ...(names ? { names } : {}),
    note: `${where}.${reads}${todo}`,
  };
}

export async function collectChangesets(ctx: StatusContext): Promise<ChangesetsSection> {
  if (!ctx.projectRoot || !ctx.modelDir) return { status: "no-model" };

  const { changesets, unreadable } = await new StagedChangesetStorage(ctx.projectRoot).listWithProblems();
  const activeId = await readActiveChangesetId(ctx.projectRoot);
  const staged = changesets.filter((changeset) => changeset.status === "staged");

  // Drift is read through changeset-drift-status.ts, the answer a commit acts on, against the base
  // model as loaded: one manager for the call, and one read of the base (StagingAreaManager.readBase):
  // the base is indexed and hashed once, in each hash format a staged changeset recorded, however
  // many changesets are checked against it.
  let base: { model: Model; manager: StagingAreaManager; read: BaseRead } | undefined;
  let driftUnknown: string | undefined;
  if (staged.length > 0) {
    try {
      const model = await ctx.model();
      const manager = new StagingAreaManager(model.rootPath, model);
      base = { model, manager, read: await manager.readBase() };
    } catch (error) {
      driftUnknown = `the model could not be loaded: ${getErrorMessage(error)}`;
    }
  }

  const projectRoot = ctx.projectRoot;
  // What stale means is read from git against the base branch; asked of each staged changeset old enough to be one (#2452).
  const baseBranch = staged.length > 0 ? baseRef(projectRoot) : null;
  const readGit: GitReader = async (args) => {
    const result = await ctx.git(args, projectRoot);
    return result.ok ? result.stdout.trim() || null : null;
  };
  const entry = async (changeset: Changeset): Promise<ChangesetEntry> => {
    const { purpose, verifies } = await purposeOf(projectRoot, changeset);
    const asBuilt =
      purpose === "bootstrap" ||
      purpose === "reconcile" ||
      purpose === "verification" ||
      EXTRACTION_MARKER.test(changeset.description ?? "") ||
      (await isExtractionChangeset(projectRoot, changeset.id, changeset.name).catch(() => false));
    const previousActive = asBuilt ? await extractionPreviousActive(projectRoot, changeset.id) : undefined;
    let baseDrifted: boolean | null = null;
    let drift: ChangesetDriftEntry | undefined;
    if (base) {
      // Every staged changeset is checked: with the shared read, one whose base hash still matches
      // costs almost nothing, and a re-baselined one can still overlap the base with a matching hash
      // (a staged change made on older content), which only the check sees.
      const plan = verifies ? changesets.find((other) => other.id === verifies) : undefined;
      const subject = { changeset, purpose, ...(plan ? { plan: { name: plan.name, status: plan.status } } : {}) };
      // The summary classifies; the detail also describes what changed. The check's own description
      // is reused, so the detail costs little more, but it is kept for the active changeset unless
      // all are asked for, to keep the answer small.
      const describe = ctx.describeDrift === "all" || changeset.id === activeId;
      const detail = describe
        ? await driftDetail(base.model, base.manager, subject, { base: base.read })
        : await driftStatus(base.manager, subject, { base: base.read });
      baseDrifted = detail.state === "unknown" ? null : detail.state === "drifted";
      drift = driftEntry(changeset, detail);
    }
    const stale =
      changeset.id === activeId
        ? undefined
        : await staleStagedChangeset(projectRoot, readGit, path.join(projectRoot, CHANGESETS_DIR, changeset.id, "metadata.yaml"), changeset.created, baseBranch);
    return {
      id: changeset.id,
      name: changeset.name,
      changes: countChanges(changeset),
      baseDrifted,
      ...(drift ? { drift } : {}),
      purpose,
      ...(verifies ? { verifies } : {}),
      actions: allowedActions(purpose, changeset.status),
      ...(asBuilt ? { asBuilt: true as const } : {}),
      ...(previousActive ? { previousActive } : {}),
      ...(stale ? { stale } : {}),
    };
  };

  const stagedEntries = await Promise.all(staged.map(entry));
  const staleTotal = stagedEntries.filter((e) => e.stale).length;
  const active = activeId ? changesets.find((changeset) => changeset.id === activeId) : undefined;
  const nameOf = (id: string) => changesets.find((changeset) => changeset.id === id)?.name;
  const legacyMarker = await collectLegacyMarker(ctx, nameOf);
  const untracked = await collectUntrackedLandings(ctx, changesets);
  const landedOnBranch = await collectLandedOnBranch(ctx, changesets);
  // Asked of the plan about to land, the active one: what the base branch changed of what it changes (#2349)
  const plan = active?.status === "staged" && stagedEntries.find((e) => e.id === active.id)?.asBuilt !== true ? active : undefined;
  const conflicts = plan ? planConflictsWithBase(projectRoot, plan) : undefined;
  return {
    status: "ok",
    active: active && active.status === "staged" ? stagedEntries.find((e) => e.id === active.id) ?? null : null,
    stagedTotal: stagedEntries.length,
    staged: stagedEntries,
    ...(staleTotal > 0
      ? { staleTotal, staleNext: `${staleTotal} of the staged changesets ${staleTotal === 1 ? "is" : "are"} stale (project_status with list: "stagedChangesets" lists each with its stale). ${STALE_NEXT_STEP}` }
      : {}),
    committed: changesets.filter((changeset) => changeset.status === "committed").length,
    discarded: changesets.filter((changeset) => changeset.status === "discarded").length,
    recorded: changesets.filter((changeset) => changeset.status === "recorded").length,
    ...(driftUnknown ? { driftUnknown } : {}),
    ...(unreadable.length > 0 ? { unreadable } : {}),
    ...(legacyMarker ? { legacyMarker } : {}),
    ...(untracked ? { untracked } : {}),
    ...(landedOnBranch ? { landedOnBranch } : {}),
    ...(conflicts ? { baseConflicts: baseConflictsWarning(conflicts) } : {}),
  };
}

/** The description codebase_extract gives the changesets it creates. */
const EXTRACTION_MARKER = /Staged by codebase_extract/;

/**
 * The plan codebase_extract compared this one with, from the extraction record
 * (.dr/analyzers/extract/<id>.json, stored as `previousActive`); undefined when it has none.
 */
async function extractionPreviousActive(
  projectRoot: string,
  changesetId: string
): Promise<{ id: string; name: string } | undefined> {
  const record = path.join(projectRoot, ".dr", "analyzers", "extract", `${changesetId.replace(/[^\w.-]/g, "_")}.json`);
  try {
    const stored = JSON.parse(await readFile(record)) as { previousActive?: { id?: unknown; name?: unknown } | null };
    const previous = stored.previousActive;
    if (previous && typeof previous.id === "string") {
      return { id: previous.id, name: typeof previous.name === "string" ? previous.name : previous.id };
    }
  } catch {
    // No record, or one that can't be read: nothing to go on.
  }
  return undefined;
}

async function readActiveChangesetId(projectRoot: string): Promise<string | null> {
  return readActiveMarker(projectRoot);
}

function countChanges(changeset: Changeset): ChangesetEntry["changes"] {
  const { total, byOperation } = countStagedChanges(changeset.changes);
  return { total, ...byOperation };
}

// ---------------------------------------------------------------------------------------------
// code index

/**
 * Which analyzer the section describes. `session`: the active one in .dr/analyzers/session.json,
 * the one codebase_index and codebase_verify use. `first-indexed`: none is active, so the first
 * analyzer with an index.
 */
export type AnalyzerSource = "session" | "first-indexed";

export type CodeIndexSection =
  | { status: "absent"; analyzer: string | null; analyzerSource?: AnalyzerSource; reason: string }
  | {
      /** By the rule the codebase tools use (codebase-shared.ts judgeIndex); unknown when git can't say. */
      status: "fresh" | "fresh-with-uncommitted-edits" | "stale" | "unknown";
      analyzer: string;
      analyzerSource: AnalyzerSource;
      indexedAt: string;
      indexedCommit: string;
      headCommit?: string;
      nodes: number;
      edges: number;
      reason?: string;
      /** Source files changed by commits since the indexed commit. */
      changedSinceIndex?: string[];
      /** How many there are; `changedSinceIndex` lists the first. */
      changedSinceIndexCount?: number;
      /** Source files with uncommitted edits written after the index was taken. */
      uncommittedEdits?: string[];
      /** How many there are; `uncommittedEdits` lists the first. */
      uncommittedEditsCount?: number;
      /** Source files the index read uncommitted whose content has changed since, with no uncommitted change now (#2196). */
      changedSinceRead?: string[];
      /** Changed source files `.cbmignore` leaves out of the index: they don't make it stale (#2239). The first IGNORED_SHOWN. */
      ignoredChanges?: string[];
      /** How many there are. */
      ignoredChangesCount?: number;
      /** The analyzer this dr runs is not the version that built the index (#2396). */
      analyzerMismatch?: { indexedWith: string; installed: string; binary?: string; installedIsOlder: boolean };
      /** For each list shortened here: where the part shown sits in the whole list. */
      pages?: ShortenedPages;
      /** For each shortened list, in one string: what is shown, of how many, and the call that returns the rest. */
      more?: string;
      note?: string;
    };

/** How many of the changed files `.cbmignore` leaves out a status section names; the count is the true one. */
const IGNORED_SHOWN = 10;

/**
 * Reads what `dr analyzer status` reads (.dr/analyzers/), and judges freshness by the rule the
 * codebase tools use: stale when commits since the index changed source files (commits that touch
 * only the model or DR's folders don't count), and fresh-with-uncommitted-edits when uncommitted
 * source edits are newer than the index.
 */
export async function collectCodeIndex(ctx: StatusContext): Promise<CodeIndexSection> {
  const base = ctx.projectRoot ?? ctx.root;
  const session = await readSession(base);
  let analyzer: string | null = session?.active_analyzer ?? null;
  const analyzerSource: AnalyzerSource = analyzer ? "session" : "first-indexed";
  analyzer ??= await firstIndexedAnalyzer(base);
  if (!analyzer) {
    return { status: "absent", analyzer: null, reason: "no code index in .dr/analyzers/" };
  }
  const meta = await readIndexMeta(base, analyzer);
  if (!meta) {
    return {
      status: "absent",
      analyzer,
      analyzerSource,
      reason: `${analyzer}, the active analyzer, has not indexed this codebase`,
    };
  }

  const section = {
    analyzer,
    analyzerSource,
    indexedAt: meta.timestamp,
    indexedCommit: meta.git_head,
    nodes: meta.node_count,
    edges: meta.edge_count,
    ...(meta.analyzer_version ? { analyzerVersion: meta.analyzer_version } : {}),
    ...(analyzerSource === "first-indexed"
      ? { note: `no analyzer is active in .dr/analyzers/session.json; this is ${analyzer}'s index` }
      : {}),
  };
  const codebaseRoot = await codebaseRootOf(ctx);
  if (!(await fileExists(codebaseRoot))) {
    return { status: "unknown", ...section, reason: `the codebase root ${codebaseRoot} does not exist` };
  }
  const head = await ctx.git(["rev-parse", "HEAD"], codebaseRoot);
  if (!head.ok) {
    return {
      status: "unknown",
      ...section,
      reason: head.missing
        ? "git is not installed, and freshness is judged by commit"
        : `${codebaseRoot} has no git HEAD, and freshness is judged by commit`,
    };
  }
  const headCommit = head.stdout.trim();
  // The one rule the codebase tools judge by (judgeIndex), with the analyzer they run (installedAnalyzer).
  const installed = meta.analyzer_version ? await installedAnalyzer(analyzer, { analyzerVersion: ctx.analyzerVersion }) : null;
  const judgement = await judgeIndex(
    { indexedCommit: meta.git_head, indexedAt: meta.timestamp, analyzerVersion: meta.analyzer_version, nodeCount: meta.node_count, joined: meta.joined },
    headCommit,
    indexProbe(await real(codebaseRoot), { git: ctx.git, snapshot: await readWorktreeSnapshot(base, analyzer, meta.timestamp) }),
    installed
  );
  return {
    status: judgement.state,
    ...section,
    headCommit,
    ...(judgement.reason ? { reason: judgement.reason } : {}),
    ...(judgement.committedSince.length > 0
      ? { changedSinceIndex: judgement.committedSince, changedSinceIndexCount: judgement.committedSince.length }
      : {}),
    ...(judgement.editedSince.length > 0
      ? { uncommittedEdits: judgement.editedSince, uncommittedEditsCount: judgement.editedSince.length }
      : {}),
    ...(judgement.changedSinceRead?.length ? { changedSinceRead: judgement.changedSinceRead } : {}),
    ...(judgement.ignoredChanges?.length
      ? { ignoredChanges: judgement.ignoredChanges.slice(0, IGNORED_SHOWN), ignoredChangesCount: judgement.ignoredChanges.length }
      : {}),
    ...(judgement.analyzerMismatch ? { analyzerMismatch: judgement.analyzerMismatch } : {}),
  };
}

/** With no analyzer selected, the first one that has an index. */
async function firstIndexedAnalyzer(base: string): Promise<string | null> {
  let names: string[];
  try {
    const entries = await readdir(path.join(base, ".dr", "analyzers"), { withFileTypes: true });
    names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    if (await fileExists(path.join(base, ".dr", "analyzers", name, "index-meta.json"))) return name;
  }
  return null;
}

/** Where the code lives: the model's codebase root, else the project root. */
async function codebaseRootOf(ctx: StatusContext): Promise<string> {
  const fallback = ctx.projectRoot ?? ctx.root;
  if (!ctx.modelDir) return fallback;
  try {
    return (await ctx.model()).codebaseRoot ?? fallback;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------------------------
// code drift (git only)

/**
 * How many entries of each list project_status shows by default. The call opens every session, so
 * its lists start short. Each number is a default, not a cut-off: the collectors return every
 * list whole, `shortenSections` cuts them for the default answer and says so (the true count
 * beside the list, and a `more` line naming the call for the rest), and `list` pages any of them
 * in full. Verdicts and counts are always computed over the whole lists.
 */
export const LIST_DEFAULTS = {
  stagedChangesets: 10,
  /** The first changed files; changedSourceSummary counts them all per folder and layer (#1251). */
  changedSourceFiles: 5,
  uncommittedSourceFiles: 5,
  /** Element ids per changed file; `elementCount` is the whole count. */
  elementsPerFile: 3,
  unreferencedFiles: 5,
  landedSince: 5,
  changedSinceIndex: 15,
  uncommittedEdits: 15,
  /** The project's checkouts other than this one. */
  otherCheckouts: 10,
  /** Staged plans in the project's other checkouts (#1368). */
  siblingPlans: 10,
  /** The notes on what could not be read in other checkouts: every one, in the full answer (each is one grouped sentence). */
  siblingPlansNotRead: Infinity,
  /** Elements landed plans' as-built records add that are not in the model (#2623). */
  recordedNotInModel: 10,
} as const;

/** The lists `project_status` pages with `list`, `limit` and `offset`. */
export const STATUS_LISTS = [
  "stagedChangesets",
  "changedSourceFiles",
  "uncommittedSourceFiles",
  "unreferencedFiles",
  "landedSince",
  "changedSinceIndex",
  "uncommittedEdits",
  "otherCheckouts",
  "siblingPlans",
  "siblingPlansNotRead",
  "recordedNotInModel",
] as const;
export type StatusList = (typeof STATUS_LISTS)[number];

/**
 * Where a page sits in its list: the shape every paged dr tool answers with (cli/src/mcp/tools/
 * paging.ts, once that helper is on main). `nextOffset` is absent when nothing is left.
 */
export interface ListPage {
  /** How many items the whole list has. */
  total: number;
  /** How many of them this result holds. */
  returned: number;
  offset: number;
  nextOffset?: number;
}

/** The page of `all` that `offset` and `limit` ask for. */
export function pageOf<T>(all: readonly T[], offset: number, limit: number): { items: T[]; page: ListPage } {
  const start = Math.min(offset, all.length);
  const items = all.slice(start, start + limit);
  const end = start + items.length;
  return { items, page: { total: all.length, returned: items.length, offset: start, ...(end < all.length ? { nextOffset: end } : {}) } };
}

/** `page` for each list a section shortened, by list name. */
export type ShortenedPages = Partial<Record<StatusList, ListPage>>;

export interface ChangedSourceFile {
  file: string;
  /** Elements whose source reference names the file (the first few). */
  elements: string[];
  elementCount: number;
  /**
   * The change deleted the file, but the elements above still name it in their source references: a
   * lead to check (the code moved, the element goes, or its reference is stale), never a decision (#2198).
   */
  deleted?: true;
}

/** How many folders a changed-files summary names; `folderCount` is the whole count. */
const SUMMARY_FOLDERS = 5;

/**
 * A list of changed source files in counts, over the whole list, so the status can show its first
 * few files and still say where the change is (#1251).
 */
export interface SourceFileSummary {
  /** The folders with the most changed files, most first: the first few (`folderCount` is the whole count). */
  folders: Array<{ folder: string; files: number }>;
  folderCount: number;
  /** When `folders` shows fewer than `folderCount`: how many, and the call that lists every file. */
  more?: string;
  /** The elements that reference the changed files, counted per layer, each element once. */
  elementsByLayer: Record<string, number>;
}

/**
 * {@link SourceFileSummary} of a whole list of changed files (with every element of each).
 * `listCall` is the call that returns the whole list, named in `more` when folders are left out.
 */
export function sourceFileSummary(entries: readonly ChangedSourceFile[], listCall?: string): SourceFileSummary {
  const folders = new Map<string, number>();
  const elements = new Set<string>();
  for (const entry of entries) {
    const folder = path.posix.dirname(entry.file);
    folders.set(folder, (folders.get(folder) ?? 0) + 1);
    for (const id of entry.elements) elements.add(id);
  }
  const elementsByLayer: Record<string, number> = {};
  for (const id of elements) {
    const layer = id.split(".")[0];
    elementsByLayer[layer] = (elementsByLayer[layer] ?? 0) + 1;
  }
  const most = [...folders.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = most.slice(0, SUMMARY_FOLDERS);
  return {
    folders: shown.map(([folder, files]) => ({ folder, files })),
    folderCount: folders.size,
    ...(listCall && folders.size > shown.length
      ? { more: `folders shows ${shown.length} of ${folders.size}: ${listCall} returns every file.` }
      : {}),
    elementsByLayer,
  };
}

/**
 * Changed files this check cannot judge: no element's source reference names them, so they can
 * never show in `changedSourceFiles`, whatever changed in them.
 */
export interface UnreferencedChanges {
  /** Every changed file outside documentation-robotics/ that no element references. */
  files: number;
  /** Of those, source files the code analyzer reads (not docs, config, vendored or built code). */
  sourceFiles: number;
  /** Of those source files, the ones added since the baseline: code no extraction has read. */
  newSourceFiles: number;
  /** The first few source files, new ones first. Absent when none is a source file. */
  first?: string[];
  /**
   * Changed files no element references that a kept `as: none` rule decides whole (a rule on `files`
   * alone): the project decided they hold no elements, so they are not in the counts above. Counted
   * apart, naming each rule; never hidden or accepted for the agent (#2142).
   */
  excludedByRule?: { files: number; rules: Array<{ rule: string; reason: string; files?: string[]; fileCount?: number }> };
  /**
   * Of the changed source files no element references, those the codebase's `.cbmignore` leaves out
   * of the index (#2239): no extraction reads them, so they are not in `sourceFiles` or
   * `newSourceFiles`. Counted apart and named, never hidden: they stay in `files` and `all`.
   */
  cbmignored?: { files: number; first: string[] };
  /**
   * Changed files no element references that are snapshots, changelog fragments or lockfiles (#2448):
   * written by a tool, not a place the model's elements live, so they are counted apart by kind, not
   * counted in `files` or named in the default answer where they bury the source files to read. Never
   * hidden: the count, the kinds and a few names stay, and `list: "unreferencedFiles"` pages all of
   * them, last.
   */
  generated?: { files: number; byKind: Record<string, number>; first: string[] };
  /**
   * Changed files the committed model has no element for, but the active changeset stages elements that
   * reference (#2524): counted as referenced, so they are in none of the counts above. The count is how
   * many; `changeset` is the one read. Absent with no active changeset, or when it covers none.
   */
  referencedByActiveChangeset?: { changeset: string; files: number };
  /**
   * Every unreferenced file: new source files first, then the other source files, then the rest.
   * Only on the collector's own answer and in the `unreferencedFiles` list; the default answer
   * keeps `first`.
   */
  all?: UnreferencedFile[];
}

export interface UnreferencedFile {
  file: string;
  /** A source file the code analyzer reads. */
  source: boolean;
  /** Added since the baseline. */
  added: boolean;
  /** A source file the codebase's `.cbmignore` leaves out of the index. */
  cbmignored?: true;
  /** A snapshot, changelog fragment or lockfile (#2448): last in the list, counted apart in the answer's `generated`. */
  generated?: string;
}

export type CodeDriftSection =
  | { status: "no-model" }
  | {
      /**
       * unknown: drift could not be measured, so nothing here says the model is in step. Besides
       * git failures, that is the case when the history the count starts from is not in this
       * repository and no referenced file is seen to have changed: `incompleteHistory` says which.
       */
      status: "no-git" | "unknown";
      reason: string;
      /**
       * missing-code-commit: the as-built landing read a code commit this repository doesn't have
       * (a shallow clone, a branch never fetched, a commit squashed away). shallow-clone: the commit
       * the count would start from is where this clone's history was cut.
       */
      incompleteHistory?: "missing-code-commit" | "shallow-clone";
      /** With incompleteHistory: the as-built landing whose baseline can't be reached. */
      reconciledBy?: { changeset: string; changesetId: string; landedAt: string; codeCommit?: string };
      /** Whether this repository is a shallow clone. */
      shallow?: true;
    }
  | {
      /**
       * drift: files the model references changed since `countedFrom`. in-step: none did (files
       * no element references may still have changed: `unreferenced`). unlinked: no element has a
       * source reference, so changed code can't be tied to the model.
       */
      status: "drift" | "in-step" | "unlinked";
      /**
       * The commit that brought the model to its reconciled state. Only an as-built landing
       * reconciles the model with the code: the commit that brought in the manifest's `reconciled`
       * stamp, which landing a bootstrap or reconcile changeset from codebase_extract writes. A
       * landed plan, a hand edit or a spec migration doesn't. A model with no stamp falls back to
       * the last commit to documentation-robotics/model/ that isn't a spec migration (one whose
       * manifest.yaml diff changes `spec_version`).
       */
      modelCommit: CommitInfo;
      /**
       * The commit drift is counted from, and the `since` for codebase_extract. With an as-built
       * landing it is the code commit that landing's extraction read (`reconciledBy.codeCommit`),
       * which is older than `modelCommit` when code merged between the extraction and the model's
       * commit (#1195); `modelCommit` when the stamp names no code commit or the repository
       * doesn't have it.
       */
      countedFrom: CommitInfo;
      /**
       * Which rule chose `modelCommit`: last-reconciling-commit (the last as-built landing),
       * else, for a model with no stamp, last-non-migration-commit, or last-model-commit when every
       * recent model commit is a migration or the migrations couldn't be told apart (`note` says).
       */
      basis: "last-reconciling-commit" | "last-non-migration-commit" | "last-model-commit";
      /** The rule in a sentence: where drift is counted from, why, and what moves that baseline. Left out of the compact answer (#2109). */
      rule?: string;
      /**
       * Set when the count could not start where it should (see the unknown variant): what is
       * listed changed for certain, but code that changed before `countedFrom` is not counted, so
       * a `since` run from `countedFrom` would leave it unchecked.
       */
      incompleteHistory?: "missing-code-commit" | "shallow-clone";
      /** Whether this repository is a shallow clone. */
      shallow?: true;
      /** With basis last-reconciling-commit: the as-built landing, from the manifest's stamp. */
      reconciledBy?: { changeset: string; changesetId: string; landedAt: string; codeCommit?: string };
      /**
       * With basis last-reconciling-commit: how many changesets landed after that as-built landing,
       * and their names, latest first. None of them moved the baseline (one that had would be `reconciledBy`).
       */
      landedSince?: { count: number; changesets: string[] };
      /**
       * An as-built landing in the working tree that isn't committed yet (the manifest's stamp
       * differs from HEAD's): drift counts from it once documentation-robotics/ is committed.
       */
      uncommittedReconciliation?: { changeset: string; changesetId: string; landedAt: string };
      /** The last commit that touched documentation-robotics/model/, when newer than `modelCommit`. */
      lastModelCommit?: CommitInfo;
      note?: string;
      /** Commits since `countedFrom` that changed files outside documentation-robotics/. */
      commitsSince: number;
      /** Files changed since `countedFrom`, outside documentation-robotics/. */
      filesChangedSince: number;
      /** How many of those the model's elements reference as source files; `changedSourceFiles` lists the first. */
      referencedFilesChanged: number;
      /**
       * Of the referenced files that changed (committed or uncommitted), how many the change deleted
       * while elements still name them (#2198); each is marked `deleted` in its list. Absent when none.
       */
      referencedFilesDeleted?: number;
      /** Referenced source files that changed, with the elements that reference each. */
      changedSourceFiles: ChangedSourceFile[];
      /** The whole of `changedSourceFiles` counted per folder and per layer; absent when it is empty. */
      changedSourceSummary?: SourceFileSummary;
      /** The rest: changed files no element references. Absent when there are none. */
      unreferenced?: UnreferencedChanges;
      /**
       * Referenced files that changed since `countedFrom` but are not counted as drift: a verified, landed
       * plan's as-built record (a kept verification record) names them and they are unchanged since the code
       * it read. Absent when there are none. Listed for the agent to check, never counted as missing.
       */
      coveredByVerifiedPlans?: CoveredByVerifiedPlans;
      /**
       * Elements that landed plans' as-built records add and the model doesn't have (#2623): evidence for the agent to
       * read. A file with one whose code it still holds is not covered by any plan. Absent when there are none.
       */
      recordedNotInModel?: RecordedNotInModelSection;
      /** Manifests (package.json, plugin.json) whose change only moves their version (#2624): not drift. Absent when none. */
      versionOnly?: { files: number; first?: string[] };
      /**
       * On a branch that left its base after the count starts (#2379): how much of the drift is the
       * branch's own, which its PR can clear (codebase_extract since the base, verified, landed), and how
       * much came before the base, which only a reconcile on the base branch clears. Absent on the base
       * branch itself, or when the branch left its base before the count starts (then all of it is its own).
       */
      branch?: BranchDrift;
      /** How many referenced source files have uncommitted changes; `uncommittedSourceFiles` lists the first. */
      referencedFilesUncommitted: number;
      /** Referenced source files with uncommitted changes. */
      uncommittedSourceFiles: ChangedSourceFile[];
      /** The whole of `uncommittedSourceFiles` counted per folder and per layer; absent when it is empty. */
      uncommittedSourceSummary?: SourceFileSummary;
      /** Whether documentation-robotics/model/ itself has uncommitted changes. */
      modelUncommitted: boolean;
      /** How many distinct source files the model references. */
      referencedFiles: number;
      /** Set when a list here shows only its first entries; `more` names the call for the rest of each. */
      truncated?: boolean;
      /** For each list shortened here: where the part shown sits in the whole list. */
      pages?: ShortenedPages;
      /** For each shortened list, in one string: what is shown, of how many, and the call that returns the rest. */
      more?: string;
    };

export async function collectCodeDrift(ctx: StatusContext): Promise<CodeDriftSection> {
  if (!ctx.projectRoot || !ctx.modelDir) return { status: "no-model" };
  const projectRoot = await real(ctx.projectRoot);
  const modelDir = await real(ctx.modelDir);

  const repo = await gitTopLevel(ctx.git, projectRoot);
  if ("reason" in repo) return { status: "no-git", reason: repo.reason };

  const modelPathspec = path.relative(repo.top, modelDir) || ".";
  const last = await ctx.git(["log", "-1", "--format=%H%x00%cI%x00%s", "--", modelPathspec], repo.top);
  if (!last.ok) return { status: "unknown", reason: `git log failed: ${last.error}` };
  const lastModelCommit = parseCommitLine(last.stdout.trim());
  if (!lastModelCommit) {
    return { status: "unknown", reason: "documentation-robotics/model/ has never been committed" };
  }
  let model: Model;
  try {
    model = await ctx.model();
  } catch (error) {
    return { status: "unknown", reason: `the model could not be loaded: ${getErrorMessage(error)}` };
  }

  // The baseline: the commit that brought in the last as-built landing (the manifest's
  // `reconciled` stamp at HEAD). Only that reconciles the model with the code; a landed plan or a
  // hand edit doesn't. A model with no stamp falls back to the earlier rule.
  let reconciling: Awaited<ReturnType<typeof lastReconcilingCommit>>;
  try {
    reconciling = await lastReconcilingCommit(ctx.git, repo.top, modelPathspec);
  } catch (error) {
    reconciling = { stamp: null, error: getErrorMessage(error) };
  }
  const reconcilingCommit = "commit" in reconciling ? reconciling.commit : null;
  const headStamp = "stamp" in reconciling ? reconciling.stamp : null;
  // The working tree's stamp, when an as-built landing isn't committed yet.
  const worktreeStamp = model.manifest.reconciled;
  // Not when HEAD's stamp couldn't be read: the working tree's would then look uncommitted when it isn't.
  const uncommittedReconciliation =
    !("error" in reconciling) && worktreeStamp && worktreeStamp.changeset_id !== headStamp?.changeset_id
      ? { changeset: worktreeStamp.changeset, changesetId: worktreeStamp.changeset_id, landedAt: worktreeStamp.landed_at }
      : undefined;
  const uncommittedNote = uncommittedReconciliation
    ? `The as-built landing "${uncommittedReconciliation.changeset}" isn't committed yet: commit documentation-robotics/ and drift is counted from that commit.`
    : undefined;

  let baseline: CommitInfo;
  let basis: "last-reconciling-commit" | "last-non-migration-commit" | "last-model-commit";
  let baselineNote: string | undefined;
  if (reconcilingCommit && headStamp) {
    // What later model commits are (landed plans, by name) is in `landedSince` and `lastModelCommit`.
    baseline = reconcilingCommit;
    basis = "last-reconciling-commit";
  } else {
    // No as-built landing recorded (an older model, or one that grew plan by plan): the last
    // model commit that isn't a spec migration. A failure here falls back to the last model commit
    // and says so, rather than blanking the section.
    let found: Awaited<ReturnType<typeof lastNonMigrationCommit>>;
    try {
      found = await lastNonMigrationCommit(ctx.git, repo.top, modelPathspec);
    } catch (error) {
      found = { error: getErrorMessage(error) };
    }
    baseline = "error" in found ? lastModelCommit : (found.commit ?? lastModelCommit);
    basis = "error" in found || !found.commit ? "last-model-commit" : "last-non-migration-commit";
    const stampLost =
      headStamp && "error" in reconciling
        ? `The manifest records the as-built landing "${headStamp.changeset}", but its commit could not be found (${reconciling.error}), so the earlier rule applies. `
        : headStamp
          ? `The manifest records the as-built landing "${headStamp.changeset}", but no commit in this history brought it in (a shallow clone?), so the earlier rule applies. `
          : "";
    baselineNote =
      "error" in found
        ? `${stampLost}Could not tell spec-migration commits apart (${found.error}), so drift is counted from the last model commit, which may be a migration.`
        : !found.commit
          ? `${stampLost}The last ${found.skipped.length} model commits are all spec migrations, so drift is counted from the last model commit.`
          : lastModelCommit.sha !== baseline.sha
            ? `${stampLost}Later model commits (the last: ${lastModelCommit.sha.slice(0, 7)} "${lastModelCommit.subject}") migrated the ` +
              "model to a new spec version, which doesn't check it against the code; drift is counted from the last commit before them. " +
              "Any other model edits made in those commits don't reset drift either."
            : stampLost
              ? stampLost.trim()
              : undefined;
  }
  // Extracted elements but no stamp, and no landed plan to explain them: the bootstrap was modelled
  // by hand, or landed before landings were stamped. Say so, or the earlier rule applies silently.
  // Not when HEAD's stamp couldn't be read: the project may well have one.
  const unstampedNote =
    !("error" in reconciling) && !headStamp && !uncommittedReconciliation
      ? await unexplainedExtractionNote(projectRoot, model)
      : undefined;
  if (unstampedNote) baselineNote = baselineNote ? `${baselineNote} ${unstampedNote}` : unstampedNote;
  if (uncommittedNote) baselineNote = baselineNote ? `${baselineNote} ${uncommittedNote}` : uncommittedNote;
  const { sha, date, subject } = baseline;

  const codebaseRoot = await real(model.codebaseRoot ?? projectRoot);
  const codeRepo = await gitTopLevel(ctx.git, codebaseRoot);
  if ("reason" in codeRepo || codeRepo.top !== repo.top) {
    return {
      status: "unknown",
      reason: `the code (${codebaseRoot}) is not in the model's git repository, so commits since the model changed can't be compared`,
    };
  }

  // Where drift is counted from. An as-built landing describes the code its extraction read, and
  // the model is committed later: after a review, on a branch that is then rebased or merged. Code
  // that merged in between is in the model's commit but not in the model (#1195), so the count
  // starts at the extraction's commit when the repository has it. The trees are compared, so it
  // need not be an ancestor of HEAD (a squash merge or a rebase leaves it off the branch).
  const reconciled = basis === "last-reconciling-commit" ? headStamp : null;
  const short = (commit: string) => commit.slice(0, 7);
  let countedFrom: CommitInfo = baseline;
  let rule: string;
  // Set when the history the count should start from is not in this repository.
  let incomplete: "missing-code-commit" | "shallow-clone" | undefined;
  if (reconciled) {
    const moves =
      "Only landing a bootstrap or reconcile changeset (one codebase_extract makes) moves it; a landed plan does not, verified or not. " +
      "The files a verified, landed plan's kept as-built record names or its landing brought in, unchanged since the plan landed (or since the code the record read), are not counted, " +
      "unless an element the record adds on the file never reached the model while its symbol is in the file (recordedNotInModel lists those, #2623), " +
      "and neither is a commit that changed only such files or files drift doesn't read (docs, config, generated files): coveredByVerifiedPlans lists them for you to check (#2447). " +
      "A package.json or plugin.json change that only moves its version is not counted (versionOnly).";
    // The one drift rule (core/drift-rule.ts, shared with the CI check): count from the commit the extraction
    // read when this repository has it, else from the commit the stamp names for CI (#2079, #2352).
    // A manifest value goes to git as a revision only when it looks like a commit id.
    const candidates = driftBaselineCandidates(reconciled).filter((c) => COMMIT_ID.test(c));
    const code = driftBaselineCandidates(reconciled)[0];
    let codeCommit: CommitInfo | null = null;
    for (const candidate of candidates) {
      codeCommit = parseCommitLine(
        await ctx.git(["log", "-1", "--format=%H%x00%cI%x00%s", `${candidate}^{commit}`], repo.top).then((r) => (r.ok ? r.stdout.trim() : ""))
      );
      if (codeCommit) break;
    }
    if (codeCommit) {
      countedFrom = codeCommit;
      // Extraction reads the working tree but the stamp names HEAD, so a file that was uncommitted
      // then and committed with the model can't be told from one that merged in between.
      rule =
        `Counted from ${short(codeCommit.sha)}, the code the as-built landing "${reconciled.changeset}" read` +
        `${
          codeCommit.sha !== sha
            ? ` (the model was committed later, in ${short(sha)}; files committed between the two count as changed, ` +
              "including any the extraction read before they were committed)"
            : ""
        }. ${moves}`;
    } else {
      // The count can only start later than it should: what it finds is drift, but finding nothing proves nothing.
      if (code) incomplete = "missing-code-commit";
      const why = code
        ? `: the code commit it read (${short(code)}) is not in this repository, so code that merged between the two is not counted`
        : " (it recorded no code commit)";
      rule = `Counted from ${short(sha)}, the commit that brought in the as-built landing "${reconciled.changeset}"${why}. ${moves}`;
    }
  } else if (basis === "last-non-migration-commit") {
    rule =
      `No as-built landing is recorded, so drift is counted from the last model commit that is not a spec migration (${short(sha)}). ` +
      "Any commit to the model moves it, though none of them checks the model against the code; landing a bootstrap or " +
      "reconcile changeset (one codebase_extract makes) records a baseline that only such a landing moves.";
  } else {
    rule =
      `No as-built landing is recorded, so drift is counted from the last model commit (${short(sha)}), which may be a spec ` +
      "migration (note says why). Any commit to the model moves it.";
  }
  const from = countedFrom.sha;

  // A shallow clone's history stops at a commit that looks like the one that created everything:
  // a baseline found by walking history (not the stamp's code commit, which is compared tree to
  // tree) may be that cut, not the commit that really brought the model in.
  const shallow = await ctx
    .git(["rev-parse", "--is-shallow-repository"], repo.top)
    .then((result) => result.ok && result.stdout.trim() === "true");
  if (shallow && !incomplete && from === sha) {
    const parents = await ctx.git(["log", "-1", "--format=%P", sha], repo.top);
    if (parents.ok && parents.stdout.trim() === "") incomplete = "shallow-clone";
  }

  // Source references are relative to the codebase root; git names files from the top of the repo.
  const toPosix = (p: string) => p.split(path.sep).join("/");
  const prefix = toPosix(path.relative(repo.top, codebaseRoot));
  const drDir = toPosix(path.relative(repo.top, path.join(projectRoot, "documentation-robotics")));

  const [countResult, diffResult, uncommittedResult, modelStatus] = await Promise.all([
    // Commits that changed code, each with its files: one that only lands or edits the model is not code drift (#2447).
    ctx.git(driftLogArgs(from, "HEAD", [".", `:(exclude)${drDir}`]), repo.top),
    // --no-renames: a rename lists both paths, so a reference to the old path still counts.
    ctx.git(["diff", "--name-status", "--no-renames", "-z", from, "HEAD"], repo.top),
    ctx.git(["diff", "--name-status", "--no-renames", "-z", "HEAD"], repo.top),
    ctx.git(["status", "--porcelain", "--", modelPathspec], repo.top),
  ]);
  if (!countResult.ok) return { status: "unknown", reason: `git log failed: ${countResult.error}` };
  if (!diffResult.ok) return { status: "unknown", reason: `git diff failed: ${diffResult.error}` };
  if (!uncommittedResult.ok) return { status: "unknown", reason: `git diff failed: ${uncommittedResult.error}` };

  const referenced = referencedSourceFiles(model, prefix);
  const outsideDr = (file: string) => !file.startsWith(`${drDir}/`);
  const driftGit = driftGitAt(ctx.git, repo.top);
  // A manifest that only moved its version (a release) is not drift, committed or not (#2624): said apart, in versionOnly.
  const allChanged = parseNameStatus(diffResult.stdout).filter((entry) => outsideDr(entry.file));
  const versionOnly = await versionOnlyFiles(driftGit, from, "HEAD", allChanged.map((entry) => entry.file));
  const changedEntries = allChanged.filter((entry) => !versionOnly.has(entry.file));
  const uncommitted: NameStatusEntry[] = [];
  for (const entry of parseNameStatus(uncommittedResult.stdout).filter((e) => outsideDr(e.file))) {
    if (!(await uncommittedVersionBump(driftGit, repo.top, entry.file))) {
      uncommitted.push(entry);
      versionOnly.delete(entry.file); // counted, so not said to be out of the count too
    } else if (!changedEntries.some((changed) => changed.file === entry.file)) versionOnly.add(entry.file);
  }

  const matchedAll = matchReferenced(changedEntries, referenced);
  // A file a verified, landed plan covers, unchanged since it landed or since the code its record read, is not drift (#2025, #2447).
  const {
    covered: verified,
    reached,
    recordedNotInModel,
  } = await verifiedPlanCoverage(ctx.git, repo.top, projectRoot, prefix, from, changedEntries.map((entry) => entry.file), modelIndex(model, prefix));
  const matched = matchedAll.filter((entry) => !verified.has(entry.file));
  const matchedUncommitted = matchReferenced(uncommitted, referenced);
  // Files a kept `as: none` rule decides whole are not unreferenced: the project decided they hold no
  // elements. Counted apart, naming the rule, never hidden (#2142).
  const ruleExcluded = await wholeFileNoneRules(projectRoot, prefix);
  // Paths here are from the repository top; .cbmignore reads them from the codebase root.
  const notIndexed = (files: string[]): ReadonlySet<string> => {
    const local = files.map((file) => (prefix ? file.slice(prefix.length + 1) : file));
    const ignored = cbmIgnored(codebaseRoot, local);
    return new Set([...ignored].map((file) => (prefix ? `${prefix}/${file}` : file)));
  };
  // A file the active changeset stages elements for is referenced as the changeset leaves the model (#2524).
  // Only this count reads it: the drift above stays on the committed model, which is what the baseline compares.
  const staged = await stagedReferencedSourceFiles(model, prefix);
  const isStagedOnly = (file: string) => !!staged && !referenced.has(file) && staged.referenced.has(file);
  const stagedOnly = changedEntries.filter((entry) => isStagedOnly(entry.file));
  const unreferencedBase = unreferencedChanges(
    changedEntries.filter((entry) => !isStagedOnly(entry.file)),
    referenced,
    prefix,
    ruleExcluded,
    notIndexed
  );
  const unreferenced =
    unreferencedBase && staged && stagedOnly.length > 0
      ? { ...unreferencedBase, referencedByActiveChangeset: { changeset: staged.changeset, files: stagedOnly.length } }
      : unreferencedBase;
  const landedSince = reconciled ? landedSinceReconciliation(model, reconciled, uncommittedReconciliation) : undefined;
  const reconciledBy = reconciled
    ? {
        changeset: reconciled.changeset,
        changesetId: reconciled.changeset_id,
        landedAt: reconciled.landed_at,
        ...((reconciled.read_commit ?? reconciled.code_commit) ? { codeCommit: (reconciled.read_commit ?? reconciled.code_commit)! } : {}),
      }
    : undefined;

  // With the start of the count out of reach, changed files that are seen are still drift (and
  // `rule` says more may be hidden). Seeing none is not "in step": it is unknown.
  if (incomplete && referenced.size > 0 && matched.length + matchedUncommitted.length === 0) {
    const reason =
      incomplete === "missing-code-commit"
        ? `the as-built landing "${reconciled?.changeset}" read code commit ${short(reconciled?.read_commit ?? reconciled?.code_commit ?? "")}, which this repository ` +
          `doesn't have${shallow ? " (it is a shallow clone)" : " (a branch that was not fetched, or a commit squashed or rebased away)"}, ` +
          `so what changed since can't be counted; nothing changed since ${short(sha)}, the earliest commit that can be compared`
        : `this repository is a shallow clone and its history stops at ${short(sha)}, so the commit drift should be counted from can't be found`;
    return {
      status: "unknown",
      reason,
      incompleteHistory: incomplete,
      ...(reconciledBy ? { reconciledBy } : {}),
      ...(shallow ? { shallow: true as const } : {}),
    };
  }
  if (incomplete === "shallow-clone") {
    rule += ` This repository is a shallow clone whose history stops at ${short(sha)}, so changes before it are not counted.`;
  }
  // The commits that changed a file drift still counts (core/drift-rule.ts, #2447): a referenced file no plan covers, or
  // an unreferenced source file the index reads. One that changed only covered files, docs or config doesn't count.
  const counted = new Set<string>([
    ...matched.map((entry) => entry.file),
    ...(unreferenced?.all ?? []).filter((entry) => entry.source && !entry.cbmignored && !verified.has(entry.file)).map((entry) => entry.file),
    // A file only the active changeset references is still drift: the count stays on the committed model (#2524).
    ...stagedOnly.filter((entry) => !verified.has(entry.file)).map((entry) => entry.file),
  ]);
  const allCommits = await withoutVersionBumps(driftGit, parseDriftLog(countResult.stdout), from, "HEAD");
  const countedCommits = await countDriftCommits(driftGit, allCommits, counted, reached, from);
  const commitsSince = countedCommits.length;
  const coveredCommits = allCommits.length - commitsSince;
  const deletedReferenced = [...matched, ...matchedUncommitted].filter((entry) => entry.deleted).length;
  const drifted = matched.length + matchedUncommitted.length > 0;
  const branch =
    drifted && !incomplete
      ? await branchDrift(ctx.git, repo.top, { from, matched, uncommitted: matchedUncommitted.length, counted: countedCommits }).catch(() => undefined)
      : undefined;

  return {
    status:
      referenced.size === 0 ? "unlinked" : matched.length + matchedUncommitted.length > 0 ? "drift" : "in-step",
    modelCommit: { sha, date, subject },
    countedFrom,
    basis,
    rule,
    ...(incomplete ? { incompleteHistory: incomplete } : {}),
    ...(shallow ? { shallow: true as const } : {}),
    ...(reconciledBy ? { reconciledBy } : {}),
    ...(landedSince ? { landedSince } : {}),
    ...(uncommittedReconciliation ? { uncommittedReconciliation } : {}),
    ...(lastModelCommit.sha !== sha ? { lastModelCommit } : {}),
    ...(baselineNote ? { note: baselineNote } : {}),
    commitsSince,
    filesChangedSince: allChanged.length,
    referencedFilesChanged: matched.length,
    ...(deletedReferenced > 0 ? { referencedFilesDeleted: deletedReferenced } : {}),
    changedSourceFiles: matched,
    ...(unreferenced ? { unreferenced } : {}),
    ...(verified.size > 0 || coveredCommits > 0 ? { coveredByVerifiedPlans: coveredByPlans(verified, coveredCommits) } : {}),
    ...(recordedNotInModel.length > 0
      ? {
          recordedNotInModel: {
            elements: new Set(recordedNotInModel.map((entry) => entry.id)).size,
            files: new Set(recordedNotInModel.map((entry) => entry.file)).size,
            filesNotCredited: filesNotCredited(recordedNotInModel).size,
            all: recordedNotInModel,
          },
        }
      : {}),
    ...(versionOnly.size > 0 ? { versionOnly: { files: versionOnly.size, first: [...versionOnly].slice(0, 5) } } : {}),
    ...(branch ? { branch } : {}),
    referencedFilesUncommitted: matchedUncommitted.length,
    uncommittedSourceFiles: matchedUncommitted,
    modelUncommitted: modelStatus.ok && modelStatus.stdout.trim().length > 0,
    referencedFiles: referenced.size,
  };
}

/** The drift on a branch, split at the commit where it left its base (#2379). */
export interface BranchDrift {
  /** The base branch: origin's default branch, else origin/main, origin/master, main, master (as landings stamp). */
  base: string;
  /** Where HEAD left the base: what `codebase_extract since` reads from for this branch's PR. */
  mergeBase: string;
  /** Set when `base` is a local branch behind its upstream, so `mergeBase` reaches back past work the upstream has: the shared `sinceWarning` of codebase_extract and codebase_verify (#2546). */
  sinceWarning?: string;
  /** The branch's own part: referenced files changed on the branch (committed, plus uncommitted edits) and its code commits. */
  sinceBase: { referencedFilesChanged: number; referencedFilesUncommitted: number; commits: number; files: string[] };
  /** The part from before the base: referenced files changed only between the count's start and the base, and those commits. */
  beforeBase: { referencedFilesChanged: number; commits: number };
}

/**
 * How the drift splits at the commit where this branch left its base (#2379); undefined on the base
 * branch, when no base branch is found, or when the branch left the base at or before the count's start.
 */
export async function branchDrift(
  git: GitRunner,
  top: string,
  options: { from: string; matched: ChangedSourceFile[]; uncommitted: number; counted: DriftCommit[] }
): Promise<BranchDrift | undefined> {
  let base: string | undefined;
  const originHead = await git(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], top);
  for (const ref of [originHead.ok ? originHead.stdout.trim() : "", "origin/main", "origin/master", "main", "master"]) {
    if (!ref) continue;
    if ((await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`], top)).ok) {
      base = ref;
      break;
    }
  }
  if (!base) return undefined;
  // On the base branch itself (a local main ahead of origin/main): its commits are no branch's own.
  const current = await git(["symbolic-ref", "-q", "--short", "HEAD"], top);
  if (current.ok && current.stdout.trim() === base.replace(/^origin\//, "")) return undefined;
  const [mergeBaseResult, headResult] = await Promise.all([git(["merge-base", "HEAD", base], top), git(["rev-parse", "HEAD"], top)]);
  if (!mergeBaseResult.ok || !headResult.ok) return undefined;
  const mergeBase = mergeBaseResult.stdout.trim();
  // On the base branch (or behind it): nothing is a branch's own.
  if (!mergeBase || mergeBase === headResult.stdout.trim()) return undefined;
  // The branch left its base at or before the count's start: the whole drift is its own, said as it is.
  if ((await git(["merge-base", "--is-ancestor", mergeBase, options.from], top)).ok) return undefined;
  const [diff, count] = await Promise.all([
    git(["diff", "--name-only", "--no-renames", "-z", mergeBase, "HEAD"], top),
    git(["rev-list", `${mergeBase}..HEAD`], top),
  ]);
  if (!diff.ok || !count.ok) return undefined;
  const onBranch = new Set(splitZ(diff.stdout));
  const own = options.matched.filter((entry) => onBranch.has(entry.file));
  // The branch's own drift commits: the counted ones (core/drift-rule.ts) the branch made since it left its base.
  const onBranchCommits = new Set(count.stdout.split("\n").map((line) => line.trim()).filter(Boolean));
  const commits = options.counted.filter((commit) => onBranchCommits.has(commit.sha)).length;
  const sinceWarning = baseRefWarning(top, base);
  return {
    base,
    mergeBase,
    ...(sinceWarning ? { sinceWarning } : {}),
    sinceBase: {
      referencedFilesChanged: own.length,
      referencedFilesUncommitted: options.uncommitted,
      commits,
      files: own.slice(0, 10).map((entry) => entry.file),
    },
    beforeBase: {
      referencedFilesChanged: options.matched.length - own.length,
      commits: Math.max(0, options.counted.length - commits),
    },
  };
}

/** A full or abbreviated commit id, and nothing git could read as an option or a range. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;

/** `git diff --name-status -z` output (`M\0path\0A\0path\0`) as entries; `added` for a new file. */
function parseNameStatus(stdout: string): NameStatusEntry[] {
  const parts = splitZ(stdout);
  const entries: NameStatusEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    entries.push({ file: parts[i + 1], added: parts[i].startsWith("A"), deleted: parts[i].startsWith("D") });
  }
  return entries;
}

/** One file of a `git diff --name-status`: added since the baseline, or deleted. */
interface NameStatusEntry {
  file: string;
  added: boolean;
  deleted: boolean;
}

/** How many names of generated files an answer shows; the counts are of every one. */
const GENERATED_SHOWN = 3;

/**
 * What tools write rather than people: test snapshots, changelog fragments and lockfiles (#2448). A path
 * is one by where it sits or what it is called, never by reading it; nothing here says what an element
 * could or couldn't be: the files are counted apart, and the agent can still read them.
 */
const GENERATED_FILES: ReadonlyArray<{ kind: string; test: RegExp }> = [
  {
    kind: "lockfile",
    test: /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|Podfile\.lock|Pipfile\.lock|poetry\.lock|uv\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|flake\.lock|gradle\.lockfile)$/,
  },
  { kind: "changelog-fragment", test: /(^|\/)(changelog\.d|changes\.d|newsfragments|\.changeset)\/[^/]+$/ },
  { kind: "snapshot", test: /(^|\/)(__[a-z_]*snapshots__|[^/]+-snapshots)\/|\.snap$/ },
];

/** The kind of generated file a changed path is (snapshot, changelog-fragment, lockfile), or undefined. */
export function generatedFileKind(file: string): string | undefined {
  const posix = file.replace(/\\/g, "/");
  return GENERATED_FILES.find((entry) => entry.test.test(posix))?.kind;
}

function generatedSummary(files: ReadonlyMap<string, string>): NonNullable<UnreferencedChanges["generated"]> {
  const byKind: Record<string, number> = {};
  for (const kind of files.values()) byKind[kind] = (byKind[kind] ?? 0) + 1;
  return { files: files.size, byKind, first: [...files.keys()].slice(0, GENERATED_SHOWN) };
}

/**
 * The changed files no element references, counted: the check ties code to the model through
 * source references only, so these can't show as drift. Undefined when every changed file is
 * referenced.
 */
function unreferencedChanges(
  changed: Array<{ file: string; added: boolean }>,
  referenced: Map<string, string[]>,
  prefix: string,
  excludedBy: (file: string) => { rule: string; reason: string } | undefined = () => undefined,
  notIndexed: (files: string[]) => ReadonlySet<string> = () => new Set()
): UnreferencedChanges | undefined {
  const referencedOrNot = changed.filter((entry) => !referenced.has(entry.file));
  // Snapshots, changelog fragments and lockfiles are counted apart, whatever else is said of them (#2448).
  const generatedFiles = new Map<string, string>();
  for (const entry of referencedOrNot) {
    const kind = generatedFileKind(entry.file);
    if (kind) generatedFiles.set(entry.file, kind);
  }
  const generated = generatedFiles.size > 0 ? generatedSummary(generatedFiles) : undefined;
  const unmatched = referencedOrNot.filter((entry) => !generatedFiles.has(entry.file));
  const byRule = new Map<string, { rule: string; reason: string; files: string[] }>();
  const rest: typeof unmatched = [];
  for (const entry of unmatched) {
    const decided = excludedBy(entry.file);
    if (!decided) {
      rest.push(entry);
      continue;
    }
    const group = byRule.get(decided.rule) ?? { ...decided, files: [] };
    group.files.push(entry.file);
    byRule.set(decided.rule, group);
  }
  const excludedByRule =
    byRule.size > 0
      ? { files: [...byRule.values()].reduce((n, g) => n + g.files.length, 0), rules: [...byRule.values()] }
      : undefined;
  if (rest.length === 0 && !excludedByRule && !generated) return undefined;
  // isIndexedSource reads a path from the codebase root; a file outside it is not the model's code.
  const anySource = rest.filter((entry) => {
    if (!prefix) return isIndexedSource(entry.file);
    return entry.file.startsWith(`${prefix}/`) && isIndexedSource(entry.file.slice(prefix.length + 1));
  });
  // Source files .cbmignore leaves out of the index: counted apart, never as code to model (#2239).
  const ignored = notIndexed(anySource.map((entry) => entry.file));
  const source = anySource.filter((entry) => !ignored.has(entry.file));
  const sourceFiles = new Set(source.map((entry) => entry.file));
  const added = source.filter((entry) => entry.added);
  const ignoredFiles = anySource.filter((entry) => ignored.has(entry.file)).map((entry) => entry.file);
  const all: UnreferencedFile[] = [
    ...added,
    ...source.filter((entry) => !entry.added),
    ...rest.filter((entry) => !sourceFiles.has(entry.file)),
    // Tool-written files close the list: counted apart in the answer, still there to page through (#2448).
    ...referencedOrNot.filter((entry) => generatedFiles.has(entry.file)),
  ].map((entry) => ({
    file: entry.file,
    source: sourceFiles.has(entry.file),
    added: entry.added,
    ...(ignored.has(entry.file) ? { cbmignored: true as const } : {}),
    ...(generatedFiles.has(entry.file) ? { generated: generatedFiles.get(entry.file) } : {}),
  }));
  return {
    files: rest.length,
    sourceFiles: source.length,
    newSourceFiles: added.length,
    all,
    ...(excludedByRule ? { excludedByRule } : {}),
    ...(generated ? { generated } : {}),
    ...(ignoredFiles.length ? { cbmignored: { files: ignoredFiles.length, first: ignoredFiles.slice(0, IGNORED_SHOWN) } } : {}),
  };
}

/**
 * The kept `as: none` rules that decide a whole file: a rule whose `where` names files and nothing
 * narrower (no label, name, symbol or other condition), so every symbol in a matching file is decided
 * `none`. A rule with a narrower condition decides some symbols only: what it leaves is not known here,
 * so its files stay in the count for the agent to check. Returns the rule for a file named from the
 * repository top (`prefix` is the codebase root's path from it), or undefined. An unreadable rules file
 * decides nothing (codebase_extract says why when it fails).
 */
async function wholeFileNoneRules(
  projectRoot: string,
  prefix: string
): Promise<(file: string) => { rule: string; reason: string } | undefined> {
  let rules: Awaited<ReturnType<typeof loadProjectRules>>;
  try {
    rules = await loadProjectRules(projectRoot);
  } catch {
    return () => undefined;
  }
  const whole = rules.filter((compiled) => {
    const where = compiled.rule.where;
    if (compiled.decision.kind !== "none" || !where) return false;
    const keys = Object.entries(where).filter(([, value]) => value !== undefined).map(([key]) => key);
    return keys.length > 0 && keys.every((key) => key === "files" || key === "file");
  });
  const matchers = whole.map((compiled) => {
    const where = compiled.rule.where!;
    const exact = new Set(
      [where.file].flat().filter((p): p is string => typeof p === "string").map((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""))
    );
    const globs = [where.files].flat().filter((p): p is string => typeof p === "string").map((p) => filesMatcher(p));
    return { rule: compiled.rule.name, reason: compiled.rule.reason, test: (file: string) => exact.has(file) || globs.some((g) => g(file)) };
  });
  return (file) => {
    const relative = prefix ? (file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : undefined) : file;
    if (relative === undefined) return undefined;
    const hit = matchers.find((m) => m.test(relative));
    return hit ? { rule: hit.rule, reason: hit.reason } : undefined;
  };
}

/** What verified, landed plans cover, said apart from the drift (#2025, #2447): listed for the agent to check, never hidden. */
export interface CoveredByVerifiedPlans {
  /** Changed files a verified, landed plan's kept as-built record names, unchanged since the plan landed or since the code it read. */
  files: number;
  /** Code commits since the count's start not counted in commitsSince: each changed only covered files or files drift doesn't read. Absent when none. */
  commits?: number;
  /** Of the files, those that changed after the code the record read and before the plan landed (a review fix, a merge): check them. Absent when none. */
  changedAfterRead?: number;
  /** Of the files, those the plan's range changed but its record names no element on: the elements sourced there are leads to check. Absent when none. */
  rangeOnly?: number;
  /** The first covered files, the ones to check first, with the plan and what to check. */
  first?: Array<{ file: string; plan: string; changedAfterRead?: true; rangeOnly?: true }>;
}

/** The elements landed plans' as-built records add and the model doesn't have (#2623). */
export interface RecordedNotInModelSection {
  elements: number;
  files: number;
  /** The files among them that count as drift for it: the element's symbol is still in the file. */
  filesNotCredited: number;
  /** Every one, before the answer is shortened. */
  all?: RecordedNotInModel[];
  first?: RecordedNotInModel[];
}

/** coveredByVerifiedPlans from the covered files and the commits not counted. */
function coveredByPlans(covered: Map<string, PlanCoverage>, commits: number): CoveredByVerifiedPlans {
  const entries = [...covered];
  // The files to check come first: changed after the read, then reached by the range alone.
  const weight = (c: PlanCoverage) => Number(c.changedAfterRead) * 2 + Number(c.rangeOnly);
  entries.sort(([, a], [, b]) => weight(b) - weight(a));
  const after = entries.filter(([, c]) => c.changedAfterRead).length;
  const rangeOnly = entries.filter(([, c]) => c.rangeOnly).length;
  return {
    files: covered.size,
    ...(commits > 0 ? { commits } : {}),
    ...(after > 0 ? { changedAfterRead: after } : {}),
    ...(rangeOnly > 0 ? { rangeOnly } : {}),
    ...(entries.length > 0
      ? {
          first: entries.slice(0, 10).map(([file, c]) => ({
            file,
            plan: c.plan,
            ...(c.changedAfterRead ? { changedAfterRead: true as const } : {}),
            ...(c.rangeOnly ? { rangeOnly: true as const } : {}),
          })),
        }
      : {}),
  };
}

/** drift-rule.ts's git over this tool's runner. */
function driftGitAt(git: GitRunner, top: string): DriftGit {
  return async (args) => {
    const result = await git(args, top);
    return result.ok ? result.stdout : undefined;
  };
}

/** Whether a manifest's uncommitted edit only moves its version (#2624). */
async function uncommittedVersionBump(git: DriftGit, top: string, file: string): Promise<boolean> {
  if (!isVersionedManifest(file)) return false;
  const now = await readFile(path.join(top, file)).catch(() => undefined);
  return onlyVersionDiffers(await git(["show", `HEAD:${file}`]), now);
}

/** Where an element's source reference points, as files from the repository's top. */
function sourceLocations(reference: unknown, prefix: string): Array<{ file: string; symbol?: string }> {
  const locations = (reference as { locations?: Array<{ file?: unknown; symbol?: unknown }> } | undefined)?.locations ?? [];
  return locations.flatMap((location) => {
    if (typeof location?.file !== "string") return [];
    const relative = location.file.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!relative) return [];
    return [{ file: prefix ? path.posix.join(prefix, relative) : relative, ...(typeof location.symbol === "string" ? { symbol: location.symbol } : {}) }];
  });
}

/** The model's ids and source locations, as the drift rule asks for them (#2623). */
export function modelIndex(model: Model, prefix: string): ModelIndex {
  const elements = [...model.layers.values()].flatMap((layer) => layer.listElements());
  return indexModel(elements.map((element) => ({ id: element.path, locations: sourceLocations(element.getSourceReference(), prefix) })));
}

/**
 * The changed files verified, landed plans reconcile, and the elements their records add that never reached the model
 * (core/drift-rule.ts coveredByRecords): the kept verification records (`recorded`, committed with their plan) as this
 * project's changesets hold them. A record whose landing isn't found still covers what it names, unchanged since the
 * code it read. Empty when git or the changesets can't say.
 */
export async function verifiedPlanCoverage(
  git: GitRunner,
  top: string,
  projectRoot: string,
  prefix: string,
  from: string,
  files: string[],
  model: ModelIndex
): Promise<RecordsCoverage> {
  let changesets: Changeset[];
  try {
    changesets = (await new StagedChangesetStorage(projectRoot).listWithProblems()).changesets;
  } catch {
    return { covered: new Map(), reached: new Map(), recordedNotInModel: [] };
  }
  const kept = changesets.filter((c) => c.status === "recorded" && c.purpose === "verification" && c.scope?.codeCommit && COMMIT_ID.test(c.scope.codeCommit));
  const driftGit = driftGitAt(git, top);
  const drDir = path.relative(top, path.join(projectRoot, "documentation-robotics")).split(path.sep).join("/");
  // Each record's landing since the count's start: where its metadata first reached HEAD's first-parent line (#2566).
  const landings = kept.length > 0 ? await driftGit(landingLogArgs(from, "HEAD", [`${drDir}/changesets/*/metadata.yaml`])) : undefined;
  const landingOf = firstLanded(parseDriftLog(landings ?? ""));
  const records = kept.map((record): PlanRecord => {
    const named = new Set<string>();
    const adds: PlanRecord["adds"] = [];
    const deletes: string[] = [];
    for (const change of record.changes) {
      const [before, after] = [change.before, change.after].map((state) =>
        sourceLocations((state as { source_reference?: unknown } | undefined)?.source_reference, prefix)
      );
      for (const { file } of [...before, ...after]) named.add(file);
      if (change.type === "add") adds.push({ id: change.elementId, locations: after });
      if (change.type === "delete") deletes.push(change.elementId);
    }
    return {
      name: record.name,
      plan: changesets.find((c) => c.id === record.verifies)?.name ?? record.verifies ?? record.name,
      codeCommit: record.scope!.codeCommit!,
      landing: landingOf.get(`${drDir}/changesets/${record.id}/metadata.yaml`),
      named,
      adds,
      deletes,
    };
  });
  return coveredByRecords(driftGit, records, files, model, { modelDir: `${drDir}/model`, from, head: "HEAD" });
}

/**
 * The changesets landed after the as-built landing the manifest's stamp names, from the manifest's
 * history (the working tree's, so a landing not committed yet is counted). None of them moved the
 * baseline: a later bootstrap or reconcile landing would have replaced the stamp. Undefined when
 * nothing landed since.
 */
function landedSinceReconciliation(
  model: Model,
  stamp: ReconciledStamp,
  uncommitted: { changeset: string } | undefined
): { count: number; changesets: string[] } | undefined {
  const since = Date.parse(stamp.landed_at);
  if (Number.isNaN(since)) return undefined;
  const names = (model.manifest.changeset_history ?? [])
    .filter((entry) => entry.action === "committed" && Date.parse(entry.committed_at) > since)
    // Not the as-built landing itself, should its history entry be a moment later than its stamp.
    .filter((entry) => !(entry.name === stamp.changeset && Date.parse(entry.committed_at) - since < 60_000))
    // A later as-built landing waiting to be committed is reported as uncommittedReconciliation.
    .filter((entry) => entry.name !== uncommitted?.changeset)
    .map((entry) => entry.name);
  if (names.length === 0) return undefined;
  // Latest first: the ones the reader just landed.
  return { count: names.length, changesets: names.reverse() };
}

export interface CommitInfo {
  sha: string;
  date: string;
  subject: string;
}

/** `%H%x00%cI%x00%s` → the commit, or null for empty output. */
function parseCommitLine(line: string): CommitInfo | null {
  const [sha, date, subject] = line.split("\0");
  return sha ? { sha, date: date ?? "", subject: subject ?? "" } : null;
}

/** How many model commits, newest first, the walk past spec migrations looks at. */
const MAX_BASELINE_CANDIDATES = 50;

/** A `spec_version:` line in a diff of manifest.yaml: its sign and its value. */
const SPEC_VERSION_LINE = /^([+-])spec_version:\s*["']?([^"'\s#]*)["']?/;

/**
 * Whether a diff of manifest.yaml changes the model's spec version: it removes a `spec_version`
 * and adds a different one. The commit that creates the manifest only adds one, so it isn't a
 * migration.
 */
export function changesSpecVersion(manifestDiff: string): boolean {
  let removed: string | undefined;
  let added: string | undefined;
  for (const line of manifestDiff.split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    const match = SPEC_VERSION_LINE.exec(line);
    if (!match) continue;
    if (match[1] === "-") removed = match[2];
    else added = match[2];
  }
  return removed !== undefined && added !== undefined && removed !== added;
}

/**
 * The fallback baseline for a model with no as-built landing recorded (no `reconciled` stamp in
 * its manifest; see lastReconcilingCommit): the last commit to the model that isn't a spec
 * migration. Any other model commit (a landed changeset, a catch-up after codebase_verify, a hand edit) is
 * someone looking at the model, so drift counts from it; a migration (`project_upgrade`, `dr
 * upgrade`) rewrites the model to a new spec without looking at the code, so it is walked past.
 * A commit is a migration when its diff of manifest.yaml changes `spec_version` (a merge's diff
 * against its first parent, so merging in an upgrade counts too).
 *
 * Limits: other model edits made in a migration commit don't reset drift. An upgrade committed in
 * two parts, the model files first and the manifest after, leaves the first part looking like an
 * ordinary model commit, so drift can be under-reported from it.
 *
 * Looks at the last MAX_BASELINE_CANDIDATES model commits. `commit` is null when every one of
 * them is a migration; the caller then uses the last model commit.
 */
export async function lastNonMigrationCommit(
  git: GitRunner,
  repoTop: string,
  modelPathspec: string
): Promise<{ commit: CommitInfo | null; skipped: CommitInfo[] } | { error: string }> {
  const manifest = path.join(modelPathspec, "manifest.yaml");
  const [commits, manifestLog] = await Promise.all([
    git(["log", `-n${MAX_BASELINE_CANDIDATES}`, "--format=%H%x00%cI%x00%s", "--", modelPathspec], repoTop),
    git(
      // A merge that brings in a migration shows its manifest change only diffed against its first
      // parent; by default git log prints no diff for a merge, and it would become the baseline.
      ["log", `-n${MAX_BASELINE_CANDIDATES}`, "-p", "-U0", "--diff-merges=first-parent", "--no-color", "--no-ext-diff", "--format=%x01%H", "--", manifest],
      repoTop
    ),
  ]);
  if (!commits.ok) return { error: `git log failed: ${commits.error}` };
  if (!manifestLog.ok) return { error: `git log failed: ${manifestLog.error}` };

  const migrations = new Set<string>();
  for (const chunk of manifestLog.stdout.split("\u0001").slice(1)) {
    const newline = chunk.indexOf("\n");
    const sha = (newline === -1 ? chunk : chunk.slice(0, newline)).trim();
    if (sha && changesSpecVersion(newline === -1 ? "" : chunk.slice(newline + 1))) migrations.add(sha);
  }

  const skipped: CommitInfo[] = [];
  for (const line of commits.stdout.split("\n")) {
    const commit = parseCommitLine(line.trim());
    if (!commit) continue;
    if (!migrations.has(commit.sha)) return { commit, skipped };
    skipped.push(commit);
  }
  return { commit: null, skipped };
}

/**
 * The commit that reconciled the model with the code: the one that brought in the current
 * `reconciled` stamp, which an as-built landing writes into its landing file (see
 * core/landings.ts and core/reconciliation.ts; an older model's manifest may still hold it). The
 * stamp is read from HEAD, and its commit found by the changeset id it names
 * (`git log -S`, the last commit that changed how often the id appears), so a rebase or a squash
 * merge that keeps the stamp keeps the baseline.
 *
 * `stamp` is null when HEAD has none (no as-built landing committed): the caller then
 * applies the earlier rule. `commit` is null when the stamp is there but no commit in this history
 * brought it in (a shallow clone).
 */
export async function lastReconcilingCommit(
  git: GitRunner,
  repoTop: string,
  modelPathspec: string
): Promise<{ stamp: ReconciledStamp | null; commit: CommitInfo | null } | { stamp: ReconciledStamp | null; error: string }> {
  const modelDir = modelPathspec.split(path.sep).join("/");
  const manifest = path.posix.join(modelDir, "manifest.yaml");
  const landings = path.posix.join(modelDir, "landings");
  // The stamp is carried by the latest landing file that has one (#1619), else by the manifest an
  // older model still stamps. Landing files are named time first, so name order is landing order.
  let stamp: ReconciledStamp | null = null;
  try {
    const listed = await git(["ls-tree", "--name-only", "HEAD", `${landings}/`], repoTop);
    const files = listed.ok ? listed.stdout.split("\n").filter((f) => f.endsWith(".yaml")).sort() : [];
    for (const file of files) {
      const shownLanding = await git(["show", `HEAD:${file}`], repoTop);
      if (!shownLanding.ok) continue;
      const found = readReconciledStamp((parseYaml(shownLanding.stdout) as Record<string, unknown> | null)?.reconciled);
      if (found) stamp = found;
    }
    if (!stamp) {
      const shown = await git(["show", `HEAD:${manifest}`], repoTop);
      // Not in HEAD (never committed, or no HEAD yet): no stamp.
      if (!shown.ok) return { stamp: null, commit: null };
      stamp = readReconciledStamp((parseYaml(shown.stdout) as Record<string, unknown> | null)?.reconciled);
    }
  } catch (error) {
    return { stamp: null, error: `the reconciled stamp at HEAD could not be read: ${getErrorMessage(error)}` };
  }
  if (!stamp) return { stamp: null, commit: null };
  const log = await git(["log", "-1", "--format=%H%x00%cI%x00%s", "-S", stamp.changeset_id, "--", manifest, landings], repoTop);
  if (!log.ok) return { stamp, error: `git log failed: ${log.error}` };
  return { stamp, commit: parseCommitLine(log.stdout.trim()) };
}

/** How many base-model elements came from extraction (source reference provenance `extracted`). */
function extractedElementCount(model: Model): number {
  let n = 0;
  for (const layer of model.layers.values()) {
    for (const element of layer.listElements()) {
      if (element.getSourceReference()?.provenance === "extracted") n++;
    }
  }
  return n;
}

/**
 * Whether the model's landings leave extracted elements unexplained, for a model with no stamp. A
 * plan picks up extracted references too (changeset_adopt_source_references), so a model grown plan
 * by plan has them: when changesets have landed and none was extraction's, they are explained.
 * Unexplained: an extraction changeset landed (before landings were stamped), or nothing has landed
 * at all (the elements were written straight into the base). A history entry whose changeset isn't
 * on disk can't be told apart, so it counts as explained.
 */
async function extractionUnexplained(projectRoot: string, model: Model): Promise<boolean> {
  let changesets: Changeset[];
  try {
    changesets = await new StagedChangesetStorage(projectRoot).list();
  } catch {
    return false;
  }
  const landed = changesets.filter((c) => c.status === "committed");
  for (const c of landed) {
    if ((await extractionOrigin(projectRoot, c)).asBuilt) return true;
  }
  const history = (model.manifest.changeset_history ?? []).filter((h) => h.action === "committed");
  return landed.length === 0 && history.length === 0;
}

async function unexplainedExtractionNote(projectRoot: string, model: Model): Promise<string | undefined> {
  const extracted = extractedElementCount(model);
  if (!extracted || !(await extractionUnexplained(projectRoot, model))) return undefined;
  return noAsBuiltLandingNote(extracted);
}

/**
 * Informational: a model with extracted elements no landed plan explains, and no as-built landing
 * recorded. Undefined when no element came from extraction.
 */
function noAsBuiltLandingNote(extracted: number): string | undefined {
  if (!extracted) return undefined;
  return (
    `No as-built landing is recorded, though ${extracted} element(s) have extracted provenance and no landed plan accounts ` +
    "for them (a bootstrap modelled by hand, or landed before landings were stamped), so drift is counted from the last " +
    "model commit. Nothing needs doing; if the user wants drift counted from an as-built baseline, landing a changeset " +
    "codebase_extract stages (with their go-ahead) records one in manifest.yaml."
  );
}

/** Repo-relative source file → the ids of the elements that reference it. */
function referencedSourceFiles(model: Model, prefix: string): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const layer of model.layers.values()) {
    for (const element of layer.listElements()) {
      for (const location of element.getSourceReference()?.locations ?? []) {
        if (typeof location?.file !== "string") continue;
        const relative = location.file.replace(/\\/g, "/").replace(/^\.\//, "");
        if (!relative) continue;
        const file = prefix ? path.posix.join(prefix, relative) : relative;
        const ids = files.get(file) ?? [];
        if (!ids.includes(element.path)) ids.push(element.path);
        files.set(file, ids);
      }
    }
  }
  return files;
}

/**
 * The source files the active changeset's staged elements reference, read from the model as the changeset leaves
 * it (the view model_validate and model_show read), with the changeset's name. Undefined with no active changeset,
 * or when its view can't be built: the count then reads the committed model, as it did before (#2524).
 */
async function stagedReferencedSourceFiles(
  model: Model,
  prefix: string
): Promise<{ changeset: string; referenced: Map<string, string[]> } | undefined> {
  if (!model.getActiveChangesetId()) return undefined;
  try {
    const { model: view, view: named } = await modelView(model);
    if (named.model !== "changeset") return undefined;
    return { changeset: named.changeset.name, referenced: referencedSourceFiles(view, prefix) };
  } catch {
    return undefined;
  }
}

function matchReferenced(changed: ReadonlyArray<{ file: string; deleted?: boolean }>, referenced: Map<string, string[]>): ChangedSourceFile[] {
  const out: ChangedSourceFile[] = [];
  for (const { file, deleted } of changed) {
    const ids = referenced.get(file);
    if (ids) out.push({ file, elements: [...ids], elementCount: ids.length, ...(deleted ? { deleted: true as const } : {}) });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

// ---------------------------------------------------------------------------------------------
// shortening for the default answer, and the lists in full

/** The sections that hold lists the default answer shortens. */
export interface ListSections {
  changesets: ChangesetsSection | ErrorSection;
  codeIndex: CodeIndexSection | ErrorSection;
  codeDrift: CodeDriftSection | ErrorSection;
  checkout: CheckoutSection | { status: "none" } | ErrorSection;
}

/**
 * How much of each list the answer shows. compact (the default): none, only the true count under
 * `pages` and one `more` line naming the call that lists them. full: each list cut to its
 * LIST_DEFAULTS size. Either way every count and status was computed over the whole lists (#2109).
 */
export const STATUS_DETAILS = ["compact", "full"] as const;
export type StatusDetail = (typeof STATUS_DETAILS)[number];

/** `project_status with list: "x", offset: n` as an agent would write the call. */
function listCall(list: StatusList, offset: number, rootPath?: string): string {
  return `project_status with list: "${list}"${offset > 0 ? `, offset: ${offset}` : ""}${rootPath ? `, rootPath: "${rootPath}"` : ""}`;
}

/** The `more` line for a list that shows `shown` of `total`. */
function moreLine(list: StatusList, shown: number, total: number, rootPath?: string): string {
  return `${list} shows ${shown} of ${total}: ${listCall(list, shown, rootPath)} returns the rest.`;
}

/** The one `more` line of a compact section: the lists it counts and does not list, each with the `list` argument that lists it. */
function unlistedLine(lists: Array<{ list: StatusList; total: number }>, rootPath?: string): string {
  const named = lists.map(({ list, total }) => `list: "${list}" (${total})`).join(", ");
  return `Counted under pages, not listed: ${named}. Each is one call: project_status with that list${rootPath ? ` and rootPath: "${rootPath}"` : ""}.`;
}

/** The items of one of the lists, whole, from sections as the collectors return them. */
export function statusListItems(list: StatusList, s: Partial<ListSections>): { items: unknown[] } | { unavailable: string } {
  const unavailable = (section: { status: string; reason?: string; error?: string } | undefined, what: string) => ({
    unavailable: section ? `${what} is ${section.status}${section.reason ? `: ${section.reason}` : section.error ? `: ${section.error}` : ""}` : `${what} was not read`,
  });
  if (list === "stagedChangesets") {
    return s.changesets?.status === "ok" ? { items: s.changesets.staged } : unavailable(s.changesets, "changesets");
  }
  if (list === "otherCheckouts") {
    return s.checkout?.status === "ok" ? { items: s.checkout.otherCheckouts } : unavailable(s.checkout, "checkout");
  }
  if (list === "siblingPlansNotRead") {
    return s.checkout?.status === "ok" ? { items: s.checkout.siblingPlansNotRead ?? [] } : unavailable(s.checkout, "checkout");
  }
  if (list === "siblingPlans") {
    if (s.checkout?.status !== "ok") return unavailable(s.checkout, "checkout");
    return s.checkout.siblingPlans ? { items: s.checkout.siblingPlans } : { unavailable: s.checkout.siblingPlansUnavailable ?? "siblingPlans was not read" };
  }
  if (list === "changedSinceIndex" || list === "uncommittedEdits") {
    const index = s.codeIndex;
    if (!index || index.status === "error" || index.status === "absent") return unavailable(index, "codeIndex");
    return { items: index[list] ?? [] };
  }
  const drift = s.codeDrift;
  if (!drift || (drift.status !== "drift" && drift.status !== "in-step" && drift.status !== "unlinked")) {
    return unavailable(drift, "codeDrift");
  }
  if (list === "changedSourceFiles") return { items: drift.changedSourceFiles };
  if (list === "uncommittedSourceFiles") return { items: drift.uncommittedSourceFiles };
  if (list === "unreferencedFiles") return { items: drift.unreferenced?.all ?? [] };
  if (list === "recordedNotInModel") return { items: drift.recordedNotInModel?.all ?? [] };
  return { items: drift.landedSince?.changesets ?? [] };
}

/**
 * The sections as the default answer shows them: each list cut to its default size
 * (LIST_DEFAULTS), with its true count beside it and a `more` line naming the call that returns
 * the rest. Nothing but the lists changes: every count, status and note was computed over the
 * whole lists, and stays. `rootPath` is the call's own argument, repeated in the calls named.
 */
export function shortenSections<S extends Partial<ListSections>>(sections: S, rootPath?: string, detail: StatusDetail = "full"): S {
  const compact = detail === "compact";
  const out: S = { ...sections };
  /** What a section cut, by list: its page and, for the compact answer, its true count. */
  type Unlisted = Array<{ list: StatusList; total: number }>;
  /**
   * The first entries of a list (its LIST_DEFAULTS size, none in the compact answer), recording its
   * page and a `more` line when that is not all of it. `shown` overrides the default size.
   */
  const cut = <T>(
    list: StatusList,
    all: readonly T[],
    pages: ShortenedPages,
    more: string[],
    unlisted: Unlisted,
    shown: number = LIST_DEFAULTS[list]
  ): T[] => {
    const { items, page } = pageOf(all, 0, compact ? 0 : shown);
    if (page.nextOffset !== undefined) {
      pages[list] = page;
      if (compact) unlisted.push({ list, total: page.total });
      else more.push(moreLine(list, page.returned, page.total, rootPath));
    }
    return items;
  };
  // `more` is one string in every paged dr tool: here it names the call for each shortened list.
  const said = (pages: ShortenedPages, more: string[], unlisted: Unlisted) => {
    const lines = compact && unlisted.length > 0 ? [...more, unlistedLine(unlisted, rootPath)] : more;
    return lines.length > 0 ? { ...(Object.keys(pages).length > 0 ? { pages } : {}), more: lines.join(" ") } : {};
  };

  if (out.changesets?.status === "ok") {
    const pages: ShortenedPages = {};
    const more: string[] = [];
    const unlisted: Unlisted = [];
    const all = out.changesets.staged;
    const staged = cut("stagedChangesets", all, pages, more, unlisted);
    // staleNext is one sentence and the only place the moves for a stale changeset are named (land, discard on the user's word, or leave), so the compact answer keeps it.
    const changesets = out.changesets as Extract<ChangesetsSection, { status: "ok" }>;
    if (staged.length < all.length) {
      const hiddenDrifted = all.slice(staged.length).filter((entry) => entry.drift?.state === "drifted").length;
      if (hiddenDrifted > 0) {
        const note = ` ${hiddenDrifted} of those not shown ${hiddenDrifted === 1 ? "has" : "have"} a drifted base.`;
        if (compact) more.push(note.trim());
        else more[0] += note;
      }
    }
    if (compact || more.length > 0) out.changesets = { ...changesets, staged, ...said(pages, more, unlisted) };
  }

  if (out.checkout?.status === "ok") {
    const pages: ShortenedPages = {};
    const more: string[] = [];
    const unlisted: Unlisted = [];
    const otherCheckouts = cut("otherCheckouts", out.checkout.otherCheckouts, pages, more, unlisted);
    const siblingPlans = out.checkout.siblingPlans ? cut("siblingPlans", out.checkout.siblingPlans, pages, more, unlisted) : undefined;
    // Each note is one grouped sentence naming what could not be read; the full answer keeps them whole, the compact one counts them.
    const notRead = out.checkout.siblingPlansNotRead
      ? cut("siblingPlansNotRead", out.checkout.siblingPlansNotRead, pages, more, unlisted)
      : undefined;
    if (compact || more.length > 0) {
      out.checkout = {
        ...out.checkout,
        otherCheckouts,
        ...(siblingPlans ? { siblingPlans } : {}),
        ...(notRead ? { siblingPlansNotRead: notRead } : {}),
        ...said(pages, more, unlisted),
      };
    }
  }

  const index = out.codeIndex;
  if (index && index.status !== "error" && index.status !== "absent") {
    const pages: ShortenedPages = {};
    const more: string[] = [];
    const unlisted: Unlisted = [];
    const changedSinceIndex = index.changedSinceIndex && cut("changedSinceIndex", index.changedSinceIndex, pages, more, unlisted);
    const uncommittedEdits = index.uncommittedEdits && cut("uncommittedEdits", index.uncommittedEdits, pages, more, unlisted);
    if (more.length > 0 || unlisted.length > 0) {
      out.codeIndex = {
        ...index,
        ...(changedSinceIndex ? { changedSinceIndex } : {}),
        ...(uncommittedEdits ? { uncommittedEdits } : {}),
        ...said(pages, more, unlisted),
      };
    }
  }

  const drift = out.codeDrift;
  if (drift && (drift.status === "drift" || drift.status === "in-step" || drift.status === "unlinked")) {
    const pages: ShortenedPages = {};
    const more: string[] = [];
    const unlisted: Unlisted = [];
    let elementsCut = false;
    const cutFiles = (list: "changedSourceFiles" | "uncommittedSourceFiles"): ChangedSourceFile[] =>
      cut(list, drift[list], pages, more, unlisted).map((entry) => {
        if (entry.elements.length <= LIST_DEFAULTS.elementsPerFile) return entry;
        elementsCut = true;
        return { ...entry, elements: entry.elements.slice(0, LIST_DEFAULTS.elementsPerFile) };
      });
    // Counted over the whole lists before they are cut, so the folders and layers are all of them.
    const summary = (list: "changedSourceFiles" | "uncommittedSourceFiles") => {
      const made = sourceFileSummary(drift[list], listCall(list, 0, rootPath));
      // The compact answer names the call once, in its `more`: not again in every summary.
      if (!compact) return made;
      const { more: _more, ...rest } = made;
      return rest as typeof made;
    };
    const summaries = {
      ...(drift.changedSourceFiles.length > 0 ? { changedSourceSummary: summary("changedSourceFiles") } : {}),
      ...(drift.uncommittedSourceFiles.length > 0 ? { uncommittedSourceSummary: summary("uncommittedSourceFiles") } : {}),
    };
    const changedSourceFiles = cutFiles("changedSourceFiles");
    const uncommittedSourceFiles = cutFiles("uncommittedSourceFiles");
    if (elementsCut) {
      more.push(
        `elements shows ${LIST_DEFAULTS.elementsPerFile} per file (elementCount is the whole count): ` +
          `${listCall("changedSourceFiles", 0, rootPath)} or list: "uncommittedSourceFiles" returns every element of each file.`
      );
    }

    let unreferenced = drift.unreferenced;
    if (unreferenced) {
      const { all: everyFile = [], ...counts } = unreferenced;
      // The generated files close the list (#2448): the default answer counts them apart, the list pages them.
      const all = everyFile.filter((entry) => !entry.generated);
      // The source files lead `all`, new ones first, so the names shown are its first entries.
      const named = all.filter((entry) => entry.source).slice(0, LIST_DEFAULTS.unreferencedFiles).length;
      const first = cut("unreferencedFiles", all, pages, more, unlisted, named).map((entry) => entry.file);
      unreferenced = { ...counts, ...(first.length > 0 ? { first } : {}) };
      // The rule-decided files keep their counts and the rule's reason; a few names each (none in the compact answer).
      if (counts.excludedByRule) {
        unreferenced.excludedByRule = {
          files: counts.excludedByRule.files,
          // Compact: each rule's file count in place of its names, so a rule never reads as having decided no files.
          rules: counts.excludedByRule.rules.map(({ files = [], ...r }) => (compact ? { ...r, fileCount: files.length } : { ...r, files: files.slice(0, 3) })),
        };
      }
      if (counts.generated) unreferenced.generated = { ...counts.generated, first: counts.generated.first.slice(0, compact ? 0 : GENERATED_SHOWN) };
      if (counts.cbmignored) unreferenced.cbmignored = { ...counts.cbmignored, first: counts.cbmignored.first.slice(0, compact ? 0 : 3) };
    }

    let landedSince = drift.landedSince;
    if (landedSince) landedSince = { ...landedSince, changesets: cut("landedSince", landedSince.changesets, pages, more, unlisted) };

    let recordedNotInModel = drift.recordedNotInModel;
    if (recordedNotInModel) {
      const { all = [], ...counts } = recordedNotInModel;
      const first = cut("recordedNotInModel", all, pages, more, unlisted);
      recordedNotInModel = { ...counts, ...(first.length > 0 ? { first } : {}) };
    }

    // The compact answer keeps the counts of what a verified plan covers and drops its first names and the rule's prose: full has them.
    // codeDrift.rule is 700 bytes the agent reads once: sections: ["codeDrift"] and detail: "full" have it (#2620).
    const { rule: _rule, coveredByVerifiedPlans: covered, ...kept } = drift;
    // reconciledBy.codeCommit is countedFrom.sha when the count starts at the landing's code: said once.
    if (kept.reconciledBy?.codeCommit !== undefined && kept.reconciledBy.codeCommit === kept.countedFrom?.sha) {
      const { codeCommit: _codeCommit, ...landing } = kept.reconciledBy;
      kept.reconciledBy = landing;
    }
    const body = compact ? kept : drift;
    out.codeDrift = {
      ...body,
      ...(compact && covered
        ? {
            coveredByVerifiedPlans: {
              files: covered.files,
              ...(covered.commits ? { commits: covered.commits } : {}),
              ...(covered.changedAfterRead ? { changedAfterRead: covered.changedAfterRead } : {}),
              ...(covered.rangeOnly ? { rangeOnly: covered.rangeOnly } : {}),
            },
          }
        : {}),
      changedSourceFiles,
      ...summaries,
      uncommittedSourceFiles,
      ...(unreferenced ? { unreferenced } : {}),
      ...(landedSince ? { landedSince } : {}),
      ...(recordedNotInModel ? { recordedNotInModel } : {}),
      ...(compact && drift.versionOnly ? { versionOnly: { files: drift.versionOnly.files } } : {}),
      ...(more.length > 0 || unlisted.length > 0 ? { truncated: true, ...said(pages, more, unlisted) } : {}),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// checkout and viewer

/**
 * The project and checkout this call resolves to in the farm, and the project's other checkouts:
 * each with its branch, head, state, active changeset and staged changeset count. The list is
 * whole here; the default answer shortens it (`otherCheckouts`, paged with `list`).
 */
export type CheckoutSection =
  | {
      status: "unregistered";
      reason: string;
      farm: { root: string; source: string };
      /**
       * What registering this repository takes (#2093), read-only: project_status registers nothing. Absent when the farm
       * can't take the folder (not a git working tree, an old farm file).
       */
      register?: RegistrationAdvice;
    }
  | {
      status: "ok";
      project: string;
      checkout: string;
      /** What this checkout is, with its real branch ("the main worktree of x, branch y"): the key `main` is not a branch (#1998). */
      label: string;
      path: string;
      branch: string | null;
      head: string;
      farm: { root: string; source: string };
      otherCheckouts: ProjectListCheckout[];
      /**
       * Set when this project's repository sits inside a checkout of another farm project (#2093): it may be a worktree or a clone
       * registered as a project of its own. Said for the agent to check; nothing is removed.
       */
      nested?: NonNullable<ProjectListEntry["nested"]> & { note: string };
      /**
       * Plans staged in those other checkouts (#1368), one entry per plan with the checkouts that hold it
       * (#2435), so work already planned in a worktree is seen before it is planned again. Absent, with siblingPlansUnavailable saying why, when the farm
       * could not list them: an empty list means there are none.
       */
      siblingPlans?: ListedPlan[];
      siblingPlansUnavailable?: string;
      /** What could not be read in the other checkouts: an empty siblingPlans is not "none" when this is set. */
      siblingPlansNotRead?: string[];
      /** Set when the default answer shortened otherCheckouts: its page, and the call for the rest. */
      pages?: ShortenedPages;
      more?: string;
    };

/** What registering a repository takes, for an answer about a folder no farm project owns. */
export interface RegistrationAdvice {
  repository: string;
  /** The name the farm gives it (absent when none can be derived from the folder name: the call has `<name>`). */
  name?: string;
  /** A second clone gets a derived name, as review_open's registration does (#2161): the name wanted and the repository that holds it. */
  renamedFrom?: { name: string; heldBy: string };
  /** The call that registers it without starting anything. */
  call: string;
  /** Another way: review_open registers it too, when a model and a changeset to review exist, and also starts the central process. */
  alsoRegisteredBy: string;
  /** Set when the repository sits inside a checkout of another farm project. */
  nested?: { project: string; checkout: string; path: string; note: string };
}

/** The sentence for a farm entry that sits inside another project's checkout: what it means may be, and what is the agent's to decide. */
function nestedNote(inside: { project: string; checkout: string; path: string }): string {
  return (
    `inside ${inside.path}, the ${inside.checkout} checkout of farm project ${inside.project}. A worktree or a clone registered as a project ` +
    "of its own looks like this: check whether it is one before keeping the entry. The remove call drops the farm entry only."
  );
}

export async function collectCheckout(ctx: StatusContext): Promise<CheckoutSection | { status: "none" }> {
  if (!ctx.session) return { status: "none" };
  const session = await ctx.session();
  if (!session) return { status: "none" };
  const farm = { root: session.registry.farm.root, source: session.registry.farm.source };
  if (!session.resolved) {
    const where = ctx.projectRoot ?? ctx.root;
    const preview = await session.registry.previewRegistration(where).catch(() => null);
    return {
      status: "unregistered",
      reason:
        `No project in the farm owns ${where}, so it is not registered. project_status registers nothing: the register call below does.`,
      farm,
      ...(preview
        ? {
            register: {
              repository: preview.repository,
              ...(preview.name ? { name: preview.name } : {}),
              ...(preview.renamedFrom ? { renamedFrom: preview.renamedFrom } : {}),
              call: preview.call,
              alsoRegisteredBy: `review_open with rootPath ${where}: it registers the repository ${preview.repository}, never a worktree as a project of its own, and also starts the central DR process`,
              ...(preview.nested ? { nested: { ...preview.nested, note: `Its repository sits ${nestedNote(preview.nested)}` } } : {}),
            },
          }
        : {}),
    };
  }
  const { ref, checkout } = session.resolved;
  const entry = await session.registry.listProject(ref.project);
  let siblingPlans: ListedPlan[] | undefined;
  let siblingPlansUnavailable: string | undefined;
  let siblingPlansNotRead: string[] = [];
  try {
    const found = await session.registry.siblingPlans(ref.project, ref.checkout);
    siblingPlans = onePerPlan(found.plans);
    siblingPlansNotRead = found.notes;
  } catch (error) {
    siblingPlansUnavailable = `The farm could not list the other checkouts' plans: ${getErrorMessage(error)}`;
  }
  return {
    status: "ok",
    project: ref.project,
    checkout: ref.checkout,
    label: describeCheckout(ref, checkout.branch),
    path: checkout.path,
    branch: checkout.branch,
    head: checkout.head,
    farm,
    otherCheckouts: (entry?.checkouts ?? []).filter((c) => c.key !== ref.checkout),
    ...(entry?.nested ? { nested: { ...entry.nested, note: `This project's repository sits ${nestedNote(entry.nested)}` } } : {}),
    ...(siblingPlans ? { siblingPlans } : { siblingPlansUnavailable }),
    ...(siblingPlansNotRead.length > 0 ? { siblingPlansNotRead } : {}),
  };
}

/**
 * The farm's central DR process, which serves the shared viewer for every project and checkout:
 * whether it runs, its CLI version (outdated: older than this CLI) and this checkout's link. Read
 * from the server record; it never starts the process (review_open does).
 */
export type ViewerSection =
  | { status: "none"; note: string }
  | {
      status: "running";
      url: string;
      project: string;
      checkout: string;
      port: number;
      pid: number;
      startedAt: string;
      cliVersion: string;
      outdated: boolean;
      note?: string;
    };

export async function collectViewer(ctx: StatusContext): Promise<ViewerSection> {
  const session = ctx.session ? await ctx.session() : null;
  if (!session?.resolved) {
    return { status: "none", note: "This folder is not a checkout of a project in the farm, so it has no viewer link." };
  }
  const deps = ctx.central ?? DEFAULT_CENTRAL_DEPS;
  const found = await runningCentralLink(session.registry.farm.root, session.resolved.ref, {}, deps);
  if (!found) {
    return {
      status: "none",
      note:
        "No central DR process runs for this farm, and this call started none: a status only reads. review_open starts it and returns the link to a changeset; " +
        "dr serve --stop ends it.",
    };
  }
  const { link, record, outdated } = found;
  return {
    status: "running",
    url: link.url,
    project: link.project,
    checkout: link.checkout,
    port: record.port,
    pid: record.pid,
    startedAt: record.startedAt,
    cliVersion: record.cliVersion,
    outdated,
    ...(outdated
      ? {
          note:
            `It runs CLI ${record.cliVersion}, older than this CLI's ${deps.cliVersion}. review_open with restart: true ` +
            "replaces it; ask the user first, since that ends every DrBot chat in it.",
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// indexing

export type IndexingSection =
  | { status: "none" }
  | {
      status: "running" | "done" | "failed";
      jobId: string;
      phase: string | null;
      startedAt: string;
      finishedAt: string | null;
      error: string | null;
      logPath: string;
      /**
       * The Tier-1 cache fill after the index (when the checkout opted in): its state, cards done
       * of total and cost so far. Phase `classifying` while it runs; the index is done meanwhile.
       */
      tier1?: { state: string; cards: { done: number; total: number } | null; costUsd: number; reason?: string };
      /**
       * A failed run whose index a later one replaced (#2060): a run that keeps no job record (the
       * analyzer indexing inside another tool, or `dr analyzer index`) wrote the index there is now.
       * The failure is past; `codeIndex` says the index's state now.
       */
      supersededBy?: { indexedAt: string; indexedCommit: string };
      /** What starting that run wrote to the codebase's .cbmignore, or the lines the developer's own lacks (#2334). */
      ignoreFile?: Record<string, unknown>;
      note?: string;
    };

/**
 * The last codebase_index run, from `.dr/analyzers/index-job.json`. A failed run's record stays
 * until the next codebase_index run, so when an index taken after it started exists, the section
 * says the failure is past (#2060) rather than reading as the index's state now.
 */
export async function collectIndexing(ctx: StatusContext): Promise<IndexingSection> {
  if (!ctx.projectRoot) return { status: "none" };
  // The same liveness check as the tier1 section's `warming` (tests pass one).
  const job = await readIndexJob(ctx.projectRoot, ctx.tier1?.isAlive ? { isAlive: ctx.tier1.isAlive } : {});
  if (!job) return { status: "none" };
  const meta = job.state === "failed" ? await readIndexMeta(ctx.projectRoot, job.analyzer).catch(() => null) : null;
  const superseded = meta && failureSuperseded(job, meta.timestamp);
  return {
    status: job.state,
    jobId: job.jobId,
    phase: job.progress?.phase ?? null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    logPath: job.logPath,
    ...(job.tier1
      ? { tier1: { state: job.tier1.state, cards: job.tier1.cards, costUsd: job.tier1.costUsd, ...(job.tier1.reason ? { reason: job.tier1.reason } : {}) } }
      : {}),
    ...(job.ignoreFile ? { ignoreFile: job.ignoreFile } : {}),
    // The failure is past: supersededBy says so with the index that replaced it, and codeIndex says that index's state (#2517).
    ...(superseded ? { supersededBy: { indexedAt: meta.timestamp, indexedCommit: meta.git_head } } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// tier 1

export type Tier1Section = Tier1Brief | { state: "off"; analyzer: null; reason: string };

/**
 * Tier 1 (the decision model codebase_extract asks, when the checkout opted in): its state,
 * provider and model, and this month's spend against the cap, from `tier1.json` and the spend
 * ledger of the active analyzer (else cbm). Never a key and never a request (tier1_status probes).
 */
export async function collectTier1(ctx: StatusContext): Promise<Tier1Section> {
  if (!ctx.projectRoot) return { state: "off", analyzer: null, reason: "no project" };
  const session = await readSession(ctx.projectRoot).catch(() => null);
  return tier1Brief(ctx.projectRoot, session?.active_analyzer ?? "cbm", ctx.tier1 ?? {});
}
