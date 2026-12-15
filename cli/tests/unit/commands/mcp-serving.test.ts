/**
 * `dr mcp` over stdio serves in process when its binary is not the installed dr, and says so (#2042).
 * (These tests spy on process.stderr: they are it.serial, as the unit block runs a file's tests concurrently.)
 * (`application.applicationservice.mcp-command`)
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mcpCommand } from "../../../src/commands/mcp.js";
import type { McpServingDecision } from "../../../src/utils/serving-mode.js";

const checkout: McpServingDecision = { inProcess: true, reason: "not-installed-dr", packageRoot: "/checkout/cli", installed: ["/global/cli"] };

let spy: ReturnType<typeof spyOn> | undefined;
afterEach(() => spy?.mockRestore());

function captureStderr(): string[] {
  const lines: string[] = [];
  spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return lines;
}

describe("dr mcp over stdio", () => {
  it.serial("serves in process, in one stderr line naming the serving version, when this binary is not the installed dr", async () => {
    const lines = captureStderr();
    const served: McpServingDecision[] = [];
    await mcpCommand({
      decide: async () => checkout,
      serve: async (decision) => void served.push(decision),
      // A bridge would start the central process: it must never be reached.
      ensure: async () => {
        throw new Error("the central process must not be started");
      },
    });
    expect(served).toEqual([checkout]);
    const said = lines.filter((line) => line.includes("serving in process"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^\[mcp\] serving in process: CLI \d+\.\d+\.\d+ \(spec \d+\.\d+\.\d+\) from \/checkout\/cli/);
    expect(said[0]).toContain("other than the installed dr");
    expect(said[0].trimEnd().split("\n")).toHaveLength(1);
  });

  it.serial("does not serve in process when DR_MCP_IN_PROCESS=0 or this is the installed dr (the decision says so)", async () => {
    captureStderr();
    let served = false;
    // The bridge needs the central process, which the fake refuses: the error shows it was reached, in place of serving.
    const ensure = async () => {
      throw new Error("bridge reached the central process");
    };
    await expect(
      mcpCommand({
        decide: async () => ({ ...checkout, inProcess: false, reason: "installed-dr" }),
        serve: async () => void (served = true),
        ensure,
      })
    ).rejects.toThrow("bridge reached the central process");
    expect(served).toBe(false);
  });
});
