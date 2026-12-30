/**
 * changeset_commit over MCP: an ordinary write tool that lands when the user asks (#1419): no
 * dialog, no token. Driven through a real MCP client over an in-memory transport. `summaries`
 * collects the landing summary changeset_commit_preview gives for each landing the tests make.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { CHANGESET_ONLY_ENV } from "../../../src/core/changeset-only-guard.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import {
  changesetActivateHandler,
  changesetCreateHandler,
  changesetDeactivateHandler,
} from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { changesetListHandler } from "../../../src/mcp/tools/changeset-list.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import {
  sameRootPath,
  subscribeCommitProgress,
  type PublishedCommitProgress,
} from "../../../src/core/commit-progress.js";
import { extractionPurpose } from "../../../src/core/changeset-purpose.js";
import { changesetUnstageHandler, changesetUpdateHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { OVERLAPS_NAMED_PER_KIND } from "../../../src/mcp/tools/changeset-commit.js";

const GOAL = "motivation.goal.faster-checkout";
const FUNCTION = "application.applicationfunction.export-orders";

let rootPath: string;
let savedEnv: string | undefined;
let client: Client | undefined;
let summaries: { message: string }[];

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

function text(result: any): string {
  return result.content[0].text;
}

/** Connects an in-memory client to a server carrying the real tool surface. */
async function connect(_options: Record<string, unknown> = {}): Promise<Client> {
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const created = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await created.connect(clientTransport);
  client = created;
  return created;
}

/** Lands as the user asked: the landing summary is read first, as an agent would show it. */
async function commit(c: Client, args: Record<string, unknown> = {}): Promise<any> {
  const shown = await c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "export-orders", rootPath, ...args } });
  if (!shown.isError) {
    const previewed = parse(shown);
    if (previewed.status === "ready-to-commit") summaries.push({ message: previewed.summary });
  }
  return c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath, ...args } });
}

/** Every file under the base model directory, concatenated: what a commit writes. */
async function baseModelText(): Promise<string> {
  const dir = join(rootPath, "documentation-robotics", "model");
  // readdir's recursive order isn't stable, so sort the paths before comparing the contents.
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((f) => join(f.parentPath, f.name))
    .sort();
  const texts = await Promise.all(files.map((f) => readFile(f, "utf-8")));
  return texts.join("\n");
}

/** The id of the plan the tests stage. */
async function planId(): Promise<string> {
  return parse(await changesetShowHandler({ changesetId: "export-orders", rootPath })).id;
}

async function preview(c: Client, args: Record<string, unknown> = {}): Promise<any> {
  return c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "export-orders", rootPath, ...args } });
}

async function changesetStatus(): Promise<string> {
  return parse(await changesetShowHandler({ changesetId: "export-orders", rootPath })).status;
}

/** A goal in the base, and a changeset staging a function that realizes... a service realizing it. */
async function planExportOrders(): Promise<void> {
  await changesetCreateHandler({ name: "export-orders", description: "Admins export orders as CSV", rootPath });
  await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-orders", rootPath });
  await modelAddHandler({
    layer: "application",
    type: "applicationservice",
    name: "order-export",
    attributes: { serviceType: "synchronous" },
    rootPath,
  });
  const staged = await relationshipAddHandler({
    source: "application.applicationservice.order-export",
    predicate: "realizes",
    target: GOAL,
    rootPath,
  });
  expect(parse(staged).status).toBe("staged");
}

beforeEach(async () => {
  savedEnv = process.env[CHANGESET_ONLY_ENV];
  delete process.env[CHANGESET_ONLY_ENV];
  clearModelCache();
  summaries = [];
  rootPath = join(tmpdir(), `dr-mcp-changeset-commit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Changeset Commit Test Model", version: "0.1.0" });
  await modelAddHandler({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" }, rootPath });
  await planExportOrders();
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  if (savedEnv === undefined) delete process.env[CHANGESET_ONLY_ENV];
  else process.env[CHANGESET_ONLY_ENV] = savedEnv;
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_commit", () => {
  it("lands the changeset, and its landing summary shows the name, intent, counts and layers", async () => {
    const c = await connect();
    const result = await commit(c);
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({
      name: "export-orders",
      status: "committed",
      committed: 3,
      failed: 0,
      deactivated: true,
    });

    expect(summaries).toHaveLength(1);
    const asked = summaries[0];
    expect(asked.message).toContain('Land changeset "export-orders"');
    expect(asked.message).toContain("Intent: Admins export orders as CSV");
    expect(asked.message).toContain("Changes: 3 (2 adds, 1 relationship adds)");
    expect(asked.message).toContain("Layers: application");
    expect(asked.message).toContain("Drift: none");

    expect(await changesetStatus()).toBe("committed");
    const base = await baseModelText();
    expect(base).toContain(FUNCTION);
    expect(base).toContain("application.applicationservice.order-export");

    // No as-built landing is recorded, so the earlier drift rule applies: committing this resets it.
    expect(parse(result).reconciled).toBeUndefined();
    expect(parse(result).codeDrift).toContain("no as-built landing recorded");
    expect(parse(result).codeDrift).not.toContain("doesn't reconcile");
  });

  it("publishes the commit's progress for the checkout, ending with applied == total (#1361)", async () => {
    const heard: PublishedCommitProgress[] = [];
    const stop = subscribeCommitProgress((p) => heard.push(p));
    try {
      const c = await connect();
      expect((await commit(c)).isError).toBeFalsy();
    } finally {
      stop();
    }
    const id = await planId();
    const mine = heard.filter((p) => p.changesetId === id);
    expect(mine[0]).toMatchObject({ phase: "validating", applied: 0, total: 3 });
    expect(mine.at(-1)).toMatchObject({ phase: "done", applied: 3, total: 3 });
    expect(mine.every((p) => sameRootPath(p.rootPath, rootPath))).toBe(true);
    // The preview's dry run reports nothing: only the real commit does.
    expect(mine.filter((p) => p.phase === "validating")).toHaveLength(1);
  });

  it("ends a failed commit's progress with failed: true in the phase it stopped in (#1361)", async () => {
    const heard: PublishedCommitProgress[] = [];
    const stop = subscribeCommitProgress((p) => heard.push(p));
    const backup = spyOn(StagingAreaManager.prototype as any, "backupModel").mockImplementation(async () => {
      throw new Error("disk full");
    });
    try {
      const c = await connect();
      expect((await commit(c)).isError).toBe(true);
    } finally {
      backup.mockRestore();
      stop();
    }
    const mine = heard.filter((p) => p.changesetId === (heard[0]?.changesetId ?? ""));
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.at(-1)).toMatchObject({ phase: "validating", applied: 0, total: 3, failed: true });
    expect(mine.some((p) => p.phase === "done")).toBe(false);
    expect(await changesetStatus()).toBe("staged");
  });

  it("says a plan landing doesn't reset drift once the model records an as-built landing", async () => {
    const manifestPath = join(rootPath, "documentation-robotics", "model", "manifest.yaml");
    const manifest = yaml.parse(await readFile(manifestPath, "utf-8"));
    manifest.reconciled = { changeset: "extract-bootstrap", changeset_id: "cs-bootstrap", landed_at: "2026-11-01T00:00:00.000Z" };
    await writeFile(manifestPath, yaml.stringify(manifest));
    clearModelCache();

    // Stamping the manifest after the changeset was created changes no content, so it is not drift
    // (the base hash covers content only, #1169) and nothing is said about it.
    const c = await connect();
    const result = parse(await commit(c));
    expect(result.status).toBe("committed");
    expect(result.drift).toBeUndefined();
    expect(summaries[0].message).toContain("Drift: none");
    expect(result.reconciled).toBeUndefined();
    expect(result.codeDrift).toContain("doesn't reconcile");
    expect(result.codeDrift).toContain('"extract-bootstrap"');
  });

  it("refuses in changeset-only mode, naming the viewer's Apply and never the CLI", async () => {
    process.env[CHANGESET_ONLY_ENV] = "true";
    const c = await connect();
    const result = await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("changeset-only mode");
    expect(text(result)).toContain("Apply");
    expect(text(result)).not.toContain("dr changeset");
    expect(await changesetStatus()).toBe("staged");
  });

  it("is an ordinary write tool: no requiresUserInteraction flag, no confirmToken input", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const commitTool = tools.find((t) => t.name === "changeset_commit");
    expect(commitTool?._meta?.["anthropic/requiresUserInteraction"]).toBeUndefined();
    expect(tools.filter((t) => t._meta?.["anthropic/requiresUserInteraction"])).toEqual([]);
    expect(Object.keys(commitTool?.inputSchema.properties ?? {})).not.toContain("confirmToken");
    expect(Object.keys(commitTool?.inputSchema.properties ?? {})).toContain("changesets");
  });

  it("lands in one call, with no dialog and no token, and names the files to commit (#1367)", async () => {
    const c = await connect();
    const result = parse(await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } }));
    expect(result.status).toBe("committed");
    expect(result.confirmedBy).toBeUndefined();
    expect(result.byOperation).toEqual({ add: 2, "relationship-add": 1 });
    expect(result.layers).toEqual(["application"]);
    const id = await planId();
    expect(result.filesToCommit).toContain(join("documentation-robotics", "changesets", id));
    expect(result.filesToCommit).toContain(join("documentation-robotics", "model", "manifest.yaml"));
    expect(result.filesToCommit).toContain(join("documentation-robotics", "model", "relationships.yaml"));
    expect(result.next).toContain("Commit these with the code");
  });

  it("names the landing record and the kept as-built changeset, so committing the list leaves the model folder clean (#1754)", async () => {
    const id = await planId();
    // A kept as-built (verification) record of the plan: landing the plan marks it recorded.
    const record = parse(await changesetCreateHandler({ name: "asbuilt-export-orders", description: "As built", activate: false, rootPath }));
    const metadataPath = join(rootPath, "documentation-robotics", "changesets", record.id, "metadata.yaml");
    const metadata = yaml.parse(await readFile(metadataPath, "utf-8"));
    await writeFile(metadataPath, yaml.stringify({ ...metadata, purpose: "verification", verifies: id }));
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: rootPath, encoding: "utf-8" });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "before landing");

    const c = await connect();
    const result = parse(await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } }));
    expect(result.status).toBe("committed");
    const landings = (await readdir(join(rootPath, "documentation-robotics", "model", "landings"))).filter((f) => f.endsWith("-committed-export-orders.yaml"));
    expect(landings).toHaveLength(1);
    expect(result.filesToCommit).toContain(join("documentation-robotics", "model", "landings", landings[0]));
    expect(result.filesToCommit).toContain(join("documentation-robotics", "changesets", record.id));
    expect(yaml.parse(await readFile(metadataPath, "utf-8")).status).toBe("recorded");
    // It says what the recorded record's folder is for, and how to drop one (#2297).
    expect(result.recordedAsBuilt.changesets).toEqual([record.id]);
    expect(result.recordedAsBuilt.note).toContain("commit them with the plan");

    // Every file the landing changed in the model folder is in the list (.dr/ is local state git ignores).
    const changed = git("status", "--porcelain", "--untracked-files=all")
      .stdout.split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3))
      .filter((file) => file.startsWith("documentation-robotics/"));
    expect(changed.length).toBeGreaterThan(0);
    const unlisted = changed.filter((file) => !result.filesToCommit.some((listed: string) => file === listed || file.startsWith(`${listed}/`)));
    expect(unlisted).toEqual([]);
  });

  it("the preview names exactly the files the landing changes in git, a new layer file and the landing record among them (#2188)", async () => {
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: rootPath, encoding: "utf-8" });
    // The model's first element in a layer: its folder isn't there yet, so the layer file is new.
    await rm(join(rootPath, "documentation-robotics", "model", "05_application"), { recursive: true, force: true });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "before landing");

    const c = await connect();
    const previewed = parse(await preview(c)).filesToCommit as string[];
    const result = parse(await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } }));
    expect(result.status).toBe("committed");

    const changed = git("status", "--porcelain", "--untracked-files=all")
      .stdout.split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3))
      .filter((file) => file.startsWith("documentation-robotics/"));
    const covers = (list: string[], file: string) => list.some((listed) => file === listed || file.startsWith(`${listed}/`));
    // What git sees changed is listed by the preview, apart from the landing record, which the preview names by pattern.
    const pattern = join("documentation-robotics", "model", "landings", "<landing time>-committed-export-orders.yaml");
    expect(previewed).toContain(pattern);
    const concrete = previewed.filter((file) => file !== pattern);
    expect(changed.filter((file) => !covers(concrete, file) && !/\/landings\/.*-committed-export-orders\.yaml$/.test(file))).toEqual([]);
    expect(changed.some((file) => file.endsWith("05_application/application_function.yaml") || file.includes("05_application/"))).toBe(true);
    // And the landing's own list names the same files, the pattern now the landing's real file.
    const landing = changed.find((file) => /\/landings\/.*-committed-export-orders\.yaml$/.test(file))!;
    expect(result.filesToCommit).toContain(landing);
    expect(result.filesToCommit.filter((f: string) => f !== landing).sort()).toEqual(concrete.sort());
    expect(changed.filter((file) => !covers(result.filesToCommit, file))).toEqual([]);
  });

  it("every file DR writes in a landing ends with a newline, so the first commit passes end-of-file-fixer (#1816)", async () => {
    const id = await planId();
    const record = parse(await changesetCreateHandler({ name: "asbuilt-export-orders", description: "As built", activate: false, rootPath }));
    const metadataPath = join(rootPath, "documentation-robotics", "changesets", record.id, "metadata.yaml");
    const metadata = yaml.parse(await readFile(metadataPath, "utf-8"));
    await writeFile(metadataPath, yaml.stringify({ ...metadata, purpose: "verification", verifies: id }));
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: rootPath, encoding: "utf-8" });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "before landing");

    const c = await connect();
    const result = parse(await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } }));
    expect(result.status).toBe("committed");

    // Every file under documentation-robotics/ (changesets and model; .dr/ is git-ignored local state).
    const tracked = git("ls-files", "--others", "--modified", "--cached", "--exclude-standard")
      .stdout.split("\n")
      .filter((file) => file.startsWith("documentation-robotics/"));
    expect(tracked.length).toBeGreaterThan(0);
    const missing: string[] = [];
    for (const file of tracked) {
      const content = await readFile(join(rootPath, file), "utf-8").catch(() => undefined);
      if (content && (!content.endsWith("\n") || content.endsWith("\n\n"))) missing.push(file);
    }
    expect(missing).toEqual([]);
  });

  it("the preview is a read-only dry run: the same summary, the files, no token", async () => {
    const before = await baseModelText();
    const c = await connect();
    const shown = parse(await c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "export-orders", rootPath } }));
    expect(shown.status).toBe("ready-to-commit");
    expect(shown.confirmToken).toBeUndefined();
    expect(shown.expiresAt).toBeUndefined();
    expect(shown.next).toBe("When the user asks to land it, call changeset_commit.");
    expect(shown.summary).toContain("Changes: 3");
    expect(shown.filesToCommit.length).toBeGreaterThan(0);
    expect(await changesetStatus()).toBe("staged");
    expect(await baseModelText()).toBe(before);
  });

  it("a validation error refuses the landing and writes nothing", async () => {
    // The goal the plan's service realizes is deleted from the base: the landing would leave a dangling link.
    await changesetDeactivateHandler({ rootPath });
    await modelDeleteHandler({ id: GOAL, force: true, rootPath } as any);
    clearModelCache();
    const before = await baseModelText();
    const c = await connect();
    const result = await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("was not committed");
    expect(await changesetStatus()).toBe("staged");
    expect(await baseModelText()).toBe(before);
  });

  describe("several changesets at once (#1256)", () => {
    async function planSecond(): Promise<void> {
      await changesetCreateHandler({ name: "second-plan", description: "A second plan", rootPath });
      await modelAddHandler({ layer: "application", type: "applicationfunction", name: "import-orders", rootPath });
    }

    it("lands them in order with one summary listing each one's counts", async () => {
      await planSecond();
      const c = await connect();
      const result = parse(
        await c.callTool({ name: "changeset_commit", arguments: { changesets: ["export-orders", "second-plan"], rootPath } })
      );
      expect(result.status).toBe("committed");
      expect(result.landed.map((l: any) => l.name)).toEqual(["export-orders", "second-plan"]);
      expect(result.summary).toHaveLength(2);
      expect(result.summary[0]).toContain("export-orders: landed, 3 change(s)");
      expect(result.summary[1]).toContain("second-plan: landed, 1 change(s)");
      expect(result.filesToCommit.filter((f: string) => f.includes("changesets"))).toHaveLength(2);
      const base = await baseModelText();
      expect(base).toContain(FUNCTION);
      expect(base).toContain("application.applicationfunction.import-orders");
    });

    it("stops at the first refusal: the ones before it stay landed, the ones after are not attempted", async () => {
      await planSecond();
      const c = await connect();
      const result = parse(
        await c.callTool({
          name: "changeset_commit",
          arguments: { changesets: ["export-orders", "no-such-changeset", "second-plan"], rootPath },
        })
      );
      expect(result.status).toBe("stopped");
      expect(result.landed.map((l: any) => l.name)).toEqual(["export-orders"]);
      expect(result.stoppedAt.changeset).toBe("no-such-changeset");
      expect(result.notAttempted).toEqual(["second-plan"]);
      expect(await changesetStatus()).toBe("committed");
      const second = parse(await changesetShowHandler({ changesetId: "second-plan", rootPath }));
      expect(second.status).toBe("staged");
    });

    it("stops when the second fails validation: the first stays landed, the second stays staged", async () => {
      await planSecond();
      // export-orders' service realizes a goal that is then deleted from the base.
      await changesetDeactivateHandler({ rootPath });
      await modelDeleteHandler({ id: GOAL, force: true, rootPath } as any);
      clearModelCache();
      const c = await connect();
      const result = parse(
        await c.callTool({ name: "changeset_commit", arguments: { changesets: ["second-plan", "export-orders"], rootPath } })
      );
      expect(result.status).toBe("stopped");
      expect(result.landed.map((l: any) => l.name)).toEqual(["second-plan"]);
      expect(result.stoppedAt.changeset).toBe("export-orders");
      expect(await changesetStatus()).toBe("staged");
    });

    it("refuses outright when the first one is refused", async () => {
      const c = await connect();
      const result = await c.callTool({
        name: "changeset_commit",
        arguments: { changesets: ["no-such-changeset", "export-orders"], rootPath },
      });
      expect(result.isError).toBe(true);
      expect(await changesetStatus()).toBe("staged");
    });

    it("asks for a changeset by name", async () => {
      const c = await connect();
      const result = await c.callTool({ name: "changeset_commit", arguments: { rootPath } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Name the changeset");
    });
  });
});

describe("changeset_commit drift and edge cases", () => {
  /** Changes, in the base, the goal the staged changeset links to. */
  async function driftTheBase(): Promise<void> {
    await changesetDeactivateHandler({ rootPath });
    await modelUpdateHandler({ id: GOAL, description: "Checkout in under a minute", rootPath } as any);
  }

  /**
   * The plan rewords the goal, and the base changes its priority afterwards: the staged update is on
   * older content, in a field the plan did not change, so landing merges the two (#2072).
   */
  async function overlapTheGoal(): Promise<void> {
    await modelUpdateHandler({ id: GOAL, description: "Checkout in one step", rootPath } as any);
    await changesetDeactivateHandler({ rootPath });
    await modelUpdateHandler({ id: GOAL, attributePatch: { priority: "low" }, rootPath } as any);
  }

  /** The plan and the base both reword the goal: a field both changed, which refuses the landing (#2072). */
  async function conflictOnTheGoal(): Promise<void> {
    await modelUpdateHandler({ id: GOAL, description: "Checkout in one step", rootPath } as any);
    await changesetDeactivateHandler({ rootPath });
    await modelUpdateHandler({ id: GOAL, description: "Checkout in under a minute", rootPath } as any);
  }

  // #1200: drift warns, it does not refuse. The dialog is where the person decides, so it names
  // each overlap and what landing does about it; the result repeats it.
  it("lands a drifted changeset without force: the summary names the overlap and what landing does, and so does the result", async () => {
    await overlapTheGoal();
    const c = await connect();
    const result = await commit(c);
    expect(result.isError).toBeFalsy();
    const landed = parse(result);
    expect(landed).toMatchObject({ status: "committed", deactivated: false });
    expect(landed.driftOverridden).toBeUndefined();
    expect(landed.drift.landedOver).toContain("overlapped 1 staged change(s)");
    expect(landed.drift.total).toBe(1);
    expect(landed.drift.kinds).toHaveLength(1);
    expect(landed.drift.kinds[0]).toMatchObject({ reason: "changed-in-base", of: "element", count: 1, items: [GOAL] });
    expect(landed.drift.kinds[0].consequence).toContain("landing merges them");
    expect(landed.merged.elements).toEqual([
      {
        element: GOAL,
        landedFromPlan: ["description"],
        keptFromBase: ["attributes.priority"],
        kept: [{ field: "attributes.priority", base: "low", plan: "high" }],
      },
    ]);
    // Nothing else to warn of: this plan has no verify on record (#2432).
    expect(landed.warnings).toEqual([expect.stringContaining("has no verify on record")]);

    const message = summaries[0].message as string;
    expect(message).toContain("Drift: the base model changed under this changeset.");
    expect(message).toContain("1 staged change(s) overlap the base. Landing goes ahead, and does this:");
    expect(message).toContain("- changed-in-base, 1 element(s): The base edited this element");
    expect(message).toContain(`      ${GOAL}`);
    expect(message).toContain("Merged field by field, 1 element(s):");
    expect(message).toContain("the plan's 'description' land, the base's 'attributes.priority' stay");
    // Everything is named, so nothing points elsewhere.
    expect(message).not.toContain("not named here");
    expect(message).not.toContain("force");
    expect(await baseModelText()).toContain("Checkout in one step");
  });

  // #2072: where the plan and the base both changed a field, the landing is refused before anything
  // is written, and the refusal names the element and the field. The preview says so too.
  it("refuses a landing over a field both the plan and the base changed, naming it, and writes nothing", async () => {
    await conflictOnTheGoal();
    const c = await connect();
    const before = await baseModelText();

    const shown = await preview(c);
    expect(shown.isError).toBe(true);
    expect(text(shown)).toContain(GOAL);
    expect(text(shown)).toContain("'description'");
    expect(text(shown)).toContain("Nothing was landed");

    const landed = await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } });
    expect(landed.isError).toBe(true);
    expect(text(landed)).toContain("was not committed");
    expect(text(landed)).toContain(GOAL);
    expect(text(landed)).toContain("'description'");
    expect(await changesetStatus()).toBe("staged");
    expect(await baseModelText()).toBe(before);

    // Force does not land it either.
    const forced = await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", force: true, rootPath } });
    expect(forced.isError).toBe(true);
    expect(await changesetStatus()).toBe("staged");
  });

  it("names the conflict in the brief's drift section, with what to do", async () => {
    await conflictOnTheGoal();
    const brief = parse(await changesetBriefHandler({ changeset: "export-orders", sections: ["drift"], rootPath } as any));
    expect(brief.drift.overlapping.elements).toMatchObject([
      { id: GOAL, reason: "changed-in-base", merge: { conflicts: ["description"] } },
    ]);
    expect(brief.drift.overlapping.elements[0].consequence).toContain("landing is refused");
    expect(brief.drift.overlapping.elements[0].resolve).toContain("send 'description' again");
  });

  it("lands once the plan's change is restaged on the base's", async () => {
    await conflictOnTheGoal();
    await changesetActivateHandler({ changesetId: "export-orders", rootPath });
    await changesetUnstageHandler({ elementId: GOAL, rootPath });
    await modelUpdateHandler({ id: GOAL, description: "Checkout in under a minute, in one step", rootPath } as any);
    const c = await connect();
    expect(parse(await commit(c)).status).toBe("committed");
    expect(await baseModelText()).toContain("Checkout in under a minute, in one step");
  });

  // The maintainer's rule on limits: a default length never passes for completeness. With more
  // overlaps than the summary names, it gives the true count, what landing does for every kind, how
  // many it did not name and the call that names them all; the result names every one.
  describe("with more overlaps than the summary names", () => {
    const MANY = OVERLAPS_NAMED_PER_KIND + 4;
    const goals = Array.from({ length: MANY }, (_, i) => `motivation.goal.goal-${String(i).padStart(2, "0")}`);

    /** MANY goals in the base, each reworded by the plan and then by the base, plus one add the base already has. */
    async function overlapManyGoals(): Promise<void> {
      await changesetDeactivateHandler({ rootPath });
      for (const id of goals) {
        await modelAddHandler({ layer: "motivation", type: "goal", name: id.split(".")[2], attributes: { priority: "low" }, rootPath });
      }
      await changesetCreateHandler({ name: "reword-goals", description: "Reword every goal", rootPath });
      for (const id of goals) await modelUpdateHandler({ id, description: "The plan's wording", rootPath } as any);
      await modelAddHandler({ layer: "motivation", type: "goal", name: "shared-goal", attributes: { priority: "low" }, rootPath });
      await changesetDeactivateHandler({ rootPath });
      for (const id of goals) await modelUpdateHandler({ id, attributePatch: { priority: "high" }, rootPath } as any);
      await modelAddHandler({ layer: "motivation", type: "goal", name: "shared-goal", attributes: { priority: "high" }, rootPath });
    }

    it("the summary gives the true count and every kind, says how many it did not name, and where they all are", async () => {
      await overlapManyGoals();
      const c = await connect();
      const shown = parse(await preview(c, { changeset: "reword-goals" }));

      expect(shown.overlaps).toEqual({ total: MANY + 1, named: OVERLAPS_NAMED_PER_KIND + 1 });
      expect(shown.summary).toContain(`${MANY + 1} staged change(s) overlap the base.`);
      // Every kind is there with its own count and consequence, the short one too.
      expect(shown.summary).toContain(`- changed-in-base, ${MANY} element(s): The base edited this element`);
      expect(shown.summary).toContain("- already-in-base, 1 element(s): The base already has this element");
      expect(shown.summary).toContain("      motivation.goal.shared-goal");
      expect(shown.summary).toContain(`      ${goals[OVERLAPS_NAMED_PER_KIND - 1]}`);
      expect(shown.summary).not.toContain(`      ${goals[OVERLAPS_NAMED_PER_KIND]}`);
      expect(shown.summary).toContain("      and 4 more");
      expect(shown.summary).toContain(`4 of the ${MANY + 1} are not named here.`);
      expect(shown.summary).toContain('changeset_brief with changeset: "reword-goals" and sections: ["drift"] names every one');
      expect(shown.more).toContain(`names ${OVERLAPS_NAMED_PER_KIND + 1} of the ${MANY + 1} overlaps`);
      expect(shown.more).toContain('sections: ["drift"]');

      // The call it names does list every one, a page at a time.
      const named: unknown[] = [];
      for (let offset: number | undefined = 0; offset !== undefined; ) {
        const brief = parse(await changesetBriefHandler({ changeset: "reword-goals", sections: ["drift"], offset, rootPath } as any));
        named.push(...brief.drift.overlapping.elements);
        offset = brief.page.nextOffset;
      }
      expect(named).toHaveLength(MANY + 1);
    });

    it("the result names every overlap it landed over", async () => {
      await overlapManyGoals();
      const c = await connect();
      const landed = parse(await commit(c, { changeset: "reword-goals" }));
      expect(landed.status).toBe("committed");
      expect(landed.drift.total).toBe(MANY + 1);
      const changed = landed.drift.kinds.find((kind: any) => kind.reason === "changed-in-base");
      expect(changed.count).toBe(MANY);
      expect(changed.items).toEqual(goals);
      expect(landed.drift.kinds.find((kind: any) => kind.reason === "already-in-base").items).toEqual(["motivation.goal.shared-goal"]);
    });

    it("changeset_brief pages what changed in the base to the end, by the call its more line names", async () => {
      await overlapManyGoals();
      const read = async (args: Record<string, unknown>) =>
        parse(await changesetBriefHandler({ changeset: "reword-goals", sections: ["drift"], targetBytes: 40_000, rootPath, ...args } as any)).drift;

      const seen: string[] = [];
      let drift = await read({ driftLimit: 5 });
      expect(drift.overlapping.elements).toHaveLength(MANY + 1);
      expect(drift.baseChanges.counts.elementsChanged).toBe(MANY);
      for (;;) {
        seen.push(...drift.baseChanges.elementsChanged);
        const next = drift.baseChanges.page.nextOffset;
        if (next === undefined) break;
        expect(drift.baseChanges.page.more).toContain(`driftLimit: 5, driftOffset: ${next}`);
        drift = await read({ driftLimit: 5, driftOffset: next });
      }
      expect(seen.sort()).toEqual([...goals].sort());
    });

    it("the dialog says the same", async () => {
      await overlapManyGoals();
      const c = await connect();
      expect(parse(await commit(c, { changeset: "reword-goals" })).status).toBe("committed");
      const message = summaries[0].message as string;
      expect(message).toContain(`${MANY + 1} staged change(s) overlap the base.`);
      expect(message).toContain(`4 of the ${MANY + 1} are not named here.`);
    });
  });

  it("says in the summary what could not be checked without a base index, and does not claim nothing overlaps", async () => {
    await rm(join(rootPath, "documentation-robotics", "changesets", await planId(), "base-index.json"));
    await changesetDeactivateHandler({ rootPath });
    await modelAddHandler({ layer: "motivation", type: "goal", name: "lower-costs", attributes: { priority: "low" }, rootPath });

    const c = await connect();
    const shown = parse(await preview(c));
    expect(shown.summary).toContain("No overlap was found in what could be checked.");
    expect(shown.summary).toContain("Not checked: 1 staged relationship change(s) were not checked");
    expect(shown.summary).toContain("rebaseline: true records a base index");
    expect(shown.summary).not.toContain("Nothing this changeset stages overlaps it");
    const landed = parse(await commit(c));
    expect(landed.status).toBe("committed");
    expect(landed.drift.notChecked).toContain("Not checked:");
  });

  it("never says Drift: none while something could not be checked, also with the base hash matching (review 2)", async () => {
    // The plan's change to the goal with no `before`, no base index, then a re-baseline.
    await modelUpdateHandler({ id: GOAL, description: "Checkout in one step", rootPath } as any);
    const dir = join(rootPath, "documentation-robotics", "changesets", await planId());
    const changes = yaml.parse(await readFile(join(dir, "changes.yaml"), "utf-8"));
    for (const change of changes) if (change.elementId === GOAL) delete change.before;
    await writeFile(join(dir, "changes.yaml"), yaml.stringify(changes));
    await rm(join(dir, "base-index.json"));
    clearModelCache();
    await changesetUpdateHandler({ changeset: "export-orders", rebaseline: true, rootPath } as any);

    const c = await connect();
    const shown = parse(await preview(c));
    expect(shown.summary).not.toContain("Drift: none");
    expect(shown.summary).toContain("Not checked:");
    expect(shown.summary).toContain(GOAL);
  });

  it("accepts force, ignores it and says so", async () => {
    await overlapTheGoal();
    const c = await connect();
    const landed = parse(await commit(c, { force: true }));
    expect(landed.status).toBe("committed");
    expect(landed.warnings.join(" ")).toContain("force is deprecated and was ignored");
    expect(summaries[0].message).not.toContain("force");
  });

  it("does not warn about an edit to an element the changeset only links to", async () => {
    await driftTheBase();
    const c = await connect();
    const result = await commit(c);
    expect(result.isError).toBeFalsy();
    expect(parse(result).status).toBe("committed");
    expect(parse(result).drift).toBeUndefined();
    const message = summaries[0].message as string;
    expect(message).toContain("In the base: 1 elements changed");
    expect(message).toContain("Nothing this changeset stages overlaps it");
    expect(message).not.toContain("overlap the base");
    expect(await baseModelText()).toContain(FUNCTION);
  });

  // #1169: landing one changeset moved every other changeset's base hash, so each of them then
  // needed force although nothing it was staged against changed.
  it("lands a changeset staged before another one landed when the other touched other elements, with no warning", async () => {
    await changesetDeactivateHandler({ rootPath });
    await changesetCreateHandler({ name: "lower-costs", description: "Track costs", rootPath });
    await modelAddHandler({ layer: "motivation", type: "goal", name: "lower-costs", attributes: { priority: "low" }, rootPath });
    await changesetDeactivateHandler({ rootPath });

    const c = await connect();
    expect(parse(await commit(c, { changeset: "lower-costs" })).status).toBe("committed");

    const result = await commit(c);
    expect(result.isError).toBeFalsy();
    expect(parse(result).status).toBe("committed");
    expect(parse(result).drift).toBeUndefined();
    const message = summaries[1].message as string;
    expect(message).toContain("In the base: 1 elements added");
    expect(message).toContain("Nothing this changeset stages overlaps it");
    expect(await baseModelText()).toContain(FUNCTION);
  });

  // #1239: an update restaged on the current base is current. Before, it still read
  // changed-in-base (the overlap check compared against the base index from creation), and force
  // was the only way to land it.
  it("stops warning once the overlapping update is restaged on the base as it is now", async () => {
    await overlapTheGoal();
    await changesetActivateHandler({ changesetId: "export-orders", rootPath });
    await changesetUnstageHandler({ elementId: GOAL, rootPath });
    await modelUpdateHandler({ id: GOAL, description: "Checkout in under a minute, in one step", rootPath } as any);

    const c = await connect();
    const result = await commit(c);
    expect(parse(result).status).toBe("committed");
    expect(parse(result).drift).toBeUndefined();
    expect(summaries[0].message).toContain("Nothing this changeset stages overlaps it");
    expect(await baseModelText()).toContain("Checkout in under a minute, in one step");
  });

  // #1169: changeset_update re-baselines, showing what moved; it never hides a true overlap.
  it("re-baselines through changeset_update: says what moved, keeps the overlap that is still true, and the summary says it was re-baselined", async () => {
    await overlapTheGoal();
    const updated = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: true, rootPath } as any));
    expect(updated.rebaselined.moved.counts).toMatchObject({ elementsChanged: 1 });
    expect(updated.rebaselined.moved.elementsChanged).toEqual([GOAL]);
    expect(updated.rebaselined.overlapsCleared).toEqual([]);
    expect(updated.rebaselined.overlapsRemaining).toMatchObject([{ element: GOAL, reason: "changed-in-base" }]);
    expect(updated.rebaselined.overlapsRemaining[0].resolve).toContain("Nothing: the plan and the base changed different fields");
    expect(updated.rebaselined.baseSnapshot).not.toBe(updated.rebaselined.previousBaseSnapshot);
    expect(updated.rebaselined.next).toContain("still overlaps");

    // The safety line for a re-baseline: an agent can't use it to clear what the person reads when
    // confirming. The preview after it still states the overlap, and says the changeset was
    // re-baselined; so does the dialog; and the landing reports it.
    const c = await connect();
    const shown = parse(await preview(c));
    expect(shown.drifted).toBe(true);
    expect(shown.summary).toContain("Re-baselined ");
    expect(shown.summary).toContain("- changed-in-base, 1 element(s)");
    expect(shown.summary).toContain(`      ${GOAL}`);
    expect(shown.overlaps).toEqual({ total: 1, named: 1 });
    await c.close();

    // A second re-baseline changes nothing about it.
    const again = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: true, rootPath } as any));
    expect(again.rebaselined.overlapsRemaining).toMatchObject([{ element: GOAL, reason: "changed-in-base" }]);

    const asked = await connect();
    const landed = parse(await commit(asked));
    const message = summaries[0].message as string;
    expect(message).toContain("Re-baselined ");
    expect(message).toContain("(2 times)");
    expect(message).toContain("- changed-in-base, 1 element(s)");
    expect(landed.drift.kinds[0]).toMatchObject({ reason: "changed-in-base", items: [GOAL] });
  });

  it("re-baselines a changeset the base overlaps nowhere to drift none", async () => {
    await driftTheBase();
    const updated = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: true, rootPath } as any));
    expect(updated.rebaselined.moved.counts).toMatchObject({ elementsChanged: 1 });
    expect(updated.rebaselined.overlapsRemaining).toEqual([]);
    expect(updated.rebaselined.next).toContain("Nothing the changeset stages overlaps the base");
    expect(updated.changes).toBe(3);

    const c = await connect();
    const shown = parse(await preview(c));
    expect(shown.drifted).toBe(false);
    expect(shown.summary).toContain("Drift: none");
    expect(shown.summary).toContain("Re-baselined ");
    expect(shown.summary).not.toContain("In the base:");
  });

  it("previews a re-baseline without writing, and pages what moved with true totals", async () => {
    await driftTheBase();
    for (let i = 0; i < 5; i++) {
      await modelAddHandler({ layer: "motivation", type: "goal", name: `moved-${i}`, attributes: { priority: "low" }, rootPath });
    }
    const before = await readFile(join(rootPath, "documentation-robotics", "changesets", await planId(), "metadata.yaml"), "utf-8");

    const first = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: "preview", limit: 2, rootPath } as any));
    expect(first.rebaselined.applied).toBe(false);
    expect(first.rebaselined.moved.elementsAdded).toHaveLength(2);
    expect(first.rebaselined.moved.counts).toMatchObject({ elementsAdded: 5, elementsChanged: 1 });
    expect(first.rebaselined.moved.page).toMatchObject({ offset: 0, limit: 2, nextOffset: 2, totals: { elementsAdded: 5, elementsChanged: 1 } });
    expect(first.rebaselined.more).toContain('rebaseline: "preview", offset: 2');
    expect(first.rebaselined.next).toContain("Nothing was written");
    // Nothing moved on disk, and the drift is as it was.
    expect(await readFile(join(rootPath, "documentation-robotics", "changesets", await planId(), "metadata.yaml"), "utf-8")).toBe(before);

    // Reading on reaches the end, and the last page says so by having no more.
    const second = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: "preview", limit: 2, offset: 2, rootPath } as any));
    expect(second.rebaselined.moved.page.nextOffset).toBe(4);
    const last = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: "preview", limit: 2, offset: 4, rootPath } as any));
    expect(last.rebaselined.moved.elementsAdded).toHaveLength(1);
    expect(last.rebaselined.moved.page.nextOffset).toBeUndefined();
    expect(last.rebaselined.more).toBeUndefined();

    // Applying from an offset would lose the first entries for good, so it is refused.
    const refused = await changesetUpdateHandler({ changeset: "export-orders", rebaseline: true, offset: 2, rootPath } as any);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("offset pages a preview");

    // Applied with a short page, it says the rest can no longer be read rather than pass for whole.
    const applied = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: true, limit: 2, rootPath } as any));
    expect(applied.rebaselined.applied).toBe(true);
    expect(applied.rebaselined.moved.page.totals).toMatchObject({ elementsAdded: 5 });
    expect(applied.rebaselined.more).toContain("can no longer be read");
    const after = parse(await changesetUpdateHandler({ changeset: "export-orders", rebaseline: "preview", rootPath } as any));
    expect(after.rebaselined.moved.counts).toMatchObject({ elementsAdded: 0, elementsChanged: 0 });
  });

  it("refuses to re-baseline a changeset that is not staged, and changeset_update with nothing to do", async () => {
    const c = await connect();
    expect(parse(await commit(c)).status).toBe("committed");
    const refused = await changesetUpdateHandler({ changeset: "export-orders", rebaseline: true, rootPath } as any);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("is landed (committed)");
    const nothing = await changesetUpdateHandler({ changeset: "export-orders", rootPath } as any);
    expect(text(nothing)).toContain("rebaseline: true");
  });

  it("reports an empty changeset as nothing to commit, without asking", async () => {
    await changesetCreateHandler({ name: "empty", rootPath });
    const c = await connect();
    const result = await commit(c, { changeset: "empty" });
    expect(parse(result)).toMatchObject({ status: "nothing-to-commit", stagedChanges: 0 });
    // The next step: check the model isn't missing something, then discard and say so in the PR (#1778).
    const next = parse(result).next as string;
    expect(next).toContain("isn't missing something");
    expect(next).toContain("changeset_discard");
    expect(next).toContain("the model is unchanged");
    expect(summaries).toHaveLength(0);
  });

  it("answers that a changeset already landed is landed, without asking again (#1441)", async () => {
    const c = await connect();
    expect((await commit(c)).isError).toBeFalsy();
    const again = await commit(c);
    expect(again.isError).toBeFalsy();
    expect(parse(again)).toMatchObject({ status: "already-landed" });
    expect(parse(again).nothingToDo).toContain("is already landed");
    expect(summaries).toHaveLength(1);
  });
});

describe("changeset_commit with another changeset active", () => {
  it("lands only the named changeset's relationships, not the active one's", async () => {
    // "export-orders" (from beforeEach) stages order-export realizes the goal. "bbb" stages s1
    // realizes the goal; "export-orders" is active again when "bbb" is committed.
    await changesetCreateHandler({ name: "bbb", rootPath });
    await modelAddHandler({
      layer: "application",
      type: "applicationservice",
      name: "s1",
      attributes: { serviceType: "synchronous" },
      rootPath,
    });
    await relationshipAddHandler({ source: "application.applicationservice.s1", predicate: "realizes", target: GOAL, rootPath });
    await changesetActivateHandler({ changesetId: "export-orders", rootPath });

    const c = await connect();
    const result = await commit(c, { changeset: "bbb" });
    expect(parse(result)).toMatchObject({ name: "bbb", status: "committed", committed: 2, deactivated: false });

    const relationships = await readFile(join(rootPath, "documentation-robotics", "model", "relationships.yaml"), "utf-8");
    const base = await Model.load(rootPath, { lazyLoad: false });
    expect(relationships).toContain("source: application.applicationservice.s1");
    // The active changeset's staged service and relationship stay staged, out of the base.
    expect(await baseModelText()).not.toContain("application.applicationservice.order-export");
    expect(base.getBaseRelationships()).toHaveLength(1);
    expect(await changesetStatus()).toBe("staged");
  });
});

// Round-2 friction: landing the as-built changeset first drifted the plan's base, and the plan's
// descriptions then didn't apply. The dialog says the plan should land instead.
describe("changeset_commit of an as-built changeset while a plan is staged", () => {
  async function stageAsBuilt(): Promise<void> {
    await changesetCreateHandler({
      name: "export-orders-as-built",
      description: "As-built extraction of the code at abc1234, files changed since main. Staged by codebase_extract.",
      rootPath,
    });
    await modelAddHandler({
      layer: "application",
      type: "applicationfunction",
      name: "export-orders-csv",
      sourceFile: "src/export.ts",
      sourceSymbol: "exportOrdersCsv",
      sourceProvenance: "extracted",
      rootPath,
    } as any);
  }

  it("warns in the summary that the plan should land instead, and still commits", async () => {
    await stageAsBuilt();
    const c = await connect();
    const result = await commit(c, { changeset: "export-orders-as-built" });
    expect(parse(result).status).toBe("committed");
    expect(parse(result).warnings[0]).toContain('the plan "export-orders" is still staged');

    const message = summaries[0].message as string;
    expect(message).toContain('"export-orders-as-built" is an as-built changeset from codebase_extract');
    expect(message).toContain('the plan "export-orders" is still staged');
    expect(message).toContain("land the plan instead");
  });

  it("does not warn when the plan itself lands", async () => {
    await stageAsBuilt();
    const c = await connect();
    const result = await commit(c, { changeset: "export-orders" });
    expect(parse(result).status).toBe("committed");
    // Nothing else to warn of: this plan has no verify on record (#2432).
    expect(parse(result).warnings).toEqual([expect.stringContaining("has no verify on record")]);
    expect(summaries[0].message).not.toContain("as-built changeset");
  });

  async function stageReconcile(): Promise<void> {
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const record = await manager.create(
      "extract-aaa1111..bbb2222",
      "As-built extraction of the code at bbb2222, files changed since aaa1111. Staged by codebase_extract.",
      { kind: "extract" },
      extractionPurpose({ since: "aaa1111", gitHead: "bbb2222" })
    );
    await manager.setActive(record.id);
    clearModelCache();
    await modelAddHandler({
      layer: "application",
      type: "applicationfunction",
      name: "export-orders-csv",
      sourceFile: "src/export.ts",
      sourceSymbol: "exportOrdersCsv",
      sourceProvenance: "extracted",
      rootPath,
    } as any);
  }

  it("does not warn when the as-built changeset is a reconcile: it has no plan to land first (#2452)", async () => {
    await stageReconcile();
    const c = await connect();
    const result = await commit(c, { changeset: "extract-aaa1111..bbb2222" });
    expect(parse(result).status).toBe("committed");
    expect(parse(result).warnings).toBeUndefined();
    expect(summaries[0].message).not.toContain("as-built changeset");
  });
});

// #1172: a plan's verification record (codebase_extract with since while the plan was active) is
// never landed: changeset_commit and its preview refuse it, force or not, as a user error.
describe("changeset_commit of a plan's verification record", () => {
  async function stageVerificationRecord(): Promise<string> {
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const plan = (await manager.load("export-orders"))!;
    const record = await manager.create(
      "export-orders-as-built",
      "As-built extraction of the code at abc1234, files changed since main. Staged by codebase_extract.",
      { kind: "extract" },
      extractionPurpose({ since: "main", gitHead: "abc1234", previousActive: { id: plan.id } })
    );
    await manager.setActive(record.id);
    clearModelCache();
    await modelAddHandler({
      layer: "application",
      type: "applicationfunction",
      name: "export-orders-csv",
      sourceFile: "src/export.ts",
      sourceSymbol: "exportOrdersCsv",
      sourceProvenance: "extracted",
      rootPath,
    } as any);
    return record.id;
  }

  for (const force of [false, true]) {
    it(`refuses it${force ? " with force" : ""} without asking, naming the plan and what to do, never the CLI`, async () => {
      await stageVerificationRecord();
      const before = await baseModelText();
      const c = await connect();
      const result = await commit(c, { changeset: "export-orders-as-built", ...(force ? { force: true } : {}) });
      expect(result.isError).toBe(true);
      const error = parse(result);
      expect(error.category).toBe("user");
      expect(error.error).toContain("'export-orders-as-built' is a verification record");
      expect(error.error).toContain("compared with plan 'export-orders'");
      expect(error.suggestions.join("\n")).toContain("Land the plan 'export-orders' instead");
      expect(error.suggestions.join("\n")).toContain("Keep this record");
      expect(error.suggestions.join("\n")).toContain("extract without a plan active");
      expect(text(result)).not.toMatch(/\bdr (changeset|visualize)\b|--force/);
      expect(summaries).toHaveLength(0);
      expect(await baseModelText()).toBe(before);
    });
  }

  it("refuses it in changeset_commit_preview too, and the plan still lands", async () => {
    await stageVerificationRecord();
    const c = await connect();
    const shown = await preview(c, { changeset: "export-orders-as-built", force: true });
    expect(shown.isError).toBe(true);
    expect(parse(shown).category).toBe("user");
    expect(parse(shown).error).toContain("is a verification record");
    await c.close();

    const c2 = await connect();
    const landed = await commit(c2, { changeset: "export-orders" });
    expect(parse(landed).status).toBe("committed");
  });

  it("is reported by changeset_show and changeset_list with discard as its only action", async () => {
    const id = await stageVerificationRecord();
    const plan = (await new StagingAreaManager(rootPath, await Model.load(rootPath, { lazyLoad: true })).load("export-orders"))!;
    const shown = parse(await changesetShowHandler({ changesetId: id, rootPath, detail: "summary" }));
    expect(shown).toMatchObject({
      purpose: "verification",
      verifies: plan.id,
      scope: { since: "main", codeCommit: "abc1234" },
      actions: ["discard"],
    });
    const listed = parse(await changesetListHandler({ rootPath }));
    expect(listed.changesets[id]).toMatchObject({ purpose: "verification", verifies: plan.id, actions: ["discard"] });
    expect(listed.changesets[plan.id]).toMatchObject({ purpose: "plan", actions: ["commit", "discard"] });
  });

  // #2090: the record was read at another commit than the branch has now: a flag and a warning, nothing held.
  describe("read at another commit than the branch has (#2090)", () => {
    const sh = (args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: rootPath });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString().trim();
    };
    const writeRecord = async (id: string, gitHead: string, extra: Record<string, unknown> = {}) => {
      await mkdir(join(rootPath, ".dr", "analyzers", "extract"), { recursive: true });
      await writeFile(
        join(rootPath, ".dr", "analyzers", "extract", `${id}.json`),
        JSON.stringify({ changesetId: id, changesetName: "export-orders-as-built", gitHead, since: "main", layers: null, createdAt: "2026-12-14T00:00:00.000Z", cards: [], staged: [], ...extra })
      );
    };
    const gitRepo = async () => {
      sh(["init", "-q", "-b", "main"]);
      await writeFile(join(rootPath, "a.txt"), "1\n");
      sh(["add", "a.txt"]);
      sh(["commit", "-qm", "first"]);
      const first = sh(["rev-parse", "HEAD"]);
      sh(["checkout", "-qb", "feature"]);
      await writeFile(join(rootPath, "a.txt"), "2\n");
      sh(["commit", "-qam", "review fix"]);
      return { first, head: sh(["rev-parse", "HEAD"]), base: first };
    };

    it("lists a record read earlier as stale and warns in the landing summary, without holding the landing", async () => {
      const id = await stageVerificationRecord();
      const { first, base } = await gitRepo();
      await writeRecord(id, first, { base });
      const listed = parse(await changesetListHandler({ rootPath }));
      expect(listed.changesets[id].stale).toBe(true);
      expect(listed.more).toContain("export-orders-as-built");
      const c = await connect();
      const result = await commit(c);
      // The plan lands all the same, and the summary names both commits.
      expect(parse(result).status).toBe("committed");
      expect(summaries[0].message).toContain(`was read at ${first.slice(0, 7)} since main (base ${base.slice(0, 7)})`);
      expect(summaries[0].message).toContain("run codebase_extract again");
    });

    it("says nothing for a record read at the branch's head from its base", async () => {
      const id = await stageVerificationRecord();
      const { head, base } = await gitRepo();
      await writeRecord(id, head, { base });
      const listed = parse(await changesetListHandler({ rootPath }));
      expect(listed.changesets[id].stale).toBeUndefined();
      const c = await connect();
      await commit(c);
      expect(summaries[0].message).not.toContain("was read at");
    });
  });
});

describe("changeset_commit validates against the base and the named changeset only", () => {
  it("refuses, without asking, a reference only the active changeset satisfies", async () => {
    const y = "application.applicationservice.y";
    const addY = () =>
      modelAddHandler({ layer: "application", type: "applicationservice", name: "y", attributes: { serviceType: "synchronous" }, rootPath });
    // "bbb" stages x and "x realizes y" but not y; the active "export-orders" stages y.
    await changesetCreateHandler({ name: "bbb", rootPath });
    await modelAddHandler({ layer: "application", type: "applicationfunction", name: "x", rootPath });
    await addY();
    await relationshipAddHandler({ source: "application.applicationfunction.x", predicate: "realizes", target: y, rootPath });
    await changesetUnstageHandler({ elementId: y, keepRelationships: true, rootPath });
    await changesetActivateHandler({ changesetId: "export-orders", rootPath });
    await addY();

    const before = await baseModelText();
    const c = await connect();
    const result = await commit(c, { changeset: "bbb" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(`Relationship target element '${y}' not found`);
    expect(summaries).toHaveLength(0);
    expect(await baseModelText()).toBe(before);
  });
});

const CLAUDE_CODE = { name: "claude-code", version: "2.1.323" };

async function preview(c: Client, args: Record<string, unknown> = {}): Promise<any> {
  return c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "export-orders", rootPath, ...args } });
}

describe("changeset_commit of an empty reconcile", () => {
  const sh = (args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: rootPath });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };

  async function stageEmptyReconcile(uncommitted?: Record<string, string | null>, extra: Record<string, unknown> = {}): Promise<string> {
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const record = await manager.create("reconcile-empty", "Reconcile at HEAD", { kind: "extract" }, { purpose: "reconcile" });
    const dir = join(rootPath, ".dr", "analyzers", "extract");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${record.id}.json`),
      JSON.stringify({ changesetId: record.id, changesetName: record.name, gitHead: sh(["rev-parse", "HEAD"]), since: null, ...(uncommitted ? { uncommitted } : {}), ...extra })
    );
    return record.id;
  }

  beforeEach(async () => {
    sh(["init", "-q"]);
    await writeFile(join(rootPath, ".gitignore"), ".dr/\n");
    sh(["add", ".gitignore"]);
    sh(["commit", "-q", "-m", "init"]);
  });

  it("previews and lands with no staged changes, moving the drift baseline", async () => {
    await stageEmptyReconcile();
    const c = await connect();
    const preview = parse(await c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "reconcile-empty", rootPath } }));
    expect(preview.status).toBe("ready-to-commit");
    expect(preview.summary).toContain("0 changes: records that the model matches the code it read");
    expect(preview.summary).toContain("moves the drift baseline to ");
    const d = await connect();
    const landed = parse(await d.callTool({ name: "changeset_commit", arguments: { changeset: "reconcile-empty", rootPath } }));
    expect(landed.status).toBe("committed");
    expect(landed.reconciled.code_commit).toBe(sh(["rev-parse", "HEAD"]));
    const model = await Model.load(rootPath, { lazyLoad: false });
    expect(model.manifest.reconciled?.code_commit).toBe(sh(["rev-parse", "HEAD"]));
  });

  it("warns to commit the code first when the extraction read uncommitted files, and stamps the commit that holds them", async () => {
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "a.ts"), "export const a = 1;\n");
    const { hashFiles } = await import("../../../src/core/reconciliation.js");
    await stageEmptyReconcile(await hashFiles(rootPath, ["src/a.ts"]));

    const first = await connect();
    const warned = parse(await first.callTool({ name: "changeset_commit_preview", arguments: { changeset: "reconcile-empty", rootPath } }));
    expect(warned.summary).toContain("Commit the code first, then land");
    expect(warned.summary).toContain("src/a.ts");

    sh(["add", "src/a.ts"]);
    sh(["commit", "-q", "-m", "code"]);
    const settled = parse(await first.callTool({ name: "changeset_commit_preview", arguments: { changeset: "reconcile-empty", rootPath } }));
    expect(settled.summary).not.toContain("Commit the code first");

    const d = await connect();
    const landed = parse(await d.callTool({ name: "changeset_commit", arguments: { changeset: "reconcile-empty", rootPath } }));
    expect(landed.status).toBe("committed");
    // The extraction read the commit before; the code is in this one.
    expect(landed.reconciled.code_commit).toBe(sh(["rev-parse", "HEAD"]));
  });

  it("does not land empty when the run left cards, was limited to layers, or the code moved past what it read", async () => {
    const c = await connect();
    const preview = async () => parse(await c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "reconcile-empty", rootPath } }));

    await stageEmptyReconcile(undefined, { cards: [{ cardId: "x" }], candidateDeletes: ["a"] });
    const held = await preview();
    expect(held.status).toBe("nothing-to-commit");
    expect(held.note).toContain("1 card(s) undecided and 1 candidate delete(s)");
  });

  it("limited to layers: nothing to commit, since it says nothing about the rest", async () => {
    await stageEmptyReconcile(undefined, { layers: ["api"] });
    const c = await connect();
    const held = parse(await c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "reconcile-empty", rootPath } }));
    expect(held.status).toBe("nothing-to-commit");
    expect(held.note).toContain("limited to api");
  });

  it("keeps the extraction's commit when other code arrived with the committed files, or a file was edited after the index", async () => {
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "a.ts"), "export const a = 1;\n");
    const { hashFiles, UNREAD_EDIT } = await import("../../../src/core/reconciliation.js");
    const readAt = sh(["rev-parse", "HEAD"]);
    await stageEmptyReconcile({ ...(await hashFiles(rootPath, ["src/a.ts"])), "src/b.ts": UNREAD_EDIT });
    await writeFile(join(rootPath, "src", "b.ts"), "export const b = 1;\n");
    await writeFile(join(rootPath, "src", "c.ts"), "export const c = 1;\n");
    sh(["add", "src"]);
    sh(["commit", "-q", "-m", "code"]);
    const d = await connect();
    const landed = parse(await d.callTool({ name: "changeset_commit", arguments: { changeset: "reconcile-empty", rootPath } }));
    expect(landed.status).toBe("committed");
    // b.ts was edited after the index (never settles) and c.ts was never read: the stamp stays put.
    expect(landed.reconciled.code_commit).toBe(readAt);
    expect(landed.warnings.join(" ")).toContain("Commit the code first");
  });
});
