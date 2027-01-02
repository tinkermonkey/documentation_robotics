#!/usr/bin/env node
/**
 * The blocks of the test suite, defined here and nowhere else: `npm run test:unit`, `npm test`
 * (the release gate) and the CI matrix in .github/workflows/cli-tests.yml all read this file.
 *
 * Every test file under tests/unit must belong to one unit block, and every other one under tests/ to
 * one block of `npm test` or to NOT_RUN. One that is in none (a new folder, say) or in two stops every
 * command here and names it, so it is never left out or run twice in silence.
 *
 * A block with `shards` runs in CI as that many jobs side by side. bun cuts the block's files between
 * them (`--shard`), balanced by how long each file took in an earlier run (`--timings`, which the
 * workflow keeps in the Actions cache, so nothing here needs upkeep). The jobs of one run must read the
 * same times to add up to the whole block. Without any times bun still gives every file to one job.
 *
 * Usage (from cli/):
 *   node scripts/test-blocks.mjs unit           npm run test:unit
 *   node scripts/test-blocks.mjs unit <block>   npm run test:unit -- <block>
 *   node scripts/test-blocks.mjs unit <block> <i>/<n>    the i-th of n shards of it (one CI job)
 *   node scripts/test-blocks.mjs all            npm test
 *   node scripts/test-blocks.mjs list           the unit suite's CI jobs as JSON, for the matrix
 *
 * No dependencies: the CI job that lists the blocks runs it before anything is installed.
 */

import { spawnSync } from "child_process";
import { existsSync, readdirSync, realpathSync, rmSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const TEST_ROOT = "tests/";
// The files' times, from cli/: what a shard reads, and what it writes for the next run. The workflow
// names both folders too.
const TIMINGS_READ = ".test-timings";
const TIMINGS_WRITTEN = ".test-timings-new";
const UNIT_ROOT = "tests/unit/";

// What `npm test` leaves out on purpose: the benchmarks (`npm run test:perf`), and the sample files
// that tests read.
const NOT_RUN = ["tests/performance/", "tests/fixtures/"];

// Not safe to run concurrently: the serial block runs it.
const BASE_MANAGER_TEST = "tests/unit/integrations/base-manager.test.ts";

const NOT_THE_TRACE_TESTS =
  "(?!.*trace with three-element dependency chain)(?!.*trace with branching dependencies)";

/**
 * A path is a folder (ends in `/`, taken with everything below it), `<folder>/*.test.ts` (the test
 * files directly in that folder) or one file. A block's folders leave out its `except` files.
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
    except: [BASE_MANAGER_TEST]
  },
  { name: "analyzers", paths: ["tests/unit/analyzers/"] },
  // The slowest block by far (about 23 minutes in one job).
  { name: "mcp", paths: ["tests/unit/mcp/"], shards: 4 },
  {
    name: "serial",
    paths: [
      "tests/unit/*.test.ts",
      "tests/unit/analysis/",
      "tests/unit/chat/",
      "tests/unit/generation/",
      "tests/unit/generators/",
      BASE_MANAGER_TEST,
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

/**
 * What bun is given for `entry`: a folder itself (bun walks it), or the test files the entry names
 * when it is a pattern or the folder holds an `except` file. Empty when there is no test file there.
 */
function expand(cliDir, entry, except = []) {
  const flat = entry.endsWith("/*.test.ts");
  const dir = flat ? entry.slice(0, -"*.test.ts".length) : entry;
  if (!existsSync(path.join(cliDir, dir))) return [];
  if (!dir.endsWith("/")) return [entry];
  const files = testFiles(cliDir, dir);
  const kept = files.filter(
    (file) =>
      !except.includes(file) &&
      (!flat ||
        (file.endsWith(".test.ts") && !file.slice(dir.length).includes("/")))
  );
  return !flat && kept.length > 0 && kept.length === files.length
    ? [entry]
    : kept;
}

/** Every path bun is given for `block`. */
function blockPaths(cliDir, block) {
  return block.paths.flatMap((entry) => expand(cliDir, entry, block.except));
}

/**
 * What keeps the blocks from covering tests/ exactly once: the test files no block runs (a unit test
 * must be in a unit block), those run more than once, and the entries with no test file behind them
 * (a folder since renamed or emptied).
 */
export function coverageProblems(
  cliDir,
  unitBlocks = UNIT_BLOCKS,
  allBlocks = ALL_BLOCKS
) {
  const run = (blocks) => blocks.flatMap((block) => blockPaths(cliDir, block));
  const matches = (name, file) =>
    name.endsWith("/") ? file.startsWith(name) : file === name;
  const runs = (names, file) => names.some((name) => matches(name, file));
  const unit = run(unitBlocks);
  const all = run(allBlocks);
  const files = testFiles(cliDir, TEST_ROOT);
  const uncovered = files.filter(
    (file) =>
      !runs(NOT_RUN, file) &&
      // bun walks past a dot-folder, so a folder entry doesn't run what is in one.
      (file.includes("/.") ||
        !runs(file.startsWith(UNIT_ROOT) ? unit : all, file))
  );
  const duplicated = files.filter((file) =>
    [unit, all].some(
      (names) => names.filter((name) => matches(name, file)).length > 1
    )
  );
  const entries = new Set(
    [...unitBlocks, ...allBlocks].flatMap((block) => block.paths)
  );
  const missing = [...entries].filter(
    (entry) => expand(cliDir, entry).length === 0
  );
  return { uncovered, duplicated, missing };
}

/** The unit suite as CI runs it: one job for each block, or for each shard of a block that has them. */
export function ciJobs(blocks = UNIT_BLOCKS) {
  return blocks.flatMap(({ name, shards }) =>
    shards
      ? Array.from({ length: shards }, (_, index) => {
          const shard = `${index + 1}/${shards}`;
          return { name: `${name} ${shard}`, block: name, shard };
        })
      : [{ name, block: name }]
  );
}

/**
 * bun's arguments for one shard of `block`: it writes its files' times first (bun writes to the first
 * `--timings` file), and cuts the shards by the times earlier runs left. bun reads that first file
 * too, so one left by a run before this one is removed: it would cut this shard unlike the others,
 * and some files would run in none.
 */
export function shardArgs(cliDir, block, shard) {
  const read = path.join(cliDir, TIMINGS_READ);
  const earlier = existsSync(read)
    ? readdirSync(read)
        .filter((file) => file.endsWith(".json"))
        .sort()
    : [];
  const written = `${TIMINGS_WRITTEN}/${block}-${shard.split("/")[0]}.json`;
  rmSync(path.join(cliDir, written), { force: true });
  return [
    `--shard=${shard}`,
    `--timings=${written}`,
    "--update-timings",
    ...earlier.map((file) => `--timings=${TIMINGS_READ}/${file}`)
  ];
}

/** The arguments of scripts/run-test-blocks.sh, which runs every block and fails if any did. */
export function blockArgs(cliDir, blocks, shard) {
  return blocks.flatMap((block, index) => [
    ...(index === 0 ? [] : ["::"]),
    "bun",
    "test",
    "--timeout=30000",
    ...(block.flags ?? []),
    ...(shard ? shardArgs(cliDir, block.name, shard) : []),
    // `./` makes bun read a path as a path; without it, it is a substring filter on file names.
    ...blockPaths(cliDir, block).map((name) => `./${name}`),
    ...(block.namePattern ? ["--test-name-pattern", block.namePattern] : [])
  ]);
}

/** Whether `shard` is `<i>/<n>` with 1 <= i <= n. */
function isShard(shard) {
  const [, index, count] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard) ?? [];
  return index !== undefined && Number(index) <= Number(count);
}

function main(cliDir, [command, only, shard, ...rest]) {
  const names = UNIT_BLOCKS.map((block) => block.name);
  const usage = `usage: test-blocks.mjs unit [${names.join("|")} [<i>/<n>]] | all | list`;
  if (
    !["unit", "all", "list"].includes(command) ||
    rest.length > 0 ||
    (only !== undefined && command !== "unit")
  ) {
    console.error(usage);
    return 2;
  }
  if (only !== undefined && !names.includes(only)) {
    console.error(`test-blocks: no unit block named '${only}'\n${usage}`);
    return 2;
  }
  // A shard read as no shard would run the whole block.
  if (shard !== undefined && !isShard(shard)) {
    console.error(`test-blocks: no shard '${shard}'\n${usage}`);
    return 2;
  }

  const { uncovered, duplicated, missing } = coverageProblems(cliDir);
  if (uncovered.length + duplicated.length + missing.length > 0) {
    for (const file of uncovered)
      console.error(`test-blocks: no block runs ${file}`);
    for (const file of duplicated)
      console.error(`test-blocks: more than one block runs ${file}`);
    for (const entry of missing)
      console.error(`test-blocks: no test file at ${entry}`);
    console.error("test-blocks: fix the blocks in cli/scripts/test-blocks.mjs");
    return 1;
  }

  if (command === "list") {
    console.log(JSON.stringify(ciJobs()));
    return 0;
  }
  const blocks =
    command === "all"
      ? ALL_BLOCKS
      : UNIT_BLOCKS.filter((b) => only === undefined || b.name === only);
  const run = spawnSync(
    "bash",
    ["scripts/run-test-blocks.sh", ...blockArgs(cliDir, blocks, shard)],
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
