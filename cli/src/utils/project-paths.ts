/**
 * Project Path Utilities
 *
 * Handles finding project root and related paths in the DR project structure:
 *
 * my-project/
 * ├── .dr/                           # Reference spec (ephemeral, git-ignored)
 * │   ├── manifest.json              # Installed spec version
 * │   └── schemas/
 * └── documentation-robotics/        # Project model (permanent, git-committed)
 *     ├── model/
 *     │   ├── manifest.yaml       # Model spec version
 *     │   └── layers/
 *     ├── annotations/
 *     └── changesets/
 */

import { fileExists } from "./file-io.js";
import { join, dirname, resolve } from "path";
import { stat } from "fs/promises";
import type { Stats } from "fs";

const MAX_SEARCH_DEPTH = 5;
const PROJECT_FOLDER_NAME = "documentation-robotics";
const SPEC_FOLDER_NAME = ".dr";
const FARM_FILE_NAME = "farm.yaml";

/**
 * Find the project root by searching for the documentation-robotics/ folder
 *
 * Searches upward from the current working directory up to MAX_SEARCH_DEPTH levels.
 * Returns the directory containing the documentation_robotics/ folder.
 *
 * With `withinCheckout`, the search is for a folder a caller named (#2312): a start that does not
 * exist finds nothing, and the walk stops at the top of the git checkout the start is in, so a nested
 * clone or a removed worktree is never read as the project around it (as `Model.load` does).
 *
 * @param startPath - Optional starting path (defaults to process.cwd())
 * @returns Path to project root, or null if not found
 *
 * @example
 * // From /home/user/my-project/documentation-robotics/model/01_motivation
 * // Returns: /home/user/my-project
 * const root = await findProjectRoot();
 */
export async function findProjectRoot(startPath?: string, options: { withinCheckout?: boolean } = {}): Promise<string | null> {
  let currentPath = startPath || process.cwd();
  if (options.withinCheckout && !(await fileExists(currentPath))) return null;

  for (let depth = 0; depth < MAX_SEARCH_DEPTH; depth++) {
    const projectPath = join(currentPath, PROJECT_FOLDER_NAME);

    if (await fileExists(projectPath)) {
      return currentPath;
    }
    // A worktree's .git is a file, a repository's a folder: either is the top of a checkout.
    if (options.withinCheckout && (await fileExists(join(currentPath, ".git")))) break;

    // Move up one directory
    const parentPath = dirname(currentPath);

    // Check if we've reached the root
    if (parentPath === currentPath) {
      break;
    }

    currentPath = parentPath;
  }

  return null;
}

/**
 * Get the path to the documentation-robotics/ folder
 *
 * @param startPath - Optional starting path (defaults to process.cwd())
 * @returns Path to documentation-robotics/ folder, or null if not found
 */
export async function getDocumentationRobotsPath(startPath?: string): Promise<string | null> {
  const root = await findProjectRoot(startPath);
  return root ? join(root, PROJECT_FOLDER_NAME) : null;
}

/**
 * Get the path to the model directory (documentation-robotics/model/)
 *
 * @param startPath - Optional starting path (defaults to process.cwd())
 * @returns Path to model directory, or null if not found
 */
export async function getModelPath(startPath?: string): Promise<string | null> {
  const drPath = await getDocumentationRobotsPath(startPath);
  if (!drPath) return null;

  const modelPath = join(drPath, "model");
  return (await fileExists(modelPath)) ? modelPath : null;
}

/**
 * Get the path to the .dr/ folder (spec reference directory)
 *
 * @param startPath - Optional starting path (defaults to process.cwd())
 * @returns Path to .dr/ folder, or null if not found
 */
export async function getSpecReferencePath(startPath?: string): Promise<string | null> {
  const root = await findProjectRoot(startPath);
  if (!root) return null;

  const specPath = join(root, SPEC_FOLDER_NAME);
  return (await fileExists(specPath)) ? specPath : null;
}

/**
 * Check if currently in a DR project
 *
 * @param startPath - Optional starting path (defaults to process.cwd())
 * @returns True if documentation-robotics/ folder exists in hierarchy
 */
export async function isInDRProject(startPath?: string): Promise<boolean> {
  return (await findProjectRoot(startPath)) !== null;
}

/**
 * Find the farm root by searching for the farm.yaml file
 *
 * Resolution order:
 * 1. DR_FARM_PATH environment variable (if set, must point to a directory with farm.yaml)
 * 2. Directory walk upward from startPath (default: process.cwd()) up to MAX_SEARCH_DEPTH levels
 *
 * @param startPath - Optional starting path (defaults to process.cwd())
 * @param env - Environment to read DR_FARM_PATH from (defaults to process.env)
 * @returns Path to farm root, or null if not found
 *
 * @example
 * // From /home/user/architecture-farm/service-a-model/documentation-robotics/model
 * // Returns: /home/user/architecture-farm (if farm.yaml exists there)
 * const farmRoot = await findFarmRoot();
 *
 * @example
 * // With DR_FARM_PATH environment variable set
 * // Returns: /path/specified/in/env (if farm.yaml exists there)
 * const farmRoot = await findFarmRoot();
 */
export async function findFarmRoot(
  startPath?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  // Check DR_FARM_PATH environment variable first
  if (env.DR_FARM_PATH) {
    const envPath = resolve(env.DR_FARM_PATH);
    const farmFilePath = join(envPath, FARM_FILE_NAME);
    if (await fileExists(farmFilePath)) {
      return envPath;
    }
    // If DR_FARM_PATH is set but invalid, throw a clear error rather than silently returning null
    throw new Error(
      `Invalid DR_FARM_PATH: ${env.DR_FARM_PATH}\n` +
      `Expected farm.yaml at: ${farmFilePath}\n` +
      `Ensure DR_FARM_PATH points to a directory containing a farm.yaml file.`
    );
  }

  let currentPath = startPath || process.cwd();

  for (let depth = 0; depth < MAX_SEARCH_DEPTH; depth++) {
    const farmFilePath = join(currentPath, FARM_FILE_NAME);

    if (await fileExists(farmFilePath)) {
      return currentPath;
    }

    // Move up one directory
    const parentPath = dirname(currentPath);

    // Check if we've reached the root
    if (parentPath === currentPath) {
      break;
    }

    currentPath = parentPath;
  }

  return null;
}

/**
 * Layouts under which a model directory can be found below a base path.
 * - `standard`: `{base}/documentation-robotics/model/` (a project that self-hosts its model)
 * - `legacy`: `{base}/model/`
 * - `detached`: `{base}` itself holds `manifest.yaml` and the layer folders
 */
export type ModelLayout = "standard" | "legacy" | "detached";

export interface ResolvedModelDirectory {
  /** Absolute path of the directory that holds the model (manifest.yaml and layer folders) */
  modelDir: string;
  layout: ModelLayout;
  /** False when something that is not a directory sits at the resolved path */
  isDirectory: boolean;
}

const MODEL_LAYOUT_CANDIDATES: ReadonlyArray<{ layout: ModelLayout; segments: string[] }> = [
  { layout: "standard", segments: [PROJECT_FOLDER_NAME, "model"] },
  { layout: "legacy", segments: ["model"] },
  { layout: "detached", segments: [] },
];

/**
 * Locate a model directory under `basePath`, trying the standard, legacy and detached
 * layouts in that order. Shared by the composed reference validator (resolving external
 * models) and `dr farm add` (adopting a codebase's self-hosted model).
 *
 * Only a missing path moves the search on to the next candidate; permission and I/O
 * errors propagate so callers never mistake them for "no model here".
 *
 * @param basePath - Project root, model folder or any path to probe
 * @param options.requireManifest - When true, a candidate counts only if it is a directory
 *   that contains `manifest.yaml`; otherwise the first existing path wins (even a file, so
 *   the caller can report it)
 * @returns The resolved directory, or null when none of the candidates exists
 */
export async function resolveModelDirectory(
  basePath: string,
  options: { requireManifest?: boolean } = {}
): Promise<ResolvedModelDirectory | null> {
  const resolvedBase = resolve(basePath);

  for (const candidate of MODEL_LAYOUT_CANDIDATES) {
    const modelDir = join(resolvedBase, ...candidate.segments);
    const stats = await statIfExists(modelDir);
    if (!stats) {
      continue;
    }

    if (options.requireManifest) {
      if (!stats.isDirectory() || !(await statIfExists(join(modelDir, "manifest.yaml")))) {
        continue;
      }
    }

    return { modelDir, layout: candidate.layout, isDirectory: stats.isDirectory() };
  }

  return null;
}

async function statIfExists(target: string): Promise<Stats | undefined> {
  try {
    return await stat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}
