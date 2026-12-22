/**
 * The pieces `dr upgrade --model-only` and `--relayout-only` rest on (#2345, #2346): the scan leaves the
 * generated reports out of the plan with modelOnly, and plans only the relayout with relayoutOnly; a
 * changeset write inside withoutMergeRuleWrites sets up no merge rule; a relationship change reads as one
 * line with its reason.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import yaml from "yaml";
import { createTempWorkdir, runDr } from "../helpers/cli-runner.js";
import { scanUpgrades } from "../../src/core/upgrade-plan.js";
import { ensureMergeRulesForWrite, withoutMergeRuleWrites } from "../../src/core/git-attributes.js";
import { relationshipChangeLine } from "../../src/commands/upgrade.js";

let tempDir: { path: string; cleanup: () => Promise<void> };

beforeEach(async () => {
  tempDir = await createTempWorkdir();
  expect((await runDr(["init", "--name", "Scan"], { cwd: tempDir.path })).exitCode).toBe(0);
  await runDr(["reports", "regenerate"], { cwd: tempDir.path });
});

afterEach(async () => {
  await tempDir.cleanup();
});

const types = (scan: Awaited<ReturnType<typeof scanUpgrades>>) => scan.actions.map((action) => action.type);

describe("scanUpgrades with modelOnly (#2345)", () => {
  it("plans the report removal without it, and lists the reports as left alone with it", async () => {
    expect(types(await scanUpgrades(tempDir.path, { targetBundledSpec: true }))).toContain("reports");

    const scan = await scanUpgrades(tempDir.path, { targetBundledSpec: true, modelOnly: true });
    expect(types(scan)).not.toContain("reports");
    expect(scan.leftAloneReports).toContain("documentation-robotics/README.md");
    expect(scan.leftAloneReports!.some((file) => file.startsWith("documentation-robotics/reports/"))).toBe(true);
  });
});

describe("scanUpgrades with relayoutOnly (#2346)", () => {
  it("plans only the relayout, though a spec migration and the reports are pending", async () => {
    const manifestPath = join(tempDir.path, "documentation-robotics/model/manifest.yaml");
    const manifest = yaml.parse(await readFile(manifestPath, "utf-8"));
    manifest.spec_version = "0.13.0";
    await writeFile(manifestPath, yaml.stringify(manifest));
    await rm(join(tempDir.path, ".dr"), { recursive: true, force: true });
    const goalFile = join(tempDir.path, "documentation-robotics/model/01_motivation/goal.yaml");
    await mkdir(join(tempDir.path, "documentation-robotics/model/01_motivation"), { recursive: true });
    await writeFile(
      goalFile,
      yaml.stringify({
        "motivation.goal.b": { id: "2", path: "motivation.goal.b", name: "B" },
        "motivation.goal.a": { id: "1", path: "motivation.goal.a", name: "A" },
      })
    );

    const full = await scanUpgrades(tempDir.path, { targetBundledSpec: true, relayout: true });
    expect(types(full)).toEqual(expect.arrayContaining(["spec", "model", "reports", "relayout"]));

    const only = await scanUpgrades(tempDir.path, { targetBundledSpec: true, relayoutOnly: true });
    expect(types(only)).toEqual(["relayout"]);
    expect(only.noMigrationPath).toBeUndefined();
    expect(only.model).toMatchObject({ state: "found", specVersion: "0.13.0" });
  });
});

describe("withoutMergeRuleWrites (#2345)", () => {
  it("sets up no .gitattributes inside it, and does outside it", async () => {
    const rule = join(tempDir.path, "documentation-robotics/changesets/.gitattributes");
    await rm(join(tempDir.path, "documentation-robotics/changesets"), { recursive: true, force: true });
    await withoutMergeRuleWrites(() => ensureMergeRulesForWrite(tempDir.path));
    expect(existsSync(rule)).toBe(false);
    await ensureMergeRulesForWrite(tempDir.path);
    expect(existsSync(rule)).toBe(true);
  });
});

describe("relationshipChangeLine (#2346)", () => {
  const before = { source: "a.x.one", predicate: "serves", target: "b.y.two" };
  const after = { source: "b.y.two", predicate: "accesses", target: "a.x.one" };

  it("names the new relationship and the rule of a rewrite", () => {
    expect(relationshipChangeLine({ action: "rewritten", before, after, rules: ["a.x.serves.b.y -> b.y.accesses.a.x"] })).toBe(
      "rewritten a.x.one --[serves]--> b.y.two to b.y.two --[accesses]--> a.x.one (catalog rule: a.x.serves.b.y -> b.y.accesses.a.x)"
    );
  });

  it("says a duplicate is now the same as the one kept, and a drop has no replacement", () => {
    expect(relationshipChangeLine({ action: "dropped-duplicate", before, after, rules: [] })).toBe(
      "dropped a.x.one --[serves]--> b.y.two (now the same as b.y.two --[accesses]--> a.x.one)"
    );
    expect(relationshipChangeLine({ action: "dropped", before, rules: [] })).toBe(
      "dropped a.x.one --[serves]--> b.y.two (no replacement in the catalog: its type is retired)"
    );
  });
});
