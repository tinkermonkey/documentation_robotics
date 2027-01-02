/**
 * What a landing says it was checked against: the note changeset_verify leaves on a plan (#2432),
 * the latest as-built record only (#2572), and the record that names no plan (#2625). Each model is
 * in a git repository, since a landing reads what the branch changes.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetActivateHandler, changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler, changesetCommitPreviewHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { branchMayChangeCode } from "../../../src/core/branch-changes.js";
import { countsOfCodeEvidence, countsOfReport } from "../../../src/core/verify-note.js";

const FUNCTION = "application.applicationfunction.export-orders";

let rootPath: string;

const git = (...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: rootPath, encoding: "utf-8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};
const commitAll = (message: string) => {
  git("add", "-A");
  git("commit", "--quiet", "--allow-empty", "-m", message);
};

const parse = (result: any) => JSON.parse(result.content[0].text);
const changesetDir = (id: string) => join(rootPath, "documentation-robotics", "changesets", id);
const metadata = async (id: string) => yaml.parse(await readFile(join(changesetDir(id), "metadata.yaml"), "utf-8"));
const noteText = (id: string) => readFile(join(changesetDir(id), "last-verify.yaml"), "utf-8");

const manager = async () => {
  const model = await Model.load(rootPath, { lazyLoad: false });
  return new StagingAreaManager(model.rootPath, model);
};

/** A changeset staging one function; a record when `purpose` says so. */
async function changeset(name: string, record?: { verifies?: string }, element = "export-orders"): Promise<string> {
  await changesetCreateHandler({ name, description: name, rootPath });
  await modelAddHandler({ layer: "application", type: "applicationfunction", name: element, rootPath });
  await changesetDeactivateHandler({ rootPath });
  const staging = await manager();
  const id = (await staging.load(name))!.id!;
  if (record) await staging.declarePurpose(id, { purpose: "verification", ...record, scope: { since: "main" } });
  return id;
}

/** The code the branch builds: what makes a landing something to check. */
async function writeCode(text = "export const exportOrders = 1;\n"): Promise<void> {
  await mkdir(join(rootPath, "src"), { recursive: true });
  await writeFile(join(rootPath, "src", "export.ts"), text);
}

const preview = async (name = "plan") => parse(await changesetCommitPreviewHandler({ changeset: name, rootPath }));
const land = async (name = "plan") => parse(await changesetCommitHandler({ changeset: name, rootPath }));
const verify = async (against: string, name = "plan") => parse(await changesetVerifyHandler({ changeset: name, against, rootPath }));
const warnings = (result: any): string => (result.warnings ?? []).join("\n");

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-verify-note-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Verify Note Test Model", version: "0.1.0" });
  git("init", "--quiet", "--initial-branch=main");
  commitAll("model");
  git("checkout", "--quiet", "-b", "build");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("landing names the test cases its range added that no sketch names (#2419)", () => {
  const TEST = "tests/orders.test.ts";
  const tests = (...titles: string[]) => titles.map((t) => `it("${t}", () => {});\n`).join("");
  const writeTests = async (...titles: string[]) => {
    await mkdir(join(rootPath, "tests"), { recursive: true });
    await writeFile(join(rootPath, TEST), tests(...titles));
  };
  const sketch = async (title: string, inChangeset: string) => {
    await changesetActivateHandler({ changeset: inChangeset, rootPath });
    const added = await modelAddHandler({ layer: "testing", type: "testcasesketch", name: title, attributes: { status: "implemented" }, sourceFile: TEST, sourceSymbol: title, sourceProvenance: "extracted", rootPath });
    expect(added.isError).toBeFalsy();
    await changesetDeactivateHandler({ rootPath });
  };

  it("in the verify, the preview and the landing, which still lands", async () => {
    await writeTests("lists");
    commitAll("a test");
    git("branch", "-f", "main");
    const plan = await changeset("plan");
    await changeset("record", { verifies: plan });
    await writeCode();
    await writeTests("lists", "exports", "refunds");

    const verified = await verify("record");
    expect(verified.testsWithoutSketch).toMatchObject({ files: 1, new: 2, older: 1, first: [`${TEST} (2 new, 1 older)`] });
    expect(verified.summary.elements.missing).toBe(0);
    const section = parse(await changesetVerifyHandler({ changeset: "plan", against: "record", sections: ["testsWithoutSketch"], rootPath }));
    expect(section.testFilesWithoutSketch.files).toEqual([{ file: TEST, new: ["exports", "refunds"], older: ["lists"] }]);

    const warning = `2 test case(s) added since main, in 1 file(s), have no test case sketch: ${TEST} (2 new, 1 older)`;
    expect((await preview()).summary).toContain(warning);
    const landed = await land();
    expect(landed.status).toBe("committed");
    expect(warnings(landed)).toContain(warning);
  });

  it("not once the plan or its record sketches them, nor when only older cases lack one", async () => {
    await writeTests("lists");
    commitAll("a test");
    git("branch", "-f", "main");
    const plan = await changeset("plan");
    await changeset("record", { verifies: plan });
    await writeCode();
    await writeTests("lists", "exports", "refunds");
    await sketch("exports", "plan");
    await sketch("refunds", "record");

    const verified = await verify("record");
    expect(verified.testsWithoutSketch).toMatchObject({ new: 0, older: 1 });
    expect((await preview()).summary).not.toContain("no test case sketch");
  });

  it("once for a call that lands several plans, after the last of them", async () => {
    const first = await changeset("first");
    const second = await changeset("second", undefined, "import-orders");
    await changeset("first-record", { verifies: first });
    await changeset("second-record", { verifies: second }, "import-orders");
    await writeCode();
    await writeTests("exports", "refunds");
    await sketch("exports", "second");
    await verify("first-record", "first");
    await verify("second-record", "second");

    const landed = parse(await changesetCommitHandler({ changesets: ["first", "second"], rootPath }));
    expect(landed.landed.map((l: any) => warnings(l).split("no test case sketch: ").length - 1)).toEqual([0, 1]);
    expect(warnings(landed.landed[1])).toContain("1 test case(s) added since main");
  });

  it("not when the plan has no verify on record: the landing says to run one", async () => {
    await changeset("plan");
    await writeCode();
    await writeTests("exports");
    expect((await preview()).summary).toContain("no verify on record");
    expect((await preview()).summary).not.toContain("no test case sketch");
  });
});

describe("landing a plan says what it was checked against (#2432)", () => {
  it("warns, and still lands, when the plan has no verify on record", async () => {
    await changeset("plan");
    await writeCode();

    const shown = await preview();
    expect(shown.summary).toContain('"plan" has no verify on record');
    expect(shown.summary).toContain('codebase_extract {"since":"main","plan":"plan"}');
    expect(shown.summary).toContain('changeset_verify {"changeset":"plan"}');

    const landed = await land();
    expect(landed.status).toBe("committed");
    expect(warnings(landed)).toContain("has no verify on record");
    expect(landed.verifiedWith).toBeUndefined();
  });

  it("says nothing when the branch changes no code", async () => {
    await changeset("plan");
    await writeFile(join(rootPath, "README.md"), "notes\n");

    const landed = await land();
    expect(landed.status).toBe("committed");
    expect(warnings(landed)).not.toContain("verify");
  });

  it("names the as-built record a verify compared it with", async () => {
    const plan = await changeset("plan");
    await changeset("as-built", { verifies: plan });
    await writeCode();

    await verify("as-built");
    expect(yaml.parse(await noteText(plan))).toMatchObject({ version: 1, against: { kind: "changeset", name: "as-built" }, built: 1, missing: 0 });

    // The same result again leaves the file alone, so a repeated verify adds nothing to commit.
    const first = await noteText(plan);
    await verify("as-built");
    expect(await noteText(plan)).toBe(first);

    expect((await preview()).summary).toContain("Last verify: against as-built");
    const landed = await land();
    expect(landed.verifiedWith).toMatchObject({ against: "as-built", built: 1, missing: 0 });
    expect(warnings(landed)).not.toContain("verify");
  });

  // The note is tracked, and committing it moves HEAD (#2864).
  it("the same result after HEAD moves leaves last-verify.yaml alone", async () => {
    const plan = await changeset("plan");
    await changeset("as-built", { verifies: plan });
    await writeCode();
    await verify("as-built");
    const first = await noteText(plan);
    commitAll("the note");

    await verify("as-built");
    expect(await noteText(plan)).toBe(first);

    // A result that differs is written, with when and at which commit it was found.
    await changeset("other-record", { verifies: plan }, "something-else");
    await verify("other-record");
    expect(yaml.parse(await noteText(plan))).toMatchObject({ against: { name: "other-record" }, missing: 1 });
    expect(yaml.parse(await noteText(plan)).commit).not.toBe(yaml.parse(first).commit);
  });

  it("warns when the last verify found none of what the plan stages", async () => {
    const plan = await changeset("plan");
    await changeset("as-built", { verifies: plan }, "something-else");
    await writeCode();

    await verify("as-built");
    const landed = await land();
    expect(warnings(landed)).toContain("(against as-built");
    expect(warnings(landed)).toContain("found none of what it plans");
    expect(landed.verifiedWith).toBeUndefined();
  });

  // A plan's requirement or goal can't be seen in the code: it must not read as something found.
  it("counts nothing built as nothing found, whatever the verify could not see", async () => {
    await changeset("plan");
    await changesetActivateHandler({ changeset: "plan", rootPath });
    const added = await modelAddHandler({
      layer: "motivation",
      type: "requirement",
      name: "orders-export",
      attributes: { requirementType: "functional", priority: "medium" },
      rootPath,
    });
    expect(added.isError).toBeFalsy();
    await changesetDeactivateHandler({ rootPath });
    await writeCode();

    await changesetVerifyHandler({ changeset: "plan", against: { base: true, extracted: true }, rootPath });
    const landed = await land();
    expect(warnings(landed)).toContain("found none of what it plans");
    expect(landed.verifiedWith).toBeUndefined();
  });

  it("keeps the links not found in the build in the note, and names them when nothing else was found (#2803)", async () => {
    const plan = await changeset("plan");
    await changeset("as-built", { verifies: plan });
    await writeCode();
    await verify("as-built");
    const file = join(changesetDir(plan), "last-verify.yaml");
    const note = yaml.parse(await readFile(file, "utf-8"));

    await writeFile(file, yaml.stringify({ ...note, unverifiable: 3, notFoundInBuild: 2 }));
    const found = await preview();
    expect(warnings(found)).not.toContain("verify");
    expect(JSON.stringify(found)).toContain("2 of them links not found in the build");

    await writeFile(file, yaml.stringify({ ...note, built: 0, unverifiable: 3, notFoundInBuild: 2 }));
    const landed = await land();
    expect(warnings(landed)).toContain("found none of its links in the build");
    expect(warnings(landed)).not.toContain("found none of what it plans");
    expect(landed.verifiedWith).toMatchObject({ built: 0, notFoundInBuild: 2 });
  });

  it("warns when the last verify failed", async () => {
    const plan = await changeset("plan");
    await writeCode();
    // The project has no code index, so reading the plan against the code fails.
    const failed = await changesetVerifyHandler({ changeset: "plan", against: { code: true }, rootPath });
    expect(failed.isError).toBe(true);
    expect(yaml.parse(await noteText(plan))).toMatchObject({ failed: true, against: { kind: "code" } });

    expect((await preview()).summary).toMatch(/against the code graph, its result first found [0-9-]+\) failed/);
  });

  it("says when changes were staged after the last verify", async () => {
    const plan = await changeset("plan");
    await changeset("as-built", { verifies: plan });
    await writeCode();
    await verify("as-built");

    await changesetActivateHandler({ changeset: "plan", rootPath });
    await modelAddHandler({ layer: "application", type: "applicationfunction", name: "import-orders", rootPath });
    await changesetDeactivateHandler({ rootPath });

    expect((await preview()).summary).toContain("1 element(s) or link(s) were staged in");
  });

  it("notes a verify against a record that names another plan", async () => {
    const first = await changeset("first");
    const plan = await changeset("plan");
    await changeset("as-built", { verifies: first });
    await writeCode();

    await verify("as-built");
    expect(yaml.parse(await noteText(plan))).toMatchObject({ built: 1 });
    expect((await preview()).summary).not.toContain("no verify on record");
  });

  it("writes nothing in a read-only chat, and says so", async () => {
    const plan = await changeset("plan");
    const record = await changeset("as-built", {});
    await writeCode();

    process.env.DR_CHAT_MODE = "read-safe";
    try {
      const answer = await verify("as-built");
      expect(JSON.stringify(answer.notes)).toContain("This chat only reads");
    } finally {
      delete process.env.DR_CHAT_MODE;
    }
    await expect(noteText(plan)).rejects.toThrow();
    expect((await metadata(record)).verifies).toBeUndefined();
  });

  it("says a note it can't read is unreadable, not missing", async () => {
    const plan = await changeset("plan");
    await writeCode();
    await writeFile(join(changesetDir(plan), "last-verify.yaml"), "<<<<<<< ours\nversion: 1\n=======\nversion: 2\n>>>>>>> theirs\n");

    expect((await preview()).summary).toContain("this dr can't read");
  });

  it("counts committed code on the base branch itself as a change", async () => {
    git("checkout", "--quiet", "main");
    await writeCode();
    commitAll("code on main");
    await changeset("plan");

    expect((await preview()).summary).toContain("has no verify on record");
  });

  it("does not count a model below the code root as code", async () => {
    await mkdir(join(rootPath, "services", "orders", "documentation-robotics"), { recursive: true });
    await writeFile(join(rootPath, "services", "orders", "documentation-robotics", "notes.yaml"), "a: 1\n");
    expect(branchMayChangeCode(rootPath)).toBe(false);
  });

  // A part is gone after a preview: the calls have to name the plan.
  it("names the plan, not the part, in the calls for a part of an unverified plan", async () => {
    await changeset("plan");
    await writeCode();

    const landed = parse(await changesetCommitHandler({ changeset: "plan", ids: [FUNCTION], rootPath }));
    expect(warnings(landed)).toContain('changeset_verify {"changeset":"plan"}');
    expect(warnings(landed)).not.toContain("-landed-");
  });

  it("carries the plan's verify to a part of it", async () => {
    const plan = await changeset("plan");
    await changeset("as-built", { verifies: plan });
    await writeCode();
    await verify("as-built");

    const landed = parse(await changesetCommitHandler({ changeset: "plan", ids: [FUNCTION], rootPath }));
    expect(landed.status).toBe("committed");
    expect(warnings(landed)).not.toContain("verify");
    // The counts are the whole plan's, and say so.
    expect(landed.verifiedWith).toMatchObject({ of: "plan" });
  });
});

describe("what a verify's counts hold", () => {
  const category = { planned: 0, matched: 0, probable: 0, missing: 0, divergent: 0, unplanned: 0, deletionsNotDone: 0, unverifiable: 0 };

  it("counts each planned item once, and a deletion not done as missing", () => {
    expect(
      countsOfReport({
        elements: { ...category, matched: 2, probable: 1, deletionsNotDone: 1 },
        relationships: { ...category, missing: 1, testsToCheck: 2, callPathsToCheck: 1 },
      })
    ).toEqual({ built: 2, missing: 2, unverifiable: 3 });
  });

  it("says how many of the unverifiable are links not found in the build (#2803)", () => {
    const counts = countsOfReport({ elements: { ...category, matched: 2, unverifiable: 1 }, relationships: { ...category, unverifiable: 3, notFoundInBuild: 2 } });
    expect(counts).toEqual({ built: 2, missing: 0, unverifiable: 4, notFoundInBuild: 2 });
  });

  it("counts a planned delete the code still has as missing, not built", () => {
    const element = (op: "add" | "delete", found: "found" | "absent") => ({ planned: "a.b.c", op, site: { file: "a.ts", symbol: "a" }, found });
    const report = {
      elements: [element("add", "found"), element("add", "absent"), element("delete", "found"), element("delete", "absent")],
      relationships: [],
      summary: { elements: { found: 2, elsewhere: 0, absent: 2, notChecked: 0 }, relationships: { direct: 0, throughCalls: 0, none: 0, notChecked: 1 } },
    };
    expect(countsOfCodeEvidence(report as never)).toEqual({ built: 2, missing: 2, unverifiable: 1 });
  });
});

describe("only the latest as-built record is judged (#2572)", () => {
  const summary = async (id: string, gitHead: string, writtenAt: string) =>
    writeFile(
      join(changesetDir(id), "extraction.json"),
      JSON.stringify({ version: 1, changesetId: id, changesetName: id, gitHead, since: "main", layers: null, writtenAt, staged: [], updated: [], candidateDeletes: [], suggestedLinks: [], suggestedDeletes: [] })
    );

  it("does not warn about an earlier run once a later one is at head", async () => {
    const plan = await changeset("plan");
    await writeCode("export const first = 1;\n");
    commitAll("first build");
    const earlier = await changeset("as-built-earlier", { verifies: plan });
    await summary(earlier, git("rev-parse", "HEAD"), "2026-01-01T00:00:00.000Z");
    await writeCode("export const second = 2;\n");
    commitAll("review fix");

    expect((await preview()).summary).toContain('record "as-built-earlier"');

    const later = await changeset("as-built-later", { verifies: plan });
    await summary(later, git("rev-parse", "HEAD"), "2026-01-02T00:00:00.000Z");
    expect((await preview()).summary).not.toContain("was read at");
    // Nor the landing, nor the preview of the plan with another (#2878).
    await changeset("other-plan", undefined, "import-orders");
    const several = parse(await changesetCommitPreviewHandler({ changesets: ["plan", "other-plan"], rootPath }));
    expect(JSON.stringify(several)).not.toContain("was read at");
    const landed = await land();
    expect(landed.status).toBe("committed");
    expect(warnings(landed)).not.toContain("was read at");
  });
});

describe("an as-built record that names no plan (#2625)", () => {
  it("is tied to the plan and kept with it when the branch lands only that plan", async () => {
    const plan = await changeset("plan");
    const record = await changeset("as-built", {});
    await writeCode();

    const shown = await preview();
    expect(shown.filesToCommit).toContain(join("documentation-robotics", "changesets", record));
    expect(shown.summary).toContain('"as-built" names no plan: landing ties it to "plan"');

    const landed = await land();
    expect(landed.recordedAsBuilt.changesets).toEqual([record]);
    expect(await metadata(record)).toMatchObject({ status: "recorded", purpose: "verification", verifies: plan });
  });

  it("is named, with the call that ties it, when the branch has another plan; that verify ties it", async () => {
    const plan = await changeset("plan");
    await changeset("other-plan", undefined, "import-orders");
    const record = await changeset("as-built", {});
    await writeCode();

    expect((await preview()).summary).toContain('changeset_verify {"changeset":"plan","against":"as-built"}');
    const answer = await verify("as-built");
    expect(JSON.stringify(answer.notes)).toContain("now tied to");
    expect(await metadata(record)).toMatchObject({ verifies: plan });

    await land();
    expect((await metadata(record)).status).toBe("recorded");
  });

  it("is kept by a verify made after the plan landed", async () => {
    await changeset("plan");
    await changeset("other-plan", undefined, "import-orders");
    const record = await changeset("as-built", {});
    await land();
    expect((await metadata(record)).status).toBe("staged");

    await verify("as-built");
    expect((await metadata(record)).status).toBe("recorded");
  });

  // Plans staged before the branch: nothing says which of them a record is of.
  it("is not tied by inference to a plan the base branch already had", async () => {
    git("checkout", "--quiet", "main");
    const first = await changeset("plan-a");
    await changeset("plan-b", undefined, "import-orders");
    commitAll("two plans");
    git("checkout", "--quiet", "-b", "later");
    const record = await changeset("as-built", {}, "import-orders");
    await writeCode();

    expect((await preview("plan-a")).summary).toContain("names no plan and landing can't tell");
    await land("plan-a");
    expect(await metadata(record)).toMatchObject({ status: "staged" });
    expect((await metadata(record)).verifies).toBeUndefined();
    expect((await metadata(first)).status).toBe("committed");
  });

  it("is left alone by a verify of a landed plan it has nothing to do with", async () => {
    await changeset("plan");
    await land();
    commitAll("the plan lands");
    git("checkout", "--quiet", "main");
    git("merge", "--quiet", "build");
    git("checkout", "--quiet", "-b", "later");
    const record = await changeset("as-built", {}, "import-orders");

    await verify("as-built");
    expect(await metadata(record)).toMatchObject({ status: "staged" });
    expect((await metadata(record)).verifies).toBeUndefined();
  });

  it("is not tied past another plan whose name reads like a landed part", async () => {
    await changeset("plan");
    await changeset("checkout-landed-2", undefined, "import-orders");
    const record = await changeset("as-built", {});
    await writeCode();

    expect((await preview()).summary).toContain("names no plan and landing can't tell");
    await land();
    expect((await metadata(record)).status).toBe("staged");
  });

  it("is left alone when it was on the base branch before this one", async () => {
    git("checkout", "--quiet", "main");
    const record = await changeset("old-as-built", {});
    commitAll("an old record");
    git("checkout", "--quiet", "-b", "later");
    await changeset("plan");

    const landed = await land();
    expect(warnings(landed)).not.toContain("old-as-built");
    expect((await metadata(record)).status).toBe("staged");
  });
});
