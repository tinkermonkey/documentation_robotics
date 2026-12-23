/**
 * What review_open, project_status, project_list and changeset_commit share about the central DR
 * process (issue 1279, design section 9): the farm and checkout a call resolves to, and deep links
 * into the shared viewer that process serves.
 *
 * Only review_open and viewer_link may start the central process (through an injected
 * `EnsureCentralServer`), and an in-process `dr mcp` (a checkout build) only when it is not newer
 * than the process the installed dr shares (`checkoutViewerRefusal`, #2270).
 * Everything else here reads the server record (`findRunningServer`) and starts nothing
 * (`motivation.requirement.links-into-the-shared-viewer-start-no-process`).
 */

import path from "node:path";
import type { CheckoutRef, ResolvedCheckout, ServerRecord, ViewerLink } from "../../core/checkout-types.js";
import { ProjectRegistry, type RegisterProjectResult } from "../../core/project-registry.js";
import { findRunningServer, type RunningServer } from "../../server/server-record.js";
import { viewerUrl, type ViewerLinkTarget } from "../../server/viewer-link.js";
import type { EnsureCentralServer } from "../../server/central-mcp-contract.js";
import { compareCliVersions, ensureCentralServer } from "../../server/ensure-central-server.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { MCP_IN_PROCESS_ENV } from "../../utils/serving-mode.js";
import { isOlderViewer } from "../../server/viewer-control.js";
import { getCliVersion } from "../../utils/spec-version.js";
import { currentProjectRoot, whenProjectRootSettled } from "../project-root.js";

/** How the tools reach the registry and the server record; tests pass their own. */
export interface CentralDeps {
  /** The registry over the farm in use, resolved from `cwd` (`resolveFarm`). */
  openRegistry: (cwd: string) => Promise<ProjectRegistry>;
  /** The central process serving the farm at `farmRoot`, when one runs. Starts nothing. */
  findRunningServer: (farmRoot: string) => Promise<RunningServer | null>;
  /** This CLI's version, compared with the central process's. */
  cliVersion: string;
}

export const DEFAULT_CENTRAL_DEPS: CentralDeps = {
  openRegistry: (cwd) => ProjectRegistry.open({ cwd }),
  findRunningServer: (farmRoot) => findRunningServer(farmRoot),
  cliVersion: getCliVersion(),
};

/** The directory a call is about: its `rootPath`, else the session's project root. */
export async function sessionRoot(rootPath?: string): Promise<string> {
  if (rootPath) return path.resolve(rootPath);
  await whenProjectRootSettled();
  return currentProjectRoot().root;
}

/** The checkout a call resolves to, with the registry it was resolved in. */
export interface SessionCheckout {
  registry: ProjectRegistry;
  resolved: ResolvedCheckout;
  /** Set when this call added the checkout's repository to the farm, and under another name than its folder's (#2161). */
  renamedFrom?: RegisterProjectResult["renamedFrom"];
}

/**
 * The checkout `dir` is in. With `register`, a repository no project owns yet is added to the
 * farm first (what an MCP root gets); without, an unowned folder gives null.
 */
export async function resolveSessionCheckout(
  dir: string,
  options: { register?: boolean; deps?: Pick<CentralDeps, "openRegistry"> } = {}
): Promise<SessionCheckout | null> {
  const deps = options.deps ?? DEFAULT_CENTRAL_DEPS;
  const registry = await deps.openRegistry(dir);
  if (!options.register) {
    const resolved = await registry.resolvePath(dir);
    return resolved ? { registry, resolved } : null;
  }
  // A second clone of a registered project has a folder name the farm already holds: it is
  // registered under a name of its own, not refused with a CLI call (#2161).
  const existing = await registry.resolvePath(dir);
  if (existing) return { registry, resolved: existing };
  const { renamedFrom } = await registry.registerProject(dir, { deriveNameOnClash: true });
  const resolved = await registry.resolvePath(dir);
  if (!resolved) throw new Error(`Registered the repository of ${dir}, but no checkout of it contains that path`);
  return { registry, resolved, ...(renamedFrom ? { renamedFrom } : {}) };
}

/** A link and what it says about the process it points at. */
export interface CentralLink {
  link: ViewerLink;
  record: ServerRecord;
  /** The process runs a CLI older than this one. */
  outdated: boolean;
}

/** The link to `ref` on the process `running` describes. */
export function centralLink(
  running: { record: ServerRecord; token: string | null },
  ref: CheckoutRef,
  target: ViewerLinkTarget = {},
  cliVersion: string = getCliVersion()
): CentralLink {
  return {
    link: viewerUrl(running.record, ref, target, running.token),
    record: running.record,
    outdated: isOlderViewer(running.record.cliVersion, cliVersion),
  };
}

/**
 * The link to `ref` when the farm's central process runs; null when none does. Reads the server
 * record only: it never starts a process.
 */
export async function runningCentralLink(
  farmRoot: string,
  ref: CheckoutRef,
  target: ViewerLinkTarget = {},
  deps: Pick<CentralDeps, "findRunningServer" | "cliVersion"> = DEFAULT_CENTRAL_DEPS
): Promise<CentralLink | null> {
  const running = await deps.findRunningServer(farmRoot);
  return running ? centralLink(running, ref, target, deps.cliVersion) : null;
}

/**
 * The link to a changeset of the checkout `dir` is in, when the central process runs: for a
 * refusal that tells the user to land it in the viewer. Best effort: null on anything it cannot
 * tell, never an error, so a refusal is never lost to it.
 */
export async function changesetLinkIfRunning(
  dir: string,
  changesetId: string | undefined,
  deps: CentralDeps = DEFAULT_CENTRAL_DEPS
): Promise<ViewerLink | null> {
  try {
    const session = await resolveSessionCheckout(dir, { deps });
    if (!session) return null;
    const found = await runningCentralLink(
      session.registry.farm.root,
      session.resolved.ref,
      changesetId ? { changeset: changesetId } : {},
      deps
    );
    return found?.link ?? null;
  } catch {
    return null;
  }
}

/**
 * Where a write to the model in `dir` lands, in words: "Lands on branch X in checkout main" (#1422).
 * `main` is the farm's key for a project's primary folder, whatever branch that folder is on, so a
 * landing result says the branch beside it. Best effort: null when the farm doesn't know the folder.
 */
export async function landsOnSentence(dir: string, deps: CentralDeps = DEFAULT_CENTRAL_DEPS): Promise<string | null> {
  try {
    const session = await resolveSessionCheckout(dir, { deps });
    if (!session) return null;
    const { ref, checkout } = session.resolved;
    const branch = checkout.branch ? `branch ${checkout.branch}` : "a detached HEAD (no branch)";
    return `Lands on ${branch} in checkout ${ref.checkout} (project ${ref.project}).`;
  } catch {
    return null;
  }
}

/** The real `EnsureCentralServer` (slice 3A of issue 1279): finds the farm's central process or starts one. */
export const loadedEnsureCentralServer: EnsureCentralServer = ensureCentralServer;

/** What the checkout guard needs to know about this process; tests inject it. */
export interface CheckoutViewerContext {
  /** Whether this process serves one `dr mcp` client in process (a build other than the installed dr). */
  inProcess: () => boolean;
  /** The CLI versions of the installed dr found at startup (empty when none was). */
  installedVersions: () => Promise<string[]>;
  findRunningServer: (farmRoot: string) => Promise<RunningServer | null>;
  /** This CLI's version. */
  cliVersion: string;
}

/**
 * Why an in-process `dr mcp` must not register its root or start the shared process, or null when it may
 * (#2270, the maintainer's option c). The shared process is the installed dr's: a checkout build never
 * starts or takes over it, so sessions on the installed dr never hand over to a development build.
 *
 * - A bridged session (the installed dr itself) is never refused here.
 * - An in-process session may register and start when this CLI is not newer than the running shared
 *   process, or, when none runs, than the installed dr (the process that would be started). With no
 *   process running and no installed dr found, this build is the only dr there is: it may.
 * - `restart: true` is refused in process: it replaces the shared process with this build.
 */
export async function checkoutViewerRefusal(
  farmRoot: string,
  options: { restart?: boolean },
  ctx: CheckoutViewerContext
): Promise<CLIError | null> {
  if (!ctx.inProcess()) return null;
  const advice = [
    "Open the viewer from the installed dr: its `dr mcp` session (or `dr serve`) starts and serves the shared process",
    `Or set ${MCP_IN_PROCESS_ENV}=0 so this session bridges to the shared DR process instead of serving this build`,
  ];
  const own = `this session serves in process from CLI ${ctx.cliVersion}, a build other than the installed dr`;
  if (options.restart === true) {
    return new CLIError(
      `restart: true would replace the shared DR process with this build: ${own}, so it never starts or replaces the process the installed dr shares. Nothing was registered or started.`,
      ErrorCategory.USER,
      advice
    );
  }
  const running = await ctx.findRunningServer(farmRoot);
  if (running) {
    if (!isOlderViewer(running.record.cliVersion, ctx.cliVersion)) return null;
    return new CLIError(
      `${own[0].toUpperCase()}${own.slice(1)}, and it is newer than the running shared DR process (CLI ${running.record.cliVersion || "unknown"}, pid ${running.record.pid}). ` +
        "Linking into it would register this checkout in the user farm and start a process on this build beside it, which the installed dr's sessions would then hand over to. Nothing was registered or started.",
      ErrorCategory.USER,
      advice
    );
  }
  const installed = (await ctx.installedVersions().catch((): string[] => [])).sort(compareCliVersions).pop();
  if (installed === undefined || !isOlderViewer(installed, ctx.cliVersion)) return null;
  return new CLIError(
    `${own[0].toUpperCase()}${own.slice(1)} (CLI ${installed}), and it is newer than the installed dr, so the shared DR process that would start here would run this build rather than the installed one. Nothing was registered or started.`,
    ErrorCategory.USER,
    advice
  );
}
