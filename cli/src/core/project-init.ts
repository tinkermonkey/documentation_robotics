/**
 * Project init - creates an empty model at the CLI's spec version in a folder.
 *
 * Shared by `dr init` (which gathers the name and the rest by prompting) and the
 * `project_init` MCP tool (which takes them as arguments). Neither installs per-project
 * integration files: `dr claude install` and the Claude Code plugin do that.
 */

import { join } from "path";
import { Model } from "./model.js";
import { fileExists } from "../utils/file-io.js";
import { logVerbose as globalLogVerbose, logDebug as globalLogDebug } from "../utils/globals.js";
import { installSpecReference } from "../utils/spec-installer.js";
import { getCliBundledSpecVersion } from "../utils/spec-version.js";
import { getErrorMessage } from "../utils/errors.js";
import { regenerateLayerReports } from "../commands/reports.js";
import { ensureDotDrIgnored, type DotDrIgnoreResult } from "./dot-dr-ignore.js";
import { ensurePrettierIgnoresDrFiles, type PrettierIgnoreResult } from "./prettier-ignore.js";
import { ensureChangesetMergeRule } from "./git-attributes.js";

export interface ProjectInitOptions {
  name: string;
  description?: string;
  author?: string;
  /** Where progress lines go; `dr init` prints them, the MCP server must not write stdout. */
  log?: (message: string) => void;
  /** Where --verbose lines go (default: stdout when verbose is on). */
  logVerbose?: (message: string) => void;
  /** Where --debug lines go (default: console.debug when debug is on). */
  logDebug?: (message: string) => void;
}

export interface ProjectInitResult {
  rootPath: string;
  modelPath: string;
  name: string;
  version: string;
  specVersion: string;
  /** Set when the model was created but its layer reports and README could not be generated. */
  reportError?: string;
  /** How `.dr/` was kept out of git; unset when checking or updating .gitignore failed (gitignoreError). */
  gitignore?: DotDrIgnoreResult;
  /** Set when `.gitignore` could not be read or written. Not fatal: the model was created. */
  gitignoreError?: string;
  /** Whether `documentation-robotics/` was added to `.prettierignore`; unset when that failed (prettierignoreError). */
  prettierignore?: PrettierIgnoreResult;
  /** Set when `.prettierignore` could not be read or written. Not fatal: the model was created. */
  prettierignoreError?: string;
}

/** The manifest path of the model in a folder (not searching parent folders). */
export function modelManifestPath(rootPath: string): string {
  return join(rootPath, "documentation-robotics", "model", "manifest.yaml");
}

/** Whether the folder already holds a model. */
export async function hasModel(rootPath: string): Promise<boolean> {
  return fileExists(modelManifestPath(rootPath));
}

/**
 * Create the model in rootPath, install the spec reference (.dr/), keep .dr/ out of git, keep
 * prettier off the changeset files (when the project uses prettier) and generate the layer
 * reports and README. Throws when the folder already has a model. A report failure doesn't
 * fail the init: it comes back as reportError.
 */
export async function initProject(rootPath: string, options: ProjectInitOptions): Promise<ProjectInitResult> {
  if (await hasModel(rootPath)) {
    throw new Error(`A model already exists in ${rootPath}`);
  }

  const logVerbose = options.logVerbose ?? globalLogVerbose;
  const logDebug = options.logDebug ?? globalLogDebug;
  const specVersion = getCliBundledSpecVersion();
  const modelPath = join(rootPath, "documentation-robotics", "model");

  logDebug(`Creating model directory at ${rootPath}/documentation-robotics/model`);
  const model = await Model.init(
    rootPath,
    {
      name: options.name,
      version: "0.1.0",
      description: options.description || undefined,
      author: options.author || undefined,
      specVersion,
      created: new Date().toISOString(),
    },
    { lazyLoad: false }
  );

  logVerbose(`Model saved with:
  - Version: 0.1.0
  - Spec Version: ${specVersion}
  - Location: ${rootPath}/documentation-robotics/model`);

  logDebug("Installing spec reference (.dr/ folder)...");
  await installSpecReference(rootPath, false);
  logVerbose("Spec reference installed");

  // .dr/ is per-checkout state: make sure the project doesn't commit it.
  let gitignore: DotDrIgnoreResult | undefined;
  let gitignoreError: string | undefined;
  try {
    gitignore = await ensureDotDrIgnored(rootPath);
    if (gitignore.added) logVerbose(`Added /.dr/ to ${gitignore.path}`);
  } catch (error) {
    gitignoreError = getErrorMessage(error);
    logDebug(`Updating .gitignore failed (non-fatal): ${gitignoreError}`);
  }

  // dr writes changeset files in its own layout: keep prettier from reformatting them (#1155).
  let prettierignore: PrettierIgnoreResult | undefined;
  let prettierignoreError: string | undefined;
  try {
    prettierignore = await ensurePrettierIgnoresDrFiles(rootPath);
    if (prettierignore.status === "added") logVerbose(`Added ${prettierignore.entries?.join(" and ")} to ${prettierignore.path}`);
  } catch (error) {
    prettierignoreError = getErrorMessage(error);
    logDebug(`Updating .prettierignore failed (non-fatal): ${prettierignoreError}`);
  }

  // Two branches that stage into one changeset merge in git without a conflict (#1705).
  try {
    const rule = await ensureChangesetMergeRule(rootPath);
    if (rule?.status === "added") logVerbose(`Wrote the changeset merge rule to ${rule.path}`);
  } catch (error) {
    logDebug(`Writing the changeset merge rule failed (non-fatal): ${getErrorMessage(error)}`);
  }

  let reportError: string | undefined;
  logDebug("Generating reports and README...");
  try {
    await regenerateLayerReports(rootPath, options.log);
    logVerbose("Reports and README generated");
  } catch (error) {
    reportError = getErrorMessage(error);
    logDebug(`Report generation failed (non-fatal): ${reportError}`);
  }

  return {
    rootPath,
    modelPath,
    name: model.manifest.name,
    version: "0.1.0",
    specVersion,
    ...(reportError !== undefined ? { reportError } : {}),
    ...(gitignore ? { gitignore } : {}),
    ...(gitignoreError !== undefined ? { gitignoreError } : {}),
    ...(prettierignore ? { prettierignore } : {}),
    ...(prettierignoreError !== undefined ? { prettierignoreError } : {}),
  };
}
