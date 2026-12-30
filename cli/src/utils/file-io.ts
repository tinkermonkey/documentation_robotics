import {
  access,
  chmod,
  copyFile as fsCopyFile,
  mkdir,
  readlink,
  realpath,
  rename,
  rm,
  readFile as fsReadFile,
  writeFile as fsWriteFile,
  stat,
} from "node:fs/promises";
import { constants, existsSync as fsExistsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { startSpan, endSpan } from "../telemetry/index.js";

// Fallback for runtime environments where TELEMETRY_ENABLED is not defined by esbuild
declare const TELEMETRY_ENABLED: boolean | undefined;
const isTelemetryEnabled = typeof TELEMETRY_ENABLED !== "undefined" ? TELEMETRY_ENABLED : false;

/**
 * Ensure a directory exists, creating it if necessary
 */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/** Distinguishes the temp files of writes to one path made by one process (see replaceFile). */
let tempSequence = 0;

/** A temporary file of atomicWrite or atomicCopy (`<file>.<process>.<call>.tmp`): never a file to read. */
export const TEMP_FILE = /\.\d+\.\d+\.tmp$/;

/** Where a write to `path` lands and the mode it keeps; `inPlace` where a rename can't stand in for it. */
async function writeTarget(path: string): Promise<{ path: string; mode?: number; inPlace?: boolean }> {
  let stats;
  try {
    stats = await stat(path);
  } catch (error) {
    // Anything but "not there" is for the plain write to report
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { path, inPlace: true };
    return { path: await linkEnd(path) };
  }
  // A folder can't be renamed over: the write fails, as a plain write to one would
  if (stats.isDirectory()) return { path };
  // A pipe or a device (an output path such as /dev/stdout) is written to, never replaced
  if (!stats.isFile()) return { path, inPlace: true };
  const real = await realpath(path);
  if (/^\/(dev|proc)\//.test(real)) return { path, inPlace: true };
  // A read-only file refuses a plain write, and a rename would replace it
  await access(real, constants.W_OK);
  return { path: real, mode: stats.mode & 0o7777 };
}

/** The file a dangling link names, which a plain write would create; `path` itself when it is no link. */
async function linkEnd(path: string): Promise<string> {
  let current = path;
  // A loop of links is ELOOP from stat, never ENOENT, so the chain ends
  for (;;) {
    const link = await readlink(current).catch(() => undefined);
    if (link === undefined) return current;
    current = resolve(await realpath(dirname(current)), link);
  }
}

/**
 * Replace a file's content atomically: `fill` writes a temporary file beside it, then a rename puts
 * that over it. A reader sees the old file or the new one, never a truncated, half-written or mixed
 * one (#2132, #2869), which writing the target in place allows.
 *
 * What a plain write keeps is kept: a symlink (its target is replaced), the file's mode, and the
 * refusal of a read-only file. The temp file is named for the process and the call, so two writers
 * of one path (two processes, or two calls at once) never share one: the last rename wins and each
 * file is whole. A failed write removes its temp file.
 */
async function replaceFile(
  path: string,
  fill: (destination: string, mode: number | undefined) => Promise<void>
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const target = await writeTarget(path);
  if (target.inPlace) return fill(target.path, undefined);

  const tempPath = `${target.path}.${process.pid}.${++tempSequence}.tmp`;
  try {
    await fill(tempPath, target.mode);
    // The umask narrows the mode a new file is created with
    if (target.mode !== undefined) await chmod(tempPath, target.mode);
    await rename(tempPath, target.path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Write content to a file atomically (see replaceFile). */
export async function atomicWrite(path: string, content: string): Promise<void> {
  const fileExists = fsExistsSync(path);

  const span = startSpan("file.write", {
    "file.path": path,
    "file.size": content.length,
    "file.created": !fileExists,
  });

  try {
    await replaceFile(path, (destination, mode) =>
      fsWriteFile(destination, content, { encoding: "utf-8", mode })
    );
  } finally {
    endSpan(span);
  }
}

/** Copy a file over `destination` atomically (see replaceFile): for restoring files a reader may open. */
export async function atomicCopy(source: string, destination: string): Promise<void> {
  await replaceFile(destination, (path) => fsCopyFile(source, path));
}

/**
 * Check if a file exists
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a file as text
 */
export async function readFile(path: string): Promise<string> {
  const span = startSpan("file.read", {
    "file.path": path,
    "file.exists": fsExistsSync(path),
  });

  try {
    const content = await fsReadFile(path, "utf-8");

    if (isTelemetryEnabled && span) {
      span.setAttribute("file.size", content.length);
    }

    return content;
  } finally {
    endSpan(span);
  }
}

/** Write content to a file: atomicWrite, so no reader of a file dr writes sees part of it. */
export const writeFile = atomicWrite;

/**
 * Read a JSON file
 */
export async function readJSON<T>(path: string): Promise<T> {
  const content = await readFile(path);
  return JSON.parse(content) as T;
}

/**
 * Write a JSON object to a file
 */
export async function writeJSON<T>(path: string, data: T, pretty: boolean = true): Promise<void> {
  const content = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  await atomicWrite(path, content + "\n");
}
