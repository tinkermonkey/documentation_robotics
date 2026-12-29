/**
 * The errors of the changeset tools name the argument and what it takes (#1928), and a changeset that
 * doesn't exist is refused before the model is read (#1743).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry, registeredInputSchema } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler, changesetCreateTool, changesetActivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler, changesetVerifyTool } from "../../../src/mcp/tools/changeset-verify.js";
import { changesetAdoptSourceReferencesHandler, changesetAdoptSourceReferencesTool } from "../../../src/mcp/tools/changeset-adopt-source-references.js";
import { changesetAdoptUnplannedHandler } from "../../../src/mcp/tools/changeset-adopt-unplanned.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { changesetUpdateHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { modelUpdateTool } from "../../../src/mcp/tools/model-update.js";

function refusal(tool: { name: string; inputSchema: any }, args: Record<string, unknown>): string {
  const parsed = registeredInputSchema(tool.name, tool.inputSchema).safeParse(args);
  if (parsed.success) throw new Error("expected the call to be refused");
  return parsed.error.issues.map((issue) => issue.message).join(" | ");
}

describe("changeset_verify sections that changeset_brief has (#2163)", () => {
  it("refuses summary and unwired naming what changeset_verify takes and where the thing they ask for is", () => {
    for (const section of ["summary", "unwired"]) {
      const message = refusal(changesetVerifyTool, { changeset: "plan", sections: [section] });
      expect(message).toContain(`'${section}' is not one of them`);
      expect(message).toContain("sections takes missing, divergent, probable");
    }
    expect(refusal(changesetVerifyTool, { sections: ["unwired"] })).toContain("catalog links a plan's elements lack");
  });

  it("takes every section of the as-built report and of the code evidence", () => {
    const schema = registeredInputSchema(changesetVerifyTool.name, changesetVerifyTool.inputSchema);
    expect(schema.safeParse({ changeset: "plan", sections: ["missing", "notes", "elements", "elementsNotChecked", "toRead"] }).success).toBe(true);
  });
});

describe("argument errors name the argument and its shapes (#1928)", () => {
  it("changeset_verify takes a call without against (it defaults to the plan's only as-built record, #2297), and its schema names the default", () => {
    expect(registeredInputSchema(changesetVerifyTool.name, changesetVerifyTool.inputSchema).safeParse({ changeset: "plan" }).success).toBe(true);
    expect(changesetVerifyTool.inputSchema.against.description).toContain("Default: the plan's only staged as-built record");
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

  it("a call that sends from or changes is read as against or updates (#1973)", () => {
    // Not refused: the tool takes the name it knows and says so in the result (argument-synonyms.test.ts).
    for (const [tool, args] of [
      [changesetAdoptSourceReferencesTool, { from: "built" }],
      [changesetVerifyTool, { changeset: "plan", from: "built" }],
      [modelUpdateTool, { changes: [] }],
    ] as const) {
      expect(registeredInputSchema(tool.name, tool.inputSchema).safeParse(args).success).toBe(true);
    }
  });

  it("names the synonym's canonical argument when the call also sends the canonical one", () => {
    expect(refusal(changesetVerifyTool, { changeset: "plan", from: "built", against: "other" })).toContain("did you mean 'against' (a string or an object {changeset, changesetId, base, extracted, code}) for 'from'");
  });

  it("changeset_create refuses purpose as an argument it doesn't take, naming intent and description, with or without either (#2510)", () => {
    // purpose is not read as intent: a call that also sent description was refused as two intents it never sent.
    for (const args of [
      { name: "x", purpose: "plan" },
      { name: "x", purpose: "plan", description: "Why" },
      { name: "x", purpose: "plan", intent: "Why" },
    ]) {
      const message = refusal(changesetCreateTool, args);
      expect(message).toContain("doesn't take 'purpose'");
      expect(message).toContain("the change's intent goes in intent (or description)");
      expect(message).toContain("It takes: name, intent, description");
      expect(message).not.toContain("name the same thing");
    }
  });
});

describe("a call through the tool surface that sends an argument the tool doesn't take (#2586)", () => {
  let client: Client;

  beforeEach(async () => {
    const server = new McpServer({ name: "dr-test", version: "0.0.0" });
    new McpToolRegistry().registerAll(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
  });

  const refused = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    return (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("");
  };

  it("changeset_create with purpose beside intent and description says what it refused, what it takes and where purpose's meaning goes", async () => {
    const text = await refused("changeset_create", { name: "x", purpose: "plan", description: "Why", intent: "Why" });
    expect(text).toContain("changeset_create doesn't take 'purpose'");
    expect(text).toContain("a plan's purpose is set when it is made");
    expect(text).toContain("the change's intent goes in intent (or description)");
    expect(text).toContain("It takes: name, intent, description, activate, dependsOn, rootPath.");
    expect(text).not.toContain("name the same thing");
  });

  it("a near-miss of an argument it takes names the one meant, with every argument it takes", async () => {
    const text = await refused("changeset_create", { name: "x", descripton: "Why" });
    expect(text).toContain("did you mean 'description'");
    expect(text).toContain("It takes: name, intent, description, activate, dependsOn, rootPath.");
  });

  it("a key inside model_update's addSourceLocation names the keys that object takes", async () => {
    const text = await refused("model_update", { id: "a.b.c", addSourceLocation: { file: "x.ts", line: 3 } });
    expect(text).toContain("addSourceLocation doesn't take 'line'");
    expect(text).toContain("It takes: file, symbol.");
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

describe("a form of against sent at the top level names against (#1965)", () => {
  it("changeset_verify's code, base and extracted say where they go", () => {
    expect(refusal(changesetVerifyTool, { changeset: "plan", code: true })).toContain('against: {"code": true}');
    expect(refusal(changesetVerifyTool, { changeset: "plan", base: true })).toContain('against: {"base": true}');
    expect(refusal(changesetVerifyTool, { changeset: "plan", extracted: true })).toContain('"extracted": true');
  });

  it("changeset_adopt_source_references says it for base, and takes no code form", () => {
    expect(refusal(changesetAdoptSourceReferencesTool, { base: true })).toContain('against: {"base": true}');
    expect(refusal(changesetAdoptSourceReferencesTool, { code: true })).not.toContain('{"code": true}');
  });
});

describe("a form of against sent as its string (#2474)", () => {
  let rootPath: string;

  beforeEach(async () => {
    rootPath = join(tmpdir(), `dr-mcp-against-form-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(rootPath, { recursive: true });
    await Model.init(rootPath, { name: "Against Forms", version: "0.1.0" });
    await changesetCreateHandler({ name: "plan", rootPath });
  });

  afterEach(async () => {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  });

  const error = (result: any): string => {
    expect(result.isError).toBe(true);
    return JSON.parse(result.content[0].text).error;
  };

  it("code and base name the object form, in any case of letters", async () => {
    for (const [against, form] of [["code", '{"code": true}'], ["Base", '{"base": true}']]) {
      const message = error(await changesetVerifyHandler({ against, rootPath }));
      expect(message).toContain(`No changeset is named '${against}'`);
      expect(message).toContain(`pass "against": ${form}`);
    }
  });

  it("the adoption tools do not offer the code graph, which they don't take, nor an argument one of them lacks", async () => {
    for (const adopt of [changesetAdoptSourceReferencesHandler, changesetAdoptUnplannedHandler]) {
      const message = error(await adopt({ against: "code", rootPath }));
      expect(message).toContain("is for changeset_verify only");
      expect(message).not.toContain("references");
    }
    expect(error(await changesetAdoptSourceReferencesHandler({ against: "base", rootPath }))).toContain('pass "against": {"base": true}');
  });

  it("a changeset of that name is compared with, as any other", async () => {
    await changesetCreateHandler({ name: "code", activate: false, rootPath });
    const result = await changesetVerifyHandler({ against: "code", rootPath });
    expect(result.isError).toBeFalsy();
  });

  it("another name that matches no changeset is still just not found", async () => {
    expect(error(await changesetVerifyHandler({ against: "built", rootPath }))).toBe("Changeset built not found");
  });
});
