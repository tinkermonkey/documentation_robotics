/**
 * model_add batches with a name too long for an id (#2081): the id is cut at a word and ends with a
 * hash, and a relationship in the same batch that names the id its name derives, uncut, reads as the
 * element the call added.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { deriveElementId } from "../../../src/utils/id-generator.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

function parse(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

let rootPath: string;
const add = async (args: Record<string, unknown>) =>
  parse(await modelAddHandler({ ...(args as any), rootPath, detail: "full" }));

const LONG_NAME =
  "Measures how far the documentation robotics model has drifted from the code it describes by counting the commits and files " +
  "that touched model relevant paths since the last reconciling landing and comparing them with the threshold";
const derived = deriveElementId(
  "application",
  "applicationfunction",
  LONG_NAME
);
const fn = (name: string) => ({
  layer: "application",
  type: "applicationfunction",
  name
});

beforeEach(async () => {
  clearModelCache();
  rootPath = join(
    tmpdir(),
    `dr-mcp-long-name-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, {
    name: "Long Name Test Model",
    version: "0.1.0"
  });
  parse(await changesetCreateHandler({ name: "plan", rootPath }));
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("deriveElementId: the id a long name is cut from (#2081)", () => {
  it("gives the shortened id and the uncut one, and only for a name that was cut", () => {
    expect(derived.id).not.toBe(derived.uncutId);
    expect(derived.uncutId!.length).toBeGreaterThan(derived.id.length);
    expect(derived.id).toMatch(/-[0-9a-f]{8}$/);
    expect(
      derived.uncutId!.startsWith(
        "application.applicationfunction.measures-how-far"
      )
    ).toBe(true);
    expect(
      deriveElementId("application", "applicationfunction", "Short name")
        .uncutId
    ).toBeUndefined();
  });
});

describe("model_add: a relationship naming a long name's untruncated id (#2081)", () => {
  it("links the shortened id the call gave the element, with a note saying how it was read", async () => {
    const result = await add({
      elements: [fn(LONG_NAME), fn("caller")],
      relationships: [
        {
          source: "application.applicationfunction.caller",
          predicate: "depends-on",
          target: derived.uncutId
        },
        // The shortened id itself still binds as an exact id, with no note.
        {
          source: derived.id,
          predicate: "depends-on",
          target: "application.applicationfunction.caller"
        }
      ]
    });

    expect(result.elements.counts).toEqual({ staged: 2 });
    const rels = result.relationships.results;
    expect(rels.map((r: any) => r.status)).toEqual(["staged", "staged"]);
    expect(rels[0]).toMatchObject({
      target: derived.id,
      readAs: { [derived.uncutId!]: derived.id }
    });
    expect(rels[0].notes).toEqual([
      `Target ${derived.uncutId} read as ${derived.id}, which this call adds (its id is shortened)`
    ]);
    expect(rels[1].notes).toBeUndefined();
  });

  it("does not read the untruncated id as an element the call did not add", async () => {
    const result = await add({
      elements: [fn("caller")],
      relationships: [
        {
          source: "application.applicationfunction.caller",
          predicate: "depends-on",
          target: derived.uncutId
        }
      ]
    });
    expect(result.relationships.results[0]).toMatchObject({
      status: "invalid"
    });
    expect(result.relationships.results[0].reason).toContain("not found");
  });
});

describe("model_add: a long name's untruncated id when the batch refused the element (#2048, #2081)", () => {
  const long = (description: string) => ({ ...fn(LONG_NAME), description });
  const CALLER = "application.applicationfunction.caller";

  it("reports a link by the untruncated id as it does one by the shortened id when the batch sends the name twice with other content", async () => {
    const result = await add({
      elements: [fn("caller"), long("one"), long("two")],
      relationships: [
        { source: CALLER, predicate: "depends-on", target: derived.id },
        { source: CALLER, predicate: "depends-on", target: derived.uncutId }
      ]
    });
    expect(result.elements.counts).toEqual({ staged: 2, invalid: 1 });
    const rels = result.relationships.results;
    expect(rels.map((r: any) => r.status)).toEqual(["invalid", "invalid"]);
    expect(rels[1].reason).toContain(
      "which this call sent again with another description"
    );
    expect(rels[1].reason).not.toContain("read as");
  });

  it("reports a link by the untruncated id when the model holds the element and the batch sends it with other content", async () => {
    await add({ elements: [long("one")] });
    const result = await add({
      elements: [fn("caller"), long("two")],
      relationships: [
        { source: CALLER, predicate: "depends-on", target: derived.uncutId }
      ]
    });
    expect(result.elements.results[1]).toMatchObject({ status: "invalid" });
    expect(result.relationships.results[0]).toMatchObject({
      status: "invalid"
    });
    expect(result.relationships.results[0].reason).toContain("did not add");
    expect(result.relationships.results[0].reason).not.toContain("not found");
  });
});
