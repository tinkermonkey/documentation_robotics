import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// @ts-ignore - plain ESM script outside src/ (no type declarations)
import * as testBlocks from "../../../scripts/test-blocks.mjs";

interface Block {
  name: string;
  paths: string[];
  flags?: string[];
}
const { UNIT_BLOCKS, ALL_BLOCKS, coverageProblems, blockArgs } = testBlocks as {
  UNIT_BLOCKS: Block[];
  ALL_BLOCKS: Block[];
  coverageProblems: (
    cliDir: string,
    blocks?: Block[]
  ) => { uncovered: string[]; missing: string[] };
  blockArgs: (cliDir: string, blocks: Block[]) => string[];
};

const cliDir = path.resolve(import.meta.dir, "..", "..", "..");
const repoDir = path.resolve(cliDir, "..");

const trees: string[] = [];
afterEach(() => {
  for (const tree of trees.splice(0))
    fs.rmSync(tree, { recursive: true, force: true });
});

/** A cli/ with the two runner scripts and one passing test file for every entry of every block. */
function scratchCli(): {
  dir: string;
  add: (file: string, passes?: boolean) => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-test-blocks-"));
  trees.push(dir);
  const add = (file: string, passes = true) => {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(
      full,
      `import { expect, it } from "bun:test";\nit(${JSON.stringify(file)}, () => expect(${passes}).toBe(true));\n`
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

describe("the unit suite's blocks", () => {
  it("run every test file under tests/, and name none that is gone", () => {
    expect(coverageProblems(cliDir)).toEqual({ uncovered: [], missing: [] });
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
    expect(workflow).toContain("fromJSON(needs.unit-blocks.outputs.blocks)");
    expect(workflow).toContain("npm run test:unit -- ${{ matrix.block }}");
    expect(workflow).not.toContain("tests/unit/");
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

  it("lists the block names as JSON for the CI matrix", () => {
    const { status, output } = run(scratchCli().dir, "list");

    expect(status).toBe(0);
    expect(JSON.parse(output)).toEqual(UNIT_BLOCKS.map((block) => block.name));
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
