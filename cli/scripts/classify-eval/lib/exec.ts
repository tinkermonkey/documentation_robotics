/** Running a program without a shell: arguments are an array, so a path or ref is never interpreted. Dependency-free. */
import { spawnSync, type SpawnSyncOptions } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Where the program's output goes: captured (default), or appended to a log file's descriptor. */
  stdio?: SpawnSyncOptions["stdio"];
}

export class CommandError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly stderr: string
  ) {
    super(message);
    this.name = "CommandError";
  }
}

/** Run `cmd args` and return its stdout (trimmed); throw a CommandError naming the command and its stderr when it fails. */
export function run(cmd: string, args: string[], options: RunOptions = {}): string {
  const r = spawnSync(cmd, args, { cwd: options.cwd, env: options.env as NodeJS.ProcessEnv | undefined, stdio: options.stdio ?? "pipe", encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const stderr = typeof r.stderr === "string" ? r.stderr : "";
  if (r.error) throw new CommandError(`${cmd} ${args.join(" ")}: ${r.error.message}`, null, stderr);
  if (r.status !== 0) throw new CommandError(`${cmd} ${args.join(" ")} ${r.signal ? `was stopped by ${r.signal}` : `exited ${r.status}`}${stderr.trim() ? `: ${stderr.trim()}` : ""}`, r.status, stderr);
  return typeof r.stdout === "string" ? r.stdout.trim() : "";
}
