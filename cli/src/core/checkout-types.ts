/**
 * Shared shapes for user-level DR: projects, repositories and checkouts (issues 1279, 1285).
 *
 * The design is `docs/design/USER_LEVEL_DR.md`; the plan is the staged changeset `user-level-dr`
 * (`documentation-robotics/changesets/changeset-1795281066041-0kg0ygyyb/`). The interfaces here
 * are that plan's `data-model.objectschema` elements of the same names. They are the contract
 * the project registry, the per-checkout server state and the central server record are built
 * against, so change them only together with every user.
 */

/** The checkout key of a repository's main worktree, and the default wherever a checkout is not named. */
export const MAIN_CHECKOUT = "main";

/**
 * The address of a checkout: `{project, checkout}`. Every scoped API route, deep link, websocket
 * subscription, DrBot session and MCP result carries one.
 * (`data-model.objectschema.checkout-ref`)
 */
export interface CheckoutRef {
  /** The project's name in the farm: kebab-case, unique in the farm, also its `@name` federation name. */
  project: string;
  /** `"main"` for the main worktree, else git's own name for the linked worktree. */
  checkout: string;
}

/**
 * A git repository, identified by the real path of its common git directory
 * (`git rev-parse --git-common-dir`). Derived from git, never stored.
 * (`data-model.objectschema.repository`)
 */
export interface Repository {
  /** Real path of the common git directory: the same from every worktree of the repository. */
  commonDir: string;
  /** Real path of the main worktree. */
  mainCheckout: string;
  /** origin's URL, when it has one. */
  remote?: string;
}

/** `present`: on disk. `missing`: git still lists it but the folder is gone. `prunable`: git says `git worktree prune` would remove it. */
export type CheckoutState = "present" | "missing" | "prunable";

/**
 * One working tree of a project's repository. Discovered from `git worktree list --porcelain`,
 * never stored. (`data-model.objectschema.checkout`)
 */
export interface Checkout {
  /** `"main"` for the main worktree, else the name under `<commonDir>/worktrees/<name>`. Unique per repository. */
  key: string;
  /** Real path of the working tree. */
  path: string;
  /** Short branch name, or null when detached. */
  branch: string | null;
  /** Commit the working tree is at. */
  head: string;
  isMain: boolean;
  state: CheckoutState;
  locked: boolean;
}

/** A checkout together with the project it belongs to. */
export interface ResolvedCheckout {
  ref: CheckoutRef;
  checkout: Checkout;
  /** The project's model folder, resolved for this checkout. */
  modelPath: string;
}

/**
 * Turns a `CheckoutRef` into the checkout it names, or null when the project or checkout is
 * unknown or the checkout is not `present`. The project registry provides it; the server's
 * checkout context pool consumes it, so the two can be built and tested apart.
 */
export type CheckoutResolver = (ref: CheckoutRef) => Promise<ResolvedCheckout | null>;

/**
 * A staged plan in another checkout of the same project (#1368): what an agent planning here needs
 * to see to avoid planning the same work twice.
 */
export interface SiblingPlan {
  /** The checkout holding the plan: `"main"`, or git's name for the linked worktree. */
  checkout: string;
  branch: string | null;
  /** The checkout's real path. */
  path: string;
  id: string;
  name: string;
  description?: string;
  /** What the plan is for (`plan`, `as-built`, `chat`), when its metadata says. */
  purpose?: string;
  /** When the plan was created (ISO), when its metadata says. */
  created?: string;
  /** It is that checkout's active changeset. */
  active: boolean;
  /**
   * Set when the plan already landed (#2024), in words: which landing record has its name, or which
   * branch merged into the base after it was staged. A landed plan is a leftover to clear, never
   * work to repeat, so it is listed but never matched as the same work.
   */
  landed?: string;
}

/** One checkout as a project listing shows it. */
export interface ProjectListCheckout {
  key: string;
  path: string;
  branch: string | null;
  head: string;
  state: CheckoutState;
  /** The active changeset's id, when one is active. */
  activeChangeset: string | null;
  stagedChangesets: number;
}

/**
 * What `project_list` and `GET /api/projects` return for a project (`dr farm status` lists the
 * farm's projects in its own shape).
 * (`data-model.objectschema.project-list-entry`)
 */
export interface ProjectListEntry {
  name: string;
  /** The main checkout's path. */
  repository: string;
  /** The model folder as the farm records it. */
  model: string;
  remote?: string;
  /** Set when the repository folder is gone: the project stays listed until it is removed (#1438). */
  missing?: true;
  /** With `missing`: the call that drops the project from the farm (`dr farm remove <name>`). */
  remove?: string;
  /**
   * Set when this entry's repository sits inside a checkout of another project (a worktree, usually): the entry may be
   * a worktree or a clone registered as a project of its own (#2093). `remove` is the call that drops the entry.
   */
  nested?: { project: string; checkout: string; path: string; remove: string };
  checkouts: ProjectListCheckout[];
}

/**
 * Limits of the checkout context pool. `DR_SERVER_MAX_LOADED` and `DR_SERVER_IDLE_MINUTES`
 * override them. (`data-model.objectschema.context-pool-settings`)
 */
export interface ContextPoolSettings {
  maxLoaded: number;
  idleMinutes: number;
}

export const DEFAULT_CONTEXT_POOL_SETTINGS: Readonly<ContextPoolSettings> = Object.freeze({
  maxLoaded: 4,
  idleMinutes: 30,
});

/**
 * The record of the central DR process serving one farm, kept at `servers/<farm-hash>.json` in
 * the user state directory. The token sits in a 0600 file beside it, never in the record.
 * (`data-model.objectschema.server-record`)
 */
export interface ServerRecord {
  /** Real path of the farm root the process serves. */
  farmRoot: string;
  pid: number;
  port: number;
  cliVersion: string;
  /** ISO 8601. */
  startedAt: string;
  /** The detached launcher's pid, when one started the process. */
  launcherPid?: number;
  /** Path of the 0600 token file. */
  tokenPath: string;
  /**
   * False when the process was started attached (`dr serve --foreground`) or with its own options: it
   * never restarts itself for a CLI change, so a newer process is not started beside it, which would
   * leave it unseen by `dr serve --status` and `--stop` (#2234). Absent: it restarts itself when idle.
   */
  restartsWhenStale?: false;
  /**
   * How the process was started, when not by default (#2369): `dr serve --restart` starts the next
   * process with the same options, and refuses one attached to a terminal. Absent on records written
   * before CLI 0.23.0.
   */
  startedWith?: ServerStartedWith;
}

/** The start options a server record keeps, so a restart can repeat them. */
export interface ServerStartedWith {
  /** Attached to a terminal (`dr serve --foreground`). */
  foreground?: true;
  viewerPath?: string;
  withDanger?: true;
  readOnly?: true;
}

/**
 * A deep link into the shared viewer. The route and the token travel in the URL fragment
 * (`/#/p/<project>/c/<checkout>/...`), never in the query string. Built from the server record,
 * never by starting a process. (`data-model.objectschema.viewer-link`)
 */
export interface ViewerLink {
  url: string;
  project: string;
  checkout: string;
  changeset?: string;
  element?: string;
  /** The layer, or the layer of the spec type, the link opens. */
  layer?: string;
  /** The spec type the link opens, by dotted id. */
  specType?: string;
  /** The annotation thread the link opens, by id. */
  annotation?: string;
}
