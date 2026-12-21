/**
 * How the central process (serve-entry.ts) stops, whatever stops it (#2350).
 *
 * An orphaned e2e server once spun at 100% CPU for eight days: its stderr was a socket whose peer
 * had closed, every `console.error` raised EPIPE as another uncaught exception, the handler logged
 * it again, and `shutdown` (guarded to run once) awaited a stop that never finished. So:
 *
 * - a write to a closed stdout or stderr (EPIPE) is not an error worth logging, and nothing is
 *   logged once the process is stopping;
 * - a stop has a hard deadline: past it the process exits whatever the stop is doing;
 * - a second signal while it stops exits at once.
 *
 * (`application.applicationfunction.watch-state-dir` covers the other half: an isolated process
 * whose state directory or launcher is gone stops.)
 */

/** How long a stop may take before the process exits anyway. */
export const SHUTDOWN_DEADLINE_MS = 5_000;

/** Whether an error is a write to a pipe or socket whose reader has gone (EPIPE, or a destroyed stream). */
export function isBrokenPipe(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_STREAM_WRITE_AFTER_END";
}

export interface ShutdownOptions {
  /** Stops the server and removes the record; may hang, which the deadline covers. */
  stop: () => Promise<void>;
  /** Ends the process (process.exit in production). */
  exit: (code: number) => void;
  /** Logs a line (never called with a broken stderr in mind: it must not throw). */
  log: (line: string) => void;
  deadlineMs?: number;
  setTimer?: (run: () => void, ms: number) => { unref?: () => void };
}

export interface ProcessShutdown {
  /** Stops once, then exits with `code`; a later call while it stops exits at once with its own code. */
  shutdown(code: number): Promise<void>;
  /** Whether a stop has started (nothing more is logged then). */
  readonly stopping: boolean;
  /** What to do with an uncaught exception or rejection: ignore a broken pipe, else log (once stopping: not) and stop. */
  onUncaught(label: string, error: unknown): void;
}

/** The central process's stop: once, with a deadline, and a second request that exits at once. */
export function createProcessShutdown(options: ShutdownOptions): ProcessShutdown {
  const deadlineMs = options.deadlineMs ?? SHUTDOWN_DEADLINE_MS;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  let stopping = false;
  let exited = false;
  const exit = (code: number) => {
    if (exited) return;
    exited = true;
    options.exit(code);
  };
  const safeLog = (line: string) => {
    try {
      options.log(line);
    } catch {
      // A log that can't be written (stderr gone) is not a reason to keep running.
    }
  };
  const shutdown = async (code: number): Promise<void> => {
    if (stopping) {
      // Asked again while stopping (a second Ctrl-C, a second SIGTERM): go now.
      exit(code);
      return;
    }
    stopping = true;
    // Whatever the stop does, the process ends by the deadline.
    setTimer(() => exit(code), deadlineMs).unref?.();
    try {
      await options.stop();
    } catch (error) {
      safeLog(`[serve] Error while stopping: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      exit(code);
    }
  };
  return {
    shutdown,
    get stopping() {
      return stopping;
    },
    onUncaught(label, error) {
      if (isBrokenPipe(error)) return;
      if (stopping) return;
      safeLog(`[serve] ${label}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      void shutdown(1);
    },
  };
}
