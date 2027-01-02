/**
 * Holds project_status and the CI check to one drift answer (#2352). The rule is core/drift-rule.ts for both, but each
 * reads the stamps, the plans' records and the model its own way (the CLI's storage; the script's plain reading at a git
 * ref), so both are run on the same repository here, and a difference fails.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  driftBaseline,
  driftBaselineCandidates,
  driftCommits,
  isLargeCommitDrift,
  firstLanded,
  landingLogArgs,
  MAX_DRIFT_COMMITS,
  parseDriftLog,
  planCovers,
  reconciledThrough,
  elementsNotInModel,
  filesNotCredited,
  withoutVersionBumps,
  notElementRules,
  yamlLocations,
  indexModel,
  type DriftGit,
  type LeftUndecided,
  type PlanRecord,
  type RecordedNotInModel,
  type RecordsCoverage,
} from "../../../src/core/drift-rule.js";
import { LARGE_DRIFT } from "../../../src/mcp/tools/project-status.js";
import { modelIndex, verifiedPlanCoverage } from "../../../src/mcp/tools/project-status-collectors.js";
import { Model } from "../../../src/core/model.js";
import { ruleNameFor, saveProjectRule } from "../../../src/analyzers/project-rules.js";
import { exactly } from "../../../src/mcp/tools/codebase-extract-reject.js";
import { runGit } from "../../../src/mcp/tools/codebase-shared.js";

const ci = (await import(pathToFileURL(path.resolve(import.meta.dir, "../../../../scripts/dr-model-check.mjs")).href)) as {
  CONFIG: { MAX_DRIFT_COMMITS: number; LANDINGS_DIR: string; SOURCE_PATHS: string[] };
  stampCommits(yaml: string): { code_commit?: string; read_commit?: string } | null;
  measureDrift(
    cwd: string,
    ref: string
  ): Promise<{
    baseline: string;
    commits: number;
    files: number;
    covered: { files: number; commits: number; notRead?: number };
    versionOnly?: string[];
    recordedNotInModel?: RecordedNotInModel[];
    leftUndecided?: LeftUndecided[];
    overThreshold: boolean;
  }>;
  planCoveredFiles(cwd: string, ref: string, head: string, from: string, files: string[]): Promise<RecordsCoverage>;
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

const MODEL_FILE = "documentation-robotics/model/05_application/applicationservice.yaml";
/** A model of the given application services, each sourced at a file and symbol, on disk (committed by the next commit). */
function writeModel(cwd: string, elements: Array<{ name: string; file: string; symbol?: string }>): void {
  const dir = path.join(cwd, "documentation-robotics/model");
  mkdirSync(path.join(dir, "05_application"), { recursive: true });
  writeFileSync(
    path.join(dir, "manifest.yaml"),
    "version: 1.0.0\nproject:\n  name: t\n  version: 1.0.0\nlayers:\n  application:\n    order: 5\n    name: application\n    path: documentation-robotics/model/05_application/\n    enabled: true\n"
  );
  writeFileSync(
    path.join(cwd, MODEL_FILE),
    elements
      .map(
        ({ name, file, symbol }, i) =>
          `application.applicationservice.${name}:\n  id: 00000000-0000-4000-8000-00000000000${i}\n  path: application.applicationservice.${name}\n  spec_node_id: application.applicationservice\n` +
          `  type: applicationservice\n  layer_id: application\n  name: ${name}\n  source_reference:\n    provenance: extracted\n    locations:\n      - file: ${file}\n${symbol ? `        symbol: ${JSON.stringify(symbol)}\n` : ""}`
      )
      .join("")
  );
}
/** The model's ids and sources as project_status reads them. */
const index = async (cwd: string) => modelIndex(await Model.load(cwd, { lazyLoad: false }), "");

describe("one drift rule for project_status and the CI check (#2352)", () => {
  it("uses the same commit limit, and project_status's large bound is the CI check's", () => {
    expect(ci.CONFIG.MAX_DRIFT_COMMITS).toBe(MAX_DRIFT_COMMITS);
    expect(LARGE_DRIFT.commits).toBe(MAX_DRIFT_COMMITS + 1);
    expect(isLargeCommitDrift(MAX_DRIFT_COMMITS)).toBe(false);
    expect(isLargeCommitDrift(MAX_DRIFT_COMMITS + 1)).toBe(true);
  });

  it("reads a stamp's commits, and orders the baseline candidates", () => {
    const stamps = [
      { code_commit: "abcdef1", read_commit: "1234567" },
      { code_commit: "abcdef1" },
      { code_commit: "abcdef1", read_commit: "abcdef1" },
    ];
    for (const stamp of stamps) {
      const yaml = `reconciled:\n  changeset: x\n${Object.entries(stamp).map(([k, v]) => `  ${k}: "${v}"\n`).join("")}`;
      expect(ci.stampCommits(yaml)).toEqual(stamp);
    }
    expect(driftBaselineCandidates({ code_commit: "abcdef1", read_commit: "1234567" })).toEqual(["1234567", "abcdef1"]);
  });

  it("picks the same baseline and gives the same large verdict on one repository", async () => {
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
      const measured = await ci.measureDrift(cwd, head);
      expect(measured.baseline).toBe(driftBaseline(stamp, has)!);
    }

    // The same count of code commits is large for both, or for neither.
    const last = await ci.measureDrift(cwd, "HEAD");
    for (let i = 0; i <= MAX_DRIFT_COMMITS; i++) {
      const measured = await ci.measureDrift(cwd, "HEAD");
      expect(measured.overThreshold).toBe(isLargeCommitDrift(measured.commits));
      commit(cwd, `cli/src/m${i}.ts`, String(i));
    }
    expect(last.commits).toBeLessThanOrEqual(MAX_DRIFT_COMMITS);
    expect((await ci.measureDrift(cwd, "HEAD")).overThreshold).toBe(true);
  });

  it("lists the commits with their files, and counts by file and commit (#2447)", () => {
    const log = "\x1eccc\n\ncli/src/a.ts\ncli/src/b.ts\n\x1ebbb\n\x1eaaa\n\ncli/src/a.ts\n";
    // the oldest commit that touched a file is where it landed: a.ts was last listed (oldest) under aaa
    expect(firstLanded(parseDriftLog(log)).get("cli/src/a.ts")).toBe("aaa");
    const counts = (f: string, sha: string) => f.endsWith("a.ts") && sha !== "aaa";
    expect(driftCommits(parseDriftLog(log), counts).map((c) => c.sha)).toEqual(["ccc"]);
    const reconciled = reconciledThrough(new Map([["cli/src/a.ts", ["p"]]]), new Map([["p", new Set(["aaa"])]]));
    expect([reconciled("cli/src/a.ts", "aaa"), reconciled("cli/src/a.ts", "ccc"), reconciled("cli/src/b.ts", "aaa")]).toEqual([true, false, false]);
    const reach = { named: new Set(["n"]), range: new Set(["n", "r"]), sinceRead: new Set(["n"]), sinceLanding: new Set<string>() };
    expect(["n", "r", "x"].map((file) => planCovers(file, reach))).toEqual([
      { changedAfterRead: true, rangeOnly: false },
      { changedAfterRead: false, rangeOnly: true },
      undefined,
    ]);
  });

  it("finds the same landing and covers the same files when a plan lands on a side branch (#2447)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "drift-cover-"));
    git(cwd, "init", "-q", "-b", "main");
    writeModel(cwd, [{ name: "a", file: "cli/src/a.ts" }]);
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
    const project = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files, await index(cwd));
    const script = await ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files);
    expect([...script.covered]).toEqual([...project.covered]);
    expect([...script.reached]).toEqual([...project.reached]);
    expect(Object.fromEntries(project.covered)).toEqual({
      "cli/src/a.ts": { plan: "the-plan", changedAfterRead: true, rangeOnly: false },
      "cli/src/b.ts": { plan: "the-plan", changedAfterRead: false, rangeOnly: true },
    });

    // c.ts is drift: the commit that changed it on main, and the merge that brought it into the branch.
    const measured = await ci.measureDrift(cwd, "HEAD");
    expect(measured).toMatchObject({ files: 1, commits: 2, covered: { files: 2 } });

    // A change after the landing puts a.ts back, and both see the plan reached it through the merge.
    commit(cwd, "cli/src/a.ts", "4");
    const after = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files, await index(cwd));
    expect([...(await ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files)).reached]).toEqual([...after.reached]);
    expect(after.reached.get("cli/src/a.ts")).toEqual([merged]);
    expect(await ci.measureDrift(cwd, "HEAD")).toMatchObject({ files: 2, commits: 3 });
  });

  it("keeps a plan's landing where its record first reached the line when a later branch carries a copy of it (#2566)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "drift-copy-"));
    git(cwd, "init", "-q", "-b", "main");
    writeModel(cwd, [{ name: "a", file: "cli/src/a.ts" }]);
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

    const files = ["cli/src/a.ts", "cli/src/b.ts"];
    const project = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files, await index(cwd));
    const script = await ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files);
    expect([...script.covered]).toEqual([...project.covered]);
    expect(script.reached.size).toBe(0);
    expect(project.reached.size).toBe(0);
    expect(Object.fromEntries(project.covered)).toEqual({
      "cli/src/a.ts": { plan: "changeset-plan", changedAfterRead: false, rangeOnly: false },
      "cli/src/b.ts": { plan: "changeset-plan", changedAfterRead: false, rangeOnly: true },
    });
    // d.ts, the later branch's own change, is the only drift
    expect(await ci.measureDrift(cwd, "HEAD")).toMatchObject({ files: 1, covered: { files: 2 } });
  });

  it("doesn't credit a file with a recorded element that never reached the model, and lists it the same way (#2623)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "drift-unlanded-"));
    git(cwd, "init", "-q", "-b", "main");
    writeModel(cwd, [{ name: "taken-out", file: "cli/src/gone.ts", symbol: "takenOut" }]);
    const files = ["landed", "missing", "renamed", "gone", "removed", "read"].map((name) => `cli/src/${name}.ts`);
    for (const file of files) commit(cwd, file, "0");
    const stamp = `${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`;
    const base = commit(cwd, stamp, "reconciled:\n  changeset: x\n");
    commit(cwd, stamp, `reconciled:\n  changeset: x\n  code_commit: ${base}\n`);

    // The build, and its record: it adds an element on five of the six files; the sixth was read and found to add nothing.
    git(cwd, "checkout", "-qb", "feat");
    const code: Record<string, string> = {
      landed: "export function landed() {}",
      missing: 'it("says \\"hi\\" to all", () => {})',
      renamed: "export function renamed() {}",
      gone: "export function takenOut() {}",
      removed: "export function other() {}",
      read: "export const read = 1;",
    };
    for (const [name, text] of Object.entries(code)) writeFileSync(path.join(cwd, `cli/src/${name}.ts`), text);
    const built = commit(cwd, "cli/src/read.ts", code.read);
    const symbols: Record<string, [string, string]> = {
      landed: ["landed", "landed"],
      missing: ["missing", 'a suite > says "hi" to all'],
      renamed: ["old-name", "renamed"],
      gone: ["taken-out", "takenOut"],
      removed: ["removed", "Class.removedInReview"],
    };
    const records = "documentation-robotics/changesets";
    mkdirSync(path.join(cwd, `${records}/changeset-record`), { recursive: true });
    const change = ([file, [name, symbol]]: [string, [string, string]], i: number) => ({
      type: "add",
      elementId: `application.applicationservice.${name}`,
      layerName: "application",
      after: { name, source_reference: { provenance: "extracted", locations: [{ file: `cli/src/${file}.ts`, symbol }] } },
      timestamp: "2026-12-01T00:00:00.000Z",
      sequenceNumber: i,
    });
    writeFileSync(
      path.join(cwd, `${records}/changeset-record/changes.yaml`),
      Object.entries(symbols).map((entry, i) => `- ${JSON.stringify(change(entry, i))}\n#\n`).join("")
    );
    // The model as the plan landed it: one under another name, two of the record's not there; taken-out is.
    writeModel(cwd, [
      { name: "landed", file: "cli/src/landed.ts", symbol: "landed" },
      { name: "new-name", file: "cli/src/renamed.ts", symbol: "renamed" },
      { name: "taken-out", file: "cli/src/gone.ts", symbol: "takenOut" },
    ]);
    commit(
      cwd,
      `${records}/changeset-record/metadata.yaml`,
      "id: changeset-record\nname: as-built\ndescription: as built\ncreated: 2026-12-01T00:00:00.000Z\nmodified: 2026-12-01T00:00:00.000Z\n" +
        "status: recorded\nbaseSnapshot: v2:sha256:00\norigin:\n  kind: extract\npurpose: verification\nverifies: the-plan\n" +
        `scope:\n  since: origin/main\n  codeCommit: ${built}\nstats:\n  additions: 5\n  modifications: 0\n  deletions: 0\nlastSequence: 5\n`
    );
    git(cwd, "checkout", "-q", "main");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "Merge pull request", "feat");
    // Later the model drops an element the plan did land: that was accounted for.
    writeModel(cwd, [
      { name: "landed", file: "cli/src/landed.ts", symbol: "landed" },
      { name: "new-name", file: "cli/src/renamed.ts", symbol: "renamed" },
    ]);
    git(cwd, "add", "-A");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "the model drops one");

    const project = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files, await index(cwd));
    const script = await ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files);
    expect([...script.covered]).toEqual([...project.covered]);
    expect([...script.reached]).toEqual([...project.reached]);
    expect(script.recordedNotInModel).toEqual(project.recordedNotInModel);
    const from = { plan: "the-plan", record: "as-built" };
    expect(project.recordedNotInModel).toEqual([
      { id: "application.applicationservice.missing", file: "cli/src/missing.ts", symbols: ['a suite > says "hi" to all'], ...from },
      { id: "application.applicationservice.removed", file: "cli/src/removed.ts", symbols: ["Class.removedInReview"], ...from, symbolNotFound: true },
    ]);
    // Only the file whose code still holds the element loses the credit; the one read and found to add nothing keeps it.
    expect([...project.covered.keys()].sort()).toEqual(files.filter((f) => f !== "cli/src/missing.ts").sort());
    expect(project.covered.get("cli/src/read.ts")).toEqual({ plan: "the-plan", changedAfterRead: false, rangeOnly: true });
    const measured = await ci.measureDrift(cwd, "HEAD");
    expect(measured).toMatchObject({ files: 1, covered: { files: 5 } });
    // the landing still reconciles its own commits: one missing element doesn't bring the plan's whole build back
    expect(measured.commits).toBe(0);

    // Landing the element clears it, with nothing to change in the record.
    writeModel(cwd, [
      { name: "landed", file: "cli/src/landed.ts", symbol: "landed" },
      { name: "new-name", file: "cli/src/renamed.ts", symbol: "renamed" },
      { name: "missing", file: "cli/src/missing.ts", symbol: 'a suite > says "hi" to all' },
    ]);
    git(cwd, "add", "-A");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a new plan lands it");
    expect(await ci.measureDrift(cwd, "HEAD")).toMatchObject({ files: 0, commits: 0, covered: { files: 6 } });
    expect((await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files, await index(cwd))).covered.size).toBe(6);
  });

  describe("which recorded elements reached the model (#2623)", () => {
    const element = (id: string, ...locations: Array<{ file: string; symbol?: string }>) => ({ id, locations });
    const record = (adds: PlanRecord["adds"], deletes: string[] = []): PlanRecord => ({
      name: "r", plan: "p", codeCommit: "c", landing: "l", named: new Set(), adds, deletes,
    });
    /** A git whose files hold `texts`, and whose model was, at the count's start, `before` (YAML). */
    const fake = (texts: Record<string, string>, before = ""): DriftGit => async (args) =>
      args[0] === "log" ? "" : args[0] === "ls-tree" ? "m/service.yaml\0" : args[1] === "f:m/service.yaml" ? before : texts[args[1].replace("HEAD:", "")];
    const options = { modelDir: "m", from: "f", head: "HEAD" };
    const missing = async (records: PlanRecord[], model: PlanRecord["adds"], texts: Record<string, string>, before?: string) =>
      (await elementsNotInModel(fake(texts, before), records, indexModel(model), options)).map((e) => (e.symbolNotFound ? `${e.id}?` : e.id));

    it("takes one a landed record deletes as reached, and doesn't hold a file back when git can't say", async () => {
      const adds = [element("a.b.gone", { file: "x.ts", symbol: "gone" })];
      const texts = { "x.ts": "function gone() {}" };
      expect(await missing([record(adds)], [], texts)).toEqual(["a.b.gone"]);
      const slow: DriftGit = async (args) => (args[0] === "log" ? undefined : fake(texts)(args));
      const unread = await elementsNotInModel(slow, [record(adds)], indexModel([]), options);
      expect(unread).toMatchObject([{ id: "a.b.gone", historyNotRead: true }]);
      expect(filesNotCredited(unread).size).toBe(0);
      expect(await missing([record(adds), record([], ["a.b.gone"])], [], texts)).toEqual([]);
    });

    it("reads another element at the same source as a rename only when the record doesn't add both", async () => {
      const at = { file: "x.ts", symbol: "h" };
      const [operation, service, other] = [element("api.operation.h", at), element("a.service.h", at), element("a.service.other", at)];
      const texts = { "x.ts": "function h() {}" };
      expect(await missing([record([operation, service])], [operation], texts)).toEqual(["a.service.h"]);
      expect(await missing([record([service])], [other], texts)).toEqual([]);
      // one the model already had for that symbol is not the new element renamed; one that has moved there since is
      const had = (file: string) => `a.service.other:\n  name: other\n  source_reference:\n    locations:\n      - file: ${file}\n        symbol: h\n`;
      expect(await missing([record([service])], [other], texts, had("x.ts"))).toEqual(["a.service.h"]);
      expect(await missing([record([service])], [other], texts, had("elsewhere.ts"))).toEqual([]);
      expect(await missing([record([service])], [other], texts, had("x.ts").replace("symbol: h", "symbol: h2"))).toEqual([]);
      const unreadable: DriftGit = async (args) => (args[0] === "ls-tree" ? undefined : fake(texts)(args));
      expect(await elementsNotInModel(unreadable, [record([service])], indexModel([other]), options)).toMatchObject([{ id: "a.service.h", historyNotRead: true }]);
      // two recorded copies landed as one element with both locations
      const copy = element("a.b.copy", { file: "y.ts", symbol: "h" });
      const merged = element(service.id, at, { file: "y.ts", symbol: "h" });
      expect(await missing([record([service, copy])], [merged], { "y.ts": "function h() {}" })).toEqual([]);
      // an element for one symbol of a file does not stand in for one that names the whole file
      expect(await missing([record([element("a.b.file", { file: "x.ts" })])], [other], texts)).toEqual(["a.b.file"]);
    });

    it("reads source locations from YAML as it is written: quoted, folded, in either order", () => {
      const yaml = [
        "      locations:",
        "        - file: a.ts",
        "          symbol: a suite > folds a long",
        "            title over lines",
        "        - symbol: \"says \\\"hi\\\" and\\",
        "            \\ goes on\"",
        "          file: 'it''s.ts'",
        "        - file: c.ts",
        "    repository: x",
        "    file: d.ts",
      ].join("\n");
      expect(yamlLocations(yaml)).toEqual([
        { file: "a.ts", symbol: "a suite > folds a long title over lines" },
        { symbol: 'says "hi" and goes on', file: "it's.ts" },
        { file: "c.ts" },
        { file: "d.ts" },
      ]);
      expect(yamlLocations("- file: ./a.ts\r\n  symbol: a\r\n")).toEqual([{ file: "a.ts", symbol: "a" }]);
    });

    it("looks for the symbol as a whole word, and a test by its title", async () => {
      const found = async (symbol: string, text: string) => (await missing([record([element("a.b.c", { file: "x.ts", symbol })])], [], { "x.ts": text }))[0] === "a.b.c";
      expect(await found("C.get", "getAll()")).toBe(false);
      expect(await found("C.get", "get()")).toBe(true);
      expect(await found("$store", "const $store = 1")).toBe(true);
      expect(await found("a test says so.", "other")).toBe(false);
      expect(await found("a > says it's v1.2 so.", "it('says it\\'s v1.2 so.')")).toBe(true);
      expect(await found("odd.", "anything")).toBe(false);
    });
  });

  describe("what a record says became of its range's files (#2695)", () => {
    const RECORDS = "documentation-robotics/changesets";
    const RULES = "documentation-robotics/extraction-rules.yaml";
    const READ_AT = "2026-12-01T00:00:00.000Z";
    const code: Record<string, string> = {
      "cli/src/open.ts": "export function open() {}\nexport function Klass() {}\n",
      "cli/src/nothing.ts": "export const nothing = 1;\n",
      "cli/src/unread.ts": "export const unread = 1;\n",
    };
    const FILES = Object.keys(code);
    /** What extraction.json holds: `files` as the run left them. */
    const summary = (base: string, files?: unknown) => JSON.stringify({ version: 1, changesetId: "x", base, ...(files ? { files } : {}) });
    const LEFT = { undecided: [{ file: "cli/src/open.ts", symbols: ["Klass.get", "open"] }], notRead: ["cli/src/unread.ts"] };

    function record(cwd: string, name: string, options: { codeCommit: string; modified?: string; summary?: string; adds?: Array<[string, string, string]> }) {
      const dir = path.join(cwd, RECORDS, `changeset-${name}`);
      mkdirSync(dir, { recursive: true });
      const changes = (options.adds ?? []).map(([id, file, symbol], i) => ({
        type: "add", elementId: `application.applicationservice.${id}`, layerName: "application", timestamp: READ_AT, sequenceNumber: i,
        after: { name: id, source_reference: { provenance: "extracted", locations: [{ file, symbol }] } },
      }));
      writeFileSync(path.join(dir, "changes.yaml"), changes.map((c) => `- ${JSON.stringify(c)}\n#\n`).join("") || "[]\n");
      if (options.summary) writeFileSync(path.join(dir, "extraction.json"), options.summary);
      return commit(
        cwd,
        `${RECORDS}/changeset-${name}/metadata.yaml`,
        `id: changeset-${name}\nname: ${name}\ndescription: as built\ncreated: 2026-11-01T00:00:00.000Z\n${options.modified ? `modified: ${options.modified}\n` : ""}status: recorded\nbaseSnapshot: v2:sha256:00\n` +
          `origin:\n  kind: extract\npurpose: verification\nverifies: plan-of-${name}\nscope:\n  since: origin/main\n  codeCommit: ${options.codeCommit}\n`
      );
    }
    const merge = (cwd: string, branch: string) => {
      git(cwd, "checkout", "-q", "main");
      git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", `merge ${branch}`, branch);
    };
    /** A repository whose plan built three files, with a record that says (or, older, doesn't say) what became of them. */
    function landed(files?: unknown, adds?: Array<[string, string, string]>): { cwd: string; base: string } {
      const cwd = mkdtempSync(path.join(tmpdir(), "drift-files-"));
      git(cwd, "init", "-q", "-b", "main");
      writeModel(cwd, [{ name: "other", file: "cli/src/other.ts", symbol: "other" }]);
      for (const file of FILES) commit(cwd, file, "0");
      const stamp = `${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`;
      const base = commit(cwd, stamp, "reconciled:\n  changeset: x\n");
      const start = commit(cwd, stamp, `reconciled:\n  changeset: x\n  code_commit: ${base}\n`);
      git(cwd, "checkout", "-qb", "feat");
      for (const [file, text] of Object.entries(code)) commit(cwd, file, text);
      // dr leaves `modified` out when it is the newest change's time, and both readers have to take it from there.
      record(cwd, "as-built", { codeCommit: git(cwd, "rev-parse", "HEAD"), ...(adds ? {} : { modified: READ_AT }), summary: summary(start, files), adds });
      merge(cwd, "feat");
      return { cwd, base };
    }
    /** Both readers' answer, checked to be one. */
    async function both({ cwd, base }: { cwd: string; base: string }) {
      const project = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, FILES, await index(cwd));
      const script = await ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, FILES);
      expect([...script.covered]).toEqual([...project.covered]);
      expect([...script.reached]).toEqual([...project.reached]);
      expect(script.recordedNotInModel).toEqual(project.recordedNotInModel);
      expect(script.leftUndecided).toEqual(project.leftUndecided);
      return { ...project, measured: await ci.measureDrift(cwd, "HEAD") };
    }
    /** Keeps the rule `reject` with keep: true writes for one symbol. */
    async function judge(cwd: string, file: string, symbol: string, at: string) {
      const rule = { where: { file, symbol: exactly(symbol) }, as: "none", reason: "a helper: not modelled, # or 'so'", decided: { at, changeset: "x" } };
      await saveProjectRule(cwd, { name: ruleNameFor(rule, new Set()), ...rule });
      git(cwd, "add", "-A");
      git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "judged");
    }
    const from = { plan: "plan-of-as-built", record: "as-built" };

    it("counts a file whose cards were left undecided, and tells a file read that adds nothing from one nobody read", async () => {
      const repo = landed(LEFT);
      const { covered, leftUndecided, measured } = await both(repo);
      expect(leftUndecided).toEqual([
        { file: "cli/src/open.ts", symbol: "Klass.get", ...from },
        { file: "cli/src/open.ts", symbol: "open", ...from },
      ]);
      expect(Object.fromEntries(covered)).toEqual({
        "cli/src/nothing.ts": { plan: from.plan, changedAfterRead: false, rangeOnly: true, read: true },
        "cli/src/unread.ts": { plan: from.plan, changedAfterRead: false, rangeOnly: true, read: false },
      });
      // Reported, and the plan's commits stay reconciled: the check's verdict, which counts commits, doesn't move.
      expect(measured).toMatchObject({ files: 1, commits: 0, overThreshold: false, covered: { files: 2, notRead: 1 } });
      expect(measured.leftUndecided).toEqual(leftUndecided);
    });

    it("reads a record that doesn't say as before, and one that says every file was decided", async () => {
      const old = await both(landed());
      expect(old.leftUndecided).toEqual([]);
      expect([...old.covered.values()].every((c) => !("read" in c))).toBe(true);
      expect(old.measured).toMatchObject({ files: 0, commits: 0, covered: { files: 3 } });
      expect(old.measured.leftUndecided).toBeUndefined();
      const decided = await both(landed({ undecided: [], notRead: [] }));
      expect([...decided.covered.values()].map((c) => c.read)).toEqual([true, true, true]);
      // Half a field, as a damaged file would have, says nothing.
      expect((await both(landed({ undecided: [] }))).covered.get("cli/src/open.ts")).not.toHaveProperty("read");
    });

    it("stops listing what a kept rule judged since, and lists it again when a later record names it", async () => {
      const repo = landed(LEFT, [["gone", "cli/src/nothing.ts", "nothing"]]);
      const { cwd } = repo;
      expect((await both(repo)).recordedNotInModel.map((e) => e.id)).toEqual(["application.applicationservice.gone"]);
      // Decided before the record was written: the record knew better.
      await judge(cwd, "cli/src/nothing.ts", "nothing", "2026-11-30T00:00:00.000Z");
      expect((await both(repo)).recordedNotInModel).toHaveLength(1);
      await judge(cwd, "cli/src/nothing.ts", "nothing", "2026-12-02T00:00:00.000Z");
      await judge(cwd, "cli/src/open.ts", "Klass.get", "2026-12-02T00:00:00.000Z");
      const one = await both(repo);
      expect(one.recordedNotInModel).toEqual([]);
      expect(one.leftUndecided.map((e) => e.symbol)).toEqual(["open"]);
      expect(one.covered.has("cli/src/open.ts")).toBe(false);
      // An element for the other symbol settles it.
      writeModel(cwd, [{ name: "open", file: "cli/src/open.ts", symbol: "open" }]);
      git(cwd, "add", "-A");
      git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a new plan lands it");
      expect((await both(repo)).measured).toMatchObject({ files: 0, covered: { files: 3 } });
      // The symbol comes back: a later plan's record adds an element for it, and it is lost before the model has it.
      git(cwd, "checkout", "-qb", "again");
      const read = commit(cwd, "cli/src/nothing.ts", "export const nothing = 2;\n");
      record(cwd, "later", { codeCommit: read, modified: "2026-12-03T00:00:00.000Z", adds: [["nothing", "cli/src/nothing.ts", "nothing"]] });
      merge(cwd, "again");
      expect((await both(repo)).recordedNotInModel).toEqual([
        { id: "application.applicationservice.nothing", file: "cli/src/nothing.ts", symbols: ["nothing"], plan: "plan-of-later", record: "later" },
      ]);
    });

    it("stops listing a route a kept rule names with another spelling of its parameters (#2930)", async () => {
      const repo = landed({ undecided: [{ file: "cli/src/open.ts", symbols: ["GET /open/{id}", "open"] }], notRead: [] });
      await judge(repo.cwd, "cli/src/open.ts", "GET /open/:openId", "2026-12-02T00:00:00.000Z");
      expect((await both(repo)).leftUndecided.map((e) => e.symbol)).toEqual(["open"]);
    });

    it("takes a symbol whose code a later change removed as settled, but not a title or a route it can't find", async () => {
      const repo = landed({ undecided: [{ file: "cli/src/open.ts", symbols: ["GET /open", "open"] }], notRead: [] });
      commit(repo.cwd, "cli/src/open.ts", "export const reopened = 1;\n");
      expect((await both(repo)).leftUndecided.map((e) => e.symbol)).toEqual(["GET /open"]);
      git(repo.cwd, "rm", "-q", "cli/src/open.ts");
      git(repo.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "gone");
      expect((await both(repo)).leftUndecided).toEqual([]);
      // A clone without the commit the record read, as a squash merge leaves it, answers the same.
      const meta = path.join(repo.cwd, RECORDS, "changeset-as-built/metadata.yaml");
      writeFileSync(meta, readFileSync(meta, "utf-8").replace(/codeCommit: .*/, `codeCommit: ${"a".repeat(40)}`));
      git(repo.cwd, "add", "-A");
      git(repo.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "squashed");
      expect((await both(repo)).leftUndecided).toEqual([]);
    });

    it("knows a route the element spells another way than the card", async () => {
      const routes = ["GET /open/{id}", "GET /open/", "POST /open/{id}"];
      const repo = landed({ undecided: [{ file: "cli/src/open.ts", symbols: routes }], notRead: [] }, [["get-open", "cli/src/open.ts", "GET /open/:id"]]);
      expect((await both(repo)).leftUndecided.map((e) => e.symbol)).toEqual(["GET /open/", "POST /open/{id}"]);
      writeModel(repo.cwd, [{ name: "list", file: "cli/src/open.ts", symbol: "GET /open" }, { name: "post", file: "cli/src/open.ts", symbol: "POST /open/{openId}" }]);
      git(repo.cwd, "add", "-A");
      git(repo.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "modelled");
      expect((await both(repo)).leftUndecided).toEqual([]);
    });

    it("reads the files of a project in a folder of its repository", async () => {
      const { cwd, base } = landed(LEFT);
      const top = mkdtempSync(path.join(tmpdir(), "drift-sub-"));
      git(top, "init", "-q", "-b", "main");
      cpSync(path.join(cwd, "documentation-robotics"), path.join(top, "sub/documentation-robotics"), { recursive: true });
      for (const [file, text] of Object.entries(code)) mkdirSync(path.dirname(path.join(top, "sub", file)), { recursive: true }), writeFileSync(path.join(top, "sub", file), text);
      const start = commit(top, "other.txt", "x");
      expect(base).not.toBe(start);
      const meta = path.join(top, `sub/${RECORDS}/changeset-as-built/metadata.yaml`);
      const text = readFileSync(meta, "utf-8").replace(/codeCommit: .*/, `codeCommit: ${start}`);
      git(top, "rm", "-q", "--cached", `sub/${RECORDS}/changeset-as-built/metadata.yaml`);
      git(top, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "not landed yet");
      commit(top, `sub/${RECORDS}/changeset-as-built/metadata.yaml`, text);
      const project = path.join(top, "sub");
      const read = async () => (await verifiedPlanCoverage(runGit, top, project, "sub", start, FILES.map((f) => `sub/${f}`), modelIndex(await Model.load(project, { lazyLoad: false }), "sub"))).leftUndecided;
      expect((await read()).map((e) => e.file)).toEqual(["sub/cli/src/open.ts", "sub/cli/src/open.ts"]);
      await judge(project, "cli/src/open.ts", "open", "2026-12-02T00:00:00.000Z");
      expect((await read()).map((e) => e.symbol)).toEqual(["Klass.get"]);
    });

    it("reads from the rules file only a dated rule on exactly one symbol of one file", async () => {
      const cwd = mkdtempSync(path.join(tmpdir(), "drift-rules-"));
      const at = "2026-12-02T00:00:00.000Z";
      const symbols = ["Class.method", "a suite > says \"hi\": it's (100%) [ok], # and a very long title that the YAML writer folds over lines", "GET /users/{id}", "$store", "C:\\path"];
      for (const symbol of symbols) {
        const rule = { where: { file: "src/[id]/a b.ts", symbol: exactly(symbol) }, as: "none", reason: "where: file: x\n- name: not a rule", decided: { at, changeset: "x" } };
        await saveProjectRule(cwd, { name: ruleNameFor(rule, new Set()), ...rule });
      }
      const text = readFileSync(path.join(cwd, RULES), "utf-8");
      expect(notElementRules(text)).toEqual(symbols.map((symbol) => ({ file: "src/[id]/a b.ts", symbol, at })));
      expect(notElementRules(text.replace(/\n/g, "\r\n"))).toHaveLength(symbols.length);
      const rule = (where: string, rest = `as: none\n    decided:\n      at: ${at}`) => notElementRules(`version: 1\nrules:\n  - name: r\n    where:\n${where}\n    ${rest}\n    reason: x\n`);
      const exact = "      file: a.ts # its file\n      symbol: ^a$";
      expect(rule(exact)).toEqual([{ file: "a.ts", symbol: "a", at }]);
      expect(rule(`${exact}\n      label: Function`)).toEqual([]);
      expect(rule("      file:\n        - a.ts\n        - b.ts\n      symbol: ^a$")).toEqual([]);
      expect(rule("      file: a.ts\n      symbol: ^a.*$")).toEqual([]);
      expect(rule("      file: a.ts\n      symbol: ^\\w$")).toEqual([]);
      expect(rule("      files: a.ts\n      symbol: ^a$")).toEqual([]);
      expect(rule(exact, "as: none")).toEqual([]);
      expect(rule(exact, "as: none\n    decided:\n      at: 2026")).toEqual([]);
      expect(rule(exact, `as: data-model.objectschema\n    decided:\n      at: ${at}`)).toEqual([]);
      expect(notElementRules(undefined)).toEqual([]);
    });
  });

  it("lists an element a merge lost, and not one a commit took out of the model again (#2623)", async () => {
    const mergeAs = (cwd: string, branch: string, resolve?: () => void) => {
      const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
      spawnSync("git", [...id, "merge", "-q", "--no-ff", "--no-commit", branch], { cwd });
      resolve?.();
      git(cwd, "add", "-A");
      git(cwd, ...id, "commit", "-qm", `merge ${branch}`);
    };
    const old = { name: "old", file: "cli/src/z.ts", symbol: "z" };
    const added = { name: "added", file: "cli/src/a.ts", symbol: "a" };
    for (const lost of [true, false]) {
      const cwd = mkdtempSync(path.join(tmpdir(), "drift-lost-"));
      git(cwd, "init", "-q", "-b", "main");
      writeModel(cwd, [old]);
      const base = commit(cwd, "cli/src/a.ts", "0");
      git(cwd, "checkout", "-qb", "feat");
      const built = commit(cwd, "cli/src/a.ts", "export function a() {}");
      const dir = "documentation-robotics/changesets/changeset-record";
      const after = { source_reference: { provenance: "extracted", locations: [{ file: added.file, symbol: added.symbol }] } };
      mkdirSync(path.join(cwd, dir), { recursive: true });
      writeFileSync(
        path.join(cwd, dir, "changes.yaml"),
        `- ${JSON.stringify({ type: "add", elementId: "application.applicationservice.added", layerName: "application", after, timestamp: "2026-12-01T00:00:00.000Z", sequenceNumber: 0 })}\n`
      );
      writeModel(cwd, [old, added]);
      commit(
        cwd,
        `${dir}/metadata.yaml`,
        "id: changeset-record\nname: as-built\ndescription: as built\ncreated: 2026-12-01T00:00:00.000Z\nmodified: 2026-12-01T00:00:00.000Z\n" +
          "status: recorded\nbaseSnapshot: v2:sha256:00\norigin:\n  kind: extract\npurpose: verification\nverifies: the-plan\n" +
          `scope:\n  since: origin/main\n  codeCommit: ${built}\nstats:\n  additions: 1\n  modifications: 0\n  deletions: 0\nlastSequence: 1\n`
      );
      if (lost) {
        // main changes the model, and the branch's merge of main keeps main's side whole
        git(cwd, "checkout", "-q", "main");
        writeModel(cwd, [{ ...old, name: "newer" }]);
        commit(cwd, "other.txt", "x");
        git(cwd, "checkout", "-q", "feat");
        mergeAs(cwd, "main", () => writeModel(cwd, [{ ...old, name: "newer" }]));
      } else {
        // the branch takes it out again, which leaves the model file as main has it
        writeModel(cwd, [old]);
        commit(cwd, "other.txt", "x");
      }
      git(cwd, "checkout", "-q", "main");
      mergeAs(cwd, "feat");

      const files = ["cli/src/a.ts"];
      const project = await verifiedPlanCoverage(runGit, cwd, cwd, "", base, files, await index(cwd));
      const script = await ci.planCoveredFiles(cwd, "HEAD", "HEAD", base, files);
      expect(script.recordedNotInModel).toEqual(project.recordedNotInModel);
      expect(project.recordedNotInModel.map((e) => e.id)).toEqual(lost ? ["application.applicationservice.added"] : []);
      expect(project.covered.size).toBe(lost ? 0 : 1);
    }
  });

  it("takes only the version bumps out of the commits, without reading every manifest change (#2624)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "drift-bumps-"));
    git(cwd, "init", "-q", "-b", "main");
    const manifest = (version: string, dep: string) => `${JSON.stringify({ name: "x", version, dependencies: { d: dep } }, null, 2)}\n`;
    const from = commit(cwd, "pkg/package.json", manifest("1.0.0", "1"));
    const dependency = commit(cwd, "pkg/package.json", manifest("1.0.0", "2"));
    const bump = commit(cwd, "pkg/package.json", manifest("1.1.0", "2"));
    const both = commit(cwd, "pkg/package.json", manifest("1.2.0", "3"));
    writeFileSync(path.join(cwd, "a.ts"), "1");
    const mixed = commit(cwd, "pkg/package.json", manifest("1.3.0", "3"));
    const shown: string[] = [];
    const counting: DriftGit = async (args) => {
      if (args[0] === "show") shown.push(args[1]);
      const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
      return r.status === 0 ? r.stdout : undefined;
    };
    const commits = parseDriftLog(git(cwd, "log", "--format=%x1e%H", "--name-only", `${from}..HEAD`));
    const kept = await withoutVersionBumps(counting, commits, from, "HEAD");
    expect(kept.map((c) => [c.sha, c.files])).toEqual([[mixed, ["a.ts"]], [both, ["pkg/package.json"]], [dependency, ["pkg/package.json"]]]);
    expect(kept.map((c) => c.sha)).not.toContain(bump);
    expect(shown.length).toBe(4); // the two commits whose changed lines all name a version, before and after
  });
});
