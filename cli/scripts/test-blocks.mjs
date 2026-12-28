#!/usr/bin/env node
/**
 * The blocks of the test suite, defined here and nowhere else: `npm run test:unit`, `npm test`
 * (the release gate) and the CI matrix in .github/workflows/cli-tests.yml all read this file.
 *
 * Every test file under tests/unit must belong to a block. One that doesn't (a new folder, say)
 * stops every command here and names it, so it is never left out in silence.
 *
 * Usage (from cli/):
 *   node scripts/test-blocks.mjs unit           npm run test:unit
 *   node scripts/test-blocks.mjs unit <block>   npm run test:unit -- <block>   (one CI job)
 *   node scripts/test-blocks.mjs all            npm test
 *   node scripts/test-blocks.mjs list           the unit block names as JSON, for the CI matrix
 *
 * No dependencies: the CI job that lists the blocks runs it before anything is installed.
 */

import { spawnSync } from "child_process";
import { existsSync, readdirSync, realpathSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const UNIT_ROOT = "tests/unit/";

const NOT_THE_TRACE_TESTS =
  "(?!.*trace with three-element dependency chain)(?!.*trace with branching dependencies)";

/**
 * A path is a folder (ends in `/`, taken with everything below it), `<folder>/*.test.ts` (the test
 * files directly in that folder) or one file.
 */
export const UNIT_BLOCKS = [
  {
    name: "core",
    flags: ["--concurrent"],
    paths: [
      "tests/unit/core/",
      "tests/unit/validators/",
      "tests/unit/telemetry/",
      "tests/unit/utils/",
      "tests/unit/coding-agents/",
      "tests/unit/integrations/",
      "tests/unit/server/",
      "tests/unit/scripts/",
      "tests/unit/mapping/",
      "tests/unit/audit/",
      "tests/unit/export/",
      "tests/unit/commands/"
    ],
    // BaseIntegrationManager isn't safe to run concurrently: the serial block runs its file.
    namePattern: `^(?!BaseIntegrationManager)${NOT_THE_TRACE_TESTS}`
  },
  { name: "analyzers", paths: ["tests/unit/analyzers/"] },
  { name: "mcp", paths: ["tests/unit/mcp/"] },
  {
    name: "serial",
    paths: [
      "tests/unit/*.test.ts",
      "tests/unit/analysis/",
      "tests/unit/chat/",
      "tests/unit/generation/",
      "tests/unit/generators/",
      "tests/unit/integrations/base-manager.test.ts",
      "tests/unit/reports/",
      "tests/unit/spec/"
    ]
  }
];

/** What `npm test` runs: the unit blocks, with the compatibility and integration tests. */
export const ALL_BLOCKS = [
  ...UNIT_BLOCKS.map((block) =>
    block.name === "core"
      ? { ...block, paths: [...block.paths, "tests/compatibility/"] }
      : block
  ),
  {
    name: "integration",
    paths: ["tests/integration/"],
    namePattern: `^${NOT_THE_TRACE_TESTS}`
  }
];

/** The files bun runs as tests, under `dir` (relative to `cliDir`, ending in `/`), sorted. */
function testFiles(cliDir, dir) {
  const found = [];
  for (const entry of readdirSync(path.join(cliDir, dir), {
    withFileTypes: true
  })) {
    if (entry.name === "node_modules") continue;
    if (entry.isDirectory())
      found.push(...testFiles(cliDir, `${dir}${entry.name}/`));
    else if (/[._](test|spec)\.[cm]?[jt]sx?$/.test(entry.name))
      found.push(`${dir}${entry.name}`);
  }
  return found.sort();
}

/** The test files `entry` names, or the whole folder for a folder entry (bun walks it itself). */
function expand(cliDir, entry) {
  if (!entry.endsWith("/*.test.ts"))
    return existsSync(path.join(cliDir, entry)) ? [entry] : [];
  const dir = entry.slice(0, -"*.test.ts".length);
  return testFiles(cliDir, dir).filter(
    (file) => file.endsWith(".test.ts") && !file.slice(dir.length).includes("/")
  );
}

/**
 * What keeps `blocks` from covering tests/unit: the test files no block runs, and the entries that
 * name nothing on disk (a folder since renamed or removed).
 */
export function coverageProblems(cliDir, blocks = UNIT_BLOCKS) {
  const entries = blocks.flatMap((block) => block.paths);
  const named = entries.flatMap((entry) => expand(cliDir, entry));
  const uncovered = testFiles(cliDir, UNIT_ROOT).filter(
    (file) =>
      !named.some((name) =>
        name.endsWith("/") ? file.startsWith(name) : file === name
      )
  );
  const missing = entries.filter((entry) => expand(cliDir, entry).length === 0);
  return { uncovered, missing };
}

/** The arguments of scripts/run-test-blocks.sh, which runs every block and fails if any did. */
export function blockArgs(cliDir, blocks) {
  return blocks.flatMap((block, index) => [
    ...(index === 0 ? [] : ["::"]),
    "bun",
    "test",
    "--timeout=30000",
    ...(block.flags ?? []),
    // `./` makes bun read a path as a path; without it, it is a substring filter on file names.
    ...block.paths
      .flatMap((entry) => expand(cliDir, entry))
      .map((name) => `./${name}`),
    ...(block.namePattern ? ["--test-name-pattern", block.namePattern] : [])
  ]);
}

function main(cliDir, [command, only, ...rest]) {
  const names = UNIT_BLOCKS.map((block) => block.name);
  const usage = `usage: test-blocks.mjs unit [${names.join("|")}] | all | list`;
  if (
    !["unit", "all", "list"].includes(command) ||
    rest.length > 0 ||
    (only && command !== "unit")
  ) {
    console.error(usage);
    return 2;
  }
  if (only && !names.includes(only)) {
    console.error(`test-blocks: no unit block named '${only}'\n${usage}`);
    return 2;
  }

  const { uncovered, missing } = coverageProblems(cliDir);
  if (uncovered.length > 0 || missing.length > 0) {
    for (const file of uncovered)
      console.error(`test-blocks: no block runs ${file}`);
    for (const entry of missing)
      console.error(`test-blocks: no test file at ${entry}`);
    console.error("test-blocks: fix the blocks in cli/scripts/test-blocks.mjs");
    return 1;
  }

  if (command === "list") {
    console.log(JSON.stringify(names));
    return 0;
  }
  const blocks =
    command === "all"
      ? ALL_BLOCKS
      : UNIT_BLOCKS.filter((b) => !only || b.name === only);
  const run = spawnSync(
    "bash",
    ["scripts/run-test-blocks.sh", ...blockArgs(cliDir, blocks)],
    {
      cwd: cliDir,
      stdio: "inherit"
    }
  );
  if (run.error)
    console.error(`test-blocks: could not run the tests: ${run.error.message}`);
  return run.status ?? 1;
}

// Compare real paths: node resolves the module's URL through symlinks, argv[1] it does not.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const cliDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  process.exitCode = main(cliDir, process.argv.slice(2));
}
