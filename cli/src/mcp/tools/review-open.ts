/**
 * review_open — hand the human a link that opens a changeset on the graph in the shared viewer
 * (issue 1279, design section 9).
 *
 * One central DR process serves every project and checkout of a farm. review_open resolves the
 * call's checkout through the project registry (registering its repository when no project owns
 * it yet) and returns a `ViewerLink` to the changeset on that process: the route and the token in
 * the URL fragment. It gets the process through an injected `EnsureCentralServer`, which finds the
 * running one or starts `dr serve` detached; it spawns no viewer of its own.
 *
 * A running process older than this CLI is kept while a tab, MCP session or DrBot turn is
 * connected; `EnsureCentralServer` then gives a notice, which review_open passes on. `restart:
 * true` replaces the process: it ends DrBot chats in every checkout, so the agent asks the user
 * first. The process is stopped only once its pid is confirmed (as `dr serve --stop` confirms it),
 * and never from inside itself.
 *
 * An in-process `dr mcp` (a checkout build, not the installed dr) registers the root and starts the
 * process only when its CLI is not newer than the running shared process, or than the installed dr when
 * none runs; otherwise it refuses and says to open the viewer from the installed dr (#2270). It never
 * restarts the shared process.
 *
 * `createViewerLinkOpener` is the part every link tool shares: viewer_link (viewer-link.ts) hands out
 * links to anything in the model through the same checkout resolution, process start and restart.
 *
 * DrBot does not get these tools: it already lives in the viewer (coding-agents/drbot-mcp.ts).
 */

import { z } from "zod";
import { changesetArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ServerRecord } from "../../core/checkout-types.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import type { Model } from "../../core/model.js";
import type { ViewerLinkTarget } from "../../server/viewer-link.js";
import type { EnsureCentralServer } from "../../server/central-mcp-contract.js";
import { serveCommand } from "../../commands/serve.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { ProjectRegistrationRefused } from "../../core/project-registry.js";
import { installedCliVersions, isServingInProcess } from "../../utils/serving-mode.js";
import { jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { resolveChangeset } from "./changeset-shared.js";
import {
  DEFAULT_CENTRAL_DEPS,
  centralLink,
  checkoutViewerRefusal,
  loadedEnsureCentralServer,
  resolveSessionCheckout,
  type CentralDeps,
} from "./central-viewer.js";

const inputSchema = {
  changeset: changesetArgument("Changeset ID or name. Defaults to the active changeset."),
  restart: z
    .boolean()
    .optional()
    .describe(
      "Replace the central DR process serving the viewer with a fresh one. Use it when review_open says the process is " +
        "older than this CLI; it ends every DrBot chat running in it, in every project, so ask the user first."
    ),
  rootPath: rootPathSchema,
};

export type ReviewOpenArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export interface ReviewOpenDeps extends CentralDeps {
  /** Finds the farm's central process, or starts it (slice 3A's `ensureCentralServer`). */
  ensureCentralServer: EnsureCentralServer;
  /**
   * Stops the farm's running central process, for `restart: true`, once its pid is confirmed to be
   * that process. `cwd` resolves the farm. Throws when it can't.
   */
  stopCentralServer: (cwd: string) => Promise<void>;
  /** This process's pid: a process never stops itself. */
  selfPid: number;
  /** Whether this process serves one `dr mcp` client in process (a checkout build): it leaves the shared process alone when it is newer (#2270). */
  inProcess: () => boolean;
  /** The CLI versions of the installed dr found at startup, for an in-process session. */
  installedVersions: () => Promise<string[]>;
}

/** `dr serve --stop` for the farm `cwd` is in: the same confirmation before any signal. */
async function stopWithServe(cwd: string): Promise<void> {
  await serveCommand({ stop: true, json: true }, { cwd, out: () => {} });
}

const DEFAULT_DEPS: ReviewOpenDeps = {
  ...DEFAULT_CENTRAL_DEPS,
  ensureCentralServer: loadedEnsureCentralServer,
  stopCentralServer: stopWithServe,
  selfPid: process.pid,
  inProcess: isServingInProcess,
  installedVersions: installedCliVersions,
};

/** What to tell the human about an older process that was kept, when `EnsureCentralServer` gave no notice. */
function outdatedNotice(record: ServerRecord, cliVersion: string): string {
  return (
    `The DR process serving the viewer runs CLI ${record.cliVersion}; this CLI is ${cliVersion}, so it lacks its fixes. ` +
    "To replace it, ask the user, then call review_open with restart: true. That ends every DrBot chat running in it."
  );
}

/** What a link tool decides once the model is loaded: where the link points, and what to say about it. */
export interface ResolvedLinkTarget {
  target: ViewerLinkTarget;
  /** Fields for the result, beside the link's own. */
  details?: Record<string, unknown>;
  /** What the human or the agent should know about this link. */
  notice?: string;
}

/** The arguments every link tool takes for the process that serves the link. */
export interface LinkOpenArgs {
  restart?: boolean;
  rootPath?: string;
}

/**
 * Builds the opener the link tools share: it resolves the call's checkout through the registry
 * (registering a repository no project owns yet), starts or finds the central process, honours
 * `restart`, and returns the authenticated link `resolveTarget` chose. Tests inject the registry,
 * the central process and the stop.
 */
export function createViewerLinkOpener(overrides: Partial<ReviewOpenDeps> = {}) {
  const deps: ReviewOpenDeps = { ...DEFAULT_DEPS, ...overrides };

  /** Stops the running central process for a restart; refuses to stop the one answering this call. */
  async function stopForRestart(cwd: string): Promise<{ pid: number; cliVersion: string } | null> {
    const session = await resolveSessionCheckout(cwd, { deps });
    const farmRoot = session?.registry.farm.root ?? (await deps.openRegistry(cwd)).farm.root;
    const running = await deps.findRunningServer(farmRoot);
    if (!running) return null;
    if (running.record.pid === deps.selfPid) {
      throw new CLIError(
        `restart: true can't replace the DR process from inside it: this MCP session is served by that process (pid ${running.record.pid}).`,
        ErrorCategory.USER,
        ["Call this tool without restart for the link; the next dr MCP session replaces an older process once nothing is connected to it"]
      );
    }
    await deps.stopCentralServer(cwd);
    return { pid: running.record.pid, cliVersion: running.record.cliVersion };
  }

  return async function openViewerLink(
    args: LinkOpenArgs,
    resolveTarget: (model: Model, manager: StagingAreaManager) => Promise<ResolvedLinkTarget>
  ): Promise<CallToolResult> {
    return runTool(async () => {
      const model = await loadModel(args.rootPath);
      const manager = new StagingAreaManager(model.rootPath, model);
      const resolved = await resolveTarget(model, manager);

      // An in-process session (a checkout build) registers nothing and starts nothing when it is newer
      // than the shared process: the shared process is the installed dr's (#2270).
      if (deps.inProcess()) {
        const farmRoot = (await deps.openRegistry(model.rootPath)).farm.root;
        const refusal = await checkoutViewerRefusal(farmRoot, { restart: args.restart }, deps);
        if (refusal) throw refusal;
      }

      let session;
      try {
        session = await resolveSessionCheckout(model.rootPath, { register: true, deps });
      } catch (error) {
        // The registry says why it can't take the folder (not in a git working tree, an old farm file); say what to call.
        // Any other failure (an unwritable farm file, say) keeps its own category and message.
        if (!(error instanceof ProjectRegistrationRefused)) throw error;
        throw new CLIError(error instanceof Error ? error.message : String(error), ErrorCategory.USER, [
          `project_list shows which checkouts the farm holds; call this tool again with rootPath set to the folder of a git checkout of the project (now ${model.rootPath})`,
        ]);
      }
      if (!session) {
        throw new CLIError(`No project in the farm owns ${model.rootPath}.`, ErrorCategory.USER, [
          "project_list shows which checkouts the farm holds; call this tool again with rootPath set to one of them",
        ]);
      }
      const ref = session.resolved.ref;
      const registeredNotice = session.renamedFrom
        ? `This checkout is a second clone of '${session.renamedFrom.name}' (held by ${session.renamedFrom.heldBy}), so it was added to the farm as project '${ref.project}'; the link opens it there.`
        : undefined;

      const replaced = args.restart === true ? await stopForRestart(model.rootPath) : null;
      const ensured = await deps.ensureCentralServer({ cwd: model.rootPath });
      const { link, outdated } = centralLink(ensured, ref, resolved.target, deps.cliVersion);
      const notices = [
        ensured.notice || outdated ? (ensured.notice ?? outdatedNotice(ensured.record, deps.cliVersion)) : undefined,
        registeredNotice,
        resolved.notice,
      ].filter((n): n is string => Boolean(n));

      return jsonResult({
        url: link.url,
        link,
        project: ref.project,
        checkout: ref.checkout,
        // `main` is the key of a project's primary folder, whatever branch it is on (#1422).
        branch: session.resolved.checkout.branch,
        ...resolved.details,
        port: ensured.record.port,
        started: ensured.started,
        serverCliVersion: ensured.record.cliVersion,
        ...(outdated ? { outdated: true, cliVersion: deps.cliVersion } : {}),
        ...(notices.length > 0 ? { notice: notices.join(" ") } : {}),
        ...(replaced ? { replaced } : {}),
      });
    });
  };
}

/** Builds the review_open handler; tests inject the registry, the central process and the stop. */
export function createReviewOpenHandler(overrides: Partial<ReviewOpenDeps> = {}) {
  const open = createViewerLinkOpener(overrides);
  return async function reviewOpenHandler(args: ReviewOpenArgs): Promise<CallToolResult> {
    return open(args, async (_model, manager) => {
      const changeset = await resolveChangeset(manager, args.changeset, "changeset");
      return {
        target: { changeset: changeset.id },
        details: { changesetId: changeset.id, changesetName: changeset.name },
      };
    });
  };
}

export const reviewOpenHandler = createReviewOpenHandler();

export const reviewOpenTool: McpToolDefinition<typeof inputSchema> = {
  name: "review_open",
  description:
    "Get a link that opens a changeset (by id or name; default the active one) on the graph in the DR viewer, " +
    "for the human to review. For a link to anything else in the model (an element, a layer, a diagram, a spec type, " +
    "a relationship, an annotation, or the model itself) use viewer_link. One central DR process serves every project and checkout; the link names this " +
    "project and checkout, and review_open starts that process when none runs. When the running process is older than " +
    "this CLI and something is connected to it, it is kept: the result has outdated: true and a notice to relay, and " +
    "restart: true replaces it (ask the user first: it ends every DrBot chat in it). The token is in the link's " +
    "fragment; give the human the url as it is, and never send them to the CLI. They comment on elements there, " +
    "including ones the plan adds (read them with annotation_list, answer with annotation_reply), and commit the " +
    "changeset there when the work lands. A dr mcp started from a build other than the installed dr (server.serving in " +
    "project_status says) registers the checkout and starts the process only when its CLI is not newer than the shared " +
    "process; when newer it does neither and says to open the viewer from the installed dr, or to set " +
    "DR_MCP_IN_PROCESS=0; restart is refused there.",
  inputSchema,
  writes: () => false,
  handler: (args) => reviewOpenHandler(args),
};
