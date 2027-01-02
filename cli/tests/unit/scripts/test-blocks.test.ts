import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parse } from "yaml";
// @ts-ignore - plain ESM script outside src/ (no type declarations)
import * as testBlocks from "../../../scripts/test-blocks.mjs";

interface Block {
  name: string;
  paths: string[];
  flags?: string[];
  shards?: number;
}
interface Job {
  name: string;
  block: string;
  shard?: string;
}
const { UNIT_BLOCKS, ALL_BLOCKS, ciJobs, coverageProblems, blockArgs } =
  testBlocks as {
    UNIT_BLOCKS: Block[];
    ALL_BLOCKS: Block[];
    ciJobs: () => Job[];
    coverageProblems: (
      cliDir: string,
      blocks?: Block[],
      allBlocks?: Block[]
    ) => { uncovered: string[]; duplicated: string[]; missing: string[] };
    blockArgs: (cliDir: string, blocks: Block[]) => string[];
  };

const cliDir = path.resolve(import.meta.dir, "..", "..", "..");
const repoDir = path.resolve(cliDir, "..");

const trees: string[] = [];
afterEach(() => {
  for (const tree of trees.splice(0))
    fs.rmSync(tree, { recursive: true, force: true });
});

/**
 * A cli/ with the two runner scripts and one passing test file for every entry of every block. Each
 * test file notes in ran.log that it ran.
 */
function scratchCli(): {
  dir: string;
  add: (file: string, passes?: boolean, ms?: number) => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-test-blocks-"));
  trees.push(dir);
  const add = (file: string, passes = true, ms = 0) => {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(
      full,
      [
        `import { appendFileSync } from "fs";`,
        `import { expect, it } from "bun:test";`,
        `it(${JSON.stringify(file)}, async () => {`,
        `  appendFileSync("ran.log", ${JSON.stringify(`${file}\n`)});`,
        `  await Bun.sleep(${ms});`,
        `  expect(${passes}).toBe(true);`,
        `});`,
        ""
      ].join("\n")
    );
  };
  fs.mkdirSync(path.join(dir, "scripts"));
  for (const script of ["test-blocks.mjs", "run-test-blocks.sh"]) {
    fs.copyFileSync(
      path.join(cliDir, "scripts", script),
      path.join(dir, "scripts", script)
    );
  }
  for (const entry of ALL_BLOCKS.flatMap((block) => block.paths)) {
    if (entry.endsWith(".test.ts")) add(entry.replace("*", "sample"));
    else add(`${entry}sample.test.ts`);
  }
  return { dir, add };
}

/** `node scripts/test-blocks.mjs <args>` in `dir`, with this run's bun on the PATH, as npm has it. */
function run(
  dir: string,
  ...args: string[]
): { status: number; output: string } {
  const result = Bun.spawnSync(["node", "scripts/test-blocks.mjs", ...args], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`
    }
  });
  return {
    status: result.exitCode,
    output: `${result.stdout}${result.stderr}`
  };
}

/** The test files that ran since the last call, as they noted themselves. */
function ran(dir: string): string[] {
  const log = path.join(dir, "ran.log");
  const files = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean);
  fs.rmSync(log);
  return files.sort();
}

describe("the unit suite's blocks", () => {
  it("run every test file under tests/ once, and name none that is gone", () => {
    expect(coverageProblems(cliDir)).toEqual({
      uncovered: [],
      duplicated: [],
      missing: []
    });
  });

  it("give CI one job for each block, and one for each shard of a block", () => {
    const jobs = ciJobs();
    expect([...new Set(jobs.map((job) => job.block))]).toEqual(
      UNIT_BLOCKS.map((block) => block.name)
    );
    expect(new Set(jobs.map((job) => job.name)).size).toBe(jobs.length);
    for (const { name, shards } of UNIT_BLOCKS) {
      expect(
        jobs.filter((job) => job.block === name).map((job) => job.shard)
      ).toEqual(
        shards
          ? Array.from({ length: shards }, (_, i) => `${i + 1}/${shards}`)
          : [undefined]
      );
    }
    expect(
      UNIT_BLOCKS.find((block) => block.name === "mcp")!.shards
    ).toBeGreaterThan(1);
  });

  it("are what npm test runs too, with the compatibility and integration tests", () => {
    const all = ALL_BLOCKS.flatMap((block) => block.paths);
    for (const entry of UNIT_BLOCKS.flatMap((block) => block.paths))
      expect(all).toContain(entry);
    expect(all).toContain("tests/compatibility/");
    expect(all).toContain("tests/integration/");
  });

  it("give bun each path with ./, so none is read as a name filter", () => {
    const args = blockArgs(cliDir, UNIT_BLOCKS);
    expect(
      args
        .filter((arg) => arg.includes("tests/"))
        .every((arg) => arg.startsWith("./tests/"))
    ).toBe(true);
    expect(args).toContain("./tests/unit/telemetry.test.ts");
    expect(args.filter((arg) => arg === "::")).toHaveLength(
      UNIT_BLOCKS.length - 1
    );
  });

  it("are listed nowhere else: not in package.json's test scripts, not in the CI workflow", () => {
    const { scripts } = JSON.parse(
      fs.readFileSync(path.join(cliDir, "package.json"), "utf-8")
    );
    expect(scripts.test).toBe("node scripts/test-blocks.mjs all");
    expect(scripts["test:unit"]).toEndWith(
      "&& node scripts/test-blocks.mjs unit"
    );
    const workflow = fs.readFileSync(
      path.join(repoDir, ".github/workflows/cli-tests.yml"),
      "utf-8"
    );
    expect(workflow).toContain("fromJSON(needs.unit-blocks.outputs.jobs)");
    expect(workflow).toContain(
      "npm run test:unit -- ${{ matrix.block }} ${{ matrix.shard }}"
    );
    expect(workflow).not.toContain("tests/unit/");
  });

  it("have every shard of a CI run cut by the one set of times the listing picked", () => {
    interface Step {
      uses?: string;
      with?: Record<string, unknown>;
    }
    const { jobs } = parse(
      fs.readFileSync(
        path.join(repoDir, ".github/workflows/cli-tests.yml"),
        "utf-8"
      )
    );
    const restore = (job: string): Step["with"] =>
      jobs[job].steps.find((step: Step) =>
        step.uses?.startsWith("actions/cache/restore@")
      ).with;

    expect(jobs["unit-blocks"].outputs.timings).toBe(
      "${{ steps.timings.outputs.cache-matched-key }}"
    );
    expect(restore("unit-blocks")!["lookup-only"]).toBe(true);
    // By that exact key, and failing without it: a shard that read other times would leave files out.
    expect(restore("unit-block")).toEqual({
      path: "cli/.test-timings",
      key: "${{ needs.unit-blocks.outputs.timings }}",
      "fail-on-cache-miss": true
    });
    expect(restore("unit-blocks")!.path).toBe("cli/.test-timings");
    // What one run writes is what the next one restores.
    const step = (job: string, action: string): Step["with"] =>
      jobs[job].steps.find((s: Step) => s.uses?.startsWith(action)).with;
    const upload = step("unit-block", "actions/upload-artifact@")!;
    expect(upload.path).toBe("cli/.test-timings-new");
    expect(upload["include-hidden-files"]).toBe(true);
    const download = step("unit-timings", "actions/download-artifact@")!;
    expect(download.path).toBe("cli/.test-timings");
    expect(upload.name).toStartWith(
      String(download.pattern).replace("*", "")
    );
    const save = step("unit-timings", "actions/cache/save@")!;
    expect(save.path).toBe("cli/.test-timings");
    expect(save.key).toStartWith(
      String(restore("unit-blocks")!["restore-keys"])
    );
    // The gate doesn't wait on the times being saved.
    expect(jobs["unit-tests"].needs).toEqual(["unit-blocks", "unit-block"]);
  });

  it("CI installs the codebase-memory-mcp version the release gate does", () => {
    const versions = ["cli-tests.yml", "release.yml"].map((file) =>
      fs
        .readFileSync(path.join(repoDir, ".github/workflows", file), "utf-8")
        .match(/codebase-memory-mcp@[\d.]+/g)
    );
    expect(versions[0]).toHaveLength(1);
    expect(versions[0]).toEqual(versions[1]);
  });
});

describe("test-blocks.mjs", () => {
  it("stops every command on a test file no block runs, and names it", () => {
    const { dir, add } = scratchCli();
    add("tests/unit/newfolder/thing.test.ts");
    add("tests/unit/stray.spec.ts");
    add("tests/unit/core/.hidden/thing.test.ts");

    for (const command of ["list", "unit", "all"]) {
      const { status, output } = run(dir, command);
      expect(status).toBe(1);
      expect(output).toContain(
        "no block runs tests/unit/newfolder/thing.test.ts"
      );
      expect(output).toContain("no block runs tests/unit/stray.spec.ts");
      expect(output).toContain(
        "no block runs tests/unit/core/.hidden/thing.test.ts"
      );
    }
  });

  it("stops on a test folder outside tests/unit that npm test doesn't run", () => {
    const { dir, add } = scratchCli();
    add("tests/performance/bench.test.ts");
    add("tests/fixtures/project/sample.test.ts");
    expect(run(dir, "list").status).toBe(0);

    add("tests/contract/a.test.ts");
    const { status, output } = run(dir, "list");

    expect(status).toBe(1);
    expect(output).toContain("no block runs tests/contract/a.test.ts");
    expect(output).not.toContain("performance");
  });

  it("stops on a test file that two blocks run, and names it", () => {
    const { dir } = scratchCli();
    const script = path.join(dir, "scripts/test-blocks.mjs");
    fs.writeFileSync(
      script,
      fs
        .readFileSync(script, "utf-8")
        .replace(
          'paths: ["tests/unit/analyzers/"]',
          'paths: ["tests/unit/analyzers/", "tests/unit/mcp/sample.test.ts"]'
        )
    );

    const { status, output } = run(dir, "list");

    expect(status).toBe(1);
    expect(output).toContain(
      "more than one block runs tests/unit/mcp/sample.test.ts"
    );
  });

  it("counts a file run twice by npm test's blocks too", () => {
    const { dir } = scratchCli();
    const twice = [
      ...ALL_BLOCKS,
      { name: "again", paths: ["tests/integration/"] }
    ];

    expect(coverageProblems(dir, UNIT_BLOCKS, twice).duplicated).toEqual([
      "tests/integration/sample.test.ts"
    ]);
  });

  it("names a block entry with no test file behind it, the folder gone or emptied", () => {
    const { dir } = scratchCli();
    fs.rmSync(path.join(dir, "tests/unit/mcp"), { recursive: true });
    fs.rmSync(path.join(dir, "tests/unit/spec/sample.test.ts"));

    const { status, output } = run(dir, "list");

    expect(status).toBe(1);
    expect(output).toContain("no test file at tests/unit/mcp/");
    expect(output).toContain("no test file at tests/unit/spec/");
  });

  it("leaves the unsafe file out of the concurrent block by name, not the tests that share its title", () => {
    const { dir } = scratchCli();
    fs.writeFileSync(
      path.join(dir, "tests/unit/core/titled.test.ts"),
      `import { expect, it } from "bun:test";\nit("BaseIntegrationManager, elsewhere", () => expect(false).toBe(true));\n`
    );
    const args = blockArgs(dir, UNIT_BLOCKS);
    const core = args.slice(0, args.indexOf("::"));
    expect(core).not.toContain(
      "./tests/unit/integrations/base-manager.test.ts"
    );
    expect(core).not.toContain("./tests/unit/integrations/");

    expect(run(dir, "unit", "core").status).toBe(1);
  }, 60000);

  it("lists the CI jobs as JSON for the matrix", () => {
    const { status, output } = run(scratchCli().dir, "list");

    expect(status).toBe(0);
    expect(JSON.parse(output)).toEqual(ciJobs());
  });

  it("runs every file of a sharded block in exactly one shard, and evens the shards by earlier times", () => {
    const { dir, add } = scratchCli();
    const { shards } = UNIT_BLOCKS.find((block) => block.name === "mcp")!;
    const file = (name: string) => `tests/unit/mcp/${name}.test.ts`;
    const names = Array.from({ length: 2 * shards! }, (_, i) => `a${i}`);
    // Two slow files that a split by count alone puts in one shard.
    for (const [i, name] of names.entries())
      add(file(name), true, i % shards! === 0 ? 400 : 0);
    const files = [...names, "sample"].map(file).sort();

    const runShards = () =>
      Array.from({ length: shards! }, (_, i) => {
        expect(run(dir, "unit", "mcp", `${i + 1}/${shards}`).status).toBe(0);
        return ran(dir);
      });
    const slowShards = (ranIn: string[][]) =>
      [file("a0"), file(`a${shards}`)].map((slow) =>
        ranIn.findIndex((shard) => shard.includes(slow))
      );

    // Left by a run before this one, as a local run leaves it. Read by shard 1 alone, it would cut that
    // shard unlike the others, and some files would run in none.
    fs.mkdirSync(path.join(dir, ".test-timings-new"));
    fs.writeFileSync(
      path.join(dir, ".test-timings-new/mcp-1.json"),
      JSON.stringify({ version: 1, files: { [files[0]!]: 1_000_000 } })
    );

    const first = runShards();
    expect(first.flat().sort()).toEqual(files);
    expect(new Set(slowShards(first)).size).toBe(1);

    // What the workflow does between runs: the times written become the times read.
    fs.renameSync(
      path.join(dir, ".test-timings-new"),
      path.join(dir, ".test-timings")
    );
    // A file with no time yet, and a time whose file is gone. Both sort after the slow files, so a
    // split by count alone would still put those two in one shard.
    const gone = file(`a${shards! + 1}`);
    add(file("new"));
    fs.rmSync(path.join(dir, gone));
    const second = runShards();

    expect(second.flat().sort()).toEqual(
      [...files.filter((f) => f !== gone), file("new")].sort()
    );
    expect(new Set(slowShards(second)).size).toBe(2);
  }, 60000);

  it("refuses a shard it can't read, rather than run the whole block", () => {
    const { dir } = scratchCli();
    for (const shard of ["", "0/4", "5/4", "1", "1/4x"]) {
      const { status, output } = run(dir, "unit", "mcp", shard);
      expect(status).toBe(2);
      expect(output).toContain(`no shard '${shard}'`);
    }
  });

  it("fails the block with a failing test, and passes the others", () => {
    const { dir, add } = scratchCli();
    add("tests/unit/spec/broken.test.ts", false);

    expect(run(dir, "unit", "serial").status).toBe(1);
    expect(run(dir, "unit", "analyzers").status).toBe(0);
    const whole = run(dir, "unit");
    expect(whole.status).toBe(1);
    expect(whole.output).toContain("1 of 4 test blocks failed");
  }, 60000);

  it("refuses a block it doesn't have, an empty name included", () => {
    const { dir } = scratchCli();
    for (const name of ["nope", ""]) {
      const { status, output } = run(dir, "unit", name);
      expect(status).toBe(2);
      expect(output).toContain(`no unit block named '${name}'`);
    }
  });
});
