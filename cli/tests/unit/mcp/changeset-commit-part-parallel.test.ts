/**
 * Parts of one plan landed in parallel (#2167), through the real tool surface:
 * - two branches each land a part of the same plan and merge in git with no conflict in the plan's
 *   changeset files (each part is named by a hash of its changes and recorded in a file of its own);
 * - a part of a plan whose dependency landed only in parts lands when the elements it needs are in
 *   the base, and is refused, naming them, when they are not;
 * - a plan that recorded its parts in metadata.yaml before (`landed:`, `-landed-N`) still reads.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { CHANGESET_ONLY_ENV } from "../../../src/core/changeset-only-guard.js";
import { ensureChangesetMergeRule } from "../../../src/core/git-attributes.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

let rootPath: string;
let savedEnv: string | undefined;
let client: Client | undefined;

const parse = (result: any) => JSON.parse(result.content[0].text);

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  if (!client) {
    const server = new McpServer({ name: "dr-test", version: "0.0.0" });
    new McpToolRegistry().registerAll(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
  }
  return client.callTool({ name, arguments: { rootPath, ...args } });
}

async function add(layer: string, type: string, name: string, attributes: Record<string, unknown>): Promise<void> {
  const added = parse(await modelAddHandler({ layer, type, name, attributes, rootPath }));
  expect(added.status ?? added.elements?.counts?.staged).toBeTruthy();
}

async function link(source: string, predicate: string, target: string): Promise<void> {
  expect(parse(await relationshipAddHandler({ source, predicate, target, rootPath })).status).toBe("staged");
}

const feature = { priority: "high", status: "planned" };
const service = { serviceType: "synchronous" };

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: rootPath, encoding: "utf-8" });
}

async function loadPlan(name: string) {
  const storage = new StagedChangesetStorage(rootPath);
  for (const id of await storage.listIds()) {
    const changeset = await storage.load(id);
    if (changeset?.name === name) return changeset;
  }
  throw new Error(`no changeset ${name}`);
}

beforeEach(async () => {
  savedEnv = process.env[CHANGESET_ONLY_ENV];
  delete process.env[CHANGESET_ONLY_ENV];
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-part-parallel-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Part Parallel Test Model", version: "0.1.0" });
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  if (savedEnv === undefined) delete process.env[CHANGESET_ONLY_ENV];
  else process.env[CHANGESET_ONLY_ENV] = savedEnv;
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("parts of one plan landed in parallel (#2167)", () => {
  it("two branches each land a part of one plan and merge with no conflict in the plan's files", async () => {
    await changesetCreateHandler({ name: "roadmap", description: "Three features", rootPath });
    for (const name of ["alpha", "beta", "gamma"]) await add("product", "feature", name, feature);

    await ensureChangesetMergeRule(rootPath);
    await writeFile(join(rootPath, ".gitignore"), ".dr/\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "plan");

    git("checkout", "-q", "-b", "a");
    clearModelCache();
    const first = parse(await call("changeset_commit", { changeset: "roadmap", ids: ["product.feature.alpha"] }));
    expect(first.status).toBe("committed");
    git("add", "-A");
    git("commit", "-q", "-m", "land alpha");

    git("checkout", "-q", "main");
    git("checkout", "-q", "-b", "b");
    clearModelCache();
    const second = parse(await call("changeset_commit", { changeset: "roadmap", ids: ["product.feature.beta"] }));
    expect(second.status).toBe("committed");
    git("add", "-A");
    git("commit", "-q", "-m", "land beta");

    // Different parts, different names: no running number to collide on.
    expect(first.name).toMatch(/^roadmap-landed-[0-9a-f]{8}$/);
    expect(second.name).toMatch(/^roadmap-landed-[0-9a-f]{8}$/);
    expect(first.name).not.toBe(second.name);

    git("checkout", "-q", "a");
    try {
      git("merge", "-q", "--no-edit", "b");
    } catch {
      // The base model's files may conflict (both branches added to one layer file): not this test's subject.
    }
    const conflicted = git("diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
    expect(conflicted.filter((f) => f.startsWith("documentation-robotics/changesets/"))).toEqual([]);

    // The merged plan holds what neither part took, and both parts' records.
    const plan = await loadPlan("roadmap");
    expect(plan.status).toBe("staged");
    expect(plan.changes.map((c) => c.elementId)).toEqual(["product.feature.gamma"]);
    expect(plan.landed!.map((p) => p.changeset).sort()).toEqual([first.name, second.name].sort());
    expect(await readdir(join(rootPath, "documentation-robotics", "changesets", plan.id, "landed"))).toHaveLength(2);
    expect(await readFile(join(rootPath, "documentation-robotics", "changesets", plan.id, "metadata.yaml"), "utf-8")).not.toContain("landed");
  });

  it("drops a landed change that a union merge of changes.yaml brought back", async () => {
    await changesetCreateHandler({ name: "roadmap", description: "Two features", rootPath });
    await add("product", "feature", "alpha", feature);
    await add("product", "feature", "beta", feature);
    const changesFile = async () => {
      const plan = await loadPlan("roadmap");
      return join(rootPath, "documentation-robotics", "changesets", plan.id, "changes.yaml");
    };
    const before = await readFile(await changesFile(), "utf-8");
    expect(parse(await call("changeset_commit", { changeset: "roadmap", ids: ["product.feature.alpha"] })).status).toBe("committed");
    // As a union merge would: the removed line is back.
    await writeFile(await changesFile(), before);
    const plan = await loadPlan("roadmap");
    expect(plan.changes.map((c) => c.elementId)).toEqual(["product.feature.beta"]);
  });

  it("lands a part whose dependency landed only in parts when the elements it needs are in the base", async () => {
    await changesetCreateHandler({ name: "features", description: "Two features", rootPath });
    await add("product", "feature", "alpha", feature);
    await add("product", "feature", "beta", feature);
    await changesetCreateHandler({ name: "services", description: "Services for them", rootPath, dependsOn: ["features"] } as any);
    await add("application", "applicationservice", "alpha-service", service);
    await add("application", "applicationservice", "beta-service", service);
    await link("application.applicationservice.alpha-service", "realizes", "product.feature.alpha");
    await link("application.applicationservice.beta-service", "realizes", "product.feature.beta");

    // The dependency lands in part: alpha is in the base, beta is still staged in "features".
    expect(parse(await call("changeset_commit", { changeset: "features", ids: ["product.feature.alpha"] })).status).toBe("committed");

    // A part that needs only alpha lands, though "features" is still staged.
    const preview = parse(await call("changeset_commit_preview", { changeset: "services", ids: ["application.applicationservice.alpha-service"] }));
    expect(preview.status).toBe("ready-to-commit");
    const landed = parse(await call("changeset_commit", { changeset: "services", ids: ["application.applicationservice.alpha-service"] }));
    expect(landed.status).toBe("committed");

    // One that needs beta is refused, naming it and the plan that stages it; nothing lands.
    const refusedPreview = parse(await call("changeset_commit_preview", { changeset: "services", ids: ["application.applicationservice.beta-service"] }));
    expect(refusedPreview.status).toBe("needs-elements");
    const refused = await call("changeset_commit", { changeset: "services", ids: ["application.applicationservice.beta-service"] });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("product.feature.beta (staged in 'features')");
    const services = await loadPlan("services");
    expect(services.changes.some((c) => c.elementId === "application.applicationservice.beta-service")).toBe(true);
    const storage = new StagedChangesetStorage(rootPath);
    const names = await Promise.all((await storage.listIds()).map(async (id) => (await storage.load(id))?.name));
    expect(names.filter((n) => n?.startsWith("services-landed-"))).toHaveLength(1);

    // An update of an element only the dependency stages is refused the same way, by name.
    await call("changeset_activate", { changeset: "services" });
    expect(parse(await call("model_update", { id: "product.feature.beta", description: "Beta, as the services need it" })).status).toBe("staged");
    const update = await call("changeset_commit", { changeset: "services", ids: ["product.feature.beta"], crossing: "leave" });
    expect(update.isError).toBe(true);
    expect(update.content[0].text).toContain("product.feature.beta (staged in 'features')");
  });

  it("does not refuse a part for deleting an element the base no longer has", async () => {
    await changesetCreateHandler({ name: "cleanup", description: "Remove a feature", rootPath });
    const { StagingAreaManager } = await import("../../../src/core/staging-area.js");
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath, { lazyLoad: false }));
    const plan = await loadPlan("cleanup");
    const part = await manager.createPart(
      plan,
      [{ type: "delete", elementId: "product.feature.gone", layerName: "product", before: { id: "product.feature.gone" }, sequenceNumber: 0, timestamp: new Date().toISOString() } as any],
      "a part"
    );
    expect(await manager.partNeedsRefusal(plan, part)).toBeNull();
  });

  it("does not reuse a landed change's sequence number, and a retried trim records no second part", async () => {
    await changesetCreateHandler({ name: "roadmap", description: "Two features", rootPath });
    await add("product", "feature", "alpha", feature);
    await add("product", "feature", "beta", feature);
    const staged = await loadPlan("roadmap");
    const beta = staged.changes.find((c) => c.elementId === "product.feature.beta")!;
    // The highest-numbered change lands.
    expect(parse(await call("changeset_commit", { changeset: "roadmap", ids: ["product.feature.beta"] })).status).toBe("committed");
    const landedDir = join(rootPath, "documentation-robotics", "changesets", staged.id, "landed");
    expect(await readdir(landedDir)).toHaveLength(1);

    clearModelCache();
    await call("changeset_activate", { changeset: "roadmap" });
    await add("product", "feature", "gamma", feature);
    const after = await loadPlan("roadmap");
    const gamma = after.changes.find((c) => c.elementId === "product.feature.gamma")!;
    expect(gamma.sequenceNumber).toBeGreaterThan(beta.sequenceNumber!);
    expect(gamma.sequenceNumber).toBeGreaterThan(after.landed![0].revision!);

    // Trimming the same part again (a retry) finds nothing to take out and writes no record.
    const storage = new StagedChangesetStorage(rootPath);
    expect(await storage.removeLanded(staged.id, [beta], after.landed![0])).toEqual([]);
    expect(await readdir(landedDir)).toHaveLength(1);
    expect((await loadPlan("roadmap")).landed).toHaveLength(1);
  });

  it("does not refuse a part for a link to another model's element", async () => {
    await changesetCreateHandler({ name: "federated", description: "A service of another model's API", rootPath });
    const { StagingAreaManager } = await import("../../../src/core/staging-area.js");
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath, { lazyLoad: false }));
    const plan = await loadPlan("federated");
    const at = new Date().toISOString();
    const part = await manager.createPart(
      plan,
      [
        { type: "add", elementId: "application.applicationservice.client", layerName: "application", after: { id: "application.applicationservice.client" }, sequenceNumber: 0, timestamp: at } as any,
        {
          type: "relationship-add",
          elementId: "application.applicationservice.client",
          layerName: "application",
          after: { source: "application.applicationservice.client", predicate: "uses", target: "@auth-service/api.operation.authenticate" },
          sequenceNumber: 1,
          timestamp: at,
        } as any,
      ],
      "a part"
    );
    expect(await manager.partNeedsRefusal(plan, part)).toBeNull();
  });

  it("still reads a plan whose parts were recorded in metadata.yaml with -landed-N names", async () => {
    await changesetCreateHandler({ name: "roadmap", description: "Two features", rootPath });
    await add("product", "feature", "alpha", feature);
    await add("product", "feature", "beta", feature);
    const storage = new StagedChangesetStorage(rootPath);
    const plan = await loadPlan("roadmap");
    const legacy = { changeset: "roadmap-landed-2", id: "changeset-1-legacy", at: "2026-01-01T00:00:00.000Z", selection: "1 element id", elements: ["product.feature.old"], relationships: 0 };
    plan.landed = [legacy];
    await storage.save(plan);

    expect(parse(await call("changeset_commit", { changeset: "roadmap", ids: ["product.feature.alpha"] })).status).toBe("committed");

    const after = await loadPlan("roadmap");
    expect(after.landed!.map((p) => p.changeset)[0]).toBe("roadmap-landed-2");
    expect(after.landed).toHaveLength(2);
    const metadata = await readFile(join(rootPath, "documentation-robotics", "changesets", plan.id, "metadata.yaml"), "utf-8");
    expect(metadata).toContain("roadmap-landed-2");
    expect(metadata).not.toContain("revision");
    expect(after.changes.map((c) => c.elementId)).toEqual(["product.feature.beta"]);
  });
});
