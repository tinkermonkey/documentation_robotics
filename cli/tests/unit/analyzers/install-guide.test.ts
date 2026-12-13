/**
 * The one install command for the code analyzer (#2014): discover, analyzer status and the
 * codebase_index error all say `npm install -g codebase-memory-mcp` with DR's minimum version.
 */

import { describe, it, expect } from "bun:test";
import {
  ANALYZER_INSTALL_COMMAND,
  ANALYZER_MIN_VERSION,
  analyzerInstallGuide,
} from "../../../src/analyzers/install-guide.js";
import { noAnalyzerSelectedStatus } from "../../../src/commands/discover-logic.js";
import { installSuggestions, notInstalledError } from "../../../src/mcp/tools/codebase-shared.js";

describe("analyzer install guide", () => {
  it("is the npm command with the minimum version", () => {
    expect(ANALYZER_INSTALL_COMMAND).toBe("npm install -g codebase-memory-mcp");
    expect(ANALYZER_MIN_VERSION).toBe("0.13.0");
    expect(analyzerInstallGuide()).toBe("Install codebase-memory-mcp with: npm install -g codebase-memory-mcp (0.13.0 or later)");
  });

  it("is in the codebase_index not-installed error's message, not only its suggestions", async () => {
    const error = await notInstalledError("cbm");
    expect(error.message).toContain(analyzerInstallGuide());
    expect((await installSuggestions("cbm")).some((s) => s.includes("restart the client"))).toBe(true);
  });

  it("does not tell an analyzer that was found but would not start to be reinstalled", async () => {
    const error = await notInstalledError("cbm", "initialize timed out");
    expect(error.message).not.toContain("npm install");
  });
});

describe("noAnalyzerSelectedStatus (dr analyzer status --json, #2015)", () => {
  const entry = (installed: boolean, error?: string) => ({
    name: "cbm",
    display_name: "CBM",
    description: "",
    homepage: "https://example.com",
    installed,
    ...(error ? { error } : {}),
  });

  it("says to install it when none was found", () => {
    const status = noAnalyzerSelectedStatus([entry(false)]);
    expect(status.selected).toBeNull();
    expect(status.installed).toEqual([]);
    expect(status.nextStep).toContain(ANALYZER_INSTALL_COMMAND);
    expect(status.nextStep).toContain("dr analyzer discover");
  });

  it("says to select one when it is installed", () => {
    const status = noAnalyzerSelectedStatus([entry(true)]);
    expect(status.installed).toEqual(["cbm"]);
    expect(status.nextStep).toBe("Run `dr analyzer discover` to select one");
  });

  it("names why a found binary would not start instead of saying to install it", () => {
    const status = noAnalyzerSelectedStatus([entry(false, "initialize timed out")]);
    expect(status.nextStep).toContain("initialize timed out");
    expect(status.nextStep).not.toContain("npm install");
  });
});
