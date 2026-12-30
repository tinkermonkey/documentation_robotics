/**
 * A canonical layer the model has nothing in has no folder: `dr list` and `dr info --layer` answer it as
 * empty, and still refuse a name that is no layer (#2728).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";

describe("dr list and dr info on a layer with no elements (#2728)", () => {
  let root: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const workdir = await createTestWorkdir();
    root = workdir.path;
    cleanup = workdir.cleanup;
    await rm(join(root, "documentation-robotics", "model", "04_security"), { recursive: true, force: true });
  });

  afterEach(async () => {
    await cleanup().catch(() => undefined);
  });

  it("lists it as empty", async () => {
    const list = await runDr(["list", "security", "--json"], { cwd: root });
    expect(list.exitCode).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([]);
    const info = await runDr(["info", "--layer", "security"], { cwd: root });
    expect(info.exitCode).toBe(0);
    expect(info.stdout).toContain("Elements: 0");
  });

  it("refuses a name that is no layer", async () => {
    for (const args of [["list", "securty"], ["info", "--layer", "securty"]]) {
      const result = await runDr(args, { cwd: root });
      expect(result.exitCode).not.toBe(0);
      const said = `${result.stdout}${result.stderr}`;
      expect(said).toContain("Layer securty not found");
      expect(said).toContain("Did you mean: security?");
    }
  });
});
