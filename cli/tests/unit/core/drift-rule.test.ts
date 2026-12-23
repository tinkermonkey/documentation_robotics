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
import {
  driftBaseline,
  driftBaselineCandidates,
  driftCommits,
  driftLogArgs,
  isLargeCommitDrift,
  firstLanded,
  landingLogArgs,
  MAX_DRIFT_COMMITS,
  parseDriftLog,
  planCovers,
  reconciledThrough,
  type DriftCommit,
} from "../../../src/core/drift-rule.js";
import { LARGE_DRIFT } from "../../../src/mcp/tools/project-status.js";
import { verifiedPlanCoverage } from "../../../src/mcp/tools/project-status-collectors.js";
import { runGit } from "../../../src/mcp/tools/codebase-shared.js";

const ci = (await import(pathToFileURL(path.resolve(import.meta.dir, "../../../../scripts/dr-model-check.mjs")).href)) as {
  CONFIG: { MAX_DRIFT_COMMITS: number; LANDINGS_DIR: string; SOURCE_PATHS: string[] };
  baselineCandidates(stamp: { code_commit?: string; read_commit?: string }): string[];
  stampCommits(yaml: string): { code_commit?: string; read_commit?: string } | null;
  measureDrift(
    cwd: string,
    ref: string
  ): { baseline: string; commits: number; files: number; covered: { files: number; commits: number }; overThreshold: boolean };
  driftLogArgs(from: string, head: string, paths: string[]): string[];
  landingLogArgs(from: string, head: string, paths: string[]): string[];
  parseDriftLog(stdout: string): DriftCommit[];
  firstLanded(commits: DriftCommit[]): Map<string, string>;
  driftCommits(commits: DriftCommit[], counts: (file: string) => boolean): DriftCommit[];
  planCovers(file: string, reach: object): { changedAfterRead: boolean; rangeOnly: boolean } | undefined;
  planCoveredFiles(cwd: string, ref: string, head: string, from: string, files: string[]): { covered: Map<string, unknown>; reached: Map<string, string[]> };
  reconciledThrough(points: Map<string, string[]>, through: Map<string, Set<string>>): (file: string, sha: string) => boolean;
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

  it("builds the same git commands and reads their output alike (#2447)", () => {
    expect(ci.driftLogArgs("a", "HEAD", ["cli/src"])).toEqual(driftLogArgs("a", "HEAD", ["cli/src"]));
    expect(ci.landingLogArgs("a", "HEAD", ["x/*/metadata.yaml"])).toEqual(landingLogArgs("a", "HEAD", ["x/*/metadata.yaml"]));
    const log = "\x1eccc\n\ncli/src/a.ts\ncli/src/b.ts\n\x1ebbb\n\x1eaaa\n\ncli/src/a.ts\n";
    expect(ci.parseDriftLog(log)).toEqual(parseDriftLog(log));
    expect([...ci.firstLanded(parseDriftLog(log))]).toEqual([...firstLanded(parseDriftLog(log))]);
    // the oldest commit that touched a file is where it landed: a.ts was last listed (oldest) under aaa
    expect(firstLanded(parseDriftLog(log)).get("cli/src/a.ts")).toBe("aaa");
    const counts = (f: string, sha: string) => f.endsWith("a.ts") && sha !== "aaa";
    expect(ci.driftCommits(parseDriftLog(log), counts)).toEqual(driftCommits(parseDriftLog(log), counts));
    const points = new Map([["cli/src/a.ts", ["p"]]]);
    const through = new Map([["p", new Set(["aaa"])]]);
    for (const [file, sha] of [["cli/src/a.ts", "aaa"], ["cli/src/a.ts", "ccc"], ["cli/src/b.ts", "aaa"]]) {
      expect(ci.reconciledThrough(points, through)(file, sha)).toBe(reconciledThrough(points, through)(file, sha));
    }
    const reach = { named: new Set(["n"]), range: new Set(["n", "r"]), sinceRead: new Set(["n"]), sinceLanding: new Set<string>() };
    for (const file of ["n", "r", "x"]) expect(ci.planCovers(file, reach)).toEqual(planCovers(file, reach));
  });

  it("finds the same landing and covers the same files when a plan lands on a side branch (#2447)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "drift-cover-"));
    git(cwd, "init", "-q", "-b", "main");
    commit(cwd, "cli/src/a.ts", "0");
    commit(cwd, "cli/src/b.ts", "0");
    const base = commit(cwd, `${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`, "reconciled:\n  changeset: x\n");
    commit(cwd, `${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`, `reconciled:\n  changeset: x\n  code_commit: ${base}\n`);

    // The plan's branch: the build, its kept as-built record (naming a.ts only), a review fix, then main merged in.
    git(cwd, "checkout", "-qb", "feat");
    commit(cwd, "cli/src/a.ts", "1");
    writeFileSync(path.join(cwd, "cli/src/b.ts"), "1");
    const built = commit(cwd, "cli/src/a.ts", "2");
    const records = "documentation-robotics/changesets";
    commit(cwd, `${records}/changeset-plan/metadata.yaml`, "id: changeset-plan\nname: the-plan\nstatus: committed\npurpose: plan\n");
    writeFileSync(
      path.join(cwd, `${records}/changeset-plan/changes.yaml`),
      "- type: add\n  elementId: application.applicationservice.a\n  layerName: application\n  timestamp: 2026-12-01T00:00:00.000Z\n  sequenceNumber: 0\n"
    );
    mkdirSync(path.join(cwd, `${records}/changeset-record`), { recursive: true });
    writeFileSync(
      path.join(cwd, `${records}/changeset-record/changes.yaml`),
      "- type: add\n  elementId: application.applicationservice.a\n  layerName: application\n  after:\n    id: x\n    path: application.applicationservice.a\n" +
        "    name: a\n    source_reference:\n      provenance: extracted\n      locations:\n        - file: cli/src/a.ts\n  timestamp: 2026-12-01T00:00:00.000Z\n  sequenceNumber: 0\n"
    );
    const landing = commit(
      cwd,
      `${records}/changeset-record/metadata.yaml`,
      "id: changeset-record\nname: as-built\ndescription: as built\ncreated: 2026-12-01T00:00:00.000Z\nmodified: 2026-12-01T00:00:00.000Z\n" +
        "status: recorded\nbaseSnapshot: v2:sha256:00\norigin:\n  kind: extract\npurpose: verification\nverifies: changeset-plan\n" +
        `scope:\n  since: origin/main\n  codeCommit: ${built}\nstats:\n  additions: 1\n  modifications: 0\n  deletions: 0\nlastSequence: 1\n`
    );
    commit(cwd, "cli/src/a.ts", "3"); // the review fix, after the record read the code
    git(cwd, "checkout", "-q", "main");
    commit(cwd, "cli/src/c.ts", "0"); // lands on main meanwhile: no plan covers it
    git(cwd, "checkout", "-q", "feat");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "merge main into feat", "main");
    git(cwd, "checkout", "-q", "main");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "Merge pull request", "feat");
    const merged = git(cwd, "rev-parse", "HEAD");

    // The landing is where the record first reached main's first-parent line: the PR's merge, not the record's own commit
    // on the branch, and not the merge of main into the branch that carried it in.
    const landings = parseDriftLog(git(cwd, ...landingLogArgs(base, "HEAD", [`${records}/*/metadata.yaml`])));
    expect(firstLanded(landings).get(`${records}/changeset-record/metadata.yaml`)).toBe(merged);
    expect(landing).not.toBe(merged);

    const files = ["cli/src/a.ts", "cli/src/b.ts", "cli/src/c.ts"];
    const project = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files);
    const script = ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files);
    expect([...script.covered]).toEqual([...project.covered]);
    expect([...script.reached]).toEqual([...project.reached]);
    expect(Object.fromEntries(project.covered)).toEqual({
      "cli/src/a.ts": { plan: "the-plan", changedAfterRead: true, rangeOnly: false },
      "cli/src/b.ts": { plan: "the-plan", changedAfterRead: false, rangeOnly: true },
    });

    // c.ts is drift: the commit that changed it on main, and the merge that brought it into the branch.
    const measured = ci.measureDrift(cwd, "HEAD");
    expect(measured).toMatchObject({ files: 1, commits: 2, covered: { files: 2 } });

    // A change after the landing puts a.ts back, and both see the plan reached it through the merge.
    commit(cwd, "cli/src/a.ts", "4");
    const after = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files);
    expect([...ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files).reached]).toEqual([...after.reached]);
    expect(after.reached.get("cli/src/a.ts")).toEqual([merged]);
    expect(ci.measureDrift(cwd, "HEAD")).toMatchObject({ files: 2, commits: 3 });
  });

  it("keeps a plan's landing where its record first reached the line when a later branch carries a copy of it (#2566)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "drift-copy-"));
    git(cwd, "init", "-q", "-b", "main");
    commit(cwd, "cli/src/a.ts", "0");
    commit(cwd, "cli/src/b.ts", "0");
    const base = commit(cwd, `${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`, "reconciled:\n  changeset: x\n");
    commit(cwd, `${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`, `reconciled:\n  changeset: x\n  code_commit: ${base}\n`);
    const merge = (branch: string, message: string) =>
      git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", message, branch);

    // A later branch starts before the first plan lands.
    git(cwd, "checkout", "-qb", "later");
    commit(cwd, "cli/src/d.ts", "0");

    // The first plan: a build changing a.ts and b.ts, and its kept record naming a.ts. It merges into main.
    git(cwd, "checkout", "-q", "main");
    git(cwd, "checkout", "-qb", "feat");
    writeFileSync(path.join(cwd, "cli/src/b.ts"), "1");
    const built = commit(cwd, "cli/src/a.ts", "1");
    const records = "documentation-robotics/changesets";
    mkdirSync(path.join(cwd, `${records}/changeset-record`), { recursive: true });
    writeFileSync(
      path.join(cwd, `${records}/changeset-record/changes.yaml`),
      "- type: add\n  elementId: application.applicationservice.a\n  layerName: application\n  after:\n    id: x\n    path: application.applicationservice.a\n" +
        "    name: a\n    source_reference:\n      provenance: extracted\n      locations:\n        - file: cli/src/a.ts\n  timestamp: 2026-12-01T00:00:00.000Z\n  sequenceNumber: 0\n"
    );
    commit(
      cwd,
      `${records}/changeset-record/metadata.yaml`,
      "id: changeset-record\nname: as-built\ndescription: as built\ncreated: 2026-12-01T00:00:00.000Z\nmodified: 2026-12-01T00:00:00.000Z\n" +
        "status: recorded\nbaseSnapshot: v2:sha256:00\norigin:\n  kind: extract\npurpose: verification\nverifies: changeset-plan\n" +
        `scope:\n  since: origin/main\n  codeCommit: ${built}\nstats:\n  additions: 1\n  modifications: 0\n  deletions: 0\nlastSequence: 1\n`
    );
    git(cwd, "checkout", "-q", "main");
    merge("feat", "Merge pull request: the first plan");
    const firstMerge = git(cwd, "rev-parse", "HEAD");

    // The later branch carries the first plan's record, and its files, in one flattened single-parent commit, then merges.
    git(cwd, "checkout", "-q", "later");
    git(cwd, "checkout", firstMerge, "--", "cli/src/a.ts", "cli/src/b.ts", `${records}/changeset-record`);
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "flattened copy of main's changes");
    git(cwd, "checkout", "-q", "main");
    merge("later", "Merge pull request: the later PR");

    // Its landing is the first plan's merge, not the later branch's commit or merge.
    const landings = parseDriftLog(git(cwd, ...landingLogArgs(base, "HEAD", [`${records}/*/metadata.yaml`])));
    expect(firstLanded(landings).get(`${records}/changeset-record/metadata.yaml`)).toBe(firstMerge);
    expect(ci.firstLanded(landings).get(`${records}/changeset-record/metadata.yaml`)).toBe(firstMerge);

    const files = ["cli/src/a.ts", "cli/src/b.ts"];
    const project = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files);
    const script = ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files);
    expect([...script.covered]).toEqual([...project.covered]);
    expect(script.reached.size).toBe(0);
    expect(project.reached.size).toBe(0);
    expect(Object.fromEntries(project.covered)).toEqual({
      "cli/src/a.ts": { plan: "changeset-plan", changedAfterRead: false, rangeOnly: false },
      "cli/src/b.ts": { plan: "changeset-plan", changedAfterRead: false, rangeOnly: true },
    });
    // d.ts, the later branch's own change, is the only drift
    expect(ci.measureDrift(cwd, "HEAD")).toMatchObject({ files: 1, covered: { files: 2 } });
  });
});
