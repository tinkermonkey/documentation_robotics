/**
 * Where an extraction experiment's defaults live: the corpora it runs on, the backend, the spend cap and
 * the folder its checkouts go in. One place, so the measures work (#2004) can change them in one edit.
 * Dependency-free, so the CLI's test suite can exercise it.
 */
import os from "node:os";
import path from "node:path";

/** The held-out corpora: read by nobody while the rules, question sets and thresholds were written. They decide a verdict. */
export const HELD_OUT_CORPORA: readonly string[] = ["jaeger-ui", "miniflux", "umami"];

/** Reported as "seen": read while the declared-shape gold revision was drawn up (README, "The held-out corpus"). Opt in with `--seen`. */
export const SEEN_CORPORA: readonly string[] = ["viewer", "eshop"];

/** The per-card backend: the cascade as it ships (Tier 0 plus Clef). */
export const DEFAULT_BACKEND = "cloudflare:clef";

/** The per-card spend cap of a whole experiment, in USD, when `--max-usd` isn't given. A full run over the held-out corpora costs well under it. */
export const DEFAULT_MAX_USD = 1;

/** Environment variable naming the folder experiment checkouts are made in. */
export const EXPERIMENTS_DIR_ENV = "DR_EVAL_EXPERIMENTS_DIR";

/**
 * The shared folder an experiment's checkouts and setup logs live in: `--experiments-dir`, else
 * `$DR_EVAL_EXPERIMENTS_DIR`, else `~/.dr-eval/experiments`. Always outside the repository.
 */
export function experimentsDir(flag?: string, env: Record<string, string | undefined> = process.env, home: string = os.homedir()): string {
  const chosen = flag ?? env[EXPERIMENTS_DIR_ENV];
  return path.resolve(chosen && chosen.trim() ? chosen : path.join(home, ".dr-eval", "experiments"));
}

/** The corpora of a run: `--corpora a,b` as given, else the held-out ones, plus the seen ones with `--seen`. Never empty, never repeated. */
export function corporaFor(flag: string | undefined, withSeen: boolean): string[] {
  const named = flag ? flag.split(",").map((c) => c.trim()).filter(Boolean) : [...HELD_OUT_CORPORA, ...(withSeen ? SEEN_CORPORA : [])];
  const unique = [...new Set(named)];
  if (!unique.length) throw new Error("no corpora to run on");
  return unique;
}
