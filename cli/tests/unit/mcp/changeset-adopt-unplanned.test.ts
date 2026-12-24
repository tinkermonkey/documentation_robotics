/**
 * changeset_adopt_unplanned (#2064, #2304): takes the as-built changeset's unplanned elements and links
 * into the plan in one call; previews without confirm; filters by files, types, layers and ids.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { selectUnplanned } from "../../../src/mcp/tools/changeset-adopt-unplanned.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";

describe("changeset_adopt_unplanned (#2064)", () => {
  let rootPath: string;
  let client: Client;

  const text = (result: any) =>
    result.content.map((c: any) => c.text).join("\n");
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { rootPath, ...args } });
  const fn = (name: string, file: string, description?: string) =>
    modelAddHandler({
      layer: "application",
      type: "applicationfunction",
      name,
      description,
      sourceFile: file,
      sourceSymbol: name,
      sourceProvenance: "extracted",
      rootPath
    });

  beforeEach(async () => {
    clearModelCache();
    rootPath = join(
      tmpdir(),
      `dr-adopt-unplanned-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(join(rootPath, "src", "orders"), { recursive: true });
    await writeFile(
      join(rootPath, "src", "orders", "a.ts"),
      "export function createOrder() {}\nexport function listOrders() {}\n"
    );
    await writeFile(
      join(rootPath, "src", "b.ts"),
      "export function other() {}\n"
    );
    await Model.init(rootPath, { name: "Adopt Unplanned", version: "0.1.0" });
    await changesetCreateHandler({
      name: "plan",
      description: "The plan",
      rootPath
    });
    await fn("createOrder", "src/orders/a.ts");
    // The as-built record: what extraction would stage.
    await changesetCreateHandler({
      name: "built",
      description: "As built",
      rootPath
    });
    await fn("createOrder", "src/orders/a.ts");
    await fn(
      "listOrders",
      "src/orders/a.ts",
      "Lists orders. The comment was cut off mid-sent..."
    );
    await fn("other", "src/b.ts");
    await relationshipAddHandler({
      source: "application.applicationfunction.list-orders",
      predicate: "flows-to",
      target: "application.applicationfunction.create-order",
      rootPath
    });
    await relationshipAddHandler({
      source: "application.applicationfunction.other",
      predicate: "flows-to",
      target: "application.applicationfunction.list-orders",
      rootPath
    });
    const server = new McpServer({ name: "dr-test", version: "0.0.0" });
    new McpToolRegistry().registerAll(server);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client(
      { name: "test-client", version: "0.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  });

  it("previews without confirm and stages nothing", async () => {
    const result = await call("changeset_adopt_unplanned", {
      changeset: "plan",
      against: "built"
    });
    expect(result.isError).toBeFalsy();
    const said = JSON.parse(text(result));
    expect(said.staged).toBe(false);
    expect(said.counts).toMatchObject({ elements: 2, relationships: 2 });
    expect(said.checkDescriptions.ids).toEqual([
      "application.applicationfunction.list-orders"
    ]);
    const shown = JSON.parse(
      text(await call("changeset_show", { changeset: "plan" }))
    );
    expect(JSON.stringify(shown)).not.toContain("list-orders");
  });

  it("pages a large preview by bytes within 15 KB, with the exact call for the next page, and confirm takes every one (#2589)", async () => {
    // The build added many elements with long names (test sketches named for their suites, say).
    const elements = Array.from({ length: 120 }, (_, i) => ({
      layer: "application",
      type: "applicationfunction",
      name: `handleAVeryLongOperationNameThatATestSuiteMightGiveItsCaseNumber${i}`,
      sourceFile: `src/generated/a-rather-long-folder-name/for-the-file-${i}.ts`,
      sourceSymbol: `handleAVeryLongOperationNameThatATestSuiteMightGiveItsCaseNumber${i}`,
      sourceProvenance: "extracted"
    }));
    const added = await modelAddHandler({ elements, rootPath } as any);
    expect(added.isError).toBeFalsy();
    const first = await call("changeset_adopt_unplanned", { changeset: "plan", against: "built" });
    expect(Buffer.byteLength(text(first), "utf-8")).toBeLessThanOrEqual(15 * 1024);
    const page = JSON.parse(text(first));
    expect(page.counts.elements).toBe(122);
    expect(page.page.total).toBe(122);
    expect(page.page.nextOffset).toBe(page.elements.length);
    // more names the next page as a call written out whole: follow it until the last page.
    const seen = new Set<string>(page.elements.map((e: any) => e.id));
    let more: string | undefined = page.more;
    while (more) {
      const call0 = /next page: changeset_adopt_unplanned (\{.*\}) \(a preview/.exec(more);
      expect(call0).not.toBeNull();
      const args = JSON.parse(call0![1]);
      expect(args).toMatchObject({ changeset: "plan", against: "built" });
      expect(args.confirm).toBeUndefined();
      const next = await call("changeset_adopt_unplanned", args);
      expect(Buffer.byteLength(text(next), "utf-8")).toBeLessThanOrEqual(15 * 1024);
      const nextPage = JSON.parse(text(next));
      for (const e of nextPage.elements) {
        expect(seen.has(e.id)).toBe(false);
        seen.add(e.id);
      }
      more = nextPage.more;
    }
    expect(seen.size).toBe(122);
    // A limit is taken as given.
    expect(JSON.parse(text(await call("changeset_adopt_unplanned", { changeset: "plan", against: "built", limit: 3 }))).elements).toHaveLength(3);
    // confirm stages every element the filters pick, whatever page was read.
    const staged = JSON.parse(text(await call("changeset_adopt_unplanned", { changeset: "plan", against: "built", confirm: true, offset: 50 })));
    expect(staged.staged).toBe(true);
    expect(staged.results.elements.counts.staged).toBe(122);
  });

  it("pages the deletes after the elements, within 15 KB, so a build that deleted many elements still reads a page at a time (#2589)", async () => {
    // Many elements in the base model, which the build deleted and the plan keeps.
    const names = Array.from({ length: 150 }, (_, i) => `handleAVeryLongOperationNameThatTheBuildRemovedFromTheCodebase${i}`);
    expect((await call("changeset_deactivate", {})).isError).toBeFalsy();
    const added = await call("model_add", {
      elements: names.map((name) => ({ layer: "application", type: "applicationfunction", name })),
      verbose: true
    });
    expect(added.isError).toBeFalsy();
    expect((await call("changeset_activate", { changeset: "built" })).isError).toBeFalsy();
    const ids: string[] = JSON.parse(text(added)).elements.results.map((r: any) => r.id);
    expect(ids).toHaveLength(150);
    const deleted = await call("model_delete", { ids, force: true });
    expect(deleted.isError).toBeFalsy();
    const seen = new Set<string>();
    let args: Record<string, unknown> | undefined = { changeset: "plan", against: "built", deletes: true };
    while (args) {
      const answer = await call("changeset_adopt_unplanned", args);
      expect(answer.isError).toBeFalsy();
      expect(Buffer.byteLength(text(answer), "utf-8")).toBeLessThanOrEqual(15 * 1024);
      const page = JSON.parse(text(answer));
      expect(page.counts.deletes).toBe(150);
      for (const id of page.deletes ?? []) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
      const next = page.more && /next page: changeset_adopt_unplanned (\{.*\}) \(a preview/.exec(page.more);
      args = next ? JSON.parse(next[1]) : undefined;
    }
    expect(seen.size).toBe(150);
  }, 30_000);

  it("with confirm stages the elements and links into the plan and activates it", async () => {
    const said = JSON.parse(
      text(
        await call("changeset_adopt_unplanned", {
          changeset: "plan",
          against: "built",
          confirm: true
        })
      )
    );
    expect(said.staged).toBe(true);
    expect(said.activeChangeset).toBe("plan");
    expect(said.results.elements.counts.staged).toBe(2);
    expect(said.results.relationships.counts.staged).toBe(2);
    const shown = text(await call("changeset_show", { changeset: "plan" }));
    expect(shown).toContain("list-orders");
    expect(shown).toContain("other");
  });

  it("files narrows the elements, and a link goes only with the elements taken", async () => {
    const said = JSON.parse(
      text(
        await call("changeset_adopt_unplanned", {
          changeset: "plan",
          against: "built",
          files: ["src/orders"],
          confirm: true
        })
      )
    );
    expect(said.counts).toMatchObject({ elements: 1, relationships: 1 });
    expect(said.counts.leftOut.elements).toBe(1);
    // The link the left-out element carries (its takeBuilt, sent once: #2370) is left with it.
    expect(said.counts.leftOut.relationships).toBeGreaterThanOrEqual(1);
    expect(
      text(await call("changeset_show", { changeset: "plan" }))
    ).not.toContain("application.applicationfunction.other");
  });

  it("takes a link to a base element the build also updated, and counts the updated one as left out", () => {
    const add = (name: string) => ({
      field: "element",
      tool: "model_add",
      arguments: {
        layer: "application",
        type: "applicationfunction",
        name,
        sourceFile: "src/x.ts"
      }
    });
    const link = {
      field: "relationship",
      tool: "relationship_add",
      arguments: {
        source: "application.applicationcomponent.cli",
        predicate: "composes",
        target: "application.applicationfunction.new-fn"
      }
    };
    const elements = [
      {
        id: "application.applicationfunction.new-fn",
        layer: "application",
        type: "applicationfunction",
        name: "newFn",
        change: "added",
        takeBuilt: [add("newFn"), link]
      },
      {
        id: "application.applicationcomponent.cli",
        layer: "application",
        type: "applicationcomponent",
        name: "cli",
        change: "updated"
      }
    ] as any;
    const picked = selectUnplanned(elements, [], {});
    expect(picked.elements).toHaveLength(1);
    expect(picked.relationships).toHaveLength(1);
    expect(picked.leftOut.updated).toBe(1);
  });

  it("says so when the filters pick nothing", async () => {
    const said = JSON.parse(
      text(
        await call("changeset_adopt_unplanned", {
          changeset: "plan",
          against: "built",
          types: ["nothing"],
          confirm: true
        })
      )
    );
    expect(said.staged).toBe(false);
    expect(said.next).toContain("Nothing to take");
  });

  it("needs against when the plan has no as-built record, and names codebase_extract", async () => {
    const result = await call("changeset_adopt_unplanned", {
      changeset: "plan"
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("against");
    expect(text(result)).toContain("codebase_extract");
  });

  it("with no against takes from the plan's only as-built record, and says so (#2297)", async () => {
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = await manager.load("plan");
    await manager.declarePurpose("built", { purpose: "verification", verifies: plan!.id! });
    clearModelCache();
    const result = await call("changeset_adopt_unplanned", {
      changeset: "plan"
    });
    expect(result.isError).toBeFalsy();
    const said = JSON.parse(text(result));
    expect(said.counts).toMatchObject({ elements: 2, relationships: 2 });
    expect(said.notes[0]).toContain("only staged as-built record, 'built'");
  });
});
