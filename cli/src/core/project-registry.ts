/**
 * The project registry: the one code that answers what projects exist, what a path is, what
 * checkouts a project has and what a new project is called (issue 1279, design
 * `docs/design/USER_LEVEL_DR.md` sections 2-6; `application.applicationcomponent.project-registry`).
 *
 * Projects come from the farm in use (`resolveFarm`). Checkouts are never stored: they are
 * discovered from `git worktree list --porcelain` and cached until the repository's worktree
 * metadata changes.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readActiveMarker } from "./active-changeset-marker.js";
import { FarmManifest, farmPathFor, resolveFarmPath, type FarmProject } from "./farm-manifest.js";
import type { Changeset } from "./changeset.js";
import { StagedChangesetStorage, type StatusCounts } from "./staged-changeset-storage.js";
import {
  MAIN_CHECKOUT,
  type Checkout,
  type CheckoutRef,
  type CheckoutResolver,
  type CheckoutState,
  type ProjectListCheckout,
  type ProjectListEntry,
  type Repository,
  type ResolvedCheckout,
  type SiblingPlan,
} from "./checkout-types.js";
import { landedFromFileNames, landingsDir, readLandedNames } from "./landings.js";
import { baseRef, gitOut } from "./reconciliation.js";
import { landedByBranch, landedByRecord, RECORD_PURPOSES, staleCheckoutNotes, type BranchFactsCache, type EmptyCheckout, type GoneCheckout, type LandedSource } from "./sibling-plans.js";
import { getErrorMessage } from "../utils/errors.js";
import { findFarmRoot, resolveModelDirectory } from "../utils/project-paths.js";

const execFileAsync = promisify(execFile);

const FARM_FILE = "farm.yaml";

/** The default model folder of a repository that carries its own model. */
export const DEFAULT_MODEL_FOLDER = path.join("documentation-robotics", "model");

// ---------------------------------------------------------------------------------------------
// resolve-farm
// ---------------------------------------------------------------------------------------------

/** Where the farm in use came from. */
export type FarmSource = "env" | "folder" | "user";

/** The farm in use: its root folder, its farm.yaml and how it was found. */
export interface FarmLocation {
  root: string;
  file: string;
  source: FarmSource;
}

export interface ResolveFarmOptions {
  /** Where an upward search for a folder farm starts (default: the working directory). */
  cwd?: string;
  /** Environment to read `DR_FARM_PATH`, `XDG_CONFIG_HOME` and `HOME` from (default: process.env). */
  env?: NodeJS.ProcessEnv;
}

/** The user farm's file: `$XDG_CONFIG_HOME/dr/farm.yaml`, else `~/.config/dr/farm.yaml`. */
export function userFarmFile(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  const configHome =
    xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME || os.homedir(), ".config");
  return path.join(configHome, "dr", FARM_FILE);
}

/**
 * The farm in use (`application.applicationfunction.resolve-farm`): the folder `DR_FARM_PATH`
 * names, else a farm root found upward from `cwd`, else the user farm. Nothing is created here;
 * `loadFarm` creates the user farm on first use.
 */
export async function resolveFarm(options: ResolveFarmOptions = {}): Promise<FarmLocation> {
  const env = options.env ?? process.env;
  if (env.DR_FARM_PATH) {
    const root = path.resolve(env.DR_FARM_PATH);
    const file = path.join(root, FARM_FILE);
    if (!existsSync(file)) {
      throw new Error(
        `Invalid DR_FARM_PATH: ${env.DR_FARM_PATH}\n` +
          `Expected farm.yaml at: ${file}\n` +
          `Ensure DR_FARM_PATH points to a directory containing a farm.yaml file.`
      );
    }
    return { root, file, source: "env" };
  }

  // DR_FARM_PATH is handled above, so only the upward walk is asked for.
  const found = await findFarmRoot(options.cwd ?? process.cwd(), {});
  if (found) {
    const root = path.resolve(found);
    return { root, file: path.join(root, FARM_FILE), source: "folder" };
  }

  const file = userFarmFile(env);
  return { root: path.dirname(file), file, source: "user" };
}

/**
 * Load the farm at `location`. A user farm that does not exist yet is created empty, written
 * to disk only when `create` is true (the default); otherwise an empty in-memory farm comes back.
 */
export async function loadFarm(
  location: FarmLocation,
  options: { create?: boolean } = {}
): Promise<FarmManifest> {
  if (existsSync(location.file)) {
    return FarmManifest.load(location.file);
  }
  if (location.source !== "user") {
    // A folder farm is found by its farm.yaml, so this is a race with a delete.
    throw new Error(`Farm manifest not found: ${location.file}`);
  }
  const manifest = FarmManifest.create(userFarmName());
  manifest.filePath = location.file;
  if (options.create ?? true) {
    await manifest.save(location.file);
  }
  return manifest;
}

function userFarmName(): string {
  try {
    return os.userInfo().username || "user";
  } catch {
    return "user";
  }
}

// ---------------------------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------------------------

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function realOrResolved(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** One record of `git worktree list --porcelain`. */
interface WorktreeRecord {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

function parseWorktreePorcelain(output: string): WorktreeRecord[] {
  const records: WorktreeRecord[] = [];
  let current: WorktreeRecord | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = {
        path: line.slice("worktree ".length),
        head: "",
        branch: null,
        bare: false,
        locked: false,
        prunable: false,
      };
      records.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  return records;
}

/**
 * The repository `target` is in, from git, or null when it is not in a git working tree (or
 * does not exist). `commonDir` and `mainCheckout` are real paths.
 */
export async function resolveRepository(target: string): Promise<Repository | null> {
  const start = path.resolve(target);
  if (!existsSync(start)) return null;
  const cwd = (await stat(start)).isDirectory() ? start : path.dirname(start);
  let commonDirOut: string;
  try {
    commonDirOut = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    // A path inside .git itself has no working tree.
    const inside = (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") return null;
  } catch {
    return null;
  }
  const commonDir = await realOrResolved(commonDirOut.trim());
  const records = parseWorktreePorcelain(await git(cwd, ["worktree", "list", "--porcelain"]));
  const main = records[0];
  if (!main || main.bare) return null;
  const repository: Repository = { commonDir, mainCheckout: await realOrResolved(main.path) };
  try {
    const remote = (await git(cwd, ["remote", "get-url", "origin"])).trim();
    if (remote) repository.remote = remote;
  } catch {
    // no origin
  }
  return repository;
}

/** The main checkout of the repository `target` is in, or null when it is not in one. */
export async function resolveMainCheckout(target: string): Promise<string | null> {
  return (await resolveRepository(target))?.mainCheckout ?? null;
}

/**
 * Map each linked worktree's real path to the name git gives it under
 * `<commonDir>/worktrees/<name>`.
 */
async function worktreeNames(commonDir: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const dir = path.join(commonDir, "worktrees");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return names;
  }
  for (const name of entries) {
    try {
      const gitdir = (await readFile(path.join(dir, name, "gitdir"), "utf-8")).trim();
      const worktreePath = path.dirname(path.resolve(dir, name, gitdir));
      names.set(await realOrResolved(worktreePath), name);
    } catch {
      // not a worktree record
    }
  }
  return names;
}

/** A cheap fingerprint of a repository's worktree metadata: changes when a checkout comes, goes, moves or commits. */
async function worktreeSignature(commonDir: string): Promise<string> {
  const parts: string[] = [];
  const fileStamp = async (file: string): Promise<string> => {
    try {
      const s = await stat(file);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return "-";
    }
  };
  const fileText = async (file: string): Promise<string> => {
    try {
      return (await readFile(file, "utf-8")).trim();
    } catch {
      return "-";
    }
  };
  parts.push(await fileText(path.join(commonDir, "HEAD")), await fileStamp(path.join(commonDir, "logs", "HEAD")));
  const dir = path.join(commonDir, "worktrees");
  let entries: string[] = [];
  try {
    entries = (await readdir(dir)).sort();
  } catch {
    // no linked worktrees
  }
  for (const name of entries) {
    const admin = path.join(dir, name);
    const gitdir = await fileText(path.join(admin, "gitdir"));
    const present = gitdir !== "-" && existsSync(path.resolve(admin, gitdir));
    parts.push(
      name,
      gitdir,
      String(present),
      String(existsSync(path.join(admin, "locked"))),
      await fileText(path.join(admin, "HEAD")),
      await fileStamp(path.join(admin, "logs", "HEAD"))
    );
  }
  return parts.join("\n");
}

/**
 * A repository's checkouts, from `git worktree list --porcelain`
 * (`application.applicationfunction.discover-checkouts`, uncached). `main` is the main
 * worktree; a linked worktree's key is git's own name for it. A worktree whose folder is gone
 * is `prunable` when git says so, else `missing`.
 */
export async function listCheckouts(repository: Repository): Promise<Checkout[]> {
  const cwd = existsSync(repository.mainCheckout) ? repository.mainCheckout : repository.commonDir;
  const records = parseWorktreePorcelain(await git(cwd, ["worktree", "list", "--porcelain"]));
  const names = await worktreeNames(repository.commonDir);
  const checkouts: Checkout[] = [];
  for (const [index, record] of records.entries()) {
    if (record.bare) continue;
    const isMain = index === 0;
    const exists = existsSync(record.path);
    const realPath = await realOrResolved(record.path);
    const state: CheckoutState = exists ? "present" : record.prunable ? "prunable" : "missing";
    checkouts.push({
      key: isMain ? MAIN_CHECKOUT : (names.get(realPath) ?? path.basename(realPath)),
      path: realPath,
      branch: record.branch,
      head: record.head,
      isMain,
      state,
      locked: record.locked,
    });
  }
  return checkouts;
}

// ---------------------------------------------------------------------------------------------
// derive-project-name
// ---------------------------------------------------------------------------------------------

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** True when `name` is a valid project name (kebab-case). */
export function isProjectName(name: string): boolean {
  return KEBAB.test(name);
}

/** A folder name in kebab case: `documentation_robotics` is `documentation-robotics`. */
export function toKebabCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The call that registers a repository under a name of the caller's choosing. */
export function explicitNameCall(repositoryPath: string): string {
  return `dr farm add <name> --codebase ${repositoryPath}`;
}

/** The call that drops a project from the farm (one whose repository folder is gone, say). */
export function removeProjectCall(name: string): string {
  return `dr farm remove ${name}`;
}

/**
 * The name a new project gets (`application.applicationfunction.derive-project-name`): the
 * explicit name when given, else the main checkout's folder name in kebab case. A name another
 * repository holds is refused with the explicit-name call, never suffixed.
 *
 * @param holderOf - the repository (main checkout path) that holds a name in the farm, if any
 */
export function deriveProjectName(
  mainCheckout: string,
  holderOf: (name: string) => string | undefined,
  explicit?: string
): string {
  const name = explicit ?? toKebabCase(path.basename(mainCheckout));
  if (!isProjectName(name)) {
    throw new Error(
      explicit
        ? `Project name '${explicit}' is not kebab-case (lowercase letters, digits and single hyphens).`
        : `Cannot derive a project name from '${path.basename(mainCheckout)}'. Name it: ${explicitNameCall(mainCheckout)}`
    );
  }
  const holder = holderOf(name);
  if (holder !== undefined && holder !== mainCheckout) {
    throw new Error(
      `Project name '${name}' is already held by ${holder}. ` +
        `Register ${mainCheckout} with an explicit name: ${explicitNameCall(mainCheckout)}`
    );
  }
  return name;
}

/** The farm can't take this folder (not a git working tree, an old farm file): the caller can name another folder, unlike a failed write. */
export class ProjectRegistrationRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectRegistrationRefused";
  }
}

/**
 * The name a second clone of a project gets when its folder name is held by another repository
 * (#2161): the name with the clone's parent folder (`/work/a/heimdall` is `heimdall-a`), then
 * numbered (`heimdall-a-2`) while that is held too. Only for a caller that can't ask the user for a
 * name (review_open, viewer_link); `deriveProjectName` and the farm commands still refuse a clash.
 *
 * @param holderOf - the repository (main checkout path) that holds a name in the farm, if any
 */
export function deriveCloneProjectName(mainCheckout: string, holderOf: (name: string) => string | undefined): string {
  const folder = toKebabCase(path.basename(mainCheckout));
  const parent = toKebabCase(path.basename(path.dirname(mainCheckout)));
  const base = [folder, parent].filter(Boolean).join("-");
  if (!folder || !isProjectName(base)) {
    throw new Error(`Cannot derive a project name for '${mainCheckout}' from its folder names.`);
  }
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const holder = holderOf(name);
    if (holder === undefined || holder === mainCheckout) return name;
  }
}

// ---------------------------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------------------------

/** Raised when a checkout the registry listed is gone (`application.applicationevent.checkout-removed`). */
export interface CheckoutRemovedEvent {
  ref: CheckoutRef;
  checkout: Checkout;
}

export type CheckoutRemovedListener = (event: CheckoutRemovedEvent) => void;

export interface RegisterProjectOptions {
  /** An explicit project name; else derived from the main checkout's folder. */
  name?: string;
  /** The model folder (absolute, or relative to the main checkout). Default: the one the repository carries, else documentation-robotics/model. */
  model?: string;
  remote?: string;
  /**
   * When the name derived from the folder is held by another repository, register under a derived
   * second-clone name (`deriveCloneProjectName`) instead of refusing (#2161). Ignored with an explicit `name`.
   */
  deriveNameOnClash?: boolean;
}

export interface RegisterProjectResult {
  project: FarmProject;
  /** False when a project already owned the repository. */
  created: boolean;
  /** Set when `deriveNameOnClash` gave the project another name than its folder's: the name wanted and the repository that holds it. */
  renamedFrom?: { name: string; heldBy: string };
}

/** What registering a folder would do (`previewRegistration`): nothing is written. */
export interface RegistrationPreview {
  /** The repository's main checkout. */
  repository: string;
  /** The name the farm would give it; absent when none can be derived from the folder (the call has `<name>` to fill in). */
  name?: string;
  /** Set when the name is derived because another repository holds the folder's own: the name wanted and the repository that holds it. */
  renamedFrom?: { name: string; heldBy: string };
  /** The call that registers it: `dr farm add <name> --codebase <repository>`. */
  call: string;
  /** The checkout of another project whose folder holds this repository, when one does. */
  nested: { project: string; checkout: string; path: string } | null;
}

/** The cost of one farm listing: wall time, and changeset statuses served from cache versus read from disk. */
export interface ScanStats {
  ms: number;
  projects: number;
  statusCacheHits: number;
  metadataRead: number;
  /** Set when the scan failed. */
  error?: string;
}

export type ScanListener = (stats: ScanStats) => void;

interface CheckoutCache {
  signature: string;
  checkouts: Checkout[];
}

/**
 * The project registry over one farm. Open it with `ProjectRegistry.open()`.
 */
export class ProjectRegistry {
  readonly farm: FarmLocation;
  private manifest: FarmManifest;
  private readonly repositories = new Map<string, Repository>();
  /** Projects whose folder git said is no repository, and which still has no `.git`: not asked again. */
  private readonly notRepositories = new Set<string>();
  private readonly checkoutCache = new Map<string, CheckoutCache>();
  private readonly removedAnnounced = new Map<string, Set<string>>();
  private readonly listeners = new Set<CheckoutRemovedListener>();
  private readonly scanListeners = new Set<ScanListener>();
  /** The farm.yaml text the manifest was last read from: a reload with the same text reads nothing again. */
  private manifestText: string | null = null;
  /** The listing under way, shared by every caller that asks while it runs (#1436). */
  private listing: Promise<ProjectListEntry[]> | null = null;
  private readonly projectListings = new Map<string, Promise<ProjectListEntry | null>>();
  /** The last read or change of the manifest queued (see `inOrder`). */
  private manifestQueue: Promise<unknown> = Promise.resolve();

  private constructor(farm: FarmLocation, manifest: FarmManifest) {
    this.farm = farm;
    this.manifest = manifest;
  }

  /** The registry over the farm in use (`resolveFarm`). A user farm is created on first write, not here. */
  static async open(options: ResolveFarmOptions = {}): Promise<ProjectRegistry> {
    const farm = await resolveFarm(options);
    return new ProjectRegistry(farm, await loadFarm(farm, { create: false }));
  }

  /** The registry over a farm already resolved and loaded. */
  static fromManifest(farm: FarmLocation, manifest: FarmManifest): ProjectRegistry {
    return new ProjectRegistry(farm, manifest);
  }

  /** The farm manifest the registry reads. */
  get farmManifest(): FarmManifest {
    return this.manifest;
  }

  /**
   * Re-read farm.yaml from disk (another process may have registered a project). When its text is
   * what was read last time, nothing changes, and the repositories already resolved are kept.
   */
  async reload(): Promise<void> {
    return this.inOrder(() => this.readFarmFile());
  }

  /**
   * One read or change of the manifest at a time: a re-read in the middle of a registration would
   * swap out the manifest holding the new project before, or while, it is saved (#2457).
   */
  private inOrder<T>(task: () => Promise<T>): Promise<T> {
    const run = this.manifestQueue.then(task);
    this.manifestQueue = run.catch(() => undefined);
    return run;
  }

  private async readFarmFile(): Promise<void> {
    let text: string | null = null;
    try {
      text = await readFile(this.farm.file, "utf-8");
    } catch {
      // No farm.yaml (a user farm not created yet): loadFarm says what that means.
    }
    if (text !== null && text === this.manifestText) return;
    this.manifest = await loadFarm(this.farm, { create: false });
    this.manifestText = text;
    this.repositories.clear();
    this.notRepositories.clear();
  }

  /** Listen for `checkout-removed`. Returns the call that stops listening. */
  onCheckoutRemoved(listener: CheckoutRemovedListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The project named `name`, or undefined. */
  getProject(name: string): FarmProject | undefined {
    return this.manifest.getProject(name);
  }

  /** A project's main checkout path, absolute. */
  repositoryPath(project: FarmProject): string {
    return resolveFarmPath(this.farm.root, project.repository);
  }

  /**
   * The repository of a project, from git; null when its folder is not a git working tree. A
   * repository found is cached. "Not a repository" is cached only while the folder exists with no
   * `.git` in it, so a folder that stays a plain folder costs no git call per listing, while a
   * `git init` or a clone there, or a repository whose git call failed once, is asked again.
   */
  async repositoryOf(project: FarmProject): Promise<Repository | null> {
    const key = project.name;
    const cached = this.repositories.get(key);
    if (cached) return cached;
    const folder = this.repositoryPath(project);
    const plainFolder = () => existsSync(folder) && !existsSync(path.join(folder, ".git"));
    if (this.notRepositories.has(key) && plainFolder()) return null;
    const repository = await resolveRepository(folder);
    if (repository) {
      this.repositories.set(key, repository);
      this.notRepositories.delete(key);
    } else if (plainFolder()) {
      this.notRepositories.add(key);
    } else {
      this.notRepositories.delete(key);
    }
    return repository;
  }

  /**
   * A project's checkouts (`discover-checkouts`), cached until `<commonDir>/worktrees/` (or a
   * checkout's HEAD) changes. A checkout that was present and is now gone or missing raises
   * `checkout-removed` once. A project whose folder is not a git repository has one checkout,
   * `main`, at its repository path.
   */
  async checkouts(projectName: string): Promise<Checkout[]> {
    const project = this.manifest.getProject(projectName);
    if (!project) {
      throw new Error(`Unknown project '${projectName}'`);
    }
    const repository = await this.repositoryOf(project);
    const lone = async (): Promise<Checkout[]> => {
      const repoPath = await realOrResolved(this.repositoryPath(project));
      return [
        {
          key: MAIN_CHECKOUT,
          path: repoPath,
          branch: null,
          head: "",
          isMain: true,
          state: existsSync(repoPath) ? "present" : "missing",
          locked: false,
        },
      ];
    };
    if (!repository) return lone();
    if (!existsSync(repository.commonDir)) {
      // The repository was deleted since it was resolved: resolve it again next time, and list its
      // main checkout as missing rather than failing the whole listing on git (#1438).
      this.repositories.delete(project.name);
      const checkouts = await lone();
      this.announceRemoved(projectName, this.checkoutCache.get(projectName)?.checkouts ?? [], checkouts);
      this.checkoutCache.delete(projectName);
      return checkouts;
    }

    const signature = await worktreeSignature(repository.commonDir);
    const cached = this.checkoutCache.get(projectName);
    if (cached && cached.signature === signature) {
      return cached.checkouts;
    }
    const checkouts = await listCheckouts(repository);
    this.checkoutCache.set(projectName, { signature, checkouts });
    this.announceRemoved(projectName, cached?.checkouts ?? [], checkouts);
    return checkouts;
  }

  private announceRemoved(project: string, before: Checkout[], after: Checkout[]): void {
    const announced = this.removedAnnounced.get(project) ?? new Set<string>();
    this.removedAnnounced.set(project, announced);
    const now = new Map(after.map((c) => [c.key, c]));
    for (const checkout of after) {
      if (checkout.state === "present") announced.delete(checkout.key);
    }
    for (const previous of before) {
      if (previous.state !== "present" || announced.has(previous.key)) continue;
      const current = now.get(previous.key);
      if (current && current.state === "present") continue;
      announced.add(previous.key);
      const event: CheckoutRemovedEvent = {
        ref: { project, checkout: previous.key },
        checkout: current ?? previous,
      };
      for (const listener of this.listeners) {
        listener(event);
      }
    }
  }

  /**
   * The model folder for a checkout: the farm's model path, followed into the checkout when it
   * lies inside the main checkout.
   */
  modelPathFor(project: FarmProject, checkout: Checkout, mainCheckout: string): string {
    const model = resolveFarmPath(this.farm.root, project.model);
    const main = path.resolve(mainCheckout);
    const repoPath = this.repositoryPath(project);
    for (const base of [main, repoPath]) {
      if (model === base || model.startsWith(base + path.sep)) {
        return path.join(checkout.path, path.relative(base, model));
      }
    }
    return model;
  }

  /** The project whose repository is `repository` (same git common dir), or undefined. */
  async projectForRepository(repository: Repository): Promise<FarmProject | undefined> {
    for (const project of this.manifest.getAllProjects()) {
      const held = await this.repositoryOf(project);
      if (held && held.commonDir === repository.commonDir) return project;
    }
    return undefined;
  }

  /**
   * A path, a project name or a CheckoutRef to its project and checkout
   * (`application.applicationfunction.resolve-checkout`). Null when no project owns it, the
   * checkout is unknown, or (for a ref or name) the checkout is not present.
   *
   * A string is a path when it is absolute or contains a path separator; otherwise a project name
   * (its `main` checkout).
   */
  async resolveCheckout(input: string | CheckoutRef): Promise<ResolvedCheckout | null> {
    if (typeof input !== "string") {
      return this.resolveRef(input);
    }
    if (path.isAbsolute(input) || input.includes("/") || input.includes(path.sep) || input === ".") {
      return this.resolvePath(input);
    }
    return this.resolveRef({ project: input, checkout: MAIN_CHECKOUT });
  }

  /** A CheckoutRef to the checkout it names, or null when unknown or not present. */
  async resolveRef(ref: CheckoutRef): Promise<ResolvedCheckout | null> {
    const project = this.manifest.getProject(ref.project);
    if (!project) return null;
    const checkouts = await this.checkouts(project.name);
    const checkout = checkouts.find((c) => c.key === ref.checkout);
    if (!checkout || checkout.state !== "present") return null;
    return this.resolved(project, checkout, checkouts);
  }

  /** A path to the checkout whose folder contains it, and that checkout's project; null when no project owns it. */
  async resolvePath(target: string): Promise<ResolvedCheckout | null> {
    const full = await realOrResolved(target);
    // A folder that is gone is in no checkout, even when its path lies under one (#2312).
    if (!existsSync(full)) return null;
    const repository = await resolveRepository(full);
    let project: FarmProject | undefined;
    if (repository) {
      project = await this.projectForRepository(repository);
    } else {
      // A project whose folder is not a git repository owns the paths inside it.
      for (const candidate of this.manifest.getAllProjects()) {
        const repoPath = await realOrResolved(this.repositoryPath(candidate));
        if (full === repoPath || full.startsWith(repoPath + path.sep)) {
          project = candidate;
          break;
        }
      }
    }
    if (!project) return null;

    const checkouts = await this.checkouts(project.name);
    let best: Checkout | undefined;
    for (const checkout of checkouts) {
      if (full === checkout.path || full.startsWith(checkout.path + path.sep)) {
        if (!best || checkout.path.length > best.path.length) best = checkout;
      }
    }
    if (!best) return null;
    return this.resolved(project, best, checkouts);
  }

  private resolved(project: FarmProject, checkout: Checkout, checkouts: Checkout[]): ResolvedCheckout {
    const main = checkouts.find((c) => c.isMain)?.path ?? this.repositoryPath(project);
    return {
      ref: { project: project.name, checkout: checkout.key },
      checkout,
      modelPath: this.modelPathFor(project, checkout, main),
    };
  }

  /** A `CheckoutResolver` over this registry, for the server's checkout context pool. */
  resolver(): CheckoutResolver {
    return (ref) => this.resolveRef(ref);
  }

  /**
   * Every registered project with its checkouts (`application.applicationfunction.list-projects`),
   * in name order. Re-checks each project's worktrees. Calls made while a listing runs share it,
   * so a page load's several requests cost one scan (#1436); the entries are shared, not copied.
   */
  listProjects(): Promise<ProjectListEntry[]> {
    this.listing ??= this.scanProjects().finally(() => {
      this.listing = null;
    });
    return this.listing;
  }

  private async scanProjects(): Promise<ProjectListEntry[]> {
    const projects = this.manifest.getAllProjects().sort((a, b) => a.name.localeCompare(b.name));
    const counts: StatusCounts = { hits: 0, reads: 0 };
    const started = performance.now();
    const stats = (error?: unknown): ScanStats => ({
      ms: Math.round(performance.now() - started),
      projects: projects.length,
      statusCacheHits: counts.hits,
      metadataRead: counts.reads,
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
    });
    const entries: ProjectListEntry[] = [];
    try {
      for (const project of projects) {
        entries.push(await this.listEntry(project, counts));
      }
    } catch (error) {
      this.announceScan(stats(error));
      throw error;
    }
    this.announceScan(stats());
    return entries;
  }

  /** Calls `listener` after every full listing, failed ones included, with what it cost. Returns the unsubscribe. */
  onScan(listener: ScanListener): () => void {
    this.scanListeners.add(listener);
    return () => this.scanListeners.delete(listener);
  }

  private announceScan(stats: ScanStats): void {
    for (const listener of this.scanListeners) {
      try {
        listener(stats);
      } catch {
        // a listener that throws must not fail the listing
      }
    }
  }

  /**
   * One project as `listProjects` lists it, or null when the farm has no project of that name.
   * Scans that project only; calls for the same project while one runs share it.
   */
  listProject(name: string): Promise<ProjectListEntry | null> {
    let listing = this.projectListings.get(name);
    if (!listing) {
      const project = this.manifest.getProject(name);
      listing = (project ? this.listEntry(project) : Promise.resolve(null)).finally(() => {
        this.projectListings.delete(name);
      });
      this.projectListings.set(name, listing);
    }
    return listing;
  }

  /** Why a staged plan already landed (#2024), in words: a landing record has its name, or its branch merged into the base. */
  private landedReason(
    plan: SiblingPlan,
    repository: string,
    base: string | null,
    sources: LandedSource[],
    planFolder: string,
    cache: BranchFactsCache
  ): string | undefined {
    if (plan.purpose && RECORD_PURPOSES.has(plan.purpose)) return undefined;
    return (
      landedByRecord(plan, sources) ??
      landedByBranch(plan, repository, base, planFolder, cache)
    );
  }

  /**
   * The staged plans in the project's other checkouts (#1368), from each changeset's metadata.yaml.
   * `except` is the checkout asking (its own plans are not siblings'). `notes` says what could not
   * be looked at (checkouts that are gone, a plan whose metadata is unreadable), so an empty
   * list is never mistaken for "none". Throws on an unknown project.
   */
  async siblingPlans(projectName: string, except: string): Promise<{ plans: SiblingPlan[]; notes: string[] }> {
    const project = this.manifest.getProject(projectName);
    if (!project) throw new Error(`Unknown project '${projectName}'`);
    const checkouts = await this.checkouts(projectName);
    const main = checkouts.find((c) => c.isMain)?.path ?? this.repositoryPath(project);
    const rootOf = (checkout: Checkout) => projectRootOf(this.modelPathFor(project, checkout, main), checkout.path);
    const own = checkouts.find((c) => c.key === except);
    // A model kept outside the repository is one folder for every checkout: its plans are not siblings'.
    const ownRoot = own ? rootOf(own) : null;
    const repository = main;
    const ownLanded = ownRoot ? await readLandedNames(ownRoot) : null;
    // The base branch and what landed on it, asked of git once per listing, and what git says of each branch once.
    let baseRefName: string | null | undefined;
    const base = () =>
      baseRefName === undefined
        ? (baseRefName = baseRef(repository))
        : baseRefName;
    const baseName = () => base() ?? "the base branch";
    let baseLandedNames: Map<string, string | undefined> | undefined;
    const baseLanded = () => {
      if (baseLandedNames) return baseLandedNames;
      const ref = base();
      const mainCheckout = checkouts.find((c) => c.isMain);
      if (!ref || !mainCheckout) return (baseLandedNames = new Map());
      const dir = path
        .relative(repository, landingsDir(rootOf(mainCheckout)))
        .split(path.sep)
        .join("/");
      const listed = gitOut(repository, [
        "ls-tree",
        "-r",
        "--name-only",
        ref,
        "--",
        dir
      ]);
      return (baseLandedNames = landedFromFileNames(
        listed ? listed.split("\n") : []
      ));
    };
    const plans: SiblingPlan[] = [];
    const notes: string[] = [];
    const branchCache: BranchFactsCache = new Map();
    // Checkouts with nothing to read are reported once, as a group, with how to clear them (#2026).
    const gone: GoneCheckout[] = [];
    const empty: EmptyCheckout[] = [];
    for (const checkout of checkouts) {
      if (checkout.key === except) continue;
      if (checkout.state !== "present") {
        gone.push({ key: checkout.key, path: checkout.path, state: checkout.state });
        continue;
      }
      const root = rootOf(checkout);
      if (root === ownRoot) continue;
      let active: string | null = null;
      try {
        active = await readActiveMarker(root);
      } catch (error) {
        notes.push(`Checkout ${checkout.key}: its active changeset could not be read (${getErrorMessage(error)}).`);
      }
      const { summaries, unreadable, absent, notStaged } = await new StagedChangesetStorage(root).listStagedSummaries();
      // Only a checkout whose every changeset folder lacks metadata is "empty": one that also holds a landed or recorded changeset is in use.
      if (summaries.length === 0 && unreadable.length === 0 && notStaged === 0 && absent.length > 0) {
        empty.push({ key: checkout.key, path: checkout.path, folders: absent.length });
        continue;
      }
      if (unreadable.length > 0) {
        notes.push(
          `Checkout ${checkout.key}: ${unreadable.length} changeset folder(s) could not be read, so a plan there may be missing (${unreadable.slice(0, 3).join("; ")}).`
        );
      }
      if (absent.length > 0) {
        notes.push(`Checkout ${checkout.key}: ${absent.length} changeset folder(s) have no metadata.yaml, so they are not plans (${absent.slice(0, 3).join(", ")}).`);
      }
      const landedHere = await readLandedNames(root);
      for (const summary of summaries) {
        const plan: SiblingPlan = {
          checkout: checkout.key,
          branch: checkout.branch,
          path: checkout.path,
          ...summary,
          active: summary.id === active
        };
        const landed = this.landedReason(
          plan,
          repository,
          base(),
          [
            ...(ownLanded
              ? [{ where: `checkout ${except}`, landed: ownLanded }]
              : []),
            { where: `checkout ${checkout.key}`, landed: landedHere },
            { where: baseName(), landed: baseLanded() }
          ],
          path
            .relative(
              checkout.path,
              path.join(root, "documentation-robotics", "changesets", plan.id)
            )
            .split(path.sep)
            .join("/"),
          branchCache
        );
        plans.push(landed ? { ...plan, landed } : plan);
      }
    }
    notes.push(...staleCheckoutNotes(repository, gone, empty));
    return { plans, notes };
  }

  /**
   * A staged plan of another checkout, loaded whole (its changes included) from the checkout that
   * holds it (#2409): what changeset_overlaps compares. Null when that checkout or plan is gone.
   * Throws on an unknown project.
   */
  async siblingChangeset(
    projectName: string,
    checkoutKey: string,
    changesetId: string
  ): Promise<Changeset | null> {
    const project = this.manifest.getProject(projectName);
    if (!project) throw new Error(`Unknown project '${projectName}'`);
    const checkouts = await this.checkouts(projectName);
    const main =
      checkouts.find((c) => c.isMain)?.path ?? this.repositoryPath(project);
    const checkout = checkouts.find((c) => c.key === checkoutKey);
    if (!checkout || checkout.state !== "present") return null;
    return new StagedChangesetStorage(
      projectRootOf(this.modelPathFor(project, checkout, main), checkout.path)
    ).load(changesetId);
  }

  private async listEntry(project: FarmProject, counts?: StatusCounts): Promise<ProjectListEntry> {
    const checkouts = await this.checkouts(project.name);
    const main = checkouts.find((c) => c.isMain)?.path ?? this.repositoryPath(project);
    const listed: ProjectListCheckout[] = [];
    for (const checkout of checkouts) {
      listed.push({
        key: checkout.key,
        path: checkout.path,
        branch: checkout.branch,
        head: checkout.head,
        state: checkout.state,
        ...(await changesetSummary(checkout, this.modelPathFor(project, checkout, main), counts)),
      });
    }
    const repository = this.repositoryPath(project);
    const nested = await this.heldWithin(repository, project.name);
    return {
      name: project.name,
      repository,
      model: project.model,
      ...(project.remote ? { remote: project.remote } : {}),
      // A farm entry that sits inside another project's checkout: said, never removed (#2093).
      ...(nested ? { nested: { ...nested, remove: removeProjectCall(project.name) } } : {}),
      // A project whose repository was deleted stays in the farm until removed: say so, and how (#1438).
      ...(existsSync(repository) ? {} : { missing: true as const, remove: removeProjectCall(project.name) }),
      checkouts: listed,
    };
  }

  /**
   * The checkout of another project whose folder holds `repository` (a farm entry nested in another repository's
   * worktree, #2093), the innermost one; null when none does. Reads the farm and the cached worktree lists only.
   */
  async heldWithin(repository: string, except?: string): Promise<{ project: string; checkout: string; path: string } | null> {
    const full = await realOrResolved(repository);
    let best: { project: string; checkout: string; path: string } | null = null;
    for (const other of this.manifest.getAllProjects()) {
      if (other.name === except) continue;
      let checkouts: Checkout[];
      try {
        checkouts = await this.checkouts(other.name);
      } catch {
        continue; // a project whose folder can't be read holds nothing we can say
      }
      for (const checkout of checkouts) {
        if (checkout.state !== "present" || !full.startsWith(checkout.path + path.sep)) continue;
        if (!best || checkout.path.length > best.path.length) best = { project: other.name, checkout: checkout.key, path: checkout.path };
      }
    }
    return best;
  }

  /**
   * What registering `target` would do, without doing it (project_status reads, never writes): the repository
   * it belongs to, the name the farm would give it (a second clone gets a derived name, as review_open's does),
   * the call that registers it and the checkout of another project it sits inside, if any. Null when the farm
   * can't take it (not a git working tree, an old farm file) or the repository is registered already.
   */
  async previewRegistration(target: string): Promise<RegistrationPreview | null> {
    if (this.manifest.isLegacy()) return null;
    const repository = await resolveRepository(target);
    if (!repository || (await this.projectForRepository(repository))) return null;
    let named: { name: string; renamedFrom?: RegisterProjectResult["renamedFrom"] };
    try {
      named = await this.nameForNewProject(repository, { deriveNameOnClash: true });
    } catch {
      // No name can be derived from the folder: the explicit-name call is the way, with a name of the caller's own.
      return { repository: repository.mainCheckout, call: explicitNameCall(repository.mainCheckout), nested: await this.heldWithin(repository.mainCheckout) };
    }
    return {
      repository: repository.mainCheckout,
      name: named.name,
      ...(named.renamedFrom ? { renamedFrom: named.renamedFrom } : {}),
      call: `dr farm add ${named.name} --codebase ${repository.mainCheckout}`,
      nested: await this.heldWithin(repository.mainCheckout),
    };
  }

  /** The name a new project for `repository` gets, and the name it wanted when another repository holds that (a second clone). */
  private async nameForNewProject(
    repository: Repository,
    options: RegisterProjectOptions
  ): Promise<{ name: string; renamedFrom?: RegisterProjectResult["renamedFrom"] }> {
    const holders = new Map<string, string>();
    for (const project of this.manifest.getAllProjects()) {
      const held = await this.repositoryOf(project);
      holders.set(project.name, held?.mainCheckout ?? this.repositoryPath(project));
    }
    try {
      return { name: deriveProjectName(repository.mainCheckout, (n) => holders.get(n), options.name) };
    } catch (error) {
      const wanted = toKebabCase(path.basename(repository.mainCheckout));
      const heldBy = holders.get(wanted);
      if (!options.deriveNameOnClash || options.name || heldBy === undefined || heldBy === repository.mainCheckout) throw error;
      return { name: deriveCloneProjectName(repository.mainCheckout, (n) => holders.get(n)), renamedFrom: { name: wanted, heldBy } };
    }
  }

  /**
   * Add the project that owns `target` to the farm (`application.applicationfunction.register-project`),
   * or return the project that already owns it. A worktree path registers (or finds) its
   * repository's project, never a project per worktree. Saves the farm (creating the user farm
   * on first use), over what farm.yaml holds now, so a stale read never drops a project.
   */
  async registerProject(target: string, options: RegisterProjectOptions = {}): Promise<RegisterProjectResult> {
    return this.inOrder(async () => {
      await this.readFarmFile();
      return this.addToFarm(target, options);
    });
  }

  private async addToFarm(target: string, options: RegisterProjectOptions): Promise<RegisterProjectResult> {
    if (this.manifest.isLegacy()) {
      throw new ProjectRegistrationRefused(this.manifest.legacyNotice() ?? "Farm is dr-farm-v1; run 'dr farm migrate'");
    }
    const repository = await resolveRepository(target);
    if (!repository) {
      throw new ProjectRegistrationRefused(`${path.resolve(target)} is not in a git working tree; a project is a git repository.`);
    }
    const existing = await this.projectForRepository(repository);
    if (existing) {
      if (options.name && options.name !== existing.name) {
        throw new Error(
          `Repository ${repository.mainCheckout} is already in the farm as project '${existing.name}'.`
        );
      }
      return { project: existing, created: false };
    }

    const { name, renamedFrom } = await this.nameForNewProject(repository, options);

    const model = await this.modelFor(repository.mainCheckout, options.model);
    const project: FarmProject = {
      name,
      repository: farmPathFor(this.farm.root, repository.mainCheckout),
      model: farmPathFor(this.farm.root, model),
      ...((options.remote ?? repository.remote) ? { remote: options.remote ?? repository.remote } : {}),
    };
    this.manifest.addProject(name, project);
    await this.manifest.save(this.farm.file);
    this.repositories.set(name, repository);
    return { project, created: true, ...(renamedFrom ? { renamedFrom } : {}) };
  }

  /**
   * The checkout a path is in, registering its repository first when no project owns it (the
   * auto-registration an MCP root or `dr visualize <path>` gets). Throws when the path is not in
   * a git working tree, or its derived name is held by another repository.
   */
  async resolveOrRegister(target: string, options: RegisterProjectOptions = {}): Promise<ResolvedCheckout> {
    const existing = await this.resolvePath(target);
    if (existing) return existing;
    await this.registerProject(target, options);
    const resolved = await this.resolvePath(target);
    if (!resolved) {
      throw new Error(`Registered the repository of ${target}, but no checkout of it contains that path`);
    }
    return resolved;
  }

  private async modelFor(mainCheckout: string, explicit?: string): Promise<string> {
    if (explicit) return path.resolve(mainCheckout, explicit);
    const detected = await resolveModelDirectory(mainCheckout, { requireManifest: true });
    return detected?.modelDir ?? path.join(mainCheckout, DEFAULT_MODEL_FOLDER);
  }
}

/** The active changeset and the staged changeset count of a checkout. */
async function changesetSummary(
  checkout: Checkout,
  modelPath: string,
  counts?: StatusCounts
): Promise<{ activeChangeset: string | null; stagedChangesets: number }> {
  if (checkout.state !== "present") {
    return { activeChangeset: null, stagedChangesets: 0 };
  }
  const root = projectRootOf(modelPath, checkout.path);
  let activeChangeset: string | null = null;
  let stagedChangesets = 0;
  try {
    activeChangeset = await readActiveMarker(root);
  } catch {
    activeChangeset = null;
  }
  try {
    // metadata.yaml alone, cached by mtime: never every changes.yaml in the farm (#1436).
    const statuses = await new StagedChangesetStorage(root).listStatuses(counts);
    stagedChangesets = statuses.filter((c) => c.status === "staged").length;
  } catch {
    stagedChangesets = 0;
  }
  return { activeChangeset, stagedChangesets };
}

/** The project root holding `documentation-robotics/` for a model folder. */
function projectRootOf(modelPath: string, fallback: string): string {
  const parts = path.resolve(modelPath).split(path.sep);
  const n = parts.length;
  if (n >= 2 && parts[n - 2] === "documentation-robotics" && parts[n - 1] === "model") {
    return parts.slice(0, n - 2).join(path.sep) || path.sep;
  }
  return fallback;
}
