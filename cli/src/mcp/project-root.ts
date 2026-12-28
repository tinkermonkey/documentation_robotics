/** How many checkouts the no-model refusal names: a workspace folder can hold hundreds (#1906, #1925). */
const MAX_CHECKOUTS_NAMED = 3;

/** How many worktrees the refusal of a write names: a repository can hold any number of leftover ones (#2701). */
const MAX_WORKTREES_NAMED = 20;

/** True when `inner` is `outer` or inside it. */
function isWithin(outer: string, inner: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
}

/** How many leading path segments two absolute paths share. */
function sharedSegments(a: string, b: string): number {
  const x = a.split(path.sep);
  const y = b.split(path.sep);
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

/**
 * The few checkouts worth naming to a caller whose root has no model: the ones containing `cwd`
 * (the folder the agent works in) first, then those sharing the most of its path. Never the whole
 * registry (#1925).
 */
export function nearestCheckouts(checkouts: readonly string[], cwd: string | undefined, limit = MAX_CHECKOUTS_NAMED): string[] {
  if (!cwd) return checkouts.slice(0, limit);
  const here = realOrResolved(cwd);
  const ranked = checkouts.map((at, index) => ({ at, index, inside: isWithin(at, here), shared: sharedSegments(at, here) }));
  ranked.sort((a, b) => Number(b.inside) - Number(a.inside) || b.shared - a.shared || a.index - b.index);
  return ranked.slice(0, limit).map((r) => r.at);
}

/**
 * The refusal for a root with no model (#1723). It leads with the fix (pass rootPath, #1925), then
 * names the root and where it came from, then a few of the checkouts under it nearest `cwd`. The
 * server never picks one for the caller here: a session that can tell which one it is in
 * resolves to it before this is reached ({@link McpSessionRoot}).
 */
export function noModelAtRootMessage(root: string, from: string, checkouts: readonly string[], cwd?: string): string {
  const shown = nearestCheckouts(checkouts, cwd);
  const more =
    checkouts.length > shown.length
      ? ` (${checkouts.length - shown.length} more are registered under it: project_status with list: "checkouts" pages them)`
      : "";
  const known = shown.length > 0 ? ` Nearest checkouts with a model: ${shown.join(", ")}${more}.` : "";
  const why = existsSync(root) ? "no documentation-robotics/model/manifest.yaml in it or above it." : "the folder does not exist.";
  return `Pass rootPath with the checkout you are working in. No DR model at ${root} (from ${from}): ${why}${known}`;
}

/**
 * Why a call's `rootPath` is refused, before anything is read or written, or undefined when it names a
 * folder that is there (#2312). A path that is relative or gone would otherwise be resolved against the
 * server's own folder or walked up into a parent project, and the call would act on a model the caller
 * never named.
 */
export async function rootPathRefusal(rootPath: string | undefined): Promise<CLIError | undefined> {
  if (rootPath === undefined) return undefined;
  const fix = "Pass rootPath: the absolute path of the checkout you are working in (git worktree list shows a repository's checkouts)";
  if (!path.isAbsolute(rootPath)) {
    return new CLIError(`rootPath must be an absolute path: ${rootPath}. Nothing was read or written.`, ErrorCategory.USER, [fix]);
  }
  try {
    if ((await stat(rootPath)).isDirectory()) return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return new CLIError(`rootPath ${rootPath} does not exist. Nothing was read or written.`, ErrorCategory.NOT_FOUND, [fix]);
  }
  return new CLIError(`rootPath ${rootPath} is not a folder. Nothing was read or written.`, ErrorCategory.USER, [fix]);
}

/** A checkout a call with no `rootPath` could mean. */
export interface KnownCheckout {
  /** The `rootPath` that names it. */
  rootPath: string;
  /** Where the session has it from, or what to know about it, in words that follow the path. */
  from?: string;
  /** What it is, when the registry or git says ({@link describeCheckout}). */
  is?: string;
}

/**
 * What a session knows when a call with no `rootPath` could mean another checkout than the one it
 * would act on: its folders are not all in one checkout (#2341), or the repository has more than one
 * worktree (#2701).
 */
export interface CheckoutDisagreement {
  /** The checkout a call with no `rootPath` acts on. */
  served: KnownCheckout;
  /**
   * The others the session's folders are in, then the repository's other worktrees; none when the server
   * was started in no checkout at all.
   */
  others: KnownCheckout[];
  /** Why a write is refused, in the words that follow "it names no rootPath, and". */
  stops: string;
  /** Why a read's note asks for rootPath, as a sentence. */
  why: string;
  /** How many of the repository's worktrees `others` leaves out. */
  unlisted: number;
}

/**
 * The refusal of a call that writes, stages or indexes without a `rootPath` when it could mean another
 * checkout (#2341, #2701). It lists what the session knows and never says which is right: a subagent in
 * a worktree of its own shares its coordinator's connection, so the server can't see where it works.
 */
export function unnamedCheckoutRefusal(toolName: string, disagreement: CheckoutDisagreement): CLIError {
  const known = [disagreement.served, ...disagreement.others].map(
    (checkout) => `rootPath ${checkout.rootPath}: ${[checkout.is, checkout.from].filter(Boolean).join(", ")}`
  );
  const { unlisted } = disagreement;
  return new CLIError(
    `${toolName} was not run and nothing was written: it names no rootPath, and ${disagreement.stops}`,
    ErrorCategory.USER,
    [
      "Pass rootPath with the checkout you are working in, on this call and on every later call that writes, stages or indexes",
      ...known,
      ...(unlisted > 0 ? [`${unlisted} more worktrees of the repository are not listed here: git worktree list shows them all`] : []),
      "If you work in another checkout (a subagent in a worktree of its own), pass the folder that holds documentation-robotics/ there; git rev-parse --show-toplevel prints the top of the checkout",
    ]
  );
}

/** The note on a call that only reads, when it could mean another checkout than the one it read. */
export function disagreementNote(disagreement: CheckoutDisagreement): string {
  const { served } = disagreement;
  return `Read ${served.rootPath}, ${served.from}. ${disagreement.why} Pass rootPath to choose the checkout; a call that writes needs it.`;
}

/** One of the worktrees of a repository that has more than one. */
interface Worktree {
  path: string;
  branch: string | null;
  isMain: boolean;
}

/**
 * The worktrees of the repository whose checkout is `top`, when it has more than one; undefined when it
 * has one; why not, when git can't list them. The main worktree counts unless the repository is bare. A
 * linked one counts while its folder is a checkout, with or without a DR model: one that was deleted and
 * is still listed has nobody working in it.
 */
async function severalWorktrees(top: string): Promise<{ worktrees: Worktree[] } | { unreadable: string } | undefined> {
  let records;
  try {
    records = await listWorktrees(top);
  } catch (error) {
    return { unreadable: getErrorMessage(error).trim() };
  }
  const worktrees = records
    .map((record, index) => ({ ...record, isMain: index === 0 }))
    .filter((record) => !record.bare && (record.isMain || existsSync(path.join(record.path, ".git"))));
  return worktrees.length > 1 ? { worktrees } : undefined;
}

/**
 * The repository's worktrees that `named` doesn't hold yet, each by the `rootPath` that names it: the
 * folder in it that matches the served one (a model can sit below the top), else its top.
 */
function otherWorktrees(worktrees: readonly Worktree[], top: string, served: string, named: readonly KnownCheckout[]): KnownCheckout[] {
  const seen = new Set(named.map((checkout) => gitCheckoutTop(checkout.rootPath)));
  const within = isWithin(top, served) ? path.relative(top, served) : "";
  const found: KnownCheckout[] = [];
  for (const worktree of worktrees) {
    // In a submodule git names the main worktree by its git folder, which is no folder to pass.
    if (!existsSync(path.join(worktree.path, ".git"))) continue;
    const at = gitCheckoutTop(worktree.path);
    if (at === null || seen.has(at)) continue;
    const rootPath = existsSync(path.join(at, within)) ? path.join(at, within) : at;
    const name = worktree.isMain ? "the main worktree" : `worktree ${path.basename(at)}`;
    found.push({
      rootPath,
      is: `${name}, ${worktree.branch === null ? "detached" : `branch ${worktree.branch}`}`,
      ...(holdsModel(rootPath) ? {} : { from: "no DR model there yet" }),
    });
  }
  return found;
}

function holdsModel(folder: string): boolean {
  return existsSync(path.join(folder, "documentation-robotics", "model", "manifest.yaml"));
}

/**
 * The top of the git checkout `folder` is in: the nearest folder, itself or above, that holds `.git` (a
 * folder, or a linked worktree's file). Null for a folder that is gone or in no checkout.
 */
export function gitCheckoutTop(folder: string): string | null {
  let at: string;
  try {
    // The native form gives one spelling on a file system that ignores case.
    at = realpathSync.native(folder);
  } catch {
    return null;
  }
  for (;;) {
    if (existsSync(path.join(at, ".git"))) return at;
    const parent = path.dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}

/**
 * A checkout as an answer should name it: by what it is and the branch it has out, not by its
 * registry key. `main` is the farm's key for a project's primary folder whatever branch that
 * folder is on (a nested clone on `550-port-rule` is still `main`), so naming only the key reads as
 * "the main branch" and sends an agent to the wrong place (#1998).
 */
export function describeCheckout(ref: CheckoutRef, branch: string | null | undefined): string {
  const on = branch === undefined ? "" : branch === null ? ", detached" : `, branch ${branch}`;
  return ref.checkout === MAIN_CHECKOUT
    ? `the main worktree of ${ref.project}${on}`
    : `worktree ${ref.checkout} of ${ref.project}${on}`;
}

/**
 * Which project an MCP session serves when a tool call doesn't name one with `rootPath`
 * (issue 1279, `docs/design/USER_LEVEL_DR.md` sections 7 and 9).
 *
 * Every MCP session has its own {@link McpSessionRoot}. In order of precedence:
 * 1. DR_MCP_ROOT_PATH, set by a launcher that names the checkout (DrBot) and sent by the
 *    `dr mcp` bridge to the central process as the session's pinned root.
 * 2. The client's MCP roots: the folder the editor or agent session has open. The first root
 *    inside a registered project's checkout wins; else the first root, which the project
 *    registry then registers.
 * 3. A fallback: the central process's default checkout, or the server's working directory.
 *
 * Nothing here changes the process's working directory: two sessions in two checkouts run in
 * one process and never see each other's project. Tools read the session's root through
 * {@link currentProjectRoot}, which finds the session the call runs in from an
 * `AsyncLocalStorage` the tool dispatch sets ({@link runInMcpSession}). Code outside any session
 * (direct handler calls in tests) gets the process default session.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAIN_CHECKOUT, type CheckoutRef, type ProjectListEntry, type ResolvedCheckout } from "../core/checkout-types.js";
import { listWorktrees } from "../core/git-worktrees.js";
import type { RegistrationPreview } from "../core/project-registry.js";
import { findProjectRoot } from "../utils/project-paths.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../utils/errors.js";

export type ProjectRootSource = "env" | "client-roots" | "cwd";

/** Where a session's root came from, in words for an error message. */
export const PROJECT_ROOT_SOURCE_TEXT: Record<ProjectRootSource, string> = {
  env: "DR_MCP_ROOT_PATH",
  "client-roots": "the MCP client's roots",
  cwd: "the folder the server was launched in",
};

export interface ProjectRoot {
  /** Directory the session serves: tools load the model from here when no rootPath is given. */
  root: string;
  /** Where that directory came from. */
  source: ProjectRootSource;
  /** The project and checkout the root resolved to in the registry, when the session has one. */
  checkout?: CheckoutRef;
}

/**
 * How a session turns a path into a checkout: the central process's project registry. `register`
 * lets it add the project of an unregistered path (a client root, or the pinned path).
 */
export interface SessionCheckoutResolver {
  resolve(target: string, options: { register: boolean }): Promise<ResolvedCheckout | null>;
  /** The registered checkouts whose folder is the given one or inside it (paths); none when the registry can't list. */
  checkoutsUnder?(root: string): Promise<string[]>;
  /** For a folder whose repository no project owns: a sentence with the command that registers it (#2457); else undefined. */
  registrationNote?(target: string): Promise<string | undefined>;
}

/** A SessionCheckoutResolver over a project registry. */
export function registryCheckoutResolver(registry: {
  resolvePath(target: string): Promise<ResolvedCheckout | null>;
  resolveOrRegister(target: string): Promise<ResolvedCheckout>;
  listProjects?(): Promise<ProjectListEntry[]>;
  reload?(): Promise<void>;
  previewRegistration?(target: string): Promise<RegistrationPreview | null>;
}): SessionCheckoutResolver {
  // Another process may have registered a project since farm.yaml was read (#2457). A file that
  // can't be read leaves the registry as it was.
  const reread = () => registry.reload?.().catch(() => undefined);
  return {
    async registrationNote(target) {
      const preview = await registry.previewRegistration?.(target).catch(() => null);
      if (!preview) return undefined;
      return (
        `No farm project owns the repository ${preview.repository}, so project, checkout and branch are null and ` +
        `other checkouts' plans can't be seen. Register that repository (its worktrees come with it): ${preview.call}`
      );
    },
    async checkoutsUnder(root) {
      if (!registry.listProjects) return [];
      const top = realOrResolved(root);
      try {
        const found: string[] = [];
        for (const project of await registry.listProjects()) {
          for (const checkout of project.checkouts) {
            if (checkout.state !== "present") continue;
            const at = realOrResolved(checkout.path);
            // Only checkouts that hold a model: the ones a caller could pass as rootPath (#1906).
            if ((at === top || at.startsWith(top + path.sep)) && existsSync(path.join(at, "documentation-robotics", "model", "manifest.yaml"))) {
              found.push(at);
            }
          }
        }
        return found.sort();
      } catch {
        return [];
      }
    },
    async resolve(target, { register }) {
      try {
        if (register) return await registry.resolveOrRegister(target);
        const found = await registry.resolvePath(target);
        if (found) return found;
        await reread();
        return await registry.resolvePath(target);
      } catch {
        // Not in a git working tree, or its name is held by another repository: no checkout.
        return null;
      }
    },
  };
}

/**
 * The directory to serve for a path that resolved to a checkout: the project root holding the
 * checkout's model (`.../documentation-robotics/model`) when the path is at or above it, else the
 * path itself.
 */
export function servedRootFor(target: string, resolved: ResolvedCheckout | null): string {
  if (!resolved) return path.resolve(target);
  const full = realOrResolved(target);
  const parts = path.resolve(resolved.modelPath).split(path.sep);
  const n = parts.length;
  if (n >= 2 && parts[n - 2] === "documentation-robotics" && parts[n - 1] === "model") {
    const projectRoot = parts.slice(0, n - 2).join(path.sep) || path.sep;
    if (projectRoot === full || projectRoot.startsWith(full + path.sep)) return projectRoot;
  }
  return full;
}

function realOrResolved(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export interface FollowClientRootsOptions {
  /** Called after the session moved to a different root (drop cached models, warm the new one). */
  onChange?: (root: string) => void | Promise<void>;
  /** Give up on a client that doesn't answer roots/list within this time (default 5s). */
  timeoutMs?: number;
  log?: (message: string) => void;
}

export interface McpSessionRootOptions {
  /** Where the session serves until something better is known (source "cwd"). */
  fallback?: string;
  /** Resolves paths to checkouts; without one (no registry) roots are served as they are. */
  resolver?: SessionCheckoutResolver;
  /** The folder the agent session runs in: a client root with no model resolves to the one checkout it is in (#1925). */
  callerCwd?: string;
  /** The `dr mcp` bridge the session came through, and its CLI (#2227); absent for a client connected to /mcp directly. */
  bridge?: BridgeCli;
  log?: (message: string) => void;
}

/**
 * The CLI of the `dr mcp` bridge a session came through (#2227). Each session's bridge is a stdio
 * process of its own that keeps the code it started with until the client reconnects it, so it can
 * be older than the DR process it talks to, or than the dr installed where it was loaded from.
 */
export interface BridgeCli {
  /** The bridge's own CLI version; null for a bridge from before CLI 0.23.0, which doesn't send it. */
  version: string | null;
  /** The dr installed where the bridge was loaded from, read when the session started; null when unread or not sent. */
  installed: string | null;
}

/** One MCP session's project: its pinned root, else its client's roots, else a fallback. */
export class McpSessionRoot {
  private current: ProjectRoot;
  private settled: Promise<void> = Promise.resolve();
  /** The client's roots changed (or were never asked for) and are to be asked before the next tool call. */
  private rootsStale = false;
  /** The distinct checkouts the client's roots are in, when more than one (a real conflict). */
  private conflict: CheckoutRef[] = [];
  /** The folders the client's roots name, as it last gave them. */
  private rootFolders: string[] = [];
  private readonly resolver?: SessionCheckoutResolver;
  private readonly log: (message: string) => void;
  /** The folder the agent session runs in, when known. */
  readonly callerCwd?: string;
  /** The bridge the session came through, when it came through one (#2227). */
  readonly bridge?: BridgeCli;

  constructor(options: McpSessionRootOptions = {}) {
    this.current = { root: options.fallback ?? process.cwd(), source: "cwd" };
    this.callerCwd = options.callerCwd;
    if (options.bridge) this.bridge = { ...options.bridge };
    this.resolver = options.resolver;
    this.log = options.log ?? ((message: string) => process.stderr.write(`[mcp] ${message}\n`));
  }

  /** The directory the session serves, where it came from and its checkout. */
  get(): ProjectRoot {
    return { ...this.current, ...(this.current.checkout ? { checkout: { ...this.current.checkout } } : {}) };
  }

  /**
   * The checkouts the client's roots are in when they are in more than one, first served: the
   * session can't know which the user means, so the caller asks for an explicit `rootPath`.
   */
  get conflictingRoots(): CheckoutRef[] {
    return this.conflict.map((ref) => ({ ...ref }));
  }

  /**
   * Whether a call with no `rootPath` could act on a checkout the caller doesn't mean; undefined when it
   * can't. It can when the folders this session knows are in different checkouts (#2341): the client's
   * roots, the folder the server was started in, and the root served, which is neither when a session
   * started outside every known project gets the process's default checkout. It can too when the served
   * checkout's repository has more than one worktree (#2701): a subagent in one of them shares this
   * connection, and no folder the session knows says so.
   *
   * A pinned session (DR_MCP_ROOT_PATH) never disagrees: its launcher named the checkout. A folder with
   * no model that no farm project owns (a home folder, a submodule) is no evidence against the client's roots.
   */
  async checkoutDisagreement(): Promise<CheckoutDisagreement | undefined> {
    await this.settled;
    const { root, source } = this.current;
    // A root that is gone is refused by name when the model is loaded (#2312).
    if (source === "env" || !existsSync(root)) return undefined;
    const viaRoots = source === "client-roots";
    const others: KnownCheckout[] = [];
    /** Adds the checkout `folder` is in when it isn't the served one; false when it is in none DR knows. */
    const add = async (folder: string, from: string): Promise<boolean> => {
      const at = await this.checkoutAt(folder);
      if (!at) return false;
      if (!(await this.sameCheckout(folder, root)) && !others.some((other) => other.rootPath === at.rootPath)) others.push({ ...at, from });
      return true;
    };

    if (viaRoots) {
      for (const folder of this.rootFolders) await add(folder, "where another of the client's roots is");
    }
    const manyRoots = others.length > 0;

    const cwd = this.callerCwd;
    let outside = false;
    if (cwd && existsSync(cwd) && !(await add(cwd, "where the dr server was started")) && !viaRoots) {
      outside = !(await this.sameCheckout(cwd, root));
    }
    const foldersDisagree = others.length > 0 || outside;
    const top = gitCheckoutTop(root);
    // Read on every such call, never remembered: a subagent's worktree appears in the middle of a session.
    const several = top === null ? undefined : await severalWorktrees(top);
    if (!foldersDisagree && !several) return undefined;

    const startedHere = !!cwd && existsSync(cwd) && (await this.sameCheckout(cwd, root));
    const served: KnownCheckout = {
      ...((await this.checkoutAt(root)) ?? { rootPath: realOrResolved(root) }),
      from: viaRoots
        ? "where the client's roots are"
        : startedHere
          ? "where the dr server was started"
          : "the DR process's default, which this session did not choose",
    };
    if (outside && cwd) {
      // Started above the repositories: the checkouts under that folder are the likely ones.
      for (const at of nearestCheckouts(await this.checkoutsUnder(cwd), cwd)) {
        await add(at, `under ${cwd}, where the dr server was started`);
      }
    }
    const worktrees = several && "worktrees" in several && top !== null ? otherWorktrees(several.worktrees, top, served.rootPath, [served, ...others]) : [];
    const listed = [...others, ...worktrees.slice(0, MAX_WORKTREES_NAMED)];
    const unlisted = Math.max(0, worktrees.length - MAX_WORKTREES_NAMED);
    const known = { served, others: listed, unlisted };

    if (foldersDisagree) {
      const why = manyRoots
        ? "The client's roots are in more than one checkout."
        : viaRoots
          ? `The client's roots are in ${served.rootPath}, but the dr server was started in ${cwd}.`
          : `The client named no roots, and the dr server was started in ${cwd}, which is not in ${served.rootPath}.`;
      return { ...known, why, stops: `this session's folders disagree about the checkout. ${why}` };
    }
    if (several && "unreadable" in several) {
      this.log(`git could not list the worktrees of ${served.rootPath}: ${several.unreadable}`);
      return {
        ...known,
        why: "Git could not list its repository's worktrees.",
        stops: `git could not list the worktrees of ${served.rootPath}, so the server can't tell whether it is the only checkout: ${several.unreadable}`,
      };
    }
    return {
      ...known,
      why: "Its repository has more than one worktree.",
      stops:
        `the repository of ${served.rootPath} has more than one worktree. The server can't see which one you work in: ` +
        "a subagent in a worktree of its own shares its coordinator's connection.",
    };
  }

  /**
   * The checkout `folder` is in, by the `rootPath` that names it and what the registry says it is: one that
   * holds a model, there or above it, or one of a farm project (whose model may sit below the git top).
   * Null for any other folder.
   */
  private async checkoutAt(folder: string): Promise<{ rootPath: string; is?: string } | null> {
    const found = await findProjectRoot(folder, { withinCheckout: true }).catch(() => null);
    if (!found && gitCheckoutTop(folder) === null) return null;
    const resolved = (await this.resolver?.resolve(folder, { register: false }).catch(() => null)) ?? null;
    const rootPath = found ?? (resolved ? servedRootFor(resolved.checkout.path, resolved) : null);
    if (rootPath === null) return null;
    return { rootPath: realOrResolved(rootPath), ...(resolved ? { is: describeCheckout(resolved.ref, resolved.checkout.branch) } : {}) };
  }

  /** Whether two folders are in one checkout: one git checkout, one registered checkout, or, outside git, one inside the other. */
  private async sameCheckout(a: string, b: string): Promise<boolean> {
    const topA = gitCheckoutTop(a);
    const topB = gitCheckoutTop(b);
    if (topA !== null && topA === topB) return true;
    if (topA === null && topB === null && (isWithin(realOrResolved(b), realOrResolved(a)) || isWithin(realOrResolved(a), realOrResolved(b)))) return true;
    if (!this.resolver) return false;
    const [refA, refB] = await Promise.all([a, b].map(async (at) => (await this.resolver!.resolve(at, { register: false }).catch(() => null))?.ref));
    return refA !== undefined && refB !== undefined && refA.project === refB.project && refA.checkout === refB.checkout;
  }

  /** The registered checkouts under `root` (none when the session has no registry). */
  async checkoutsUnder(root: string): Promise<string[]> {
    return (await this.resolver?.checkoutsUnder?.(root).catch(() => [])) ?? [];
  }

  /** Resolves once the session knows which project it serves. */
  whenSettled(): Promise<void> {
    return this.settled;
  }

  /** Resolves the fallback root to its checkout, when it is in one (no registration). */
  resolveFallback(): Promise<void> {
    return this.chain(async () => {
      if (this.current.source !== "cwd" || !this.resolver) return;
      const resolved = await this.resolver.resolve(this.current.root, { register: false });
      if (this.current.source !== "cwd") return;
      this.current = { root: servedRootFor(this.current.root, resolved), source: "cwd", ...checkoutOf(resolved) };
    });
  }

  /**
   * Pins the session to a launcher's root (DR_MCP_ROOT_PATH); client roots are then ignored. The
   * path is resolved through the registry, registering its project when none owns it.
   */
  pin(root: string): Promise<void> {
    this.current = { root: path.resolve(root), source: "env" };
    return this.chain(async () => {
      const resolved = this.resolver ? await this.resolver.resolve(root, { register: true }) : null;
      this.current = { root: servedRootFor(root, resolved), source: "env", ...checkoutOf(resolved) };
    });
  }

  /** The client's roots are to be asked for before the next tool call (it initialized, or said they changed). */
  markRootsStale(): void {
    if (this.current.source !== "env") this.rootsStale = true;
  }

  /** Whether the next tool call should ask the client for its roots first. */
  get needsRoots(): boolean {
    return this.rootsStale && this.current.source !== "env";
  }

  /**
   * Asks the client for its roots and serves the chosen one. Never throws: a client that fails or
   * doesn't answer leaves the session where it is. A pinned root (DR_MCP_ROOT_PATH) wins.
   */
  follow(
    listRoots: () => Promise<{ roots: ReadonlyArray<{ uri: string }> }>,
    options: FollowClientRootsOptions = {}
  ): Promise<void> {
    const log = options.log ?? this.log;
    const timeoutMs = options.timeoutMs ?? 5000;
    this.rootsStale = false;
    return this.chain(async () => {
      if (this.current.source === "env") return;

      let uris: string[];
      try {
        const { roots } = await withTimeout(listRoots(), timeoutMs);
        uris = roots.map((root) => root.uri);
      } catch (error) {
        log(`client roots unavailable (${getErrorMessage(error)}); serving from ${this.current.root}`);
        return;
      }

      const paths = rootUrisToPaths(uris);
      const picked = await this.checkoutOfCallerCwd(await pickProjectRoot(paths, undefined, this.resolver));
      this.rootFolders = paths;
      if (!picked) return;
      this.conflict = await this.distinctCheckouts(paths, picked);
      const before = this.current.root;
      this.current = { root: picked.root, source: "client-roots", ...checkoutOf(picked.checkout) };
      if (picked.root === before) return;
      try {
        await options.onChange?.(picked.root);
      } catch (error) {
        log(`after moving to ${picked.root}: ${getErrorMessage(error)}`);
      }
    });
  }

  /**
   * A client root that holds no model (a workspace folder above the checkouts) but contains the
   * checkout the agent session runs in: that checkout is the one the caller means, and it is
   * unambiguous, so it is served instead of the empty root (#1925). Any other root stands.
   */
  private async checkoutOfCallerCwd(picked: PickedRoot | undefined): Promise<PickedRoot | undefined> {
    if (!picked || !this.resolver || !this.callerCwd) return picked;
    if (await findProjectRoot(picked.root, { withinCheckout: true }).catch(() => null)) return picked;
    const resolved = await this.resolver.resolve(this.callerCwd, { register: false }).catch(() => null);
    if (!resolved) return picked;
    // The project root holding the checkout's model, not the caller's subfolder of it.
    const root = path.dirname(path.dirname(path.resolve(resolved.modelPath)));
    if (!isWithin(realOrResolved(picked.root), realOrResolved(root))) return picked;
    if (!existsSync(path.join(root, "documentation-robotics", "model", "manifest.yaml"))) return picked;
    return { root, checkout: resolved };
  }

  /** The checkouts `paths` are in, the picked one first, when they are in more than one; else none. */
  private async distinctCheckouts(paths: readonly string[], picked: PickedRoot): Promise<CheckoutRef[]> {
    if (!this.resolver || !picked.checkout) return [];
    const seen = new Map<string, CheckoutRef>([[`${picked.checkout.ref.project}\0${picked.checkout.ref.checkout}`, { ...picked.checkout.ref }]]);
    for (const target of paths) {
      const resolved = await this.resolver.resolve(target, { register: false }).catch(() => null);
      if (resolved) seen.set(`${resolved.ref.project}\0${resolved.ref.checkout}`, seen.get(`${resolved.ref.project}\0${resolved.ref.checkout}`) ?? { ...resolved.ref });
    }
    return seen.size > 1 ? [...seen.values()] : [];
  }

  /** Test-only: forget any chosen root and pending resolution. */
  reset(root: string = process.cwd()): void {
    this.conflict = [];
    this.rootFolders = [];
    this.current = { root, source: "cwd" };
    this.settled = Promise.resolve();
    this.rootsStale = false;
  }

  /** Runs `step` after every earlier resolution; assigned before any await, so a call that arrives next waits on it. */
  private chain(step: () => Promise<void>): Promise<void> {
    const previous = this.settled;
    this.settled = (async () => {
      await previous;
      try {
        await step();
      } catch (error) {
        this.log(`resolving the session's project failed: ${getErrorMessage(error)}`);
      }
    })();
    return this.settled;
  }
}

function checkoutOf(resolved: ResolvedCheckout | null | undefined): { checkout?: CheckoutRef } {
  return resolved ? { checkout: { ...resolved.ref } } : {};
}

const sessions = new AsyncLocalStorage<McpSessionRoot>();
const processDefault = new McpSessionRoot();

/** Runs `fn` as part of `session`: currentProjectRoot and loadModel then serve that session's project. */
export function runInMcpSession<T>(session: McpSessionRoot, fn: () => T): T {
  return sessions.run(session, fn);
}

/** The session the current call runs in, else the process default. */
export function currentMcpSession(): McpSessionRoot {
  return sessions.getStore() ?? processDefault;
}

/** The directory the current session serves, where it came from and its checkout. */
export function currentProjectRoot(): ProjectRoot {
  return currentMcpSession().get();
}

/**
 * Resolves once the current session knows which project to serve. Tool calls and model loads
 * wait on this so none runs against the wrong folder while the client's roots are being asked for.
 */
export function whenProjectRootSettled(): Promise<void> {
  return currentMcpSession().whenSettled();
}

/** Pins the process default session to a launcher's root; client roots are then ignored. */
export function markEnvProjectRoot(root: string): void {
  void processDefault.pin(root);
}

/** Test-only: forget the process default session's root and pending resolution. */
export function resetProjectRoot(root: string = process.cwd()): void {
  processDefault.reset(root);
}

/** {@link McpSessionRoot.follow} for the current session (the process default outside one). */
export function followClientRoots(
  listRoots: () => Promise<{ roots: ReadonlyArray<{ uri: string }> }>,
  options: FollowClientRootsOptions = {}
): Promise<void> {
  return currentMcpSession().follow(listRoots, options);
}

/** Local paths for the `file://` root URIs; roots with other schemes are skipped. */
export function rootUrisToPaths(uris: readonly string[]): string[] {
  const paths: string[] = [];
  for (const uri of uris) {
    if (!uri.startsWith("file:")) continue;
    try {
      paths.push(fileURLToPath(uri));
    } catch {
      // A malformed file URI can't name a folder; skip it.
    }
  }
  return paths;
}

/** The root a session serves, with the checkout it resolved to. */
export interface PickedRoot {
  root: string;
  checkout: ResolvedCheckout | null;
}

/**
 * The checkout to serve, from the client's roots. With a registry: the first root inside a
 * registered project's checkout, else the first root, which the registry then registers (a root
 * outside any git working tree is served as it is). Without one: the first root inside a DR
 * project (a documentation-robotics/ folder at or above it), else the first root. Undefined when
 * there are no usable roots.
 */
export async function pickProjectRoot(
  paths: readonly string[],
  findProject: (path: string) => Promise<string | null> = findProjectRoot,
  resolver?: SessionCheckoutResolver
): Promise<PickedRoot | undefined> {
  if (paths.length === 0) return undefined;
  if (resolver) {
    for (const target of paths) {
      const resolved = await resolver.resolve(target, { register: false });
      if (resolved) return { root: servedRootFor(target, resolved), checkout: resolved };
    }
    const first = paths[0];
    const registered = await resolver.resolve(first, { register: true });
    return { root: servedRootFor(first, registered), checkout: registered };
  }
  for (const target of paths) {
    if (await findProject(target)) return { root: target, checkout: null };
  }
  return { root: paths[0], checkout: null };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
