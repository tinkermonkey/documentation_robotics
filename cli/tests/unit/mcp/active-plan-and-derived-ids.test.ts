/**
 * changeset_commit_preview and changeset_show default to the active changeset (#2071), and model_add
 * takes an id only when it is the id the name derives (#2333).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler, changesetCommitPreviewHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { modelAddHandler, modelAddTool } from "../../../src/mcp/tools/model-add.js";

let rootPath: string;

const GOAL_ATTRIBUTES = { priority: "high" };

const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-active-plan-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Active Plan Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function stagePlan(name: string): Promise<void> {
  await changesetCreateHandler({ name, description: "A plan", rootPath });
  parse(await modelAddHandler({ layer: "motivation", type: "goal", name: "Faster Checkout", attributes: GOAL_ATTRIBUTES, rootPath }));
}

describe("changeset_commit_preview and changeset_show default to the active changeset (#2071)", () => {
  it("previews the active changeset when none is named", async () => {
    await stagePlan("the-plan");
    const preview = parse(await changesetCommitPreviewHandler({ rootPath } as never));
    expect(preview.name).toBe("the-plan");
    expect(preview.status).toBe("ready-to-commit");
  });

  it("an explicit changeset still wins over the active one", async () => {
    await stagePlan("first-plan");
    await changesetCreateHandler({ name: "second-plan", description: "Another", rootPath });
    const preview = parse(await changesetCommitPreviewHandler({ changeset: "first-plan", rootPath }));
    expect(preview.name).toBe("first-plan");
  });

  it("with none named and none active, refuses with the calls that fix it", async () => {
    await stagePlan("the-plan");
    await changesetDeactivateHandler({ rootPath });
    const refused = parse(await changesetCommitPreviewHandler({ rootPath } as never));
    expect(refused.error).toContain("none is active");
    expect(refused.suggestions.join("\n")).toContain("changeset_list");
    expect(refused.suggestions.join("\n")).toContain("changeset_activate");
  });

  it("shows the active changeset when none is named", async () => {
    await stagePlan("the-plan");
    const shown = parse(await changesetShowHandler({ rootPath }));
    expect(JSON.stringify(shown)).toContain("the-plan");
    expect(JSON.stringify(shown)).toContain("motivation.goal.faster-checkout");
  });

  it("changeset_show with none named and none active says what to call", async () => {
    await stagePlan("the-plan");
    await changesetDeactivateHandler({ rootPath });
    const refused = parse(await changesetShowHandler({ rootPath }));
    expect(refused.error).toContain("none is active");
    expect(refused.suggestions.join("\n")).toContain("changeset_activate");
  });

  it("changeset_commit stays explicit: it lands only the changeset it names", async () => {
    await stagePlan("the-plan");
    const refused = parse(await changesetCommitHandler({ rootPath } as never));
    expect(refused.error).toBeDefined();
    expect(refused.error).toContain("Name the changeset to land");
  });
});

describe("model_add takes an id only when its name derives it (#2333)", () => {
  it("says in its schema that ids come from names", () => {
    const id = (modelAddTool.inputSchema.id as { description?: string }).description!;
    expect(id).toContain("ids come from names");
    expect(id).toContain("refused, naming the derived one");
  });

  it("accepts an id that is the one the name derives", async () => {
    await changesetCreateHandler({ name: "plan", description: "A plan", rootPath });
    const added = parse(
      await modelAddHandler({ id: "motivation.goal.faster-checkout", layer: "motivation", type: "goal", name: "Faster Checkout", attributes: GOAL_ATTRIBUTES, rootPath })
    );
    expect(added.id).toBe("motivation.goal.faster-checkout");
    expect(added.error).toBeUndefined();
  });

  it("refuses another id, naming the derived one", async () => {
    await changesetCreateHandler({ name: "plan", description: "A plan", rootPath });
    const refused = parse(await modelAddHandler({ id: "motivation.goal.checkout", layer: "motivation", type: "goal", name: "Faster Checkout", attributes: GOAL_ATTRIBUTES, rootPath }));
    expect(refused.error).toContain("motivation.goal.checkout");
    expect(refused.error).toContain("motivation.goal.faster-checkout");
  });

  it("applies to an elements[] item too: the item is refused, the others are staged", async () => {
    await changesetCreateHandler({ name: "plan", description: "A plan", rootPath });
    const batch = parse(
      await modelAddHandler({
        elements: [
          { id: "motivation.goal.wrong", layer: "motivation", type: "goal", name: "Faster Checkout", attributes: GOAL_ATTRIBUTES },
          { id: "motivation.goal.fewer-clicks", layer: "motivation", type: "goal", name: "Fewer Clicks", attributes: GOAL_ATTRIBUTES },
        ],
        rootPath,
      })
    );
    expect(batch.elements.counts).toEqual({ invalid: 1, staged: 1 });
    expect(JSON.stringify(batch)).toContain("motivation.goal.faster-checkout");
  });
});
