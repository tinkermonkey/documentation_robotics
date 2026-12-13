/**
 * Checks the completeness question suites of the held-out corpora (#2003): their format, that each
 * file and directory they point at exists in the corpus clone, and prints each suite's version,
 * fingerprint and question count by area. No model calls.
 *
 *   bun completeness.ts --check [--corpus jaeger-ui,miniflux,umami] [--clones ~/workspace/eval-corpus]
 *
 * The suites are held out: never read while writing extraction rules, question sets, criteria or
 * thresholds, and never shown to the agent that builds a model (README, "Completeness questions").
 * A clone that is missing is reported, and its paths are not checked; the exit code is 1.
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessDir } from "./lib/env.js";
import { flagStr, parseFlags } from "./lib/io.js";
import {
  AREAS,
  bankIdsFrom,
  checkEvidencePaths,
  loadSuite,
  suiteFingerprint,
  SUITE_CORPORA,
} from "./lib/completeness.js";

function main(): number {
  const flags = parseFlags(process.argv.slice(2));
  if (!flags.check) {
    console.error("usage: bun completeness.ts --check [--corpus a,b] [--clones <dir>]");
    return 2;
  }
  const corpora = (flagStr(flags, "corpus") ?? SUITE_CORPORA.join(",")).split(",").filter(Boolean);
  const clones = flagStr(flags, "clones") ?? path.join(os.homedir(), "workspace", "eval-corpus");
  const dataDir = path.join(harnessDir(), "data");
  const bankIds = bankIdsFrom(path.join(harnessDir(), "..", "assess-eval", "questions.json"));
  let failed = false;
  for (const corpus of corpora) {
    let suite;
    try {
      suite = loadSuite(dataDir, corpus, bankIds);
    } catch (err) {
      console.error((err as Error).message);
      failed = true;
      continue;
    }
    const byArea = AREAS.map((a) => [a, suite.questions.filter((q) => q.area === a).length] as const)
      .filter(([, n]) => n > 0)
      .map(([a, n]) => `${a} ${n}`)
      .join(", ");
    const fromBank = suite.questions.filter((q) => q.bank).length;
    console.log(
      `${corpus}: version ${suite.version}, fingerprint ${suiteFingerprint(suite)}, ${suite.questions.length} questions (${fromBank} from the generic bank): ${byArea}`
    );
    const root = path.join(clones, corpus);
    if (!existsSync(root)) {
      console.error(`  clone missing at ${root}: evidence paths not checked`);
      failed = true;
      continue;
    }
    const missing = checkEvidencePaths(suite, root);
    for (const m of missing) console.error(`  ${m}`);
    if (missing.length) failed = true;
    else console.log(`  evidence paths: all present in ${root}`);
  }
  return failed ? 1 : 0;
}

process.exit(main());
