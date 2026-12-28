/**
 * An element whose name no longer gives its id (#2382) and a test case sketch no coverage target
 * composes (#2443) are named where a landing would otherwise miss them: model_validate,
 * changeset_commit_preview and changeset_commit. Both are warnings; nothing is refused.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { CHANGESET_ONLY_ENV } from "../../../src/core/changeset-only-guard.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { existingElementsIn, idTheNameGives } from "../../../src/utils/id-generator.js";
import { addModelWarnings } from "../../../src/validators/model-warnings.js";
import { ValidationResult } from "../../../src/validators/types.js";
import { ValidationFormatter } from "../../../src/validators/validation-formatter.js";

const FUNCTION = "application.applicationfunction.plan-decisions";
const TARGET = "testing.testcoveragetarget.orders";
const sketch = (n: string) => `testing.testcasesketch.${n}`;

let rootPath: string;
let savedEnv: string | undefined;
let client: Client | undefined;

const parse = (result: any) => JSON.parse(result.content[0].text);

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  if (!client) {
    const server = new McpServer({ name: "dr-test", version: "0.0.0" });
    new McpToolRegistry().registerAll(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
  }
  const result: any = await client.callTool({ name, arguments: { rootPath, ...args } });
  expect({ name, error: result.isError ? result.content[0].text : undefined }).toEqual({ name, error: undefined });
  return parse(result);
}

const addSketch = (name: string) => call("model_add", { layer: "testing", type: "testcasesketch", name, attributes: { status: "implemented" } });
const addTarget = () => call("model_add", { layer: "testing", type: "testcoveragetarget", name: "orders", attributes: { targetType: "application-component" } });
const compose = (name: string) => call("relationship_add", { source: TARGET, predicate: "composes", target: sketch(name) });
const addFunction = (name: string) => call("model_add", { layer: "application", type: "applicationfunction", name });
const rename = (id: string, name: string, renameId?: boolean) => call("model_update", { id, name, ...(renameId ? { renameId } : {}) });
const plan = (name: string) => call("changeset_create", { name });
const preview = async (name: string, args: Record<string, unknown> = {}): Promise<string> =>
  (await call("changeset_commit_preview", { changeset: name, ...args })).summary;

/** The committed model every case starts from: a function, a coverage target and one sketch it composes. */
beforeEach(async () => {
  savedEnv = process.env[CHANGESET_ONLY_ENV];
  delete process.env[CHANGESET_ONLY_ENV];
  clearModelCache();
  rootPath = join(tmpdir(), `dr-renamed-loose-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Renamed Ids Test Model", version: "0.1.0" });
  await addFunction("planDecisions");
  await addTarget();
  await addSketch("linked");
  await compose("linked");
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  if (savedEnv === undefined) delete process.env[CHANGESET_ONLY_ENV];
  else process.env[CHANGESET_ONLY_ENV] = savedEnv;
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("idTheNameGives", () => {
  const element = (id: string, name: string, type = "applicationfunction") => ({ id, layer: "application", type, name });
  const gives = (subject: ReturnType<typeof element>, ...others: ReturnType<typeof element>[]) =>
    idTheNameGives(subject, existingElementsIn([subject, ...others]));

  it("is the id the name gives when the name has moved on", () => {
    expect(gives(element(FUNCTION, "compileDecide"))).toBe("application.applicationfunction.compile-decide");
  });

  it("is nothing for an id the name gives, or one an earlier naming rule gave it", () => {
    expect(gives(element(FUNCTION, "planDecisions"))).toBeUndefined();
    expect(gives(element("application.applicationfunction.tier1status", "Tier1Status"))).toBeUndefined();
  });

  it("is nothing when another element holds that id, or the name gives none", () => {
    const holder = element("application.applicationfunction.compile-decide", "compileDecide");
    expect(gives(element(FUNCTION, "compileDecide"), holder)).toBeUndefined();
    expect(gives(element(FUNCTION, "→"))).toBeUndefined();
  });
});

describe("model_validate", () => {
  it("counts both with the first few and the call that fixes each, and stays valid", async () => {
    await rename(FUNCTION, "compileDecide");
    await addSketch("loose");
    const result = await call("model_validate");
    expect(result.valid).toBe(true);
    const counts = Object.fromEntries(result.warningCounts.map((c: any) => [c.kind, c]));
    expect(counts["id-name-mismatch"]).toMatchObject({
      count: 1,
      first: [{ id: FUNCTION, name: "compileDecide", gives: "application.applicationfunction.compile-decide" }],
    });
    expect(counts["id-name-mismatch"].fix).toContain("renameId: true");
    expect(counts["uncomposed-sketch"]).toMatchObject({ count: 1, first: [sketch("loose")] });
    expect(counts["uncomposed-sketch"].fix).toContain('predicate: "composes"');
  });

  it("lists each kind, and names the first five of many", async () => {
    for (const n of ["a", "b", "c", "d", "e", "f", "g"]) await addSketch(`loose-${n}`);
    await rename(FUNCTION, "compileDecide");
    const summary = await call("model_validate");
    expect(summary.warningCounts.find((c: any) => c.kind === "uncomposed-sketch").first).toHaveLength(5);
    const listed = await call("model_validate", { warnings: ["uncomposed-sketch", "id-name-mismatch"] });
    expect(listed.warnings[0]).toMatchObject({ kind: "uncomposed-sketch", count: 7 });
    expect(listed.warnings[0].elements).toHaveLength(7);
    expect(listed.warnings[1].elements).toEqual([{ id: FUNCTION, name: "compileDecide", gives: "application.applicationfunction.compile-decide" }]);
  });

  it("says nothing once the id follows the name and the sketch is composed", async () => {
    await addSketch("later");
    await compose("later");
    await rename(FUNCTION, "compileDecide", true);
    const kinds = (await call("model_validate")).warningCounts.map((c: any) => c.kind);
    expect(kinds).not.toContain("id-name-mismatch");
    expect(kinds).not.toContain("uncomposed-sketch");
  });

  it("dr validate's text names the first five and says where the rest are; --verbose names all", async () => {
    for (const n of ["a", "b", "c", "d", "e", "f", "g"]) await addSketch(`loose-${n}`);
    const model = await Model.load(rootPath, { lazyLoad: false });
    const result = new ValidationResult();
    addModelWarnings(result, model);
    const short = ValidationFormatter.format(result, model);
    expect(short).toContain("Test sketches no coverage target composes: 7");
    expect(short).toContain("…and 2 more");
    expect(short).not.toContain(`'${sketch("loose-g")}' is composed by no`);
    expect(ValidationFormatter.format(result, model, { verbose: true })).toContain(`'${sketch("loose-g")}' is composed by no`);
  });
});

describe("landing a changeset", () => {
  it("names the renamed element and the loose sketch in the preview, with the fix in the plan, and lands all the same", async () => {
    await plan("orders");
    await rename(FUNCTION, "compileDecide");
    await addSketch("loose");
    await addSketch("composed");
    await compose("composed");

    const summary = await preview("orders");
    expect(summary).toContain(`${FUNCTION} (named "compileDecide", which gives application.applicationfunction.compile-decide)`);
    expect(summary).toContain('renameId: true} in plan "orders", before it lands');
    expect(summary).toContain(`composed by no testing.testcoveragetarget: ${sketch("loose")}.`);
    expect(summary).toContain('predicate: "composes"');
    expect(summary).not.toContain(sketch("composed"));

    const landed = await call("changeset_commit", { changeset: "orders" });
    expect(landed.status).toBe("committed");
    const warnings = landed.warnings.join("\n");
    expect(warnings).toContain(FUNCTION);
    expect(warnings).toContain(sketch("loose"));
    expect(warnings).toContain("in a new plan (changeset_create)");
  });

  it("names nothing for a rename that moves the id, or a change that leaves an old name's mismatch alone", async () => {
    await rename(FUNCTION, "compileDecide");
    await addSketch("loose");
    // Both are already in the model: this plan neither renames nor adds them.
    await plan("describe");
    await call("model_update", { id: FUNCTION, description: "Compiles the decide items" });
    const untouched = await preview("describe");
    expect(untouched).not.toContain("which gives");
    expect(untouched).not.toContain("testcoveragetarget");

    await plan("rename");
    await rename(FUNCTION, "compileDecisions", true);
    expect(await preview("rename")).not.toContain("which gives");
  });

  it("names the first five of many, and how to list them", async () => {
    await plan("sketches");
    for (const n of ["a", "b", "c", "d", "e", "f", "g"]) await addSketch(`loose-${n}`);
    const summary = await preview("sketches");
    expect(summary).toContain("7 test case sketch(es) this would land");
    expect(summary).toContain('and 2 more (model_validate {changeset: "sketches", warnings: ["uncomposed-sketch"]} lists them)');
  });

  it("previewing a part names the plan, and a sketch whose link stays staged", async () => {
    await plan("parts");
    await addSketch("in-part");
    await compose("in-part");
    expect(await preview("parts", { ids: [sketch("in-part")] })).not.toContain("testcoveragetarget");
    const summary = await preview("parts", { ids: [sketch("in-part")], leaveStaged: [{ source: TARGET, target: sketch("in-part") }] });
    expect(summary).toContain(sketch("in-part"));
    expect(summary).toContain('in plan "parts", before it lands');
  });
});
