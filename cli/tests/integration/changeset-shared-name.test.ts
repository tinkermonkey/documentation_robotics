/**
 * A changeset name two changesets share (#2738), on the surfaces that are not MCP tools: the `dr
 * changeset` commands and the viewer's POST /api/changesets/:id/{commit,discard}. Both refuse the
 * name with each id and change nothing; an id works.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";
import { startTestFarmServer, type TestFarmServer } from "../helpers/test-farm-server.js";

const ADD = [
  "add",
  "api",
  "operation",
  "Guard Test Operation",
  "--attributes",
  '{"operationId":"guardTestOperation","summary":"Guard test","tags":"guard"}',
];
const TWIN = "changeset-1-twin";

describe("a changeset name two changesets share", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let servers: TestFarmServer[] = [];
  let ours: string;

  const changesets = () => join(dir, "documentation-robotics", "changesets");

  beforeEach(async () => {
    const workdir = await createTestWorkdir();
    dir = workdir.path;
    cleanup = workdir.cleanup;
    await rm(changesets(), { recursive: true, force: true });
    expect((await runDr(["changeset", "create", "same"], { cwd: dir })).exitCode).toBe(0);
    expect((await runDr(ADD, { cwd: dir })).exitCode).toBe(0);
    expect((await runDr(["changeset", "deactivate"], { cwd: dir })).exitCode).toBe(0);
    [ours] = (await readdir(changesets())).filter((name) => name.startsWith("changeset-"));
    // What a merge of another branch brings: its changeset folder, with the same name.
    await cp(join(changesets(), ours), join(changesets(), TWIN), { recursive: true });
    const metadata = join(changesets(), TWIN, "metadata.yaml");
    await writeFile(metadata, (await readFile(metadata, "utf-8")).replaceAll(ours, TWIN));
  });

  afterEach(async () => {
    await Promise.all(servers.map((s) => s.stop()));
    servers = [];
    await cleanup().catch(() => {});
  });

  const exist = () => [existsSync(join(changesets(), ours)), existsSync(join(changesets(), TWIN))];

  it("is refused by every dr changeset command that takes a name, and an id works", async () => {
    for (const command of [
      ["delete", "same", "--force"],
      ["activate", "same"],
      ["revert", "same"],
      ["apply", "same"],
      ["commit", "same"],
      ["show", "same"],
      ["staged", "same"],
      ["preview", "same"],
      ["diff", "same"],
      ["verify", "same", "--base"],
    ]) {
      const result = await runDr(["changeset", ...command], { cwd: dir });
      const said = result.stdout + result.stderr;
      expect([command[0], result.exitCode]).not.toEqual([command[0], 0]);
      expect(said).toContain("More than one changeset is named 'same'");
      expect(said).toContain(`${ours} (staged)`);
      expect(said).toContain(`${TWIN} (staged)`);
    }
    expect(exist()).toEqual([true, true]);
    expect((await runDr(["changeset", "status"], { cwd: dir })).stdout).not.toContain(TWIN);

    expect((await runDr(["changeset", "delete", TWIN, "--force"], { cwd: dir })).exitCode).toBe(0);
    expect(exist()).toEqual([true, false]);
  });

  it("is refused by the viewer's commit and discard, which take the id", async () => {
    const server = await startTestFarmServer(dir);
    servers.push(server);
    const post = (rest: string) => server.request(rest, { method: "POST" });

    for (const action of ["commit", "discard"]) {
      const refused = await post(`/changesets/same/${action}`);
      expect(refused.status).toBe(409);
      const { error } = await refused.json();
      expect(error).toContain(`${ours} (staged)`);
      expect(error).toContain(`${TWIN} (staged)`);
    }
    expect(exist()).toEqual([true, true]);

    const discarded = await post(`/changesets/${TWIN}/discard`);
    expect(discarded.status).toBe(200);
    expect(await discarded.json()).toMatchObject({ id: TWIN, name: "same", status: "discarded" });
    expect(exist()).toEqual([true, false]);
  });

  it("is not made by dr changeset import, which saves a taken name under the next free one", async () => {
    await rm(join(changesets(), TWIN), { recursive: true, force: true });
    const file = join(dir, "same.yaml");
    expect((await runDr(["changeset", "export", ours, "--output", file], { cwd: dir })).exitCode).toBe(0);

    for (const name of ["same-2", "same-3"]) {
      const imported = await runDr(["changeset", "import", file], { cwd: dir });
      expect(imported.exitCode).toBe(0);
      expect(imported.stdout).toContain(`Imported changeset: ${name}`);
    }
    const shown = await runDr(["changeset", "show", "same"], { cwd: dir });
    expect(shown.exitCode).toBe(0);

    // A name with no letter a folder could be named for still imports: it is compared, not looked up.
    await writeFile(file, (await readFile(file, "utf-8")).replace(/\bsame\b/, "计划"));
    const other = await runDr(["changeset", "import", file], { cwd: dir });
    expect([other.exitCode, other.stderr]).toEqual([0, ""]);
  });
});
