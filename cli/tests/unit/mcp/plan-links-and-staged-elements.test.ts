/**
 * Plans keep staged elements and forward links straight (#2076):
 * - model_add refuses an element the active plan holds, and says what to do instead (model_update it,
 *   or changeset_unstage it first), with the call to make;
 * - changeset_verify lists a planned link no code could show (an intent end, or `realizes` between
 *   built elements with no call behind it) as unverifiable, never missing, and still reports a link
 *   extraction could see (a call between two built functions) as missing.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { loadExtractionCoverage } from "../../../src/core/extraction-observability.js";

const parse = (result: any): any => JSON.parse(result.content[0].text);
async function ok(result: any): Promise<any> {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-plan-links-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Plan Links", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const add = async (args: Record<string, unknown>) => ok(await modelAddHandler({ ...(args as any), rootPath }));
const link = async (source: string, predicate: string, target: string) => ok(await relationshipAddHandler({ source, predicate, target, rootPath }));

const FN = { layer: "application", type: "applicationfunction", name: "read-config", description: "Reads the config." };
const FN_ID = "application.applicationfunction.read-config";

describe("model_add on an element the active plan already holds (#2076)", () => {
  it("says to model_update it or changeset_unstage it first, with the call, and the unstage call then lets model_add through", async () => {
    await ok(await changesetCreateHandler({ name: "the-plan", rootPath }));
    await add(FN);

    const refused = await modelAddHandler({ ...FN, description: "Reads the config file.", rootPath } as any);
    expect(refused.isError).toBe(true);
    const body = parse(refused);
    expect(body.error).toContain(`Element ${FN_ID} already exists`);
    expect(body.error).toContain("the active plan 'the-plan' holds it");
    const suggestions = body.suggestions.join("\n");
    expect(suggestions).toContain(`model_update {"id": "${FN_ID}"`);
    expect(suggestions).toContain(`changeset_unstage {"changeset": "the-plan", "elementId": "${FN_ID}"}`);

    await ok(await changesetUnstageHandler({ changeset: "the-plan", elementId: FN_ID, rootPath } as any));
    const again = await add({ ...FN, description: "Reads the config file." });
    expect(again.status).toBe("staged");
  });

  it("says the same for a name that gives the held element's id, and for a batch", async () => {
    await ok(await changesetCreateHandler({ name: "the-plan", rootPath }));
    await add(FN);

    const other = await modelAddHandler({ ...FN, name: "Read Config", rootPath } as any);
    expect(other.isError).toBe(true);
    expect(parse(other).suggestions.join("\n")).toContain(`changeset_unstage {"changeset": "the-plan", "elementId": "${FN_ID}"}`);

    const batch = await modelAddHandler({ elements: [{ ...FN, description: "Another reading." }], rootPath } as any);
    expect(JSON.stringify(parse(batch))).toContain("changeset_unstage");
    expect(JSON.stringify(parse(batch))).toContain(FN_ID);
  });

  it("keeps the plain refusal for an element the base holds and no plan stages", async () => {
    await add(FN);
    const refused = await modelAddHandler({ ...FN, description: "Changed.", rootPath } as any);
    expect(refused.isError).toBe(true);
    const suggestions = parse(refused).suggestions.join("\n");
    expect(suggestions).toContain(`Use "model_update" to change it`);
    expect(suggestions).not.toContain("changeset_unstage");
  });
});

describe("changeset_verify keeps links no code could show out of missing (#2076)", () => {
  const READ = "application.applicationfunction.read-config";
  const PARSE = "application.applicationfunction.parse-config";
  const LOADER = "application.applicationservice.config-loader";
  const GOAL = "motivation.requirement.safe-config";
  const CODE = "src/config.ts";

  const sourced = (symbol: string, file = CODE) => ({ sourceFile: file, sourceSymbol: symbol, sourceProvenance: "extracted" });
  const fn = (name: string, symbol: string) => ({ layer: "application", type: "applicationfunction", name, ...sourced(symbol) });
  const loader = { layer: "application", type: "applicationservice", name: "config-loader", attributes: { serviceType: "synchronous" }, ...sourced("loadConfig", "src/loader.ts") };

  async function stagePlanAndBuild(): Promise<void> {
    await ok(await changesetCreateHandler({ name: "config-plan", rootPath }));
    await add(fn("read-config", "readConfig"));
    await add(fn("parse-config", "parseConfig"));
    await add(loader);
    await add({ layer: "motivation", type: "requirement", name: "safe-config", attributes: { requirementType: "functional", priority: "high" } });
    await link(READ, "depends-on", PARSE); // a call extraction could see
    await link(READ, "realizes", LOADER); // my judgement: no call out of the loader
    await link(READ, "satisfies", GOAL); // intent: no code says so
    await ok(await changesetDeactivateHandler({ rootPath }));

    const built = await ok(await changesetCreateHandler({ name: "config-built", description: "Staged by codebase_extract.", rootPath }));
    const dir = join(rootPath, ".dr", "analyzers", "extract");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${built.id.replace(/[^\w.-]/g, "_")}.json`),
      JSON.stringify({
        changesetId: built.id,
        changesetName: "config-built",
        gitHead: "9f6f50f",
        since: "main",
        layers: null,
        createdAt: "",
        cards: [],
        staged: [
          { id: READ, file: CODE, symbol: "readConfig", label: "Function" },
          { id: PARSE, file: CODE, symbol: "parseConfig", label: "Function" },
          { id: LOADER, file: "src/loader.ts", symbol: "loadConfig", label: "Function" },
        ],
      })
    );
    await add(fn("read-config", "readConfig"));
    await add(fn("parse-config", "parseConfig"));
    await add(loader);
  }

  it("lists the realizes links as unverifiable with what to read, and the call link too when the build staged no relationships (#2276)", async () => {
    await stagePlanAndBuild();
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "config-plan", against: { changeset: "config-built" }, rootPath }));

    // The as-built side holds no relationship, so the call link was compared with nothing: unverifiable, never missing.
    expect(report.relationships.missing).toEqual([]);
    const unverifiable = Object.fromEntries(report.relationships.unverifiable.map((u: any) => [u.planned.target, u.reason]));
    expect(Object.keys(unverifiable).sort()).toEqual([GOAL, LOADER, PARSE].sort());
    expect(unverifiable[LOADER]).toContain("a judgement of what the code is for");
    expect(unverifiable[LOADER]).toContain("Read the code");
    expect(unverifiable[GOAL]).toContain("intent");
    expect(unverifiable[PARSE]).toContain("the as-built changeset has no relationships");
    expect(report.summary.relationships).toMatchObject({ planned: 3, missing: 0, unverifiable: 3 });
    expect(report.noBuiltRelationships).toBe(1);
  });
});

describe("what extraction can see of a link between two built elements (#2076)", () => {
  const fn = { layer: "application", type: "applicationfunction" };
  const service = { layer: "application", type: "applicationservice" };
  const operation = { layer: "api", type: "operation" };

  it("sees a call between functions, and a route's handler, but not what a call only suggests", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    expect(coverage.relationship(fn, "depends-on", fn).observable).toBe(true);
    // HANDLES ends at a route (an api.operation): it never links a function to a service.
    expect(coverage.relationship(operation, "realizes", fn).observable).toBe(true);
    const guess = coverage.relationship(fn, "realizes", service);
    expect(guess.observable).toBe(false);
    expect(guess.reason).toContain("a judgement of what the code is for");
  });
});
