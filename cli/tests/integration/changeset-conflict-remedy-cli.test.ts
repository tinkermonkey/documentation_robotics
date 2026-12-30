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

describe("dr changeset commit --on-conflict keep-base (#2337)", () => {
  const baseThing = async () => (await (await Model.load(root)).getBaseLayer("product"))!.getElement(THING)!;

  it("is refused by default, naming both values and the option", async () => {
    const refused = await dr("changeset", "commit", "plan", "--force");
    expect(refused.exitCode).not.toBe(0);
    const said = refused.stderr + refused.stdout;
    expect(said).toContain('the base has "base text", the plan "plan text"');
    expect(said).toContain("--on-conflict keep-base");
    expect((await baseThing()).description).toBe("base text");
  });

  it("names the plan and the project in every keep-base command the refusal prints", async () => {
    await ok("changeset", "deactivate");
    const refused = await runDr(["changeset", "commit", "plan", "--force", "--model", root], { cwd: tmpdir() });
    const commands = (refused.stderr + refused.stdout).match(/dr changeset commit [^;,()]*--on-conflict keep-base[^;,() ]*(?: --model \S+)?/g);
    expect(commands?.length).toBeGreaterThan(1);
    for (const command of commands!) expect(command).toStartWith(`dr changeset commit "plan" --on-conflict keep-base --model ${root}`);
  });

  it("writes a plan's name with a $ in it into the command as it is", async () => {
    await ok("changeset", "deactivate");
    await ok("changeset", "create", "US$$ plan");
    await ok("changeset", "activate", "US$$ plan");
    await ok("update", THING, "--description", "priced");
    await ok("changeset", "deactivate");
    await ok("update", THING, "--description", "base again");
    const refused = await dr("changeset", "commit", "US$$ plan", "--force");
    const said = refused.stderr + refused.stdout;
    expect(said).toContain("dr changeset commit 'US$$ plan' --on-conflict keep-base");
    expect(said).not.toContain("'US$ plan'");
  });

  it("keeps the base's value and lands the rest of the plan, saying what it kept", async () => {
    // The plan is active, so this is staged into it: something only the plan has.
    await ok("add", "product", "feature", "other", "--attributes", '{"priority":"high","status":"planned"}');

    const said = await ok("changeset", "commit", "plan", "--force", "--on-conflict", "keep-base");
    expect(said).toContain('\'description\' stays "base text", where the plan has "plan text"');
    expect((await baseThing()).description).toBe("base text");
    const layer = (await (await Model.load(root)).getBaseLayer("product"))!;
    expect(layer.getElement("product.feature.other")).toBeDefined();
  });

  it("refuses a value it doesn't know", async () => {
    const refused = await dr("changeset", "commit", "plan", "--on-conflict", "keep-plan");
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain("keep-base");
    expect((await baseThing()).description).toBe("base text");
  });
});
