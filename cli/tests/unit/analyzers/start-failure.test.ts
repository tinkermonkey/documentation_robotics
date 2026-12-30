/**
 * An analyzer that is installed and won't start: the error carries the analyzer's own reason, and
 * names the shared analyzer process that may be holding it, without saying to stop it (#2786).
 * The analyzer here is a fake shell script; the running processes are given, never read.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  analyzerProcesses,
  parseAnalyzerProcesses,
  processAge,
  runningAnalyzerProcesses,
  startFailureLine,
  startFailureSuggestions,
  type AnalyzerProcess,
} from "../../../src/analyzers/start-failure.js";
import { StdioClient, startDeadlineMs, withoutStopAdvice } from "../../../src/analyzers/stdio-client.js";

// The analyzer's own messages (codebase-memory-mcp 0.13.0).
const HELD =
  "CBM daemon endpoint is held by pid 4242 but that process answered no rendezvous within 30000 ms; the daemon runtime is likely dead — stop that process, then retry";
const CACHE =
  "CBM could not start because the active account daemon uses a different cache directory (active cache 034a; requested cache 78cb). Close all CBM sessions and commands, then retry with one consistent CBM_CACHE_DIR.";
const BUILD =
  "CBM could not start because a conflicting CBM process is active (version; active version 0.12.1, build aa; requested version 0.13.0, build bb). Close all CBM sessions and commands, then retry.";

/** Nothing here may tell the reader to stop what another session may be using. */
const STOP_ADVICE = /stop that process|daemon stop|close all|\bkill\b/i;

const DAEMON: AnalyzerProcess = { pid: 4242, age: "3h 12m", seconds: 11_525, kind: "daemon" };
const RUN: AnalyzerProcess = { pid: 5151, age: "4m 10s", seconds: 250, kind: "index", folder: "/work/other" };

let read: typeof analyzerProcesses.read;
beforeEach(() => {
  read = analyzerProcesses.read;
  analyzerProcesses.read = () => [];
});
afterEach(() => {
  analyzerProcesses.read = read;
});

describe("the analyzer's running processes", () => {
  it("reads the daemon and index runs from ps, and nothing that only mentions them", () => {
    const ps = [
      "  501  4242    03:12:05 /Users/a b/.local/bin/codebase-memory-mcp --cbm-daemon-internal",
      `  501  5151       04:10 /usr/local/bin/codebase-memory-mcp cli --index-worker --index-worker-build abc index_repository {"repo_path":"/work/other","mode":"full"} --response-out /tmp/r`,
      "  502  4343    03:12:05 /usr/local/bin/codebase-memory-mcp --cbm-daemon-internal",
      "  501  6000       00:02 /bin/zsh -c ps | grep codebase-memory-mcp --cbm-daemon-internal",
      "  501  6001       00:02 grep codebase-memory-mcp cli --index-worker x",
      "  501  7000    1-02:00:00 /usr/local/bin/codebase-memory-mcp",
    ].join("\n");
    // Another account's daemon (uid 502) serves none of this one's clients and isn't repeated.
    expect(parseAnalyzerProcesses(ps, 501)).toEqual([DAEMON, RUN]);
  });

  it("gives an age in its two largest units", () => {
    expect(processAge("00:00")).toBe("0s");
    expect(processAge("00:40")).toBe("40s");
    expect(processAge("05:10")).toBe("5m 10s");
    expect(processAge("03:12:05")).toBe("3h 12m");
    expect(processAge("2-04:00:09")).toBe("2d 4h");
  });

  it("can run ps on this machine", () => {
    for (const found of runningAnalyzerProcesses()) expect(found.pid).toBeGreaterThan(0);
  });
});

describe("startFailureSuggestions", () => {
  const timeout = "Tool call 'initialize' timed out after 40000ms";

  it("keeps the timeout and --version steps when no shared process is running", () => {
    const said = startFailureSuggestions(timeout).join("\n");
    expect(said).toContain("DR_CBM_INIT_TIMEOUT_MS=60000");
    expect(said).toContain("codebase-memory-mcp --version");
  });

  it("names the running daemon with its process id and age, and says nothing should be stopped", () => {
    analyzerProcesses.read = () => [DAEMON, RUN];
    const said = startFailureSuggestions(timeout).join("\n");
    expect(said).toContain("pid 4242, up 3h 12m");
    expect(said).toContain("pid 5151, up 4m 10s, indexing /work/other");
    expect(said).toContain("dr stops none of these");
    expect(said).not.toContain("--version");
    expect(said).not.toMatch(STOP_ADVICE);
  });

  it("says a daemon older than the wait, with no index run, may be hung, and that its cache folder may differ", () => {
    analyzerProcesses.read = () => [DAEMON];
    const said = startFailureSuggestions(timeout).join("\n");
    expect(said).toContain("may be hung");
    expect(said).toContain("another CBM_CACHE_DIR");
  });

  it("does not call a daemon hung that is younger than the wait, or one that answered with a refusal", () => {
    analyzerProcesses.read = () => [{ ...DAEMON, age: "1s", seconds: 1 }];
    expect(startFailureSuggestions(timeout).join("\n")).not.toContain("may be hung");
    analyzerProcesses.read = () => [DAEMON];
    const refused = startFailureSuggestions(`the analyzer refused to start: ${CACHE}`).join("\n");
    expect(refused).toContain("pid 4242");
    expect(refused).not.toContain("may be hung");
    expect(refused).not.toContain("DR_CBM_INIT_TIMEOUT_MS");
  });

  it("offers more time and the cache folder when the analyzer's own deadline for its daemon ran out", () => {
    analyzerProcesses.read = () => [DAEMON];
    // codebase-memory-mcp 0.13.0's two other deadline messages.
    for (const message of [
      "CBM daemon is active or starting but could not accept this client within 30000 ms",
      "CBM daemon could not start within 30000 ms",
    ]) {
      const said = startFailureSuggestions(`the analyzer refused to start: ${message}`).join("\n");
      expect(said).toContain("DR_CBM_INIT_TIMEOUT_MS=60000");
      expect(said).toContain("another CBM_CACHE_DIR");
    }
  });

  it("does not name the daemon for a refusal that says nothing of it", () => {
    analyzerProcesses.read = () => [DAEMON];
    expect(startFailureSuggestions("the analyzer refused to start: cache folder is not writable").join("\n")).not.toContain("4242");
  });

  it("does not look for processes when the binary itself failed", () => {
    analyzerProcesses.read = () => [DAEMON];
    expect(startFailureSuggestions("Process exited with code 126 (signal: null): permission denied").join("\n")).not.toContain("4242");
  });

  it("says what a cache folder or build conflict takes", () => {
    expect(startFailureSuggestions(`the analyzer refused to start: ${CACHE}`)[0]).toContain("CBM_CACHE_DIR");
    expect(startFailureSuggestions(`the analyzer refused to start: ${BUILD}`)[0]).toContain("which -a codebase-memory-mcp");
  });

  it("fits one note", () => {
    analyzerProcesses.read = () => [DAEMON];
    const line = startFailureLine("cbm", timeout);
    expect(line).toStartWith(`the installed code analyzer cbm could not be started: ${timeout}. A shared analyzer process`);
    expect(line).not.toContain("..");
  });
});

describe("the analyzer's own words", () => {
  it("are kept, without its advice to stop or close something", () => {
    expect(withoutStopAdvice(HELD)).toBe(
      "CBM daemon endpoint is held by pid 4242 but that process answered no rendezvous within 30000 ms; the daemon runtime is likely dead"
    );
    expect(withoutStopAdvice(CACHE)).toContain("different cache directory (active cache 034a; requested cache 78cb).");
    for (const message of [HELD, CACHE, BUILD, "hint: a daemon of a different build is active; `codebase-memory-mcp daemon stop` retires it."]) {
      expect(withoutStopAdvice(message)).not.toMatch(STOP_ADVICE);
    }
  });

  it("arrive before dr gives up, since the analyzer is given less time than dr waits", () => {
    expect(startDeadlineMs(40_000)).toBe(30_000);
    expect(startDeadlineMs(120_000)).toBe(110_000);
    expect(startDeadlineMs(8_000)).toBe(6_000);
    expect(startDeadlineMs(300)).toBe(1_000);
  });
});

describe("StdioClient with an analyzer that can't start", () => {
  let dir: string;
  let client: StdioClient;
  let deadline: string | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dr-start-failure-"));
    deadline = process.env.CBM_STARTUP_TIMEOUT_MS;
    delete process.env.CBM_STARTUP_TIMEOUT_MS;
  });
  afterEach(async () => {
    client.close();
    if (deadline === undefined) delete process.env.CBM_STARTUP_TIMEOUT_MS;
    else process.env.CBM_STARTUP_TIMEOUT_MS = deadline;
    await rm(dir, { recursive: true, force: true });
  });

  async function fake(script: string): Promise<string> {
    const binary = join(dir, "codebase-memory-mcp");
    await writeFile(binary, `#!/bin/sh\n${script}\n`);
    await chmod(binary, 0o755);
    return binary;
  }

  async function failure(script: string): Promise<string> {
    client = new StdioClient({ initTimeoutMs: 8000 });
    client.spawn(await fake(script));
    const error = await client.initialize({}).then(
      () => null,
      (e: Error) => e
    );
    return error!.message;
  }

  it("says what the analyzer answered before exiting", async () => {
    const reply = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: HELD } });
    const message = await failure(`read line\ncat <<'EOF'\n${reply}\nEOF\nexit 1`);
    expect(message).toStartWith("the analyzer refused to start: CBM daemon endpoint is held by pid 4242");
    expect(message).not.toMatch(STOP_ADVICE);
  });

  it("says what it last wrote to stderr when it exits without an answer", async () => {
    const message = await failure(`read line\necho 'level=info msg=starting' >&2\necho 'codebase-memory-mcp: cache folder is not writable' >&2\nexit 3`);
    expect(message).toBe("Process exited with code 3 (signal: null): codebase-memory-mcp: cache folder is not writable");
  });

  it("repeats its stderr without the advice to stop something, its log lines whole", async () => {
    const said: string[] = [];
    const error = console.error;
    console.error = (...parts: unknown[]) => void said.push(parts.join(" "));
    try {
      await failure(`read line\necho 'level=info msg=daemon.stop' >&2\necho 'Terminate pid 4242, then run the daemon again. The log is in /tmp.' >&2\nexit 3`);
    } finally {
      console.error = error;
    }
    const repeated = said.join("\n");
    expect(repeated).toContain("level=info msg=daemon.stop");
    expect(repeated).toContain("The log is in /tmp.");
    expect(repeated).not.toContain("Terminate pid");
  });

  it("says the analyzer gave no reason when its answer was only advice", async () => {
    const reply = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Close all CBM sessions, then retry." } });
    expect(await failure(`read line\ncat <<'EOF'\n${reply}\nEOF\nexit 1`)).toBe("the analyzer refused to start: it gave no reason");
  });

  it("gives the analyzer a start deadline inside its own, unless one is set", async () => {
    const seen = join(dir, "deadline");
    const script = `read line\nprintf %s "$CBM_STARTUP_TIMEOUT_MS" > '${seen}'\nexit 0`;
    await failure(script);
    expect(await readFile(seen, "utf-8")).toBe("6000");

    client.close();
    process.env.CBM_STARTUP_TIMEOUT_MS = "1234";
    await failure(script);
    expect(await readFile(seen, "utf-8")).toBe("1234");
  });
});
