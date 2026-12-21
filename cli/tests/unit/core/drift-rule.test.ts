/**
 * Holds the two implementations of the drift rule together (#2352): core/drift-rule.ts, which
 * project_status counts by, and scripts/dr-model-check.mjs, the CI check's plain-JavaScript copy.
 * Both are run on the same stamps and the same repository; a change to one that the other lacks fails here.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { driftBaseline, driftBaselineCandidates, isLargeCommitDrift, MAX_DRIFT_COMMITS } from "../../../src/core/drift-rule.js";
import { LARGE_DRIFT } from "../../../src/mcp/tools/project-status.js";

const ci = (await import(pathToFileURL(path.resolve(import.meta.dir, "../../../../scripts/dr-model-check.mjs")).href)) as {
  CONFIG: { MAX_DRIFT_COMMITS: number; LANDINGS_DIR: string; SOURCE_PATHS: string[] };
  baselineCandidates(stamp: { code_commit?: string; read_commit?: string }): string[];
  stampCommits(yaml: string): { code_commit?: string; read_commit?: string } | null;
  measureDrift(cwd: string, ref: string): { baseline: string; commits: number; overThreshold: boolean };
};

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
function commit(cwd: string, file: string, text: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}

describe("one drift rule for project_status and the CI check (#2352)", () => {
  it("uses the same commit limit, and project_status's large bound is the CI check's", () => {
    expect(ci.CONFIG.MAX_DRIFT_COMMITS).toBe(MAX_DRIFT_COMMITS);
    expect(LARGE_DRIFT.commits).toBe(MAX_DRIFT_COMMITS + 1);
    expect(isLargeCommitDrift(MAX_DRIFT_COMMITS)).toBe(false);
    expect(isLargeCommitDrift(MAX_DRIFT_COMMITS + 1)).toBe(true);
  });

  it("reads a stamp's commits and orders the baseline candidates alike", () => {
    const stamps = [
      { code_commit: "abcdef1", read_commit: "1234567" },
      { code_commit: "abcdef1" },
      { code_commit: "abcdef1", read_commit: "abcdef1" },
    ];
    for (const stamp of stamps) {
      const yaml = `reconciled:\n  changeset: x\n${Object.entries(stamp).map(([k, v]) => `  ${k}: "${v}"\n`).join("")}`;
      expect(ci.stampCommits(yaml)).toEqual(stamp);
      expect(ci.baselineCandidates(stamp)).toEqual(driftBaselineCandidates(stamp));
    }
    expect(driftBaselineCandidates({ code_commit: "abcdef1", read_commit: "1234567" })).toEqual(["1234567", "abcdef1"]);
  });

  it("picks the same baseline and gives the same large verdict on one repository", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "drift-rule-"));
    git(cwd, "init", "-q", "-b", "main");
    const code = commit(cwd, "cli/src/a.ts", "0");
    const read = commit(cwd, "cli/src/read.ts", "1");
    const has = (c: string) => spawnSync("git", ["cat-file", "-e", `${c}^{commit}`], { cwd }).status === 0;
    const landing = `${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`;
    const gone = "deadbeef".repeat(5);

    for (const stamp of [{ code_commit: code, read_commit: read }, { code_commit: code, read_commit: gone }, { code_commit: code }]) {
      const yaml = `reconciled:\n  changeset: x\n  code_commit: ${stamp.code_commit}\n${"read_commit" in stamp ? `  read_commit: ${stamp.read_commit}\n` : ""}`;
      const head = commit(cwd, landing, yaml);
      const measured = ci.measureDrift(cwd, head);
      expect(measured.baseline).toBe(driftBaseline(stamp, has)!);
    }

    // The same count of code commits is large for both, or for neither.
    const last = ci.measureDrift(cwd, "HEAD");
    for (let i = 0; i <= MAX_DRIFT_COMMITS; i++) {
      const measured = ci.measureDrift(cwd, "HEAD");
      expect(measured.overThreshold).toBe(isLargeCommitDrift(measured.commits));
      commit(cwd, `cli/src/m${i}.ts`, String(i));
    }
    expect(last.commits).toBeLessThanOrEqual(MAX_DRIFT_COMMITS);
    expect(ci.measureDrift(cwd, "HEAD").overThreshold).toBe(true);
  });
});
