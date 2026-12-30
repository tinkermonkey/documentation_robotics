import {
  access,
  chmod,
  chown,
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

/** Where a write to `path` lands, and what it keeps; `inPlace` where a rename can't stand in for it. */
interface WriteTarget {
  path: string;
  mode?: number;
  owner?: { uid: number; gid: number };
  inPlace?: boolean;
}

async function writeTarget(path: string): Promise<WriteTarget> {
  let stats;
  try {
    stats = await stat(path);
  } catch (error) {
    // Anything but "not there" is for the plain write to report
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { path, inPlace: true };
    return { path: await linkEnd(path) };
  }
  // A folder (or a link to one), a pipe or a device gets the plain write, never a rename over it
  if (!stats.isFile()) return { path, inPlace: true };
  const real = await realpath(path);
  // A read-only file refuses a plain write, and a rename would replace it
  await access(real, constants.W_OK);
  return { path: real, mode: stats.mode & 0o7777, owner: { uid: stats.uid, gid: stats.gid } };
}

/** The replaced file's owner and group, as far as this process may set them: root both, anyone else the group. */
async function keepOwner(path: string, { uid, gid }: { uid: number; gid: number }): Promise<void> {
  await chown(path, uid, gid)
    .catch(() => chown(path, process.getuid?.() ?? -1, gid))
    .catch(() => undefined);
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
 * A symlink (its target is replaced), the file's mode and the refusal of a read-only file are kept
 * as a plain write keeps them, and its owner and group as far as this process may set them. A hard
 * link and extended attributes are not. The temp file is named for the process and the call, so two writers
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
    if (target.owner) await keepOwner(tempPath, target.owner);
    // Last: the umask narrows a new file's mode, and a change of owner clears its set-id bits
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

/** Write a file dr keeps: atomicWrite, so no reader of one sees part of it. */
export const writeFile = atomicWrite;

/**
 * Write a file the user named (`--output`) in place, as any tool does: a device, a pipe or a redirected
 * stdout gets the content, and the file keeps its owner, its links and a folder that can't be written.
 */
export async function writeOutput(path: string, content: string): Promise<void> {
  const span = startSpan("file.write", {
    "file.path": path,
    "file.size": content.length,
    "file.created": !fsExistsSync(path),
  });

  try {
    await mkdir(dirname(path), { recursive: true });
    await fsWriteFile(path, content, "utf-8");
  } finally {
    endSpan(span);
  }
}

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
