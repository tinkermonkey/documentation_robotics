/**
 * Checks the completeness question suites of the held-out corpora (#2003): their format, that the clone
 * is at the suite's commit, that each file, directory and symbol they point at is in the clone, and
 * prints each suite's version, fingerprint and question count by area. No model calls.
 *
 *   bun completeness.ts --check [--corpus jaeger-ui,miniflux,umami] [--dir <clones>]
 *
 * The corpora default to the registry's held-out ones (lib/corpora.ts). Clones are found as
 * `bun corpora.ts` finds them: --dir, else DR_EVAL_CORPUS_DIR, else ~/workspace/eval-corpus.
 * The suites are held out: never read while writing extraction rules, question sets, criteria or
 * thresholds, and never shown to the agent that builds a model (README, "Completeness questions").
 * A clone that is missing or at another commit is reported, and its paths are not checked; the exit
 * code is 1.
 */
import path from "node:path";
import { inspectClone } from "./corpora.js";
import { cloneDir, cloneRoot, corporaWithRole } from "./lib/corpora.js";
import { harnessDir } from "./lib/env.js";
import { flagStr, parseFlags } from "./lib/io.js";
import { AREAS, bankIdsFrom, checkEvidencePaths, loadSuite, suiteFingerprint } from "./lib/completeness.js";

function main(): number {
  const flags = parseFlags(process.argv.slice(2));
  if (!flags.check) {
    console.error("usage: bun completeness.ts --check [--corpus a,b] [--dir <clones>]");
    return 2;
  }
  const dataDir = path.join(harnessDir(), "data");
  const named = flagStr(flags, "corpus");
  const corpora = named ? named.split(",").filter(Boolean) : corporaWithRole("held-out", dataDir);
  const clones = cloneRoot(flagStr(flags, "dir"));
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
    const root = cloneDir(clones, corpus);
    const clone = inspectClone(root);
    if (!clone.exists || clone.head !== suite.source_commit) {
      console.error(
        clone.exists
          ? `  clone at ${root} is at ${clone.head ?? "no git commit"}, the suite at ${suite.source_commit}: run \`bun corpora.ts --fetch\`; evidence paths not checked`
          : `  clone missing at ${root}: run \`bun corpora.ts --fetch\`; evidence paths not checked`
      );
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
