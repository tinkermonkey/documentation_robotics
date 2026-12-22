/**
 * project_upgrade with modelOnly or relayoutOnly says what it will do and does only that (#2345,
 * #2346): the preview names no drop-record changeset the run won't write, an apply with modelOnly
 * writes no changeset folder or .gitattributes, and relayoutOnly never claims the model is on the
 * spec this dr carries when a migration is still pending.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import yaml from "yaml";
import { createTempWorkdir, runDr } from "../helpers/cli-runner.js";
import { fileExists } from "../../src/utils/file-io.js";
import { resetProjectRoot } from "../../src/mcp/project-root.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { projectUpgradeHandler } from "../../src/mcp/tools/project-tools.js";

let tempDir: { path: string; cleanup: () => Promise<void> };

const parse = (result: any) => JSON.parse(result.content[0].text);
const upgrade = async (args: Record<string, unknown>) =>
  parse(await projectUpgradeHandler({ rootPath: tempDir.path, ...args } as any));

/** An operation's `delivers` of a response: a link spec 0.11.0 retired, with no replacement */
async function writeDroppedLink(workdir: string): Promise<void> {
  const modelDir = join(workdir, "documentation-robotics/model");
  const element = (path: string) => {
    const [layerId, type, name] = path.split(".");
    return { [path]: { id: crypto.randomUUID(), path, spec_node_id: `${layerId}.${type}`, type, layer_id: layerId, name } };
  };
  await mkdir(join(modelDir, "07_api"), { recursive: true });
  await writeFile(
    join(modelDir, "07_api", "elements.yaml"),
    yaml.stringify(Object.assign({}, element("api.operation.list-orders"), element("api.response.ok")))
  );
  await writeFile(
    join(modelDir, "relationships.yaml"),
    yaml.stringify([{ source: "api.operation.list-orders", predicate: "delivers", target: "api.response.ok", layer: "api", properties: { status: 200 } }])
  );
}

beforeEach(async () => {
  tempDir = await createTempWorkdir();
  expect((await runDr(["init", "--name", "Model Only Mcp"], { cwd: tempDir.path })).exitCode).toBe(0);
  clearModelCache();
  resetProjectRoot();
});

afterEach(async () => {
  resetProjectRoot();
  clearModelCache();
  await tempDir.cleanup();
});

describe("project_upgrade modelOnly (#2345)", () => {
  it("previews no drop-record changeset, and an apply writes no changeset folder or .gitattributes", async () => {
    await writeDroppedLink(tempDir.path);
    await rm(join(tempDir.path, "documentation-robotics/.gitattributes"), { force: true });
    await rm(join(tempDir.path, "documentation-robotics/changesets"), { recursive: true, force: true });

    const preview = await upgrade({ modelOnly: true });
    expect(preview.status).toBe("preview");
    expect(preview.dropRecord).toBeUndefined();
    // The same preview without modelOnly does name the record it would write
    const plain = await upgrade({});
    expect(plain.dropRecord).toBeDefined();

    const applied = await upgrade({ modelOnly: true, apply: true });
    expect(applied.status).toBe("applied");
    expect(await fileExists(join(tempDir.path, "documentation-robotics/changesets"))).toBe(false);
    expect(await fileExists(join(tempDir.path, "documentation-robotics/.gitattributes"))).toBe(false);
    const rels = yaml.parse(await readFile(join(tempDir.path, "documentation-robotics/model/relationships.yaml"), "utf-8"));
    expect(rels ?? []).toHaveLength(0);
  });
});

describe("project_upgrade relayoutOnly (#2346)", () => {
  it("does not say the model is on the spec this dr carries when a migration is pending", async () => {
    const file = join(tempDir.path, "documentation-robotics/model/manifest.yaml");
    const manifest = yaml.parse(await readFile(file, "utf-8"));
    manifest.spec_version = "0.16.0";
    await writeFile(file, yaml.stringify(manifest));

    const result = await upgrade({ relayoutOnly: true });
    expect(result.status).toBe("up-to-date");
    expect(result.message).toContain("Nothing to sort or lay out");
    expect(result.message).toContain("still pending");
    expect(result.message).not.toContain("the version this dr carries");
  });
});
