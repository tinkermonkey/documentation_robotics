/** The bridge treats a rejected token as a reason to reconnect, and says what to do if that fails (#1616). */

import { describe, expect, it } from "bun:test";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isReconnectable, unauthorizedHint } from "../../../src/mcp/stdio-bridge.js";

describe("stdio bridge: a rejected token (#1616)", () => {
  it("reconnects on 401 and 404 but not on other statuses", () => {
    expect(isReconnectable(new StreamableHTTPError(401, "Unauthorized"))).toBe(true);
    expect(isReconnectable(new StreamableHTTPError(404, "Not found"))).toBe(true);
    expect(isReconnectable(new StreamableHTTPError(500, "Boom"))).toBe(false);
  });

  it("names the step that fixes a 401 that survives the reconnect", () => {
    expect(unauthorizedHint(new StreamableHTTPError(401, "Unauthorized"))).toContain("restart the dr MCP server");
    expect(unauthorizedHint(new StreamableHTTPError(500, "Boom"))).toBe("");
    expect(unauthorizedHint(new Error("x"))).toBe("");
  });
});
