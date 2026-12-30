/**
 * One codebase_extract call at a time (#2692). A call reads the model, the changeset and the run's record before it takes the run lock,
 * so calls sent together all start from the same state, and the last to finish would write over what the others recorded. Each turn
 * leaves a mark: a call that waited finds it changed, and starts over from what the calls before it left, still holding the lock.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { FileLock } from "../../utils/file-lock.js";
import { extractDir } from "./codebase-extract-records.js";

/** How long a run waits for another call: it would read the code again after a minute-long one, so it is told instead. */
const RUN_WAIT_MS = 2_000;
/** How long a decision waits: those before it take a second or so each. */
const DECISION_WAIT_MS = 30_000;

/** Raised inside a call that waited behind one that wrote: {@link inTurn} starts it over. */
class StartOver extends Error {}

export class Turn {
  private lock: FileLock | null = null;
  private dir = "";
  private seen: string | null = null;
  private writes = false;
  /** The saved run the call's decisions were made on, as it was when the call came in. */
  private run: string | undefined;

  /** Notes the state the call reads from. Call it before anything the turn guards is read. */
  async start(projectRoot: string): Promise<void> {
    this.dir = extractDir(projectRoot);
    if (!this.lock) this.seen = await this.mark();
  }

  /** Whether the call's decisions are planned from the run they were made on: false when a call it waited behind read the code again. */
  sameRun(run: string | undefined): boolean {
    if (!this.lock) this.run = run;
    return this.run === undefined || this.run === run;
  }

  /** Takes the run lock, or starts the call over when another wrote while it waited. `writes`: the call may change what others read. */
  async take(options: { decides: boolean; writes: boolean; budgetMs: number; /** Overrides how long it waits (tests). */ waitMs?: number }): Promise<void> {
    if (!this.lock) {
      await mkdir(this.dir, { recursive: true });
      const lock = new FileLock(path.join(this.dir, "run"));
      try {
        await lock.acquire({ timeout: options.waitMs ?? (options.decides ? DECISION_WAIT_MS : RUN_WAIT_MS), staleLockThreshold: options.budgetMs + 60_000 });
      } catch {
        throw new CLIError("Another codebase_extract run is in progress for this project", ErrorCategory.USER, ["Wait for it to finish, then call codebase_extract again"]);
      }
      this.lock = lock;
      if ((await this.mark()) !== this.seen) throw new StartOver();
    }
    this.writes = options.writes;
    if (this.writes) await this.leaveMark();
  }

  async end(): Promise<void> {
    if (!this.lock) return;
    const lock = this.lock;
    this.lock = null;
    // What the call did stands, whatever happens here: a failure is logged, never the call's answer.
    const failed = (what: string) => (error: unknown) => console.error(`[mcp] codebase_extract: ${what}: ${error instanceof Error ? error.message : String(error)}`);
    // Again at the end: a call that began while this one held the lock read a state this one was still changing.
    if (this.writes) await this.leaveMark().catch(failed("could not mark the end of its turn"));
    await lock.release().catch(failed("could not release its lock"));
  }

  private get file(): string {
    return path.join(this.dir, "run.turn");
  }

  private async mark(): Promise<string | null> {
    return readFile(this.file, "utf-8").catch(() => null);
  }

  private async leaveMark(): Promise<void> {
    await writeFile(this.file, randomUUID(), "utf-8");
  }
}

/** Runs a call in its turn, over again from the start when it waited behind one that wrote. */
export async function inTurn<T>(call: (turn: Turn) => Promise<T>): Promise<T> {
  const turn = new Turn();
  try {
    try {
      return await call(turn);
    } catch (error) {
      if (!(error instanceof StartOver)) throw error;
    }
    // The lock is held now, so nothing moves under the second pass.
    return await call(turn);
  } finally {
    await turn.end();
  }
}

const previews = new Map<string, Promise<unknown>>();

/**
 * One preview call of a checkout at a time, in this server: every preview writes the one saved preview, and a preview read previews
 * and then reads it (#2826), so another preview between the two would answer it with that one's range.
 */
export function inPreviewTurn<T>(root: string, call: () => Promise<T>): Promise<T> {
  const next = (previews.get(root) ?? Promise.resolve()).then(call);
  previews.set(root, next.catch(() => undefined));
  return next;
}
