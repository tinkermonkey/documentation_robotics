import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { stringifyDrYaml } from "../../../src/core/dr-yaml.js";
import {
  relaidOut,
  relayoutModelFiles,
  relayoutPendingSentence,
  unsortedLayerFiles,
} from "../../../src/core/model-relayout.js";

const LONG = "A description long enough that yaml's default writer folds it at eighty columns, as dr 0.7 did";

function element(path: string, type: string, layer: string) {
  return { id: `${path}-uuid`, path, spec_node_id: `${layer}.${type}`, type, layer_id: layer, name: path, description: LONG };
}

/** Runs a test in a project of its own (the unit suite runs tests concurrently). */
async function withProject(test: (root: string, motivation: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "dr-relayout-"));
  const motivation = join(root, "documentation-robotics/model/01_motivation");
  await mkdir(motivation, { recursive: true });
  try {
    await test(root, motivation);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A project with a goal file and a driver file as dr 0.7 wrote them (folded at 80 columns). */
async function withFoldedProject(test: (root: string) => Promise<void>): Promise<void> {
  await withProject(async (root, motivation) => {
    await writeFile(join(motivation, "goal.yaml"), yaml.stringify({ "motivation.goal.a": element("motivation.goal.a", "goal", "motivation") }));
    await writeFile(join(motivation, "driver.yaml"), yaml.stringify({ "motivation.driver.b": element("motivation.driver.b", "driver", "motivation") }));
    await test(root);
  });
}

describe("relayoutModelFiles (#1439)", () => {
  it("lists the files not in dr's layout with dryRun, then lays them out, data unchanged", () => withProject(async (root, motivation) => {
    const goals = { "motivation.goal.a": element("motivation.goal.a", "goal", "motivation") };
    await writeFile(join(motivation, "goal.yaml"), yaml.stringify(goals));
    await writeFile(join(motivation, "driver.yaml"), stringifyDrYaml({ "motivation.driver.b": element("motivation.driver.b", "driver", "motivation") }));

    const dry = await relayoutModelFiles(root, { dryRun: true });
    expect(dry).toEqual({ total: 2, files: ["documentation-robotics/model/01_motivation/goal.yaml"], unsorted: [], skipped: [] });
    expect(await readFile(join(motivation, "goal.yaml"), "utf8")).toBe(yaml.stringify(goals));

    const done = await relayoutModelFiles(root);
    expect(done.files).toEqual(dry.files);
    expect(await readFile(join(motivation, "goal.yaml"), "utf8")).toBe(stringifyDrYaml(goals));
    expect((await relayoutModelFiles(root, { dryRun: true })).files).toEqual([]);
  }));

  it("leaves a file that does not parse alone, and says so", () => withProject(async (root, motivation) => {
    await writeFile(join(motivation, "goal.yaml"), "a: [unclosed\n");
    const result = await relayoutModelFiles(root);
    expect(result.files).toEqual([]);
    expect(result.skipped[0].file).toBe("documentation-robotics/model/01_motivation/goal.yaml");
    expect(result.skipped[0].reason).toContain("does not parse");
  }));

  it("leaves a file alone when its new text would read back as other data, and says so", () => {
    const text = yaml.stringify({ "motivation.goal.a": element("motivation.goal.a", "goal", "motivation") });
    // A writer that loses a value: the check catches it before anything is written
    const lossy = (value: unknown) => stringifyDrYaml(JSON.parse(JSON.stringify(value).replace(LONG, "")));
    expect(relaidOut(text, lossy)).toEqual({ skip: "re-laying it out would change its data" });
    // dr's own writer keeps the data
    expect(relaidOut(text)).toMatchObject({ text: stringifyDrYaml(yaml.parse(text)) });
    expect(relaidOut(stringifyDrYaml(yaml.parse(text)))).toBeNull();
  });

  it("does nothing for a project with no model", () => withProject(async (root) => {
    await rm(join(root, "documentation-robotics"), { recursive: true });
    expect(await relayoutModelFiles(root)).toEqual({ total: 0, files: [], unsorted: [], skipped: [] });
  }));
});

describe("relayout sorts (#2286)", () => {
  const goals = {
    "motivation.goal.c": element("motivation.goal.c", "goal", "motivation"),
    "motivation.goal.a": element("motivation.goal.a", "goal", "motivation"),
    "motivation.goal.b": element("motivation.goal.b", "goal", "motivation"),
  };

  it("lists a file in dr's layout but not in id order, then sorts it, data unchanged", () => withProject(async (root, motivation) => {
    const file = join(motivation, "goal.yaml");
    await writeFile(file, stringifyDrYaml(goals));
    const shown = "documentation-robotics/model/01_motivation/goal.yaml";

    const dry = await relayoutModelFiles(root, { dryRun: true });
    expect(dry).toEqual({ total: 1, files: [shown], unsorted: [shown], skipped: [] });
    expect(await unsortedLayerFiles(root)).toEqual([shown]);

    await relayoutModelFiles(root);
    const text = await readFile(file, "utf8");
    expect(Object.keys(yaml.parse(text))).toEqual(["motivation.goal.a", "motivation.goal.b", "motivation.goal.c"]);
    expect(yaml.parse(text)).toEqual(goals);
    expect(await unsortedLayerFiles(root)).toEqual([]);
    expect((await relayoutModelFiles(root, { dryRun: true })).files).toEqual([]);
  }));

  it("sorts and lays out a file folded at 80 columns in one step", () => {
    const outcome = relaidOut(yaml.stringify(goals));
    expect(outcome && "text" in outcome && outcome.text).toBe(stringifyDrYaml({
      "motivation.goal.a": goals["motivation.goal.a"],
      "motivation.goal.b": goals["motivation.goal.b"],
      "motivation.goal.c": goals["motivation.goal.c"],
    }));
  });

  it("still refuses a sort whose writer would change the data", () => {
    const lossy = (value: unknown) => stringifyDrYaml(JSON.parse(JSON.stringify(value).replace(LONG, "")));
    expect(relaidOut(stringifyDrYaml(goals), lossy)).toEqual({ skip: "re-laying it out would change its data" });
  });

  it("says which of the files are out of order and which only in an earlier layout", () => {
    const sentence = relayoutPendingSentence({ files: ["a.yaml", "b.yaml", "c.yaml"], unsorted: ["a.yaml"] });
    expect(sentence).toContain("3 model file(s) need the relayout");
    expect(sentence).toContain("1 not in id order");
    expect(sentence).toContain("2 in an earlier dr's layout only");
    expect(sentence).toContain("never reorders or re-lays out a whole file");
  });
});
