/**
 * `dr upgrade --model-only` writes inside the model only, and its dry run says exactly that (#2345);
 * `dr upgrade --relayout-only` sorts the model's files without the spec migration, and the migration
 * lists every relationship it drops or rewrites, with why (#2346). Each test runs the CLI on a fixture
 * model and asserts which files change.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createHash } from "crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "fs/promises";
import { join, relative } from "path";
import yaml from "yaml";
import { createTempWorkdir, runDr, assertOutputContains } from "../helpers/cli-runner.js";
import { fileExists } from "../../src/utils/file-io.js";

let tempDir: { path: string; cleanup: () => Promise<void> };

const dr = (args: string[]) => runDr(args, { cwd: tempDir.path });

/** Every file under the project (not .git), by relative path, with a hash of its content */
async function snapshot(root: string, dir = root): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, await snapshot(root, full));
    else out[relative(root, full)] = createHash("sha1").update(await readFile(full)).digest("hex");
  }
  return out;
}

/** The files whose presence or content differs between two snapshots, sorted */
function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]).sort();
}

/**
 * Three links spec 0.11.0 retired that have a route (ends swapped), and one with none: an
 * operation's `delivers` of a response. The upgrade rewrites three and drops one.
 */
async function writeRoutesModel(workdir: string): Promise<void> {
  const modelDir = join(workdir, "documentation-robotics/model");
  const element = (path: string) => {
    const [layerId, type, name] = path.split(".");
    return { [path]: { id: crypto.randomUUID(), path, spec_node_id: `${layerId}.${type}`, type, layer_id: layerId, name } };
  };
  const layerFile = async (dir: string, ...paths: string[]) => {
    await mkdir(join(modelDir, dir), { recursive: true });
    await writeFile(join(modelDir, dir, "elements.yaml"), yaml.stringify(Object.assign({}, ...paths.map(element))));
  };
  await layerFile("05_application", "application.applicationcomponent.order-repository", "application.applicationservice.order-service");
  await layerFile("07_api", "api.operation.list-orders", "api.response.ok");
  await layerFile("09_data-store", "data-store.database.orders-db");
  await layerFile("10_ux", "ux.view.order-list");
  await writeFile(
    join(modelDir, "relationships.yaml"),
    yaml.stringify([
      { source: "data-store.database.orders-db", predicate: "serves", target: "application.applicationcomponent.order-repository", layer: "data-store", targetLayer: "application" },
      { source: "data-store.database.orders-db", predicate: "serves", target: "application.applicationservice.order-service", layer: "data-store", targetLayer: "application" },
      { source: "ux.view.order-list", predicate: "serves", target: "application.applicationservice.order-service", layer: "ux", targetLayer: "application", properties: { note: "loads the list" } },
      { source: "api.operation.list-orders", predicate: "delivers", target: "api.response.ok", layer: "api", properties: { status: 200 } },
    ])
  );
}

beforeEach(async () => {
  tempDir = await createTempWorkdir();
  expect((await dr(["init", "--name", "Model Only"])).exitCode).toBe(0);
});

afterEach(async () => {
  await tempDir.cleanup();
});

describe("dr upgrade --model-only writes inside the model only (#2345)", () => {
  it("leaves the generated reports, .gitattributes and changesets alone, and lists what it dropped or rewrote", async () => {
    await writeRoutesModel(tempDir.path);
    expect((await dr(["reports", "regenerate"])).exitCode).toBe(0);
    const readme = join(tempDir.path, "documentation-robotics/README.md");
    expect(await fileExists(readme)).toBe(true);
    // A repository whose model an earlier dr made: no merge rules yet (init sets them up now)
    await rm(join(tempDir.path, "documentation-robotics/.gitattributes"), { force: true });
    await rm(join(tempDir.path, "documentation-robotics/changesets"), { recursive: true, force: true });
    const before = await snapshot(tempDir.path);

    // The dry run names what is left alone and what it would write, and writes nothing
    const plan = await dr(["upgrade", "--dry-run", "--model-only"]);
    expect(plan.exitCode).toBe(0);
    expect(plan.stdout).not.toContain("Remove 14 generated report file(s)");
    assertOutputContains(plan, "Left alone (--model-only)");
    assertOutputContains(plan, "generated report file(s)");
    expect(plan.stdout).not.toContain("add 'upgrade-drops-");
    expect(plan.stdout).not.toContain("Changeset files it would write");
    assertOutputContains(plan, "dropped api.operation.list-orders --[delivers]--> api.response.ok (no replacement in the catalog");
    assertOutputContains(plan, "rewritten data-store.database.orders-db --[serves]--> application.applicationservice.order-service to application.applicationservice.order-service --[accesses]--> data-store.database.orders-db");
    expect(changed(before, await snapshot(tempDir.path))).toEqual([]);

    const applied = await dr(["upgrade", "--yes", "--model-only"]);
    expect(applied.exitCode).toBe(0);
    // The run's output lists them too: no drop record to read them in
    assertOutputContains(applied, "dropped api.operation.list-orders --[delivers]--> api.response.ok");
    assertOutputContains(applied, "rewritten ux.view.order-list --[serves]--> application.applicationservice.order-service to application.applicationservice.order-service --[serves]--> ux.view.order-list");

    // What changed is inside documentation-robotics/model/ or the spec reference in .dr/
    const outside = changed(before, await snapshot(tempDir.path)).filter(
      (file) => !file.startsWith("documentation-robotics/model/") && !file.startsWith(".dr/")
    );
    expect(outside).toEqual([]);
    expect(await fileExists(readme)).toBe(true);
    expect(await fileExists(join(tempDir.path, "documentation-robotics/reports"))).toBe(true);
    expect(await fileExists(join(tempDir.path, "documentation-robotics/.gitattributes"))).toBe(false);
    expect(await fileExists(join(tempDir.path, "documentation-robotics/changesets"))).toBe(false);

    // The model itself was migrated
    const rels = yaml.parse(await readFile(join(tempDir.path, "documentation-robotics/model/relationships.yaml"), "utf-8"));
    expect(rels).toHaveLength(3);
  });

  it("without --model-only still removes the reports and records the drops, as before", async () => {
    await writeRoutesModel(tempDir.path);
    expect((await dr(["reports", "regenerate"])).exitCode).toBe(0);
    const applied = await dr(["upgrade", "--yes"]);
    expect(applied.exitCode).toBe(0);
    expect(await fileExists(join(tempDir.path, "documentation-robotics/README.md"))).toBe(false);
    expect(await fileExists(join(tempDir.path, "documentation-robotics/changesets"))).toBe(true);
  });
});

describe("dr upgrade --relayout-only sorts the model's files without the spec migration (#2346)", () => {
  it("writes only the unsorted element files, leaving the migration, the manifest and everything else pending", async () => {
    await writeRoutesModel(tempDir.path);
    // An element file whose entries are not in id order
    const ordersFile = join(tempDir.path, "documentation-robotics/model/05_application/elements.yaml");
    const entries = yaml.parse(await readFile(ordersFile, "utf-8")) as Record<string, unknown>;
    const reversed = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? 1 : -1)));
    await writeFile(ordersFile, yaml.stringify(reversed));
    const before = await snapshot(tempDir.path);

    const plan = await dr(["upgrade", "--dry-run", "--relayout-only"]);
    expect(plan.exitCode).toBe(0);
    assertOutputContains(plan, "Sort and lay out");
    assertOutputContains(plan, "documentation-robotics/model/05_application/elements.yaml");
    expect(plan.stdout).not.toContain("Apply catalog changes");
    expect(plan.stdout).not.toContain("Migrate model data");
    expect(changed(before, await snapshot(tempDir.path))).toEqual([]);

    const applied = await dr(["upgrade", "--yes", "--relayout-only"]);
    expect(applied.exitCode).toBe(0);
    assertOutputContains(applied, "Sorted and laid out");
    // The sorted file is the only file that changed: relationships.yaml and the manifest stay as they were
    expect(changed(before, await snapshot(tempDir.path))).toEqual(["documentation-robotics/model/05_application/elements.yaml"]);
    expect(yaml.parse(await readFile(ordersFile, "utf-8"))).toEqual(entries);

    // The migration is still pending, and runs next, as a separate commit
    const next = await dr(["upgrade", "--dry-run", "--model-only"]);
    expect(next.exitCode).toBe(0);
    assertOutputContains(next, "would drop 1 relationship(s)");
  });

  it("says there is nothing to sort when the files are in dr's layout", async () => {
    const result = await dr(["upgrade", "--yes", "--relayout-only"]);
    expect(result.exitCode).toBe(0);
    assertOutputContains(result, "Nothing to sort or lay out");
  });
});
