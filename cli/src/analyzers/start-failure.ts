/**
 * What to try when an analyzer was found and would not start. Every client on the machine goes
 * through one shared analyzer daemon, so a start often fails for what that process is doing: the
 * advice names it, with its process id and age, and any index run. dr stops none of them, and the
 * advice never says to (#2786).
 */

import { spawnSync } from "node:child_process";
import { INIT_TIMEOUT_ENV } from "./stdio-client.js";

export interface AnalyzerProcess {
  pid: number;
  /** How long it has run, such as "3h 12m". */
  age: string;
  kind: "daemon" | "index";
  /** For an index run, the folder it indexes, when its command line says. */
  folder?: string;
}

/** `ps`'s elapsed time (`[[dd-]hh:]mm:ss`) as its two largest units: "2d 4h", "3h 12m", "40s". */
export function processAge(etime: string): string {
  const [clock, days] = etime.split("-").reverse();
  const parts = clock.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  const units = [Number(days ?? 0), ...parts].map((n, i) => ({ n, unit: "dhms"[i] }));
  const first = units.findIndex((u) => u.n > 0);
  if (first < 0) return "0s";
  return units.slice(first, first + 2).map((u) => `${u.n}${u.unit}`).join(" ");
}

// The program starts the command line, alone or at the end of its path (which may hold spaces), with
// no option before it: a shell or a search that only mentions the analyzer isn't one.
const PROGRAM = String.raw`^(?:(?:(?!\s-).)*?[/\\])?codebase-memory-mcp(?:\.exe)?\s+`;
const DAEMON = new RegExp(`${PROGRAM}--cbm-daemon-internal\\b`);
const INDEX_RUN = new RegExp(`${PROGRAM}cli\\s+--index-worker\\s`);

/** The analyzer's shared daemon and index runs in `ps -o pid=,etime=,args=` output. */
export function parseAnalyzerProcesses(ps: string): AnalyzerProcess[] {
  const found: AnalyzerProcess[] = [];
  for (const line of ps.split("\n")) {
    const [, pid, etime, command] = /^\s*(\d+)\s+([\d:-]+)\s+(.*)$/.exec(line) ?? [];
    if (!command) continue;
    const kind = DAEMON.test(command) ? "daemon" : INDEX_RUN.test(command) ? "index" : null;
    if (!kind) continue;
    const folder = kind === "index" ? /"repo_path"\s*:\s*"([^"]+)"/.exec(command)?.[1] : undefined;
    found.push({ pid: Number(pid), age: processAge(etime), kind, ...(folder ? { folder } : {}) });
  }
  return found;
}

/** The analyzer processes running now, read with `ps`; none where `ps` can't be run. */
export function runningAnalyzerProcesses(): AnalyzerProcess[] {
  const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=,etime=,args="], { encoding: "utf-8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
  return ps.status === 0 ? parseAnalyzerProcesses(ps.stdout) : [];
}

/** Where the advice reads the running processes from. Tests replace `read`. */
export const analyzerProcesses = { read: runningAnalyzerProcesses };

/** A failure the shared process can cause: no answer in time, or the analyzer's own refusal. */
const SHARED_CAUSE = /timed out|did not answer|daemon|refused to start/i;

/** The index runs the advice names. */
const INDEX_RUNS_SHOWN = 3;

/**
 * The suggestions for an analyzer that would not start, from why (`reason`, the detection error).
 * `mcp` words the timeout setting for the dr MCP server, whose environment the client holds.
 */
export function startFailureSuggestions(reason: string, options: { mcp?: boolean } = {}): string[] {
  const raise = options.mcp
    ? `raise ${INIT_TIMEOUT_ENV} (milliseconds) in the dr MCP server's environment and restart the client`
    : `raise ${INIT_TIMEOUT_ENV} (milliseconds), e.g. ${INIT_TIMEOUT_ENV}=60000`;
  const conflict = /different cache directory/i.test(reason)
    ? ["Give every client the same CBM_CACHE_DIR, or none: this dr's differs from the running analyzer's"]
    : /different build|conflicting CBM process/i.test(reason)
      ? ["Point every client at one codebase-memory-mcp: compare `which -a codebase-memory-mcp` with each client's MCP config"]
      : [];

  const running = SHARED_CAUSE.test(reason) ? analyzerProcesses.read() : [];
  if (running.length === 0) {
    return conflict.length ? conflict : [`If it timed out on a slow or busy machine, ${raise}`, "Otherwise check that the binary runs, e.g. codebase-memory-mcp --version"];
  }

  const daemons = running.filter((p) => p.kind === "daemon");
  const runs = running.filter((p) => p.kind === "index");
  return [
    ...conflict,
    ...daemons.map(
      (p) => `A shared analyzer process is running: pid ${p.pid}, up ${p.age} (codebase-memory-mcp --cbm-daemon-internal). Every analyzer client on this machine goes through it, so it may be what holds this one up`
    ),
    ...runs.slice(0, INDEX_RUNS_SHOWN).map(
      (p) => `An index run may be keeping it busy: pid ${p.pid}, up ${p.age}${p.folder ? `, indexing ${p.folder}` : ""}. Let it end, then try again`
    ),
    ...(runs.length === 0 ? ["No index run is seen, so it may be hung rather than busy"] : []),
    "dr stops none of these. Another session may be using them, so whether to stop one is the user's decision: tell the user",
    `If it was only slow to answer, ${raise}`,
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
