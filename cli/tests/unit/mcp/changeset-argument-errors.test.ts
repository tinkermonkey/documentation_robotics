/**
 * The errors of the changeset tools name the argument and what it takes (#1928), and a changeset that
 * doesn't exist is refused before the model is read (#1743).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { registeredInputSchema } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler, changesetCreateTool, changesetActivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler, changesetVerifyTool } from "../../../src/mcp/tools/changeset-verify.js";
import { changesetAdoptSourceReferencesHandler, changesetAdoptSourceReferencesTool } from "../../../src/mcp/tools/changeset-adopt-source-references.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { changesetUpdateHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { modelUpdateTool } from "../../../src/mcp/tools/model-update.js";

function refusal(tool: { name: string; inputSchema: any }, args: Record<string, unknown>): string {
  const parsed = registeredInputSchema(tool.name, tool.inputSchema).safeParse(args);
  if (parsed.success) throw new Error("expected the call to be refused");
  return parsed.error.issues.map((issue) => issue.message).join(" | ");
}

describe("argument errors name the argument and its shapes (#1928)", () => {
  it("changeset_verify without against says it is required and lists the shapes", () => {
    const message = refusal(changesetVerifyTool, { changeset: "plan" });
    expect(message).toContain("'against' is required");
    expect(message).toContain('{"changeset"');
    expect(message).toContain('{"base": true}');
    expect(message).toContain('{"code": true}');
    expect(message).not.toBe("Invalid input");
  });

  it("changeset_verify with an against of the wrong type says what it got", () => {
    const message = refusal(changesetVerifyTool, { changeset: "plan", against: 5 });
    expect(message).toContain("'against' is not one of its forms");
    expect(message).toContain("Got 5");
  });

  it("a string against and each object shape are accepted", () => {
    const schema = registeredInputSchema(changesetVerifyTool.name, changesetVerifyTool.inputSchema);
    for (const against of ["built", { changeset: "built" }, { base: true }, { code: true }]) {
      expect(schema.safeParse({ changeset: "plan", against }).success).toBe(true);
    }
  });

  it("changeset_adopt_source_references names against for from", () => {
    expect(refusal(changesetAdoptSourceReferencesTool, { from: "built" })).toContain("did you mean 'against' for 'from'");
    expect(refusal(changesetVerifyTool, { changeset: "plan", from: "built" })).toContain("did you mean 'against' for 'from'");
  });

  it("changeset_create names intent for purpose, model_update names updates for changes", () => {
    expect(refusal(changesetCreateTool, { name: "x", purpose: "y" })).toContain("did you mean 'intent' for 'purpose'");
    expect(refusal(modelUpdateTool, { changes: [] })).toContain("did you mean 'updates' for 'changes'");
  });
});

describe("a missing changeset is refused before the model is read (#1743)", () => {
  let rootPath: string;

  beforeEach(async () => {
    rootPath = join(tmpdir(), `dr-changeset-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(rootPath, { recursive: true });
    clearModelCache();
    await Model.init(rootPath, { name: "Missing Changeset Test", version: "0.1.0" });
    await changesetCreateHandler({ name: "real", description: "Real", rootPath });
    clearModelCache();
  });

  afterEach(async () => {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  });

  const calls: Array<[string, (rootPath: string) => Promise<any>]> = [
    ["changeset_brief", (rootPath) => changesetBriefHandler({ changeset: "ghost", rootPath })],
    ["changeset_show", (rootPath) => changesetShowHandler({ changeset: "ghost", rootPath })],
    ["changeset_activate", (rootPath) => changesetActivateHandler({ changeset: "ghost", rootPath })],
    ["changeset_update", (rootPath) => changesetUpdateHandler({ changeset: "ghost", name: "other", rootPath })],
    ["changeset_verify (plan)", (rootPath) => changesetVerifyHandler({ changeset: "ghost", against: "real", rootPath })],
    ["changeset_verify (against)", (rootPath) => changesetVerifyHandler({ changeset: "real", against: { changeset: "ghost" }, rootPath })],
    ["changeset_adopt_source_references", (rootPath) => changesetAdoptSourceReferencesHandler({ changeset: "ghost", against: "real", rootPath })],
  ];

  /** Runs `fn` and counts the model reads (Model.load) it makes. */
  async function countingModelLoads<T>(fn: () => Promise<T>): Promise<{ result: T; loads: number }> {
    const read = Model.load;
    let loads = 0;
    (Model as any).load = (...args: unknown[]) => {
      loads++;
      return (read as any).apply(Model, args);
    };
    try {
      return { result: await fn(), loads };
    } finally {
      (Model as any).load = read;
    }
  }

  for (const [name, call] of calls) {
    it(`${name} says not found without loading the model`, async () => {
      const { result, loads } = await countingModelLoads(() => call(rootPath));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("ghost");
      expect(result.content[0].text).toContain("not found");
      expect(loads).toBe(0);
    });
  }

  it("a changeset that exists still loads the model and answers", async () => {
    const { result, loads } = await countingModelLoads(() => changesetShowHandler({ changeset: "real", rootPath }));
    expect(result.isError).toBeFalsy();
    expect(loads).toBeGreaterThan(0);
  });
});
