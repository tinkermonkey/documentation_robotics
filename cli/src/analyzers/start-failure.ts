/**
 * What to try when an analyzer was found and would not start. Every analyzer client of one account
 * goes through one shared daemon, so a start often fails for what that process is doing: the advice
 * names it, with its process id and age, and any index run. dr stops none of them, and the advice
 * never says to (#2786).
 */

import { spawnSync } from "node:child_process";
import { INIT_TIMEOUT_ENV } from "./stdio-client.js";

export interface AnalyzerProcess {
  pid: number;
  /** How long it has run, such as "3h 12m". */
  age: string;
  seconds: number;
  kind: "daemon" | "index";
  /** For an index run, the folder it indexes, when its command line says. */
  folder?: string;
}

/** `ps`'s elapsed time (`[[dd-]hh:]mm:ss`) as days, hours, minutes and seconds. */
function elapsed(etime: string): number[] {
  const [clock, days] = etime.split("-").reverse();
  const parts = clock.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return [Number(days ?? 0), ...parts];
}

/** `ps`'s elapsed time as its two largest units: "2d 4h", "3h 12m", "40s". */
export function processAge(etime: string): string {
  const units = elapsed(etime).map((n, i) => ({ n, unit: "dhms"[i] }));
  const first = units.findIndex((u) => u.n > 0);
  if (first < 0) return "0s";
  return units.slice(first, first + 2).map((u) => `${u.n}${u.unit}`).join(" ");
}

// The program starts the command line, alone or at the end of its path (which may hold spaces), with
// no option before it: a shell or a search that only mentions the analyzer isn't one.
const PROGRAM = String.raw`^(?:(?:(?!\s-).)*?[/\\])?codebase-memory-mcp(?:\.exe)?\s+`;
const DAEMON = new RegExp(`${PROGRAM}--cbm-daemon-internal\\b`);
const INDEX_RUN = new RegExp(`${PROGRAM}cli\\s+--index-worker\\s`);

/**
 * The analyzer's shared daemon and index runs in `ps -o uid=,pid=,etime=,args=` output. With `uid`,
 * only that account's: another account's daemon serves none of this one's clients, and its command
 * line isn't this one's to repeat.
 */
export function parseAnalyzerProcesses(ps: string, uid?: number): AnalyzerProcess[] {
  const found: AnalyzerProcess[] = [];
  for (const line of ps.split("\n")) {
    const [, owner, pid, etime, command] = /^\s*(-?\d+)\s+(\d+)\s+([\d:-]+)\s+(.*)$/.exec(line) ?? [];
    if (!command || (uid !== undefined && Number(owner) !== uid)) continue;
    const kind = DAEMON.test(command) ? "daemon" : INDEX_RUN.test(command) ? "index" : null;
    if (!kind) continue;
    const folder = kind === "index" ? /"repo_path"\s*:\s*"([^"]+)"/.exec(command)?.[1] : undefined;
    const [d, h, m, s] = elapsed(etime);
    const seconds = ((d * 24 + h) * 60 + m) * 60 + s;
    found.push({ pid: Number(pid), age: processAge(etime), seconds, kind, ...(folder ? { folder } : {}) });
  }
  return found;
}

/** This account's analyzer processes running now, read with `ps`; none where `ps` can't be run. */
export function runningAnalyzerProcesses(): AnalyzerProcess[] {
  const ps = spawnSync("ps", ["-A", "-ww", "-o", "uid=,pid=,etime=,args="], { encoding: "utf-8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
  return ps.status === 0 ? parseAnalyzerProcesses(ps.stdout, process.getuid?.()) : [];
}

/** Where the advice reads the running processes from. Tests replace `read`. */
export const analyzerProcesses = { read: runningAnalyzerProcesses };

/** A failure the shared process can cause: no answer in time, or a refusal that is about that process. */
const SHARED_CAUSE = /timed out|did not answer|daemon|conflicting CBM process/i;

/** A failure more time may get past: dr's deadline, or the analyzer's own for its daemon. */
const NO_ANSWER = /timed out|did not answer|answered no |could not (accept this client|start) within /i;

/** The index runs the advice names. */
const INDEX_RUNS_SHOWN = 3;

const RAISE =
  `If it was only slow to answer, raise ${INIT_TIMEOUT_ENV} (milliseconds), e.g. ${INIT_TIMEOUT_ENV}=60000; ` +
  "for the dr MCP server, set it in that server's environment and restart the client";

/** The suggestions for an analyzer that would not start, from why (`reason`, the detection error). */
export function startFailureSuggestions(reason: string): string[] {
  const conflict = /different cache directory/i.test(reason)
    ? ["Give every client the same CBM_CACHE_DIR, or none: this dr's differs from the running analyzer's"]
    : /different build|conflicting CBM process/i.test(reason)
      ? ["Point every client at one codebase-memory-mcp: compare `which -a codebase-memory-mcp` with each client's MCP config"]
      : [];

  const running = SHARED_CAUSE.test(reason) ? analyzerProcesses.read() : [];
  if (running.length === 0) {
    return conflict.length ? conflict : [RAISE, "Otherwise check that the binary runs, e.g. codebase-memory-mcp --version"];
  }

  const daemons = running.filter((p) => p.kind === "daemon");
  const runs = running.filter((p) => p.kind === "index");
  // Said only when dr waited out its deadline on a daemon older than that wait: one that answered
  // with a refusal isn't hung, and a younger one may be the one this attempt started.
  const waited = Number(/timed out after (\d+)ms/.exec(reason)?.[1] ?? Infinity);
  const silent = runs.length === 0 && daemons.some((p) => p.seconds * 1000 > waited);
  return [
    ...conflict,
    ...daemons.map(
      (p) => `A shared analyzer process is running: pid ${p.pid}, up ${p.age} (codebase-memory-mcp --cbm-daemon-internal). Every analyzer client of your account goes through it, so it may be what holds this one up`
    ),
    ...runs.slice(0, INDEX_RUNS_SHOWN).map(
      (p) => `An index run may be keeping it busy: pid ${p.pid}, up ${p.age}${p.folder ? `, indexing ${p.folder}` : ""}. Let it end, then try again`
    ),
    ...(silent ? ["No index run is seen, so it may be hung rather than busy"] : []),
    ...(daemons.length && !conflict.length && NO_ANSWER.test(reason)
      ? ["A daemon started with another CBM_CACHE_DIR than this dr's can look like this too: give every client the same one, or none"]
      : []),
    "dr stops none of these. Another session may be using them, so whether to stop one is the user's decision: tell the user",
    ...(NO_ANSWER.test(reason) ? [RAISE] : []),
  ];
}

/**
 * One line for a note that has room for no list: that the installed analyzer would not start,
 * why, and what to try.
 */
export function startFailureLine(name: string, reason: string): string {
  return [`the installed code analyzer ${name} could not be started: ${reason}`, ...startFailureSuggestions(reason)]
    .map((s) => s.replace(/\.$/, ""))
    .join(". ");
}
