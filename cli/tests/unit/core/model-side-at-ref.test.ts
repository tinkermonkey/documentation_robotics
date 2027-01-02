/**
 * The model as a git ref holds it (#2748): the committed model alone is taken out of git, not the
 * changeset folders beside it.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { modelSideAtRef } from "../../../src/core/model-merge.js";

let top: string;
let project: string;
let empty: string;
let first: string;

function git(...args: string[]): string {
  const r = childProcess.spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: top, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  writeFileSync(path.join(project, file), text);
}

const layer = (names: string[]) =>
  names
    .map((name, i) => `${name}:\n  id: 0000000${i}-0000-4000-8000-000000000000\n  path: application.applicationfunction.${name}\n  spec_node_id: application.applicationfunction\n  type: applicationfunction\n  layer_id: application\n  name: ${name}\n`)
    .join("");

beforeAll(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "model-side-")));
  // the project is a folder of the repository
  project = path.join(top, "app");
  git("init", "-q", "-b", "main");
  write("README.md", "no model yet\n");
  git("add", "-A");
  git("commit", "-qm", "empty");
  empty = git("rev-parse", "HEAD");

  write("documentation-robotics/model/manifest.yaml", "version: 1.0.0\nproject:\n  name: t\n  version: 1.0.0\nlayers:\n  application:\n    order: 5\n    name: application\n    path: documentation-robotics/model/05_application/\n    enabled: true\n");
  write("documentation-robotics/model/05_application/applicationfunctions.yaml", layer(["one"]));
  write("documentation-robotics/changesets/old/changes.yaml", "changes: []\n");
  git("add", "-A");
  git("commit", "-qm", "model");
  first = git("rev-parse", "HEAD");

  write("documentation-robotics/model/05_application/applicationfunctions.yaml", layer(["one", "two"]));
  git("add", "-A");
  git("commit", "-qm", "more");
});

afterAll(() => rmSync(top, { recursive: true, force: true }));

const names = async (ref: string) => [...(await modelSideAtRef(project, ref)).elements.values()].map((e) => e.record.name).sort();

describe("the model as a git ref holds it (#2748)", () => {
  it("is the model the ref committed", async () => {
    expect(await names(first)).toEqual(["one"]);
    expect(await names("HEAD")).toEqual(["one", "two"]);
  });

  it("takes only the model folder out of git", async () => {
    const spawned = spyOn(childProcess, "spawn");
    try {
      await modelSideAtRef(project, first);
      const archive = spawned.mock.calls.map((call) => (call as unknown as [string, string[]])[1]).find((args) => args.includes("archive") && args.includes(first));
      expect(archive?.slice(-3)).toEqual([first, "--", "app/documentation-robotics/model"]);
    } finally {
      spawned.mockRestore();
    }
  });

  it("is refused where the ref has no model", async () => {
    await expect(modelSideAtRef(project, empty)).rejects.toThrow(/did not match any files|git archive/);
  });
});
