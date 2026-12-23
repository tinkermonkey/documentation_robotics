/**
 * project_status says what the farm holds, read-only (#2093, #2329): a repository no farm project owns is not registered
 * and the answer names the call that registers it (project_status registers nothing), a farm entry that sits inside another
 * project's checkout is flagged, and a `dr project status` run says it is the command's own process answering and that it
 * started no central DR process.
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { resetServing, servingInfo, setServingCli } from "../../../src/utils/serving-mode.js";
import { projectStatus } from "./project-status-full.js";
import { centralFarm, git, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

/** Each test sets up a farm, worktrees or hundreds of checkouts: its timeout fits that setup, not bun's 5 s default (#2562). */
const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Status Farm State Model");
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  resetServing();
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

/** Status options over the test farm, with no central process running. */
function over() {
  return { central: { openRegistry: farm.openRegistry, findRunningServer: async () => null, cliVersion: "999.0.0" } };
}

/** A git repository with a model at `dir` (created), inside whatever holds it. */
async function repositoryAt(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  await Model.init(dir, { name: "Inner", version: "0.1.0" });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

describe("an unregistered repository (#2093)", () => {
  it("says it is not registered and gives the call that registers it, and registers nothing", async () => {
    const s: any = await projectStatus({ rootPath: farm.project }, over());
    expect(s.checkout.status).toBe("unregistered");
    expect(s.checkout.reason).toContain("not registered");
    expect(s.checkout.reason).toContain("project_status registers nothing");
    expect(s.checkout.register).toMatchObject({
      repository: farm.project,
      name: "project",
      call: `dr farm add project --codebase ${farm.project}`,
    });
    expect(s.checkout.register.alsoRegisteredBy).toContain(`review_open with rootPath ${farm.project}`);
    expect(s.checkout.register.alsoRegisteredBy).toContain("starts the central DR process");
    expect(s.checkout.register.renamedFrom).toBeUndefined();
    expect(s.checkout.register.nested).toBeUndefined();
    expect(await (await farm.openRegistry(farm.project)).listProjects()).toEqual([]);
  });

  it("names a second clone the way review_open does, and says which project holds the folder's name (#2161)", async () => {
    await farm.register();
    const clone = await farm.addClone("other");

    const s: any = await projectStatus({ rootPath: clone }, over());

    expect(s.checkout.status).toBe("unregistered");
    expect(s.checkout.register).toMatchObject({
      repository: clone,
      name: "project-other",
      renamedFrom: { name: "project", heldBy: farm.project },
      call: `dr farm add project-other --codebase ${clone}`,
    });
    expect((await (await farm.openRegistry(farm.project)).listProjects()).map((p) => p.name)).toEqual(["project"]);
  });

  it("flags a repository that sits inside another project's checkout", async () => {
    await farm.register();
    const inner = await repositoryAt(path.join(farm.project, "vendor", "inner"));

    const s: any = await projectStatus({ rootPath: inner }, over());

    expect(s.checkout.status).toBe("unregistered");
    expect(s.checkout.register.nested).toMatchObject({ project: "project", checkout: "main", path: farm.project });
    expect(s.checkout.register.nested.note).toContain("sits inside " + farm.project);
  });

  it("gives no call for a folder that is no git repository", async () => {
    const plain = await farm.addPlainFolder("not-a-repo");
    const s: any = await projectStatus({ rootPath: plain }, over());
    expect(s.checkout.status).toBe("unregistered");
    expect(s.checkout.register).toBeUndefined();
  });
});

describe("a farm entry inside another project's checkout (#2093)", () => {
  it("is flagged on the project's checkout section and in the farm listing, with the call that drops the entry", async () => {
    await farm.register();
    const inner = await repositoryAt(path.join(farm.project, "vendor", "inner"));
    const registry = await farm.openRegistry(inner);
    await registry.registerProject(inner);

    const s: any = await projectStatus({ rootPath: inner }, over());

    expect(s.checkout.status).toBe("ok");
    expect(s.checkout.project).toBe("inner");
    expect(s.checkout.nested).toMatchObject({ project: "project", checkout: "main", path: farm.project, remove: "dr farm remove inner" });
    expect(s.checkout.nested.note).toContain("check whether it is one before keeping the entry");

    const listed = await registry.listProjects();
    expect(listed.find((p) => p.name === "inner")?.nested).toMatchObject({ project: "project", remove: "dr farm remove inner" });
    expect(listed.find((p) => p.name === "project")?.nested).toBeUndefined();
  });

  it("flags nothing for a project whose worktrees sit inside its own folder, or for plain neighbours", async () => {
    await farm.register();
    await farm.addWorktree("feature-a");
    const s: any = await projectStatus({ rootPath: farm.project }, over());
    expect(s.checkout.status).toBe("ok");
    expect(s.checkout.nested).toBeUndefined();
  });
});

describe("dr project status answers for itself (#2329)", () => {
  it("says the command's own process answered, that it started no central process, and how to stop one", async () => {
    await farm.register();
    setServingCli();
    const s: any = await projectStatus({ rootPath: farm.project }, over());

    expect(s.server.serving.mode).toBe("cli");
    expect(s.server.serving.summary).toContain("in its own process");
    expect(s.server.serving.summary).toContain("started no central DR process");
    expect(s.server.serving.summary).toContain("dr serve --stop");
    expect(s.viewer).toMatchObject({ status: "none" });
    expect(s.viewer.note).toContain("this call started none");
    expect(s.viewer.note).toContain("dr serve --stop");
  });

  it("is the shared process's wording only for a session that is not a CLI run", () => {
    expect(servingInfo().mode).toBe("central");
    setServingCli();
    expect(servingInfo().mode).toBe("cli");
    resetServing();
    expect(servingInfo().mode).toBe("central");
  });

  it("never starts a central process: nothing a status runs reaches the code that starts one", async () => {
    // The status's central dependencies are a registry and a lookup of the server record: no ensure or spawn is injected.
    await farm.register();
    const lookups: string[] = [];
    await projectStatus(
      { rootPath: farm.project },
      {
        central: {
          openRegistry: farm.openRegistry,
          findRunningServer: async (farmRoot: string) => {
            lookups.push(farmRoot);
            return null;
          },
          cliVersion: "999.0.0",
        },
      }
    );
    expect(lookups).toEqual([farm.farmRoot]);
    // And the files that make up `dr project status` don't name what starts the process (ensure-central-server, restart-central, spawnServeEntry).
    const starters = /ensureCentralServer|ensure-central-server|restartCentralProcess|restart-central|spawnServeEntry|spawnEntry/;
    for (const file of [
      "src/mcp/tools/project-status.ts",
      "src/mcp/tools/project-status-collectors.ts",
      "src/mcp/tools/sibling-plans.ts",
      "src/commands/project.ts",
    ]) {
      const code = (await readFile(path.join(import.meta.dir, "../../..", file), "utf-8")).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect({ file, startsAProcess: starters.test(code) }).toEqual({ file, startsAProcess: false });
    }
  });
});
