# Graceful Shutdown of the DR Process

## Overview

One DR process per farm serves the viewer, `/mcp` and DrBot for every project and checkout
(issue 1279). `dr serve` runs it, in the background or with `--foreground`; `dr visualize` and
`dr mcp` start it in the background when none runs. The process is `cli/src/serve-entry.ts`,
which runs `runCentralProcess` (`cli/src/server/central-lifetime.ts`) with the central server
(`cli/src/server/central-server.ts`).

`dr visualize` no longer runs a server of its own. It returns once the process is up, so there is
no parent process forwarding signals to a child any more.

## What ends the process

- **SIGINT or SIGTERM.** Ctrl-C in a `dr serve --foreground` terminal, `dr serve --stop`, or
  `dr visualize --stop`. The two stop commands signal only a pid confirmed to be the DR process:
  its own `/health` names it (with the token), or its command line runs `serve-entry`. They wait
  for it to exit and send SIGKILL if it outlasts `DR_VIEWER_STOP_TIMEOUT_MS` (8 s).
- **Idle exit.** After `DR_VIEWER_IDLE_HOURS` (24; `0` means never) with no browser tab, no MCP
  session, no DrBot turn and no request other than `/health`. It checks every
  `DR_VIEWER_LIFETIME_CHECK_MS` (30 s).
- **A handover.** `dr serve --restart` asks it to hand over (`POST /server/handover`, #2369): it
  stops taking DrBot turns, waits for nothing to be in flight, refuses new API calls (503) and MCP
  calls (404, which makes each `dr mcp` bridge reconnect), gives up its record and exits; the next
  process starts on the same port with the same token. With work still running when the wait
  ends, it reopens and serves on.
- **Its state directory or launcher gone.** An isolated process (`--state-dir`, or `DR_STATE_DIR`)
  whose state directory was removed, or a `--foreground` process whose `dr serve` launcher is gone,
  stops: no caller could find it any more (#2350).
- **A fatal error.** An uncaught exception or unhandled rejection stops it with exit code 1. A
  write to a closed stdout or stderr (EPIPE) is not one: it is ignored, so a process whose
  terminal or pipe went away doesn't loop on logging its own logging errors (#2350).

## What a stop does

`serve-entry.ts` calls `shutdown()` once, whatever ended it (`server/serve-process-exit.ts`). It
exits by a deadline (5 s) even when a step below hangs, and a second signal while it stops exits
at once; nothing more is logged once it is stopping:

1. **Stop the server** (`stopCentral` in `server.ts`):
   - stop listening, and close the MCP sessions (their `dr mcp` bridges start or find the next
     process);
   - send SIGTERM to every running DrBot turn, in every checkout;
   - send each websocket subscriber `server.stopping` for its checkout, then close every socket;
   - close every checkout context (staging and annotation stores; file watchers are left to the
     process exit that follows, #1235), then the listener.
2. **Remove the server record** (`servers/<farm-hash>.json` and its token file) in the state
   directory. A process killed outright leaves its record, and the next reader sweeps it once
   the pid is gone.
3. **Flush telemetry**, when the CLI was built with it.
4. **Exit**, with 0 (or 1 after a fatal error).

## Checking it

```bash
dr serve --foreground           # Ctrl-C stops it
dr serve --status               # the running process and its health
dr visualize --list             # the process, plus any per-project viewers older CLIs left
dr visualize --stop             # stops it and waits
```

## Old per-project viewers

CLI 0.7.x and earlier ran one viewer per project (`dr visualize` with a `server-entry.js` child).
The DR process stops the unused ones that `review_open` started when it starts.
`dr visualize --stop --all` stops the rest whose pids are confirmed.
