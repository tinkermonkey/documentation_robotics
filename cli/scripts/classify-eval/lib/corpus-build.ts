/**
 * Building a held-out corpus's model with an experiment (build-model.ts): the pure parts. A build copies the
 * corpus's whole repository to a scratch folder, runs the experiment checkout's own `dr` extraction there, and
 * has a Claude Code agent interpret the cards into a model, as a user's agent would under DR's founding rule
 * (agents interpret everything: suggestions are a head start, never accepted as is). The model it ends with is
 * what the judge reads. Dependency-free, so the CLI's test suite can exercise it.
 */
import os from "node:os";
import path from "node:path";
import type { BuildStatus, CorpusBuild, ExperimentConfiguration, ExperimentEntry, ExperimentOutput } from "./experiment-registry.js";

/** What the builder agent may use unattended: the experiment's dr MCP server, the code graph, and reading the code. No shell, no edits. */
/**
 * The read tools of the code graph, by name: under `--permission-mode dontAsk` anything not listed is denied, so the
 * agent can't delete or re-index another project, ingest traces or write ADRs through it. The builder has indexed
 * the scratch copy already (and dr's own codebase_index re-indexes it, scoped to its root).
 */
export const CODE_GRAPH_READ_TOOLS = [
  "check_index_coverage",
  "compare_graphs",
  "detect_changes",
  "get_architecture",
  "get_code_snippet",
  "get_file_outline",
  "get_graph_schema",
  "index_status",
  "list_projects",
  "query_graph",
  "search_code",
  "search_graph",
  "trace_path",
].map((t) => `mcp__codebase-memory-mcp__${t}`);

/** The built-in tools a build's agent has at all: reading the scratch copy, nothing that writes files or runs commands. */
export const BUILDER_BUILTIN_TOOLS = ["Read", "Grep", "Glob"];

export const BUILDER_ALLOWED_TOOLS = ["mcp__dr", ...CODE_GRAPH_READ_TOOLS, ...BUILDER_BUILTIN_TOOLS];

/** Turn cap of a build when `--max-turns` isn't given: room to model a whole repository in batches. */
export const DEFAULT_MAX_TURNS = 400;
/** Time cap of a build, in minutes, when `--max-minutes` isn't given. */
export const DEFAULT_MAX_MINUTES = 150;
/** Clef's price per asked card when a corpus has no committed Clef predictions to measure it from (the dearest seen, rounded up). */
export const FALLBACK_USD_PER_CARD = 0.0016;

/** Environment variable naming the folder builds' scratch copies go in. */
export const BUILDS_DIR_ENV = "DR_EVAL_BUILDS_DIR";

/** Where builds' scratch copies go: `--builds-dir`, else `$DR_EVAL_BUILDS_DIR`, else `~/.dr-eval/builds`. Always outside the repository. */
export function buildsDir(flag?: string, env: Record<string, string | undefined> = process.env, home: string = os.homedir()): string {
  const chosen = flag ?? env[BUILDS_DIR_ENV];
  return path.resolve(chosen && chosen.trim() ? chosen : path.join(home, ".dr-eval", "builds"));
}

/** A build's scratch copy of the corpus's repository: one per experiment and build. */
export function scratchDirFor(root: string, experimentId: string, buildId: string): string {
  return path.join(root, experimentId, buildId);
}

/** A decision-model backend as classify.ts reads it (`decisionBackendOf` in backends/clef.ts). */
export interface DecisionBackendRef {
  provider: string;
  model: string;
  upstream?: string;
}

/** The CLI Tier-1 opt-in a build enables (`dr analyzer tier1 enable` arguments), or why the build can't reproduce the configuration. */
export type Tier1Plan = { ok: true; provider: string; model: string; upstreams: string | null; label: string } | { ok: false; reason: string };

/**
 * The CLI Tier 1 an experiment's configuration implies for a whole-repository extraction. The CLI's cascade is
 * Tier 0 (with its narrowing) then Tier 1 on the checkout's own question set, kind-narrowed: a configuration
 * that switches any of that off, names another question set, or uses a backend the CLI's Tier 1 doesn't serve
 * (a Claude backend) can't be reproduced by the checkout's `dr`, so it is refused rather than built as something
 * else.
 */
export function tier1For(c: Pick<ExperimentConfiguration, "backend" | "qset" | "kindNarrow" | "tier0">, decision: DecisionBackendRef | undefined): Tier1Plan {
  if (!c.tier0) return { ok: false, reason: "the configuration turns Tier 0 off (--no-tier0), and the CLI's extraction always runs it" };
  if (!c.kindNarrow) return { ok: false, reason: "the configuration turns kind narrowing off (--no-kind-narrow), and the CLI's Tier 1 always narrows by kind" };
  if (c.qset) return { ok: false, reason: `the configuration names the question set ${c.qset}; the CLI's Tier 1 asks with the checkout's own` };
  if (!decision) return { ok: false, reason: `${c.backend} is not a decision model the CLI's Tier 1 serves (a Claude backend is per card only)` };
  return {
    ok: true,
    provider: decision.provider,
    model: decision.model,
    upstreams: decision.upstream ?? null,
    label: `${decision.provider}:${decision.model}${decision.upstream ? `@${decision.upstream}` : ""}`,
  };
}

/** What Tier 0 left of a corpus (`dr analyzer classify --tier0-only` summary). */
export interface Tier0Summary {
  cards: number;
  decided: number;
  rejected: number;
  narrowed: number;
  undecided: number;
}

/** The cards Tier 1 asks: those Tier 0 narrowed or left undecided (the CLI's `tier1Askable`). */
export function tier1Cards(s: Tier0Summary): number {
  return s.narrowed + s.undecided;
}

/** Mean price per asked card in predictions that recorded a cost (rule-decided ones cost nothing), or null when none did. */
export function pricePerAskedCard(predictions: Array<{ cost_usd?: number | null }>): number | null {
  const asked = predictions.map((p) => p.cost_usd ?? 0).filter((c) => c > 0);
  return asked.length ? asked.reduce((a, b) => a + b, 0) / asked.length : null;
}

/** The Clef dollars a build's Tier-1 cache fill would spend, rounded to the cent. */
export function clefEstimate(s: Tier0Summary, usdPerCard: number): number {
  return Math.round(tier1Cards(s) * usdPerCard * 100) / 100;
}

/**
 * The entry's outputs with this corpus's model output set to `modelDir`. The judge reads the first `model` output of a
 * corpus, so a newer build replaces the corpus's earlier one; the earlier build keeps its folder in `endToEnd.builds`.
 */
export function withModelOutput(outputs: readonly ExperimentOutput[], corpus: string, modelDir: string): ExperimentOutput[] {
  return [...outputs.filter((o) => !(o.kind === "model" && o.corpus === corpus)), { kind: "model", corpus, path: modelDir }];
}

/** The builds an entry holds. */
export function buildsOf(entry: Pick<ExperimentEntry, "endToEnd">): CorpusBuild[] {
  return entry.endToEnd?.builds ?? [];
}

/** The id stem of a build: `<corpus>-<agentModel>`, with `-tier0` when it ran without Tier 1. */
export function buildStem(corpus: string, agentModel: string, tier1: boolean): string {
  return `${corpus}-${agentModel}${tier1 ? "" : "-tier0"}`;
}

/** The builds of the same corpus, agent model and Tier-1 use. */
export function sameBuilds(builds: CorpusBuild[], corpus: string, agentModel: string, tier1: boolean): CorpusBuild[] {
  return builds.filter((b) => b.corpus === corpus && b.agentModel === agentModel && (b.extraction.tier1 !== null) === tier1);
}

/** A new build's id: the stem, then `-r<n>` after the highest run of it recorded. */
export function nextBuildId(builds: CorpusBuild[], stem: string): string {
  const runs = builds.filter((b) => b.id === stem || b.id.startsWith(`${stem}-r`)).map((b) => (b.id === stem ? 1 : Number(/-r(\d+)$/.exec(b.id)?.[1] ?? 1)));
  const n = runs.length ? Math.max(...runs) + 1 : 1;
  return n > 1 ? `${stem}-r${n}` : stem;
}

/**
 * What stops a build from starting: one of the same corpus, agent model and Tier-1 use is recorded and didn't
 * fail (a build stopped by a cap still built a model, so it counts). null when it may go ahead. `--force` builds
 * again as a new build; a failed build (no model) may simply be run again, in place when its folder is still there
 * (`reusableBuild`).
 */
export function buildRefusal(same: CorpusBuild[], force: boolean): string | null {
  if (force) return null;
  const done = same.filter((b) => b.status !== "failed");
  if (!done.length) return null;
  const last = done[done.length - 1];
  if (last.status === "running") return `${last.id} is running (or its process died before recording an end): --force builds it again as a new build.`;
  return `${last.id} is already built (${last.status}${last.test ? ", a test run" : ""}, ${last.modelDir}): building it again is a new agent run. --force builds it again as a new build.`;
}

/**
 * The failed build a new start of the same build reruns in place: the last of `same` (`sameBuilds`, in record
 * order) when it failed and kept a scratch copy; null otherwise. Whether the folder is still on disk is for the
 * caller to check. Its Tier-1 cache is what a rerun reuses.
 */
export function reusableBuild(same: CorpusBuild[]): CorpusBuild | null {
  const last = same[same.length - 1];
  return last && last.status === "failed" && last.scratchDir ? last : null;
}

/**
 * Why the builder agent can't start a session, from `claude auth status --json`, or null when it is signed in.
 * Checked before anything spends, since a session that ends at once on its sign-in has already cost the Tier-1 fill.
 */
export function agentSignInProblem(statusJson: string): string | null {
  const fix = "sign in with `claude auth login`, or for an unattended job make a token with `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN";
  let status = null as { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown } | null;
  try {
    status = JSON.parse(statusJson) as { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown } | null;
  } catch {
    // reported below
  }
  if (!status || typeof status !== "object") return `\`claude auth status --json\` gave no status to read, so the builder's sign-in is unconfirmed: ${fix}`;
  const method = typeof status.authMethod === "string" ? status.authMethod : "none";
  if (status.loggedIn !== true) return `Claude Code is not signed in (auth method ${method}): ${fix}`;
  // the session is ended at its start unless it runs on the subscription (judgeInitProblem): a third-party provider or an API key won't do
  if (status.apiProvider !== undefined && status.apiProvider !== "firstParty") return `Claude Code is signed in through ${String(status.apiProvider)}, not the subscription the builder runs on: ${fix}`;
  if (/api.?key|console/i.test(method)) return `Claude Code is signed in with ${method}, not the subscription the builder runs on: ${fix}`;
  return null;
}

/**
 * A finished agent session's stop and the model it left, as a build status. A session that ended in an error
 * and left no model (a sign-in, model or MCP failure before any work) built nothing: `failed`, so it can be run
 * again without `--force`.
 */
export function buildStatusOf(stop: "complete" | "max-turns" | "budget" | "timeout" | "error", model: Pick<NonNullable<CorpusBuild["model"]>, "elements"> | null): BuildStatus {
  const status: BuildStatus = stop === "budget" ? "error" : stop;
  return status === "error" && !(model && model.elements > 0) ? "failed" : status;
}

/** Whether a build's model is one to judge: the build ended and its model has elements. */
export function hasJudgedModel(build: CorpusBuild): boolean {
  return build.status !== "running" && build.status !== "failed" && (build.model?.elements ?? 0) > 0;
}

/**
 * Records a build in its entry: replaces the build of the same id in `endToEnd.builds`, points the corpus's
 * model output at its model when it has one to judge (an earlier good build's output stays otherwise), and
 * totals `cost.buildClefUsd`. Every other key (the judge's `endToEnd.judgments`, `cost.judge`) is kept.
 */
export function recordBuild(e: ExperimentEntry, build: CorpusBuild): void {
  const builds = buildsOf(e).filter((b) => b.id !== build.id);
  e.endToEnd = { ...(e.endToEnd ?? {}), builds: [...builds, build] };
  if (hasJudgedModel(build)) e.outputs = withModelOutput(e.outputs, build.corpus, build.modelDir);
  e.cost = { ...e.cost, buildClefUsd: Math.round(buildsOf(e).reduce((s, b) => s + b.cost.clefUsd, 0) * 1e6) / 1e6 };
}

export interface PromptInputs {
  corpus: string;
  sourceRepository: string | null;
  commit: string;
  /** The codebase-memory project the scratch copy was indexed as. */
  cbmProject: string | null;
  maxTurns: number;
  maxMinutes: number;
  /** Tier 1 is on for this build (its hints are on the cards). */
  tier1: boolean;
}

/**
 * The builder agent's prompt: build a model of the whole repository through the dr extract flow, interpreting
 * every card, as a developer's coding agent asked to model a codebase would. It names no completeness question,
 * area or criterion: the suites are held out from the builder, or the measure would teach to the test.
 */
export function buildPrompt(p: PromptInputs): string {
  const repo = p.sourceRepository ? `${p.sourceRepository} at ${p.commit.slice(0, 12)}` : `${p.corpus} at ${p.commit.slice(0, 12)}`;
  return [
    `Build a Documentation Robotics (DR) architecture model of the repository in your working directory (${repo}), as a developer's coding agent does when asked to model a codebase it hasn't seen.`,
    "",
    `A model is initialised (documentation-robotics/) and the code is indexed${p.cbmProject ? ` (codebase-memory project ${p.cbmProject})` : ""}. You have the dr MCP server (the model, the spec, the extraction, changesets) and the codebase-memory MCP server (the code graph), and you can read the code with Read, Grep and Glob. You can't run commands or edit the code.`,
    "",
    "How to work:",
    "1. Start with project_status, and model the code as the dr server's extract flow describes: codebase_extract gives a head start as cards, each with evidence and any suggestion.",
    `2. You interpret everything (DR's founding rule). The cards' suggestions${p.tier1 ? ", the rules' and the decision model's alike," : ""} are a starting point, never a rule: read the code behind them and decide. Accept in bulk only the suggestions you agree with, as your own decision; place the rest as you judge them; leave out what is not an architecture element.`,
    "3. Add what no card shows. The model should describe the whole system: every layer the code gives evidence for, the elements in it and how they connect. Check each type with spec_type, link each element to what it serves, realizes, accesses or depends on, and give each element that is code its source reference.",
    "4. Cover the whole repository, not a sample of it. Use batch calls (model_add with elements and relationships lists, the extract decisions in bulk) to make the most of your turns.",
    `5. You have at most ${p.maxTurns} turns and ${p.maxMinutes} minutes. Land your work as you go: changeset_commit each changeset once it holds a coherent part, so nothing is lost if you run out. Before you finish, land every changeset you staged and run model_validate.`,
    "",
    "Finish with a short summary: what the model covers, and what you could not settle.",
  ].join("\n");
}

/** `dr stats --format json`, the parts a build records. */
export interface StatsJson {
  statistics?: { totalElements?: number; totalRelationships?: number };
  layers?: Array<{ name: string; totalElements?: number }>;
}

/** The model a build ended with, from `dr stats --format json` and the changesets it left staged. */
export function modelSizeOf(stats: StatsJson, unlanded: number): NonNullable<CorpusBuild["model"]> {
  const byLayer: Record<string, number> = {};
  for (const l of stats.layers ?? []) if (l.totalElements) byLayer[l.name] = l.totalElements;
  return {
    elements: stats.statistics?.totalElements ?? 0,
    relationships: stats.statistics?.totalRelationships ?? 0,
    byLayer,
    unlanded,
  };
}

/** A top-level `status:` line of a changeset's metadata.yaml (plain or quoted), as the CLI reads it. */
export function changesetStatus(metadataYaml: string): string | null {
  const m = /^status:[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s#'"][^\s#]*))/m.exec(metadataYaml);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

/** Sum of a Tier-1 spend ledger's `costUsd` (one JSON object a line); lines that aren't JSON are skipped. */
export function ledgerUsd(ledgerText: string): number {
  let sum = 0;
  for (const line of ledgerText.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as { costUsd?: unknown };
      if (typeof o.costUsd === "number") sum += o.costUsd;
    } catch {
      // a line cut short by a crash: the rest still counts
    }
  }
  return Math.round(sum * 1e6) / 1e6;
}

/**
 * A build's Clef estimate across its attempts: what its ledger already spent plus the cards Tier 0 leaves for Tier 1
 * that the ledger hasn't asked, at the corpus's price per card, rounded to the cent. A first attempt has spent and
 * asked nothing, so it is the plain estimate.
 */
export function rerunEstimate(spentUsd: number, cardsAsked: number, tier1CardCount: number, usdPerCard: number): number {
  return Math.round((spentUsd + Math.max(0, tier1CardCount - cardsAsked) * usdPerCard) * 100) / 100;
}

/** Sum of a Tier-1 spend ledger's `cards` (one JSON object a line): the cards already asked; lines that aren't JSON are skipped. */
export function ledgerCards(ledgerText: string): number {
  let sum = 0;
  for (const line of ledgerText.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as { cards?: unknown };
      if (typeof o.cards === "number") sum += o.cards;
    } catch {
      // a line cut short by a crash: the rest still counts
    }
  }
  return sum;
}
