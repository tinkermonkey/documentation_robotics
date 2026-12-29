/**
 * An upgrade in a repository that tracks files under .dr/ (#2445): the plan names the tracked files
 * installing the spec reference rewrites or removes and the untracked ones it adds, before anything
 * is written, and git shows exactly those afterwards. The same run lists the application interfaces
 * the 0.16.0 step leaves without an interfaceType (#2453).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import yaml from "yaml";
import { createTempWorkdir, runDr } from "../helpers/cli-runner.js";
import { resetProjectRoot } from "../../src/mcp/project-root.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { projectUpgradeHandler } from "../../src/mcp/tools/project-tools.js";

let tempDir: { path: string; cleanup: () => Promise<void> };

const EXPECTED = {
  rewrites: [".dr/spec/base.json", ".dr/manifest.json", ".dr/README.md"],
  // git quotes a name like the second one unless it is asked not to
  removes: [".dr/spec/gone.json", ".dr/spec/é.json"],
  adds: [".dr/spec/product.json"],
};

const parse = (result: any) => JSON.parse(result.content[0].text);
const upgrade = async (args: Record<string, unknown>) =>
  parse(await projectUpgradeHandler({ rootPath: tempDir.path, ...args } as any));

function git(...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], {
    cwd: tempDir.path,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** What git says changed under .dr/, in the plan's terms */
function dotDrStatus() {
  const lines = git("-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all", "--", ".dr").split("\n").filter(Boolean);
  const of = (code: string) => lines.filter((l) => l.startsWith(code)).map((l) => l.slice(3)).sort();
  return { rewrites: of(" M"), removes: of(" D"), adds: of("??") };
}

const sorted = (writes: typeof EXPECTED) => ({
  rewrites: [...writes.rewrites].sort(),
  removes: [...writes.removes].sort(),
  adds: [...writes.adds].sort(),
});

/** The files the terminal plan lists under the spec reference */
function planned(output: string) {
  const of = (action: string) =>
    [...output.matchAll(new RegExp(`^\\s*${action}\\s+(\\.dr/\\S+)`, "gm"))].map((m) => m[1]).sort();
  return { rewrites: of("rewrite"), removes: of("remove"), adds: of("add") };
}

function applicationInterface(name: string, attributes: Record<string, unknown>) {
  const path = `application.applicationinterface.${name}`;
  return {
    [path]: {
      id: crypto.randomUUID(),
      path,
      spec_node_id: "application.applicationinterface",
      type: "applicationinterface",
      layer_id: "application",
      name,
      attributes,
    },
  };
}

/** A project on spec 0.15.0 whose older spec reference git tracks */
beforeEach(async () => {
  tempDir = await createTempWorkdir();
  expect((await runDr(["init", "--name", "Tracked Dot Dr"], { cwd: tempDir.path })).exitCode).toBe(0);
  clearModelCache();
  resetProjectRoot();

  const manifestFile = join(tempDir.path, "documentation-robotics/model/manifest.yaml");
  const manifest = yaml.parse(await readFile(manifestFile, "utf-8"));
  manifest.spec_version = "0.15.0";
  await writeFile(manifestFile, yaml.stringify(manifest));
  const layer = join(tempDir.path, "documentation-robotics/model/05_application");
  await mkdir(layer, { recursive: true });
  await writeFile(
    join(layer, "application_interface.yaml"),
    yaml.stringify({ ...applicationInterface("store", { protocol: "REST" }), ...applicationInterface("orders", { protocol: "HTTP" }) })
  );

  await rm(join(tempDir.path, ".gitignore"), { force: true });
  await rm(join(tempDir.path, ".dr/spec/product.json"));
  await writeFile(join(tempDir.path, ".dr/manifest.json"), JSON.stringify({ specVersion: "0.8.4" }));
  await writeFile(join(tempDir.path, ".dr/spec/base.json"), "{}");
  await writeFile(join(tempDir.path, ".dr/spec/gone.json"), "{}");
  await writeFile(join(tempDir.path, ".dr/spec/é.json"), "{}");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
});

afterEach(async () => {
  resetProjectRoot();
  clearModelCache();
  await tempDir.cleanup();
});

describe("dr upgrade where git tracks .dr/ (#2445)", () => {
  it("names the files before writing, with and without --model-only, and git shows those", async () => {
    for (const flags of [["--model-only"], []]) {
      const preview = await runDr(["upgrade", "--dry-run", ...flags], { cwd: tempDir.path });
      expect(preview.exitCode).toBe(0);
      expect(preview.stdout).toContain("git tracks");
      expect(preview.stdout).not.toContain("Per-checkout, not committed");
      expect(planned(preview.stdout)).toEqual(sorted(EXPECTED));
      expect(git("status", "--porcelain")).toBe("");
    }

    const run = await runDr(["upgrade", "--yes", "--model-only", "--dot-dr", "untrack"], { cwd: tempDir.path });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.indexOf("rewrite   .dr/manifest.json")).toBeLessThan(run.stdout.indexOf("Executing upgrades"));
    expect(run.stdout).toContain("--dot-dr untrack has no effect with --model-only");
    expect(dotDrStatus()).toEqual(sorted(EXPECTED));

    // The interfaces left for review are listed, and the model with no interfaceType validates (#2453)
    const executed = run.stdout.slice(run.stdout.indexOf("Executing upgrades"));
    expect(executed).toContain(
      "application.applicationinterface.store: protocol: REST -> HTTP (check: interfaceType left empty for review)"
    );
    expect(executed).toContain(
      "application.applicationinterface.orders: nothing (check: interfaceType left empty for review)"
    );
    const validate = await runDr(["validate"], { cwd: tempDir.path });
    expect(validate.exitCode).toBe(0);
  });

  it("project_upgrade says which line keeps a keyed tier1.json hidden, and why (#2782)", async () => {
    const key = "made-up-key-never-shown";
    const named = "/.dr/analyzers/cbm/tier1.json*";
    await mkdir(join(tempDir.path, ".dr/analyzers/cbm"), { recursive: true });
    await writeFile(join(tempDir.path, ".dr/analyzers/cbm/tier1.json"), JSON.stringify({ credentials: { apiToken: key } }));
    const hiddenBy = "/.dr/\n!*/\n/.dr/analyzers/\n";

    /** A migration preview and apply, then the same on the model they leave current */
    for (const state of ["migration", "up-to-date"]) {
      await writeFile(join(tempDir.path, ".gitignore"), hiddenBy);
      const asked = await upgrade({});
      const preview = await upgrade({ gitignore: "untrack" });
      const plan = state === "migration" ? preview.outsideModel.gitignore : preview.gitignore;
      expect(plan.add ?? plan.missing).toContain(named);
      expect(plan.why).toContain(`${named} goes last in .gitignore`);
      expect(await readFile(join(tempDir.path, ".gitignore"), "utf-8")).toBe(hiddenBy);

      const applied = await upgrade({ apply: true, gitignore: "untrack" });
      expect(applied.gitignore.added).toContain(named);
      expect(applied.gitignore.notes.join(" ")).toContain(`${named} goes last in .gitignore`);
      expect(git("status", "--porcelain", "--untracked-files=all", "--", ".dr/analyzers")).toBe("");
      expect(JSON.stringify([asked, preview, applied])).not.toContain(key);
      git("reset", "-q", "--", ".dr");
    }
  });

  it("adds nothing under .dr/ for the changesets the upgrade stages", async () => {
    const api = join(tempDir.path, "documentation-robotics/model/07_api");
    await mkdir(api, { recursive: true });
    const path = "api.operation.list-orders";
    await writeFile(
      join(api, "operation.yaml"),
      yaml.stringify({
        [path]: { id: crypto.randomUUID(), path, spec_node_id: "api.operation", type: "operation", layer_id: "api", name: "list-orders", attributes: {} },
      })
    );
    const run = await runDr(["upgrade", "--yes"], { cwd: tempDir.path });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("upgrade-fills-");
    expect(dotDrStatus()).toEqual(sorted(EXPECTED));
  });

  it("lists no file as added that git ignores", async () => {
    await writeFile(join(tempDir.path, ".gitignore"), ".dr/\n");
    const preview = await runDr(["upgrade", "--dry-run", "--model-only"], { cwd: tempDir.path });
    expect(planned(preview.stdout)).toEqual({ ...sorted(EXPECTED), adds: [] });
  });

  it("lists what git will show after the --dot-dr choice", async () => {
    // untrack ignores the folder; keep-tracked re-includes .dr/spec/; a negated rule is left as it is
    for (const [rule, choice, adds] of [
      ["", "untrack", []],
      ["", "keep-tracked", EXPECTED.adds],
      ["!/.dr/\n", "untrack", EXPECTED.adds],
    ] as const) {
      await writeFile(join(tempDir.path, ".gitignore"), rule);
      const preview = await runDr(["upgrade", "--dry-run", "--dot-dr", choice], { cwd: tempDir.path });
      expect(planned(preview.stdout).adds).toEqual([...adds]);
    }
    await writeFile(join(tempDir.path, ".gitignore"), "");
    const run = await runDr(["upgrade", "--yes", "--dot-dr", "keep-tracked"], { cwd: tempDir.path });
    expect(run.exitCode).toBe(0);
    expect(dotDrStatus().adds).toEqual(EXPECTED.adds);
  });

  it("names what git will show where .dr/spec is a symbolic link, which the install replaces", async () => {
    await rename(join(tempDir.path, ".dr/spec"), join(tempDir.path, "spec-elsewhere"));
    await symlink("../spec-elsewhere", join(tempDir.path, ".dr/spec"));
    git("rm", "-r", "-q", "--cached", ".dr/spec");
    git("add", ".dr/spec");
    git("commit", "-qm", "link");
    const preview = await runDr(["upgrade", "--dry-run", "--model-only"], { cwd: tempDir.path });
    expect(preview.stdout).not.toContain("couldn't be checked");
    expect(planned(preview.stdout).removes).toEqual([".dr/spec"]);
    expect((await runDr(["upgrade", "--yes", "--model-only"], { cwd: tempDir.path })).exitCode).toBe(0);
    expect(planned(preview.stdout)).toEqual(dotDrStatus());
  });

  it("leaves out of the adds what another rule ignores under keep-tracked", async () => {
    await writeFile(join(tempDir.path, ".git/info/exclude"), "product.json\n");
    const preview = await runDr(["upgrade", "--dry-run", "--dot-dr", "keep-tracked"], { cwd: tempDir.path });
    expect(planned(preview.stdout).adds).toEqual([]);
  });

  it("does not take a repository git refuses to read for one that tracks nothing", async () => {
    await rm(join(tempDir.path, ".git"), { recursive: true });
    await writeFile(join(tempDir.path, ".git"), "gitdir: /nonexistent/worktree\n");
    const preview = await runDr(["upgrade", "--dry-run", "--model-only"], { cwd: tempDir.path });
    expect(preview.exitCode).not.toBe(0);
    expect(preview.stdout + preview.stderr).toContain("git could not read the repository");
    expect(preview.stdout).not.toContain("Per-checkout, not committed");
  });

  it("says so where it can't check what git tracks", async () => {
    await writeFile(join(tempDir.path, ".git/index"), "not an index");
    const preview = await runDr(["upgrade", "--dry-run", "--model-only"], { cwd: tempDir.path });
    expect(preview.stdout).toContain("couldn't be checked");
    expect(preview.stdout).not.toContain("Per-checkout, not committed");
  });

  it("says --dot-dr has no effect with --relayout-only", async () => {
    const run = await runDr(["upgrade", "--dry-run", "--relayout-only", "--dot-dr", "untrack"], { cwd: tempDir.path });
    expect(run.stdout).toContain("--dot-dr untrack has no effect with --relayout-only");
  });

  it("says the reference is not committed where git tracks nothing under .dr/", async () => {
    git("rm", "-r", "-q", "--cached", ".dr");
    git("commit", "-qm", "untrack");
    const preview = await runDr(["upgrade", "--dry-run", "--model-only"], { cwd: tempDir.path });
    expect(preview.stdout).toContain("Per-checkout, not committed");
    expect(planned(preview.stdout)).toEqual({ rewrites: [], removes: [], adds: [] });
  });
});

describe("project_upgrade where git tracks .dr/ (#2445)", () => {
  const inGit = (result: any) => {
    const { tracked: _tracked, ...writes } = result;
    return sorted(writes);
  };

  it("names the files in the preview and the apply, and git shows those", async () => {
    const preview = await upgrade({ modelOnly: true });
    expect(preview.status).toBe("preview");
    expect(inGit(preview.outsideModel.specReferenceInGit)).toEqual(sorted(EXPECTED));
    // modelOnly takes no gitignore choice, so the preview asks for none
    expect(preview.gitignore).toBeUndefined();
    expect((await upgrade({})).gitignore.options).toBeDefined();
    // A preview given the choice lists what that apply adds, and asks nothing
    const chosen = await upgrade({ gitignore: "untrack" });
    expect(chosen.outsideModel.specReferenceInGit.adds).toEqual([]);
    expect(chosen.gitignore).toBeUndefined();
    expect(git("status", "--porcelain")).toBe("");

    const applied = await upgrade({ apply: true, modelOnly: true, gitignore: "untrack" });
    expect(applied.status).toBe("applied");
    expect(inGit(applied.specReferenceInGit)).toEqual(sorted(EXPECTED));
    expect(dotDrStatus()).toEqual(sorted(EXPECTED));
    expect(applied.warnings.join(" ")).toContain('gitignore: "untrack" was not applied');
    expect(applied.applicationInterfaces.count).toBe(2);
    expect(applied.applicationInterfaces.interfaces.map((i: any) => i.writes)).toEqual(["nothing", "protocol: REST -> HTTP"]);
    expect(applied.validation.errors ?? []).toHaveLength(0);

    // Said too where there is nothing left to upgrade
    const current = await upgrade({ apply: true, modelOnly: true, gitignore: "untrack" });
    expect(current.status).toBe("up-to-date");
    expect(current.warnings.join(" ")).toContain('gitignore: "untrack" was not applied');
  });
});
