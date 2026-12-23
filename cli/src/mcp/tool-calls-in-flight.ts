/**
 * The MCP tool calls running in this process, with the tool and when each started. The central process counts them as use: it
 * never stops for a restart while one runs (server/central-lifetime.ts, `centralStaleReason`), and `/health` lists them, so a
 * client that can't get an answer (the bridge's replayed initialize, #2397) can say what the process is busy with.
 */

const running = new Map<symbol, { tool: string; startedAt: number }>();

/** MCP tool calls running now in this process. */
export function toolCallsInFlight(): number {
  return running.size;
}

/** The tool calls running now, longest-running first: the tool and how many seconds it has run. */
export function runningToolCalls(
  now: number = Date.now()
): Array<{ tool: string; seconds: number }> {
  return [...running.values()]
    .map((c) => ({
      tool: c.tool,
      seconds: Math.max(0, Math.round((now - c.startedAt) / 1000))
    }))
    .sort((a, b) => b.seconds - a.seconds);
}

/** Runs a tool call, counted while it runs. */
export async function countToolCall<T>(
  call: () => Promise<T>,
  tool = "unknown"
): Promise<T> {
  const id = Symbol(tool);
  running.set(id, { tool, startedAt: Date.now() });
  try {
    return await call();
  } finally {
    running.delete(id);
  }
}
