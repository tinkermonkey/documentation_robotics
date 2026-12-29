/**
 * Renaming an element that a changeset this one depends on stages (#2750): only the new id lands,
 * with the element's links, whether the two land in one call or one at a time, and undoing the
 * rename leaves nothing staged.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const fn = (name: string) => `application.applicationfunction.${name}`;
const HELPER = fn("helper");
const CALLER = fn("caller");

let rootPath: string;
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result: any = await client.callTool({ name, arguments: { rootPath, ...args } });
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

const add = (name: string, extra: Record<string, unknown> = {}) =>
  call("model_add", { layer: "application", type: "applicationfunction", name, ...extra });
const link = (source: string, target: string) => call("relationship_add", { source, predicate: "depends-on", target });
const rename = (from: string, name: string, extra: Record<string, unknown> = {}) =>
  call("model_update", { id: fn(from), name, renameId: true, ...extra });
const land = (...changesets: string[]) => call("changeset_commit", { changesets });

/** What a changeset stages, one line per change without its sequence number. */
async function staged(changeset: string): Promise<string[]> {
  const { changes } = await call("changeset_show", { changeset, detail: "full" });
  return changes
    .map(({ type, elementId }: any) => `${type} ${elementId.replace("::depends-on::", " > ")}`)
    .sort();
}

/** The base model read fresh from disk: its function ids, and its links as `source > target`. */
async function landed(): Promise<{ ids: string[]; links: string[]; model: Model }> {
  clearModelCache();
  const model = await Model.load(rootPath, { lazyLoad: false });
  const layer = await model.getBaseLayer("application");
  return {
    ids: (layer?.listElements() ?? []).map((e) => e.path!).sort(),
    links: model.getBaseRelationships().map((r) => `${r.source} > ${r.target}`).sort(),
    model,
  };
}

const linksOf = (name: string) => [`${CALLER} > ${fn(name)}`, `${fn(name)} > ${HELPER}`].sort();

/** Changeset "one" stages `aa` with a link each way; "two" depends on it and is active. */
async function planTwoOnOne(): Promise<void> {
  await call("changeset_create", { name: "one" });
  await add("aa", { description: "What it does", sourceFile: "src/aa.ts" });
  await link(fn("aa"), HELPER);
  await link(CALLER, fn("aa"));
  await call("changeset_create", { name: "two", dependsOn: ["one"] });
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-rename-dependency-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Rename Dependency Test Model", version: "0.1.0" });
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  await add("helper");
  await add("caller");
});

afterEach(async () => {
  await client.close();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("renaming a dependency's element (#2750)", () => {
  it("lands only the new id, with the element's links, when both land in one call", async () => {
    await planTwoOnOne();
    const result = await rename("aa", "bb");
    expect(result).toMatchObject({ id: fn("bb"), renamedFrom: fn("aa"), relationshipsMoved: 2 });
    expect(await staged("two")).toEqual(
      [
        `add ${fn("bb")}`,
        `delete ${fn("aa")}`,
        ...linksOf("aa").map((l) => `relationship-delete ${l}`),
        ...linksOf("bb").map((l) => `relationship-add ${l}`),
      ].sort()
    );
    // What the plan shows before anything lands is what will.
    await expect(call("model_show", { id: fn("aa") })).rejects.toThrow("not found");
    const shown = await call("model_show", { id: fn("bb") });
    expect(shown.relationships.outgoing.map((r: any) => r.target)).toEqual([HELPER]);
    expect(shown.relationships.incoming.map((r: any) => r.source)).toEqual([CALLER]);
    await land("one", "two");
    const { ids, links, model } = await landed();
    expect(ids).toEqual([fn("bb"), CALLER, HELPER]);
    expect(links).toEqual(linksOf("bb"));
    expect(model.getElementById(fn("bb"))).toMatchObject({ name: "bb", description: "What it does" });
    expect(model.getElementById(fn("bb"))!.getSourceReference()?.locations?.[0]?.file).toBe("src/aa.ts");
  });

  it("does the same with newId and the name left as it was", async () => {
    await planTwoOnOne();
    await call("model_update", { id: fn("aa"), newId: fn("bb") });
    await land("one", "two");
    const { ids, links } = await landed();
    expect(ids).toEqual([fn("bb"), CALLER, HELPER]);
    expect(links).toEqual(linksOf("bb"));
  });

  it("landing the two one at a time finds the element as the rename recorded it: no overlap to report", async () => {
    await planTwoOnOne();
    await rename("aa", "bb");
    await land("one");
    expect((await landed()).ids).toEqual([fn("aa"), CALLER, HELPER]);
    const { drift } = await call("changeset_brief", { changeset: "two", sections: ["drift"], detail: "full" });
    expect(drift.overlapping.elements).toEqual([]);
    expect(drift.overlapping.relationships).toEqual([]);
    const preview = await call("changeset_commit_preview", { changeset: "two" });
    expect(preview.summary).toContain("Nothing this changeset stages overlaps it");
    await land("two");
    const { ids, links } = await landed();
    expect(ids).toEqual([fn("bb"), CALLER, HELPER]);
    expect(links).toEqual(linksOf("bb"));
  });

  it("the delete records the element as the dependency leaves it, not with the new name", async () => {
    await planTwoOnOne();
    await rename("aa", "bb", { description: "Something else" });
    const { changes } = await call("changeset_show", { changeset: "two", detail: "full", operations: ["delete"] });
    expect(changes[0].before).toMatchObject({ path: fn("aa"), name: "aa", description: "What it does" });
  });

  it("renaming back leaves nothing staged, and the dependency's links land", async () => {
    await planTwoOnOne();
    await rename("aa", "bb");
    expect(await rename("bb", "aa")).toMatchObject({ id: fn("aa"), restored: true });
    expect(await staged("two")).toEqual([]);
    await land("one", "two");
    const { ids, links } = await landed();
    expect(ids).toEqual([fn("aa"), CALLER, HELPER]);
    expect(links).toEqual(linksOf("aa"));
  });

  it("renaming back with another field changed leaves that one update", async () => {
    await planTwoOnOne();
    await rename("aa", "bb");
    await rename("bb", "aa", { description: "Something else" });
    expect(await staged("two")).toEqual([`update ${fn("aa")}`]);
    await land("one", "two");
    const { links, model } = await landed();
    expect(model.getElementById(fn("aa"))!.description).toBe("Something else");
    expect(links).toEqual(linksOf("aa"));
  });

  it("an edit this changeset made to the dependency's element goes with the rename, and stays when it is undone", async () => {
    await planTwoOnOne();
    await call("model_update", { id: fn("aa"), description: "Edited by two" });
    await rename("aa", "bb");
    await rename("bb", "aa");
    expect(await staged("two")).toEqual([`update ${fn("aa")}`]);
    await rename("aa", "dd");
    await land("one");
    await land("two");
    const { ids, links, model } = await landed();
    expect(ids).toEqual([CALLER, fn("dd"), HELPER]);
    expect(links).toEqual(linksOf("dd"));
    expect(model.getElementById(fn("dd"))!.description).toBe("Edited by two");
  });

  it("renaming back and then again lands only the last id", async () => {
    await planTwoOnOne();
    await rename("aa", "bb");
    await rename("bb", "aa");
    await rename("aa", "dd");
    await land("one", "two");
    const { ids, links } = await landed();
    expect(ids).toEqual([CALLER, fn("dd"), HELPER]);
    expect(links).toEqual(linksOf("dd"));
  });

  it("renaming twice lands only the last id", async () => {
    await planTwoOnOne();
    await rename("aa", "bb");
    await rename("bb", "dd");
    await land("one", "two");
    const { ids, links } = await landed();
    expect(ids).toEqual([CALLER, fn("dd"), HELPER]);
    expect(links).toEqual(linksOf("dd"));
  });

  it("reaches through a dependency's own dependency, and a rename it made", async () => {
    await planTwoOnOne();
    await rename("aa", "bb");
    await call("changeset_create", { name: "three", dependsOn: ["two"] });
    await rename("bb", "dd");
    expect(await staged("three")).toContain(`delete ${fn("bb")}`);
    expect(await staged("three")).not.toContain(`delete ${fn("aa")}`);
    await land("one", "two", "three");
    const { ids, links } = await landed();
    expect(ids).toEqual([CALLER, fn("dd"), HELPER]);
    expect(links).toEqual(linksOf("dd"));
  });

  it("an element of the base the dependency updates is deleted as the dependency leaves it", async () => {
    await call("changeset_create", { name: "one" });
    await call("model_update", { id: HELPER, description: "Edited by one" });
    await call("changeset_create", { name: "two", dependsOn: ["one"] });
    await rename("helper", "bb");
    await land("one");
    const { drift } = await call("changeset_brief", { changeset: "two", sections: ["drift"], detail: "full" });
    expect(drift.overlapping.elements).toEqual([]);
    await land("two");
    const { ids, model } = await landed();
    expect(ids).toEqual([fn("bb"), CALLER]);
    expect(model.getElementById(fn("bb"))!.description).toBe("Edited by one");
  });

  it("a name both changesets change is no conflict when this one renames after the dependency", async () => {
    await call("changeset_create", { name: "one" });
    await call("model_update", { id: HELPER, name: "assistant" });
    await call("changeset_create", { name: "two", dependsOn: ["one"] });
    await rename("helper", "bb");
    await land("one", "two");
    const { ids, model } = await landed();
    expect(ids).toEqual([fn("bb"), CALLER]);
    expect(model.getElementById(fn("bb"))!.name).toBe("bb");
  });

  it("moves the links this changeset staged itself, and leaves out the ones it removed", async () => {
    await planTwoOnOne();
    await add("extra");
    await link(fn("aa"), fn("extra"));
    await call("relationship_delete", { source: CALLER, predicate: "depends-on", target: fn("aa") });
    await rename("aa", "bb");
    const expected = [`${fn("bb")} > ${fn("extra")}`, `${fn("bb")} > ${HELPER}`];
    await land("one", "two");
    const { ids, links } = await landed();
    expect(ids).toEqual([fn("bb"), CALLER, fn("extra"), HELPER]);
    expect(links).toEqual(expected);
  });

  it("an element the changeset adds under an id its dependency deletes is only re-staged", async () => {
    await call("changeset_create", { name: "one" });
    await call("model_delete", { id: HELPER });
    await call("changeset_create", { name: "two", dependsOn: ["one"] });
    await add("helper");
    await rename("helper", "bb");
    expect(await staged("two")).toEqual([`add ${fn("bb")}`]);
  });
});
