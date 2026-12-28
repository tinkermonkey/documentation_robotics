/**
 * `dr update` settles a landing conflict as model_update does (#2711): the field sent again is read as
 * changed from the base's present value.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../src/core/model.js";
import { runDr } from "../helpers/cli-runner.js";

const THING = "product.feature.thing";

let root: string;

async function dr(...args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return runDr(args, { cwd: root });
}

async function ok(...args: string[]): Promise<string> {
  const result = await dr(...args);
  expect(result.stderr + result.stdout).not.toContain("Error:");
  expect(result.exitCode).toBe(0);
  return result.stdout + result.stderr;
}

beforeEach(async () => {
  root = join(tmpdir(), `dr-conflict-cli-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(root, { recursive: true });
  await Model.init(root, { name: "Conflict CLI", version: "0.1.0" });
  await ok("add", "product", "feature", "thing", "--description", "original", "--attributes", '{"priority":"high","status":"planned"}');
  await ok("changeset", "create", "plan");
  await ok("changeset", "activate", "plan");
  await ok("update", THING, "--description", "plan text");
  await ok("changeset", "deactivate");
  await ok("update", THING, "--description", "base text");
  await ok("changeset", "activate", "plan");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("dr update on a field the plan and the base both changed (#2711)", () => {
  it("lands the value sent again", async () => {
    const refused = await dr("changeset", "commit", "plan", "--force");
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain("'description'");

    expect(await ok("update", THING, "--description", "plan text")).toContain("lands over the base's");

    await ok("changeset", "commit", "plan", "--force");
    const landed = (await (await Model.load(root)).getBaseLayer("product"))!.getElement(THING)!;
    expect(landed.description).toBe("plan text");
  });
});
