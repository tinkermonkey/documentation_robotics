/**
 * model_update's descriptionPatch changes part of a description without the rest being sent (#2442).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelShowHandler } from "../../../src/mcp/tools/model-show.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

const ID = "application.applicationservice.shell";
const DESCRIPTION = "Lays out the shell. Retries twice.\nThe header stays on top. The footer stays below.";

let rootPath: string;

const parse = (result: any) => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const errorOf = (result: any) => {
  expect(result.isError).toBe(true);
  return result.content[0].text as string;
};
const update = async (args: Record<string, unknown>) => modelUpdateHandler({ id: ID, ...args, rootPath } as any);
const description = async () => {
  clearModelCache();
  return parse(await modelShowHandler({ id: ID, rootPath } as any)).element.description as string | undefined;
};

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-description-patch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Description Patch", version: "0.1.0" });
  parse(
    await modelAddHandler({ layer: "application", type: "applicationservice", name: "shell", description: DESCRIPTION, attributes: { serviceType: "synchronous" }, rootPath } as any)
  );
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("model_update descriptionPatch (#2442)", () => {
  for (const staged of [false, true]) {
    it(`replaces passages and appends, keeping the rest (${staged ? "staged" : "written"})`, async () => {
      if (staged) parse(await changesetCreateHandler({ name: "plan", rootPath }));
      const result = parse(
        await update({
          descriptionPatch: [
            { oldText: "Retries twice.", newText: "Retries once." },
            { oldText: " The footer stays below.", newText: "" },
            { append: " Costs $1 & more." },
          ],
        })
      );
      expect(result.changedFields).toContain("description");
      expect(await description()).toBe("Lays out the shell. Retries once.\nThe header stays on top. Costs $1 & more.");
    });
  }

  it("patches the description the plan already changed", async () => {
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await update({ descriptionPatch: [{ oldText: "twice", newText: "once" }] }));
    parse(await update({ descriptionPatch: [{ oldText: "Retries once", newText: "Never retries" }] }));
    expect(await description()).toStartWith("Lays out the shell. Never retries.");
  });

  it("keeps what an update removed out of the plan, through a second edit and the landing", async () => {
    parse(await update({ attributePatch: { documentation: "old notes" } }));
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    parse(await update({ description: "", attributePatch: { documentation: null } }));
    expect(await description()).toBeFalsy();
    parse(await update({ name: "Shell" }));
    expect(await description()).toBeFalsy();
    parse(await update({ descriptionPatch: [{ append: "New." }] }));
    expect(await description()).toBe("New.");
    parse(await update({ description: "" }));

    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(rootPath, model);
    await manager.commit(model, (await manager.getActive())!.id!, { validate: true });
    clearModelCache();
    const element = (await Model.load(rootPath, { lazyLoad: false })).getElementById(ID)!;
    expect(element.description).toBeFalsy();
    expect(element.attributes).toEqual({ serviceType: "synchronous" });
  });

  it("refuses the whole update when one edit cannot apply, saying why", async () => {
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    for (const [edit, why] of [
      [{ oldText: "Retries thrice.", newText: "x" }, "oldText is not in the description"],
      [{ oldText: "stays", newText: "sits" }, "oldText occurs 2 times"],
      [{ oldText: "Retries" }, "takes oldText with newText, or append alone"],
      [{ append: " a", newText: "b" }, "takes oldText with newText, or append alone"],
    ] as const) {
      const text = errorOf(await update({ name: "Renamed", descriptionPatch: [{ append: " Added." }, edit] }));
      expect(text).toContain(why);
      expect(text).toContain("descriptionPatch[1]");
    }
    expect(await description()).toBe(DESCRIPTION);
  });

  it("is refused beside description", async () => {
    expect(errorOf(await update({ description: "new", descriptionPatch: [{ append: "x" }] }))).toContain("not both");
  });

  it("writes nothing twice when sent again: an append, or a newText that holds its oldText", async () => {
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const descriptionPatch = [{ oldText: "Retries twice.", newText: "Retries twice. Then stops." }, { append: " The end." }];
    parse(await update({ descriptionPatch }));
    const once = await description();
    expect(parse(await update({ descriptionPatch })).status).toBe("unchanged");
    expect(await description()).toBe(once!);
  });

  it("says a replacement may have landed when oldText is gone and newText is there", async () => {
    const descriptionPatch = [{ oldText: "twice", newText: "once" }];
    parse(await update({ descriptionPatch }));
    expect(errorOf(await update({ descriptionPatch }))).toContain("if this edit landed earlier");
  });

  it("takes a patch per item of a list, two on one element applying in order", async () => {
    parse(await changesetCreateHandler({ name: "plan", rootPath }));
    const result = parse(
      await modelUpdateHandler({
        updates: [
          { id: ID, descriptionPatch: [{ oldText: "twice", newText: "once" }] },
          { id: ID, descriptionPatch: [{ oldText: "Retries once", newText: "Retries never" }] },
          { id: ID, descriptionPatch: [{ oldText: "no such text", newText: "x" }] },
        ],
        rootPath,
      } as any)
    );
    expect(result.counts).toEqual({ staged: 2, invalid: 1 });
    expect(await description()).toStartWith("Lays out the shell. Retries never.");
  });
});
