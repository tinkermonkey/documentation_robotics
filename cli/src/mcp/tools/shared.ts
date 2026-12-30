/**
 * Shared helpers for MCP model tool handlers.
 *
 * Centralizes model loading and the CLIError -> structured error content
 * translation so individual tool handlers stay focused on their own domain
 * logic.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { z, type ZodRawShape } from "zod";
import { sharedArgument } from "../argument-vocabulary.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { CallToolResult, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { Model } from "../../core/model.js";
import { StagedChangesetStorage } from "../../core/staged-changeset-storage.js";
import { LANDED_DIR } from "../../core/landed-part-records.js";
import { readActiveMarkerSync } from "../../core/active-changeset-marker.js";
import {
  acquireModelWriteLock,
  modelWriteGeneration,
  modelWritesInFlight,
  onModelWrite,
  whenModelWritesSettled,
  withModelWriteLock,
} from "../../core/model-write-tracker.js";
import {
  CLIError,
  ErrorCategory,
  ModelNotFoundError,
  getErrorMessage,
  type ErrorContext,
} from "../../utils/errors.js";
import { isLayerName, layerSuggestions } from "../../core/layers.js";
import type { Element } from "../../core/element.js";
import { ChangesetOnlyError } from "../../core/changeset-only-guard.js";
import { changesetOnlyError } from "../changeset-only.js";
import { findProjectRoot } from "../../utils/project-paths.js";
import { currentMcpSession, currentProjectRoot, nearestCheckouts, noModelAtRootMessage, PROJECT_ROOT_SOURCE_TEXT, whenProjectRootSettled } from "../project-root.js";

/**
 * The elements of the layer a call names (#2728). A canonical layer the model has no element in has no folder, and answers
 * as empty; a name that is neither canonical nor one of the model's own layers is refused.
 */
export async function layerElements(model: Model, name: string): Promise<Element[]> {
  const layer = await model.getLayer(name);
  if (!isLayerName(name, model.getLayerNames())) {
    throw new CLIError(`Layer ${name} not found`, ErrorCategory.NOT_FOUND, layerSuggestions(name));
  }
  return layer?.listElements() ?? [];
}

/** Shared input field: lets a client point at a model outside the server's cwd. */
export const rootPathSchema = z
  .string()
  .optional()
  .describe(
    "Absolute path to the project root containing documentation-robotics/. Defaults to the project the client has open (its MCP roots), else the MCP server's working directory. A call that writes needs it when those are in different checkouts, or the repository has more than one worktree: pass the one you are working in."
  );

/**
 * The one `detail` vocabulary (#2148): every tool that takes `detail` accepts `compact` and `full`.
 * A tool adds the levels it has of its own (`extra`: model_list's `summary` counts, changeset_show's
 * `summary` and `ids`) and the names it reads as `compact` (`aliases`: model_validate's `summary`, what
 * it called its default before). A refused value names every level the tool takes.
 */
export const DETAIL_LEVELS = ["compact", "full"] as const;

export function detailField<const E extends readonly string[] = [], const A extends readonly string[] = []>(
  options: { extra?: E; aliases?: A } = {}
) {
  const takes = [...DETAIL_LEVELS, ...(options.extra ?? []), ...(options.aliases ?? [])];
  const aliasNote = (options.aliases ?? []).map((alias) => ` (${alias} is read as compact)`).join("");
  const field = z
    .enum(takes as [string, ...string[]], {
      error: (issue) =>
        issue.code === "invalid_value" ? `detail takes ${takes.join(", ")}${aliasNote}: compact is the short form, full the whole one.` : undefined,
    })
    .optional();
  return sharedArgument("detail", field) as unknown as z.ZodOptional<z.ZodEnum<{ [K in (typeof DETAIL_LEVELS)[number] | E[number] | A[number]]: K }>>;
}

/**
 * What the registry hands a handler besides its arguments: the session's low-level server, so a
 * tool can ask the client something (elicitation), and the
 * tools/call request it answers, so that request travels with it. Absent when a handler is called
 * directly.
 */
export interface McpToolContext {
  server?: Server;
  requestId?: RequestId;
  signal?: AbortSignal;
}

export interface McpToolDefinition<Shape extends ZodRawShape = ZodRawShape> {
  name: string;
  description: string;
  inputSchema: Shape;
  /** Listed with the tool in tools/list (e.g. a client hint such as "anthropic/requiresUserInteraction"; no tool sets one now). */
  _meta?: Record<string, unknown>;
  /**
   * Whether a call with these arguments writes, stages or indexes in the checkout it runs in, `.dr/`
   * included but for scratch records of what a read showed. The one place that says so (#2341): the dispatch refuses such a call when it names no
   * rootPath and the session's folders disagree about the checkout or the repository has more than one
   * worktree (#2701). A tool that does both answers by
   * its arguments; when in doubt it writes.
   */
  writes(args: z.infer<z.ZodObject<Shape>>): boolean;
  // Method-shorthand (not an arrow-typed property) so tool definitions with
  // differently-shaped Args can share the heterogeneous MODEL_TOOLS array in
  // tool-registry.ts without a manual cast back to `any` at the storage site.
  handler(args: z.infer<z.ZodObject<Shape>>, context?: McpToolContext): Promise<CallToolResult>;
}

/**
 * Per-rootPath cache of the loaded architecture model, held for the lifetime of the MCP server
 * process: the Model is read once and reused across tool calls while the files it was read from
 * are unchanged. Keyed by the raw `rootPath` argument (`""` for the server's default cwd),
 * matching how MCP clients address a model across calls.
 *
 * The model can change outside this process (a changeset landed in the viewer or with
 * `dr changeset commit`, `dr changeset activate` in a terminal, a pull, a hand edit), so each
 * entry keeps a {@link modelFingerprint} of those files, and `loadModel` rereads the model when it
 * no longer matches.
 *
 * Writes made in this process are tracked (core/model-write-tracker.ts). While one is in flight,
 * `loadModel` answers from the cached model rather than read files that are half written (a layer
 * save removes the layer's files and writes them again one by one), and a read that a write began
 * during reads again once the writes settle. When the writes settle, an entry whose own Model made
 * them, over the files it had read, takes a new fingerprint and stays, as the model in memory is
 * what was written. Any other write (another Model instance, changeset files, a migration), a
 * failed write, or an own write over files that had changed leaves the entry to be reread; only the
 * reread clears that.
 */
interface CachedModel {
  promise: Promise<Model>;
  /** The project root the model is read from (resolved): expected before the read, actual after. */
  root: string;
  /** The fingerprint of the model's files when they were read; null rereads on the next load. */
  fingerprint: string | null;
  /** The model, once read: the writer whose writes the entry keeps. */
  model?: Model;
  /** Writes to `root` since the last time none was in flight: by `model`, and by anything else. */
  ownWrite: boolean;
  foreignWrite: boolean;
}

const modelCache = new Map<string, CachedModel>();

/**
 * A call that names no rootPath reads the project its MCP session serves (mcp/project-root.ts), so
 * its key is that root: two sessions in two checkouts never share an entry.
 */
function modelCacheKey(rootPath?: string): string {
  return rootPath ?? `session:${path.resolve(currentProjectRoot().root)}`;
}

/** Test-only escape hatch: clears the module-private model cache between test cases. */
export function clearModelCache(): void {
  modelCache.clear();
}

/** The Models that writes in this process have worked on. */
const writtenModels = new WeakSet<object>();

/** Says a write works on `model`: from here, what it holds in memory may not be what a read of its files gives. */
export function markModelForWrite(model: Model): void {
  writtenModels.add(model);
}

/**
 * `model` when no write has worked on it, else undefined. A cached model that made its own writes stays in the
 * cache and holds what they wrote, but not in the order a fresh read gives it, and a refused write can leave in
 * it what was never stored: a reader that must answer as the files do reads them.
 */
export function modelAsRead(model: Model): Model | undefined {
  return writtenModels.has(model) ? undefined : model;
}

onModelWrite(({ root, writer, phase, inFlight, failed }) => {
  if (writer !== undefined) writtenModels.add(writer);
  for (const entry of modelCache.values()) {
    if (entry.root !== root) continue;
    if (phase === "begin") {
      // The entry's own model writing over files that already differ from what it read (a write
      // by something else, or a reread still pending) is no reason to keep it: it doesn't hold
      // those changes. Checked on the window's first write, before any of it reaches disk.
      const firstInWindow = !entry.ownWrite && !entry.foreignWrite;
      const own =
        writer !== undefined &&
        writer === entry.model &&
        (!firstInWindow || (entry.fingerprint !== null && modelFingerprint(entry.root) === entry.fingerprint));
      if (own) {
        entry.ownWrite = true;
      } else {
        entry.foreignWrite = true;
      }
      continue;
    }
    // A write that threw leaves disk as neither the writer's model nor the old files.
    if (failed) entry.foreignWrite = true;
    if (inFlight > 0) continue;
    if (entry.foreignWrite) {
      entry.fingerprint = null;
    } else if (entry.ownWrite && entry.fingerprint !== null) {
      // Only a reread clears a pending one (a null fingerprint).
      entry.fingerprint = modelFingerprint(entry.root);
    }
    entry.ownWrite = false;
    entry.foreignWrite = false;
  }
});

/**
 * Path, inode, mtime, ctime and size of every file under `dir` (symlinks followed), sorted; empty
 * when `dir` is missing. The inode and ctime catch a file replaced by a rename (git checkout) or
 * rewritten to the same size within one mtime tick.
 */
function fileStamps(dir: string, only?: ReadonlySet<string>): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { recursive: only === undefined, withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const stamps: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (only && !only.has(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    try {
      const st = statSync(file);
      if (!st.isFile()) continue;
      stamps.push(`${path.relative(dir, file)}\t${st.ino}\t${st.mtimeMs}\t${st.ctimeMs}\t${st.size}`);
    } catch {
      // Removed between the listing and the stat (or a dangling link): the listing without it.
    }
  }
  return stamps.sort();
}

/**
 * The files of the active changeset that `Model.load` reads: its metadata and changes, the
 * tombstones in `unstaged.yaml`, and (below) the part records in `landed/` (#2167), which both take
 * changes out of what the load projects.
 */
const CHANGESET_FILES = new Set(["metadata.yaml", "changes.yaml", "unstaged.yaml"]);

/** The ids a changeset's metadata.yaml names in `dependsOn`; none when the file is missing or names none. */
function dependenciesOf(changesetDir: string): string[] {
  let text: string;
  try {
    text = readFileSync(path.join(changesetDir, "metadata.yaml"), "utf-8");
  } catch {
    return [];
  }
  // Most changesets name none: the file is only parsed when it does.
  if (!text.includes("dependsOn")) return [];
  let dependsOn: unknown;
  try {
    dependsOn = (yaml.parse(text) as { dependsOn?: unknown } | null)?.dependsOn;
  } catch {
    // Damaged metadata names none. The file is in the fingerprint, so mending it rereads.
    return [];
  }
  return Array.isArray(dependsOn) ? dependsOn.filter((id): id is string => typeof id === "string") : [];
}

/**
 * A fingerprint of the files `Model.load` reads for the project at `projectRoot`: everything under
 * the model directory (manifest, layers, relationships), the active-changeset marker, and the metadata
 * and changes of the active changeset and of every changeset it depends on (a loaded model projects
 * them). Stat'ing them is cheap next to a reread, and synchronous so a read's fingerprint is taken in
 * the same tick the read starts. Null when the files can't be read, which rereads on the next load.
 */
function modelFingerprint(projectRoot: string): string | null {
  try {
    const drDir = path.join(projectRoot, "documentation-robotics");
    // The standard layout, else a model whose manifest sits in the project root itself. Neither:
    // the model is gone, and a recursive listing of the project root is not worth taking.
    const modelDir = existsSync(path.join(drDir, "model"))
      ? path.join(drDir, "model")
      : existsSync(path.join(projectRoot, "manifest.yaml"))
        ? projectRoot
        : null;
    if (modelDir === null) return null;
    const hash = createHash("sha1");
    for (const stamp of fileStamps(modelDir)) hash.update(`m\t${stamp}\n`);
    const activeId = readActiveMarkerSync(projectRoot) ?? "";
    hash.update(`active\t${activeId}\n`);
    if (activeId) {
      const storage = new StagedChangesetStorage(projectRoot);
      const ids = [activeId];
      // Grows as it is walked: each changeset once, so a cycle of dependencies ends.
      for (let i = 0; i < ids.length; i++) {
        let dir: string;
        try {
          dir = storage.getChangesetPath(ids[i]);
        } catch {
          continue; // An id no folder can have names nothing, as in Model.load.
        }
        hash.update(`changeset\t${ids[i]}\n`);
        for (const stamp of fileStamps(dir, CHANGESET_FILES)) hash.update(`c\t${stamp}\n`);
        for (const stamp of fileStamps(path.join(dir, LANDED_DIR))) hash.update(`l\t${stamp}\n`);
        for (const id of dependenciesOf(dir)) if (!ids.includes(id)) ids.push(id);
      }
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/** Reads the model fresh from disk, translating "no model found" into a CLIError consistently. */
async function readModelFromDisk(rootPath?: string): Promise<Model> {
  try {
    // Always a full, non-lazy load: the cached instance must be able to answer any
    // tool call regardless of which layers/options the first caller happened to need.
    return await Model.load(rootPath, { lazyLoad: false });
  } catch (error) {
    if (error instanceof CLIError) {
      throw error;
    }
    const message = getErrorMessage(error).toLowerCase();
    if (
      message.includes("no dr project") ||
      message.includes("model not found") ||
      message.includes("no model found")
    ) {
      throw new ModelNotFoundError(rootPath);
    }
    throw error;
  }
}

/**
 * The refusal for a root with no model (#1723): which root was read and where it came from, the
 * registered checkouts under it, and a fix that names none of them for the caller: the server never
 * guesses a checkout. Over MCP the caller passes rootPath.
 */
async function noModelAtRoot(rootPath: string | undefined, root: string): Promise<ModelNotFoundError> {
  const from = rootPath !== undefined ? "the rootPath of this call" : PROJECT_ROOT_SOURCE_TEXT[currentProjectRoot().source];
  const session = currentMcpSession();
  const checkouts = await session.checkoutsUnder(root);
  const cwd = session.callerCwd ?? process.cwd();
  const message = noModelAtRootMessage(root, from, checkouts, cwd);
  const nearest = nearestCheckouts(checkouts, cwd);
  return new ModelNotFoundError(root, {
    message,
    suggestions: [
      `Pass rootPath: the checkout you are working in${nearest.length > 0 ? ` (nearest: ${nearest.join(", ")})` : ""}`,
      ...MCP_NO_MODEL_SUGGESTIONS,
    ],
  });
}

/**
 * The project root a key's model is read from, before the read: its earlier read's, else the
 * rootPath argument (or the project the server serves). Model.load can resolve elsewhere (a
 * subfolder walks up to the project); the read then corrects it.
 */
function rootFor(rootPath: string | undefined, cached: CachedModel | undefined): string {
  return cached?.root ?? path.resolve(rootPath ?? currentProjectRoot().root);
}

/**
 * Starts a read of the model into the cache for `key` (the entry is in the cache at once, its
 * promise pending). The fingerprint is taken before each read, so a change from outside this process
 * that lands during it makes the next `loadModel` read again; it is taken again after the read only
 * when the model turned out to live in another root than expected. A write in this process that is
 * in flight is waited for first, and one that begins during the read makes it read again once the
 * writes settle, so the model is never one read from half-written files.
 */
function readIntoCache(key: string, rootPath: string | undefined, root: string): Promise<Model> {
  const entry: CachedModel = {
    promise: undefined as unknown as Promise<Model>,
    root,
    fingerprint: null,
    ownWrite: false,
    foreignWrite: false,
  };
  entry.promise = (async () => {
    for (;;) {
      while (modelWritesInFlight(root) > 0) await whenModelWritesSettled(root);
      const generation = modelWriteGeneration(root);
      entry.fingerprint = modelFingerprint(root);
      // Never Model.load(undefined): that reads the process's working directory, which is no
      // session's project. A call without rootPath reads the root its session serves.
      const model = await readModelFromDisk(rootPath ?? root).catch(async (error) => {
        throw error instanceof ModelNotFoundError ? await noModelAtRoot(rootPath, root) : error;
      });
      if (modelWriteGeneration(root) !== generation) continue;
      entry.model = model;
      const readFrom = (model as Partial<Model>).rootPath;
      if (typeof readFrom === "string" && path.resolve(readFrom) !== entry.root) {
        entry.root = path.resolve(readFrom);
        entry.fingerprint = modelFingerprint(entry.root);
      }
      return model;
    }
  })();
  modelCache.set(key, entry);
  evictOnFailure(key, entry);
  return entry.promise;
}

/**
 * Returns the cached model for this rootPath, reading it from disk on first use and again whenever
 * the model's files changed since it was read (see {@link modelFingerprint}). While a write in this
 * process is in flight, the cached model is returned as it is; with none cached, the read waits for
 * the writes to settle.
 */
export async function loadModel(rootPath?: string): Promise<Model> {
  // The default project may still be resolving from the client's roots.
  if (rootPath === undefined) await whenProjectRootSettled();
  const key = modelCacheKey(rootPath);
  const cached = modelCache.get(key);
  const root = rootFor(rootPath, cached);
  if (modelWritesInFlight(root) > 0) {
    if (cached) return cached.promise;
    await whenModelWritesSettled(root);
    return loadModel(rootPath);
  }
  if (cached && cached.fingerprint !== null && modelFingerprint(cached.root) === cached.fingerprint) {
    return cached.promise;
  }
  return readIntoCache(key, rootPath, root);
}

/**
 * The project root a write to `rootPath` lands in, found without reading the model: the nearest
 * folder at or above it (or above the project the server serves) that holds documentation-robotics/,
 * else the folder itself.
 */
export async function writeLockRoot(rootPath: string | undefined): Promise<string> {
  if (rootPath === undefined) await whenProjectRootSettled();
  const start = path.resolve(rootPath ?? currentProjectRoot().root);
  return (await findProjectRoot(start, { withinCheckout: true })) ?? start;
}

/**
 * Runs a tool's read-modify-write of the model at `rootPath` holding that project's write lock
 * (core/model-write-tracker.ts), from its `loadModel` through its last save. Every tool that writes
 * the base model takes it, so a call working on another Model instance (changeset_commit's fresh
 * read, project_upgrade's migration) can't save stale layer files over another call's change, nor
 * the other way round. Read-only tools don't take it.
 */
export async function withProjectWriteLock<T>(rootPath: string | undefined, fn: () => Promise<T>): Promise<T> {
  const root = await writeLockRoot(rootPath);
  return withModelWriteLock(root, async () => {
    try {
      return await fn();
    } catch (error) {
      // A write that failed may have changed the cached model and stored nothing: read it again.
      for (const [key, entry] of modelCache) if (key === modelCacheKey(rootPath) || entry.root === root) modelCache.delete(key);
      throw error;
    }
  });
}

/**
 * As {@link withProjectWriteLock}, for a hold that doesn't fit one callback: returns the release
 * function. Not reentrant.
 */
export async function acquireProjectWriteLock(rootPath: string | undefined): Promise<() => void> {
  return acquireModelWriteLock(await writeLockRoot(rootPath));
}

/**
 * Forces a fresh read from disk, replacing any cached instance for this rootPath. A write in this
 * process still in flight is waited for first, so the read sees it whole.
 */
export async function reloadModel(rootPath?: string): Promise<Model> {
  if (rootPath === undefined) await whenProjectRootSettled();
  const key = modelCacheKey(rootPath);
  const root = rootFor(rootPath, modelCache.get(key));
  // Until the writes settle the cached model keeps answering loadModel; the read then waits for
  // any write that begins after this too.
  while (modelWritesInFlight(root) > 0) await whenModelWritesSettled(root);
  return readIntoCache(key, rootPath, rootFor(rootPath, modelCache.get(key)));
}

/**
 * Don't let a failed load poison the cache for subsequent (possibly-fixed) calls.
 * Guarded by identity: if a newer entry has since replaced this one for `key`
 * (e.g. a concurrent reloadModel()), a stale rejection must not evict it.
 */
function evictOnFailure(key: string, entry: CachedModel): void {
  entry.promise.catch(() => {
    if (modelCache.get(key) === entry) {
      modelCache.delete(key);
    }
  });
}

/**
 * Wraps structured data as the tool's JSON text content. `compact` keeps the indentation of the
 * outer structure but writes any object or array that fits on a line on one line (the same JSON,
 * a fraction of the lines), for large results such as the brief. `lineWidth` is how long such a
 * line may be (140 by default): a listing whose entries should each stay on one line passes more.
 */
export function jsonResult(
  data: unknown,
  options?: { isError?: boolean; compact?: boolean; lineWidth?: number }
): CallToolResult {
  return {
    content: [
      { type: "text", text: options?.compact ? compactJson(data, options.lineWidth) : JSON.stringify(data, null, 2) },
    ],
    ...(options?.isError ? { isError: true } : {}),
  };
}

/** How wide a line of compact JSON is by default: what fits on it stays on one line. */
export const COMPACT_LINE = 140;

/**
 * JSON indented by two spaces, with every object or array whose one-line form fits in `lineWidth`
 * characters (indentation included) kept on one line.
 */
export function compactJson(data: unknown, lineWidth = COMPACT_LINE): string {
  const write = (raw: unknown, indent: string): string | undefined => {
    const value =
      raw !== null && typeof raw === "object" && typeof (raw as { toJSON?: unknown }).toJSON === "function"
        ? (raw as { toJSON: () => unknown }).toJSON()
        : raw;
    const inline = JSON.stringify(value);
    if (inline === undefined || value === null || typeof value !== "object") return inline;
    if (inline.length + indent.length <= lineWidth) return inline;
    const inner = indent + "  ";
    if (Array.isArray(value)) {
      const items = value.map((item) => inner + (write(item, inner) ?? "null"));
      return `[\n${items.join(",\n")}\n${indent}]`;
    }
    const fields = Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => {
        const text = write(item, inner);
        return text === undefined ? undefined : `${inner}${JSON.stringify(key)}: ${text}`;
      })
      .filter((line): line is string => line !== undefined);
    return `{\n${fields.join(",\n")}\n${indent}}`;
  };
  return write(data, "") ?? "null";
}

/** Over MCP the agent creates the model itself, so point at the tools rather than `dr init`. */
const MCP_NO_MODEL_SUGGESTIONS = [
  "Call project_init to create a model in this folder (it needs a name)",
  "Call project_status to see where this folder stands with DR",
  "Pass rootPath if the model is in a different folder",
];

/**
 * Set while a CLI command runs a tool's handler (`dr changeset brief`, `dr project status`): the
 * handler's refusals are then the CLI's, not an MCP client's. Outside it (every MCP call) nothing
 * here changes.
 */
const cliSurface = new AsyncLocalStorage<true>();

/**
 * Runs a tool handler as the CLI surface (#2123): `runTool` logs no `[mcp] tool error:` line, which
 * is for the operator of an MCP server, and a missing model is answered with the CLI's own
 * suggestions (`dr init`) rather than the MCP ones.
 */
export function runAsCli<T>(run: () => Promise<T>): Promise<T> {
  return cliSurface.run(true, run);
}

/** Converts a thrown error into a structured, non-throwing tool error result. */
export function errorResult(error: unknown): CallToolResult {
  if (error instanceof CLIError) {
    const context: ErrorContext | undefined = error.context;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: error.message,
              category: errorCategoryName(error.exitCode),
              suggestions:
                error instanceof ModelNotFoundError
                  ? cliSurface.getStore() === true
                    ? (error.suggestions ?? [])
                    : (error.mcpSuggestions ?? MCP_NO_MODEL_SUGGESTIONS)
                  : (error.suggestions ?? []),
              ...(context?.operation ? { operation: context.operation } : {}),
              ...(context?.relatedElements ? { relatedElements: context.relatedElements } : {}),
              ...(context?.partialProgress ? { partialProgress: context.partialProgress } : {}),
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: JSON.stringify({ error: getErrorMessage(error) }, null, 2) }],
    isError: true,
  };
}

function errorCategoryName(exitCode: number): string {
  switch (exitCode) {
    case 1:
      return "user";
    case 2:
      return "not_found";
    case 3:
      return "system";
    case 4:
      return "validation";
    case 5:
      return "breaking_change";
    default:
      return "unknown";
  }
}

/** Runs a tool handler body, catching any error into a structured tool result instead of throwing. */
export async function runTool(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    if (cliSurface.getStore() !== true) logToolError(error);
    if (error instanceof ChangesetOnlyError) {
      // A base-model save was refused (DR_CHANGESET_ONLY) after the handler may already have
      // edited the cached model in memory: drop the cache so the next call rereads disk, and
      // answer in MCP terms (changeset_create) rather than CLI ones.
      clearModelCache();
      return errorResult(changesetOnlyError());
    }
    return errorResult(error);
  }
}

/**
 * Logs a tool failure to stderr unconditionally (independent of telemetry
 * settings, which are off by default) so server operators have visibility
 * into failures. Non-CLIError exceptions include their stack trace, since
 * that's otherwise discarded once errorResult() reduces them to a message.
 */
function logToolError(error: unknown): void {
  if (error instanceof CLIError) {
    console.error(`[mcp] tool error: ${error.message}`);
  } else if (error instanceof Error) {
    console.error(`[mcp] tool error: ${error.stack ?? error.message}`);
  } else {
    console.error(`[mcp] tool error: ${getErrorMessage(error)}`);
  }
}
