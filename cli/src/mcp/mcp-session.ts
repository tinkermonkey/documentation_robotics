/**
 * One MCP session in the central process (issue 1279, slice 3A): which checkout it serves and
 * the environment its calls run under. The `/mcp` endpoint makes one per session from the
 * session's initialize request; the tool dispatch (tool-registry.ts) runs each call in it.
 */

import { randomUUID } from "node:crypto";
import type { McpResultCheckout } from "../server/central-mcp-contract.js";
import type { SessionEnvValues } from "../core/session-env.js";
import { MAIN_CHECKOUT } from "../core/checkout-types.js";
import { describeCheckout, McpSessionRoot, type BridgeCli, type SessionCheckoutResolver } from "./project-root.js";

export interface McpSessionOptions {
  /** Resolves paths to checkouts (the central process's project registry). */
  resolver?: SessionCheckoutResolver;
  /** DR_MCP_ROOT_PATH as the bridge sent it: the session serves this checkout, whatever its roots. */
  pinnedRoot?: string;
  /** Where the session serves until its client's roots are known. */
  fallback?: string;
  /**
   * The folder the agent session runs in (the bridge's working directory): what the session's answers are
   * checked against, so one that reads another checkout says so (#1584).
   */
  callerCwd?: string;
  /** The session's values of the variables in SESSION_ENV_KEYS (core/session-env.ts). */
  env?: SessionEnvValues;
  /** The `dr mcp` bridge the session came through, and its CLI (#2227). */
  bridge?: BridgeCli;
  log?: (message: string) => void;
}

export class McpSession {
  readonly root: McpSessionRoot;
  readonly env: SessionEnvValues;
  /**
   * Who this session's writes are from (core/changeset-write-activity.ts): one central process
   * serves every session and the viewer, so a process id can't tell them apart.
   */
  readonly writer = `mcp:${randomUUID().slice(0, 8)}`;
  /** The folder the agent session runs in, when known. */
  readonly callerCwd?: string;
  private readonly resolver?: SessionCheckoutResolver;

  constructor(options: McpSessionOptions = {}) {
    this.resolver = options.resolver;
    this.callerCwd = options.callerCwd;
    this.env = { ...(options.env ?? {}) };
    this.root = new McpSessionRoot({
      fallback: options.fallback,
      resolver: options.resolver,
      callerCwd: options.callerCwd,
      ...(options.bridge ? { bridge: options.bridge } : {}),
      log: options.log,
    });
    if (options.pinnedRoot) void this.root.pin(options.pinnedRoot);
    else void this.root.resolveFallback();
  }

  /** The client initialized: ask for its roots before the next tool call (none when it is pinned). */
  clientInitialized(): void {
    this.root.markRootsStale();
  }

  /**
   * The checkout a call resolved to: the one `rootPath` is in (through the registry, without
   * registering anything), else the session's. Null when the registry knows no checkout there.
   * The branch is read now, not remembered from when the session's root was resolved: a checkout
   * can change branch under a long session (#1422).
   */
  async checkoutFor(rootPath: string | undefined): Promise<McpResultCheckout | null> {
    const named = await this.namedCheckout(rootPath);
    if (!named || !this.callerCwd || !this.resolver) return named;
    // An explicit rootPath is the caller's deliberate choice, not a default to second-guess: the
    // bridge's working directory (often the main checkout) is no better an answer (#1868).
    if (rootPath !== undefined && rootPath !== "") return named;
    const roots = this.root.get();
    const viaRoots = roots.source === "client-roots";
    // Roots in more than one checkout: a real conflict, so ask for an explicit rootPath (#1868).
    const conflict = viaRoots ? this.root.conflictingRoots : [];
    if (conflict.length > 1) {
      const names = conflict.map((ref) => `${ref.project}/${ref.checkout}`).join(", ");
      return {
        ...named,
        warning:
          `The client's roots are in more than one checkout (${names}); this call read checkout ${named.checkout} of project ${named.project}. ` +
          "Pass rootPath to read and write the checkout you mean.",
      };
    }
    // Another checkout than the one the agent session runs in (#1584).
    const here = (await this.resolver.resolve(this.callerCwd, { register: false }).catch(() => null)) ?? null;
    if (!here) return named;
    if (here.ref.project === named.project && here.ref.checkout === named.checkout) return named;
    const namedIs = describeCheckout(named, named.branch);
    // The server starts in the project's main worktree whatever worktree the session works in, so a
    // linked worktree of that project is the session's checkout, not a mistake to correct: say
    // which one answered, and never send the caller to the main worktree's branch (#1998).
    if (here.ref.project === named.project && here.ref.checkout === MAIN_CHECKOUT && named.checkout !== MAIN_CHECKOUT) {
      const why = viaRoots ? "the one the client's roots are in" : "the one this session is pinned to";
      return {
        ...named,
        note: `Used ${namedIs}, ${why}; the session's working directory is in the project's main worktree (${here.checkout.path}). Pass rootPath to choose another.`,
      };
    }
    const hereIs = describeCheckout(here.ref, here.checkout.branch);
    // The client's roots say where the user is working: they win, and the answer says which checkout it used (#1868).
    if (viaRoots) {
      return {
        ...named,
        note:
          `Used ${namedIs}, the one the client's roots are in, not the session's working directory ${this.callerCwd} (${hereIs}). ` +
          "Pass rootPath to choose another.",
      };
    }
    return {
      ...named,
      warning:
        `Read ${namedIs} through this session's project root, ` +
        `but the session's working directory ${this.callerCwd} is in ${hereIs}. ` +
        `Pass rootPath: "${here.checkout.path}" to read and write the checkout you are working in.`,
    };
  }

  /**
   * What a call whose checkout is null can do about it (#2457): the command that registers the folder's
   * repository, when it is a git repository no farm project owns. Undefined otherwise.
   */
  async registrationNote(rootPath: string | undefined): Promise<string | undefined> {
    const target = rootPath || this.root.get().root;
    return (await this.resolver?.registrationNote?.(target).catch(() => undefined)) ?? undefined;
  }

  private async namedCheckout(rootPath: string | undefined): Promise<McpResultCheckout | null> {
    if (rootPath !== undefined && rootPath !== "") {
      const resolved = (await this.resolver?.resolve(rootPath, { register: false })) ?? null;
      return resolved ? { ...resolved.ref, branch: resolved.checkout.branch } : null;
    }
    await this.root.whenSettled();
    const served = this.root.get();
    const fresh = (await this.resolver?.resolve(served.root, { register: false }).catch(() => null)) ?? null;
    // None when the session started: its repository may have been registered since (#2457).
    if (!served.checkout) return fresh ? { ...fresh.ref, branch: fresh.checkout.branch } : null;
    // Unresolvable now (removed, not a repository): the branch is unknown, so it is left out (null means detached).
    return fresh ? { ...served.checkout, branch: fresh.checkout.branch } : { ...served.checkout };
  }
}
