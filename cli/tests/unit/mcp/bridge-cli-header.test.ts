/**
 * The dr mcp bridge says its CLI to the DR process (#2227): its own version and the dr installed where
 * it was loaded from, which project_status compares with the process's. A bridge without the header
 * predates CLI 0.23.0; a client connected to /mcp directly is no bridge at all.
 */

import { describe, expect, it } from "bun:test";
import { MCP_BRIDGE_CLI_HEADER, MCP_BRIDGE_HEADER, readBridgeCli } from "../../../src/mcp/central-mcp.js";
import { bridgeHeaders } from "../../../src/mcp/stdio-bridge.js";
import { getCliVersion } from "../../../src/utils/spec-version.js";

describe("the bridge's CLI header (#2227)", () => {
  it("round-trips the bridge's version and the installed one", () => {
    const headers = new Headers(bridgeHeaders("t", {}, "/work", "9.9.9"));
    expect(readBridgeCli(headers)).toEqual({ version: getCliVersion(), installed: "9.9.9" });
  });

  it("reads a bridge from before CLI 0.23.0 as one that doesn't say", () => {
    expect(readBridgeCli(new Headers({ [MCP_BRIDGE_HEADER]: "1" }))).toEqual({ version: null, installed: null });
  });

  it("reads no bridge for a direct client, and nothing usable from a malformed header", () => {
    expect(readBridgeCli(new Headers({}))).toBeUndefined();
    expect(readBridgeCli(new Headers({ [MCP_BRIDGE_HEADER]: "1", [MCP_BRIDGE_CLI_HEADER]: "{not json" }))).toEqual({
      version: null,
      installed: null,
    });
    expect(
      readBridgeCli(new Headers({ [MCP_BRIDGE_HEADER]: "1", [MCP_BRIDGE_CLI_HEADER]: JSON.stringify({ version: 7, installed: "x".repeat(100) }) }))
    ).toEqual({ version: null, installed: null });
  });
});
