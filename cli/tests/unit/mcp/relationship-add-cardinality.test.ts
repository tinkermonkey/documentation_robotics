/**
 * relationship_add refuses, at staging time, a link that takes a slot the spec's cardinality limits
 * (#1563): `composes` into a UX action component allows one parent, and a second one used to be
 * accepted and caught only by changeset_commit_preview.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { cardinalityConflict } from "../../../src/core/relationship-staging.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler, relationshipDeleteHandler } from "../../../src/mcp/tools/relationship-tools.js";

const parse = (result: any) => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const LIST = "ux.view.proposal-list";
const DETAIL = "ux.view.proposal-detail";
const ACTION = "ux.actioncomponent.accept-button";
const compose = (source: string) => ({ source, predicate: "composes", target: ACTION });

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-cardinality-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Cardinality Test Model", version: "0.1.0" });
  parse(await changesetCreateHandler({ name: "plan", rootPath }));
  const added = parse(
    await modelAddHandler({
      verbose: true,
      elements: [
        { layer: "ux", type: "view", name: "proposal-list", attributes: { type: "page" } },
        { layer: "ux", type: "view", name: "proposal-detail", attributes: { type: "page" } },
        { layer: "ux", type: "actioncomponent", name: "accept-button", attributes: { type: "button" } },
      ],
      rootPath,
    } as any)
  );
  expect(added.elements.counts).toEqual({ staged: 3 });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const addAll = async (relationships: any[]) =>
  parse(await relationshipAddHandler({ relationships, verbose: true, rootPath } as any)).results;

describe("relationship_add cardinality at staging (#1563)", () => {
  it("refuses a second composes parent and names the first, with what to do instead", async () => {
    expect((await addAll([compose(LIST)]))[0].status).toBe("staged");
    const [second] = await addAll([compose(DETAIL)]);
    expect(second.status).toBe("invalid");
    expect(second.reason).toContain(`${ACTION} already has a "composes" parent, ${LIST}`);
    expect(second.suggestions.join("\n")).toContain(`relationship_delete ${LIST} --[composes]--> ${ACTION}`);
  });

  it("refuses the second of two in one call, saying so", async () => {
    const [first, second] = await addAll([compose(LIST), compose(DETAIL)]);
    expect(first.status).toBe("staged");
    expect(second.status).toBe("invalid");
    expect(second.reason).toContain("earlier in this call");
  });

  it("takes the second once the first is deleted", async () => {
    await addAll([compose(LIST)]);
    parse(await relationshipDeleteHandler({ ...compose(LIST), rootPath } as any));
    expect((await addAll([compose(DETAIL)]))[0].status).toBe("staged");
  });

  it("reports the same link again as unchanged, not as a second parent", async () => {
    await addAll([compose(LIST)]);
    expect((await addAll([compose(LIST)]))[0].status).toBe("unchanged");
  });
});

describe("cardinalityConflict", () => {
  const live = [{ source: LIST, predicate: "composes", target: ACTION }];
  it("one-to-many: a target takes one, from another source", () => {
    expect(cardinalityConflict("one-to-many", compose(DETAIL), live)).toEqual({ holder: live[0], end: "target" });
  });
  it("is not a second one when the same link, another predicate, or the same pair", () => {
    expect(cardinalityConflict("one-to-many", compose(LIST), live)).toBeUndefined();
    expect(cardinalityConflict("one-to-many", { ...compose(DETAIL), predicate: "references" }, live)).toBeUndefined();
  });
  it("many-to-one limits the source, many-to-many nothing", () => {
    const other = { source: LIST, predicate: "composes", target: "ux.actioncomponent.other" };
    expect(cardinalityConflict("many-to-one", compose(LIST), [other])).toEqual({ holder: other, end: "source" });
    expect(cardinalityConflict("one-to-many", compose(LIST), [other])).toBeUndefined();
    expect(cardinalityConflict("many-to-many", compose(DETAIL), live)).toBeUndefined();
  });
});
