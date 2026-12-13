/**
 * Where an extraction experiment's defaults live: the backend, the spend cap and the folder its checkouts
 * go in, and how a run's corpora are chosen. Which corpora are held-out or seen is not here: the corpus
 * registry (`lib/corpora.ts`, each corpus's `meta.json`) says, so it changes in one place.
 * Dependency-free, so the CLI's test suite can exercise it.
 */
import os from "node:os";
import path from "node:path";

/** The model agent runs use unless `--agent-model` says otherwise (the maintainer's decision, 2026-12-13). */
export const DEFAULT_AGENT_MODEL = "opus";

/** A classify.ts Claude backend (`claude-haiku`, `claude-sonnet`, `claude-opus`): it takes `--effort` and no `--qset`. */
export function isClaudeBackend(backend: string): boolean {
  return backend.startsWith("claude-");
}

/**
 * The backend-dependent part of a configuration. A Claude backend has an effort (default `low`, as classify.ts has
 * it) and no question set; a decision-model backend has a question set and no effort. A flag the backend would
 * ignore is refused, so two runs that measure the same thing never get different keys.
 */
export function backendSettings(
  backend: string,
  flags: { qset?: string; effort?: string },
): { qset: string | null; effort: "low" | "medium" | "high" | null } {
  if (isClaudeBackend(backend)) {
    if (flags.qset) throw new Error(`--qset applies to decision-model backends; ${backend} always gets the default question state`);
    const effort = flags.effort ?? "low";
    if (effort !== "low" && effort !== "medium" && effort !== "high") throw new Error(`--effort must be low, medium or high, got ${effort}`);
    return { qset: null, effort };
  }
  if (flags.effort) throw new Error(`--effort applies to Claude backends (claude-haiku, claude-sonnet, claude-opus); ${backend} has none`);
  return { qset: flags.qset ?? null, effort: null };
}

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

/** The corpora of a run: `--corpora a,b` as given, else the held-out ones, plus the seen ones with `--seen` (the registry's roles, passed in). Never empty, never repeated. */
export function corporaFor(flag: string | undefined, withSeen: boolean, roles: { heldOut: readonly string[]; seen: readonly string[] }): string[] {
  const named = flag ? flag.split(",").map((c) => c.trim()).filter(Boolean) : [...roles.heldOut, ...(withSeen ? roles.seen : [])];
  const unique = [...new Set(named)];
  if (!unique.length) throw new Error("no corpora to run on");
  return unique;
}
