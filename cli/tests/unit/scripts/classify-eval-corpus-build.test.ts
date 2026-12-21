/**
 * The classify-eval corpus model builder's pure parts (scripts/classify-eval/lib/corpus-build.ts) and the
 * registry's test entries: which CLI Tier 1 a configuration implies, the Clef estimate, build ids and the
 * refusal of a repeat, the prompt (held-out questions never in it), the model's size. No network, no agent.
 */
import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  agentSignInProblem,
  BUILDER_ALLOWED_TOOLS,
  buildPrompt,
  buildRefusal,
  buildsDir,
  buildStatusOf,
  buildStem,
  changesetStatus,
  clefEstimate,
  ledgerCards,
  ledgerUsd,
  modelSizeOf,
  nextBuildId,
  pricePerAskedCard,
  recordBuild,
  rerunEstimate,
  reusableBuild,
  sameBuilds,
  scratchDirFor,
  withModelOutput,
  tier1Cards,
  tier1For,
} from "../../../scripts/classify-eval/lib/corpus-build.js";
import { comparableTo, sameExperiment, type CorpusBuild, type ExperimentConfiguration, type ExperimentEntry } from "../../../scripts/classify-eval/lib/experiment-registry.js";

const cfg = (over: Partial<ExperimentConfiguration> = {}): ExperimentConfiguration => ({
  backend: "cloudflare:clef",
  qset: null,
  kindNarrow: true,
  tier0: true,
  effort: null,
  agentModel: "opus",
  corpora: ["miniflux"],
  limit: null,
  ...over,
});
const clef = { provider: "cloudflare-workers-ai", model: "clef" };

const build = (over: Partial<CorpusBuild> = {}): CorpusBuild => ({
  id: "miniflux-opus",
  corpus: "miniflux",
  corpusCommit: "f".repeat(40),
  agent: "claude-code",
  agentModel: "opus",
  agentVersion: null,
  test: false,
  status: "complete",
  note: null,
  modelDir: "/b/repo/documentation-robotics",
  scratchDir: "/b/repo",
  dr: "/c/cli/dist/cli.js",
  transcript: "/b/transcript.jsonl",
  startedAt: "2026-12-13T00:00:00.000Z",
  finishedAt: null,
  caps: { maxTurns: 400, maxMinutes: 150, clefCapUsd: 2 },
  extraction: { tier1: "cloudflare-workers-ai:clef", tier1Off: null, cards: null, clefEstimateUsd: null },
  cost: { turns: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null, durationMs: null, notionalUsd: null, clefUsd: 0 },
  model: null,
  ...over,
});

describe("corpus build: Tier 1", () => {
  it("opts in to the CLI's Tier 1 for a decision-model backend at the cascade's settings", () => {
    expect(tier1For(cfg(), clef)).toEqual({ ok: true, provider: "cloudflare-workers-ai", model: "clef", upstreams: null, label: "cloudflare-workers-ai:clef" });
    expect(tier1For(cfg({ backend: "openrouter:clef@cloudflare" }), { provider: "openrouter", model: "cloudflare/clef", upstream: "cloudflare" })).toMatchObject({ ok: true, upstreams: "cloudflare", label: "openrouter:cloudflare/clef@cloudflare" });
  });
  it("refuses what the checkout's dr can't reproduce, saying why", () => {
    const reason = (c: ExperimentConfiguration, decision: typeof clef | null = clef) => {
      const p = tier1For(c, decision ?? undefined);
      return p.ok ? null : p.reason;
    };
    expect(reason(cfg({ backend: "claude-haiku", effort: "medium" }), null)).toContain("Claude backend");
    expect(reason(cfg({ tier0: false }))).toContain("Tier 0");
    expect(reason(cfg({ kindNarrow: false }))).toContain("kind narrowing");
    expect(reason(cfg({ qset: "qset1" }))).toContain("qset1");
  });
});

describe("corpus build: Clef estimate", () => {
  const summary = { cards: 2906, decided: 1241, rejected: 63, narrowed: 4, undecided: 1598 };
  it("counts the cards Tier 1 asks: narrowed and undecided", () => {
    expect(tier1Cards(summary)).toBe(1602);
  });
  it("prices an asked card from the predictions that cost something, and estimates to the cent", () => {
    expect(pricePerAskedCard([{ cost_usd: 0 }, { cost_usd: 0.001 }, { cost_usd: 0.003 }, {}])).toBeCloseTo(0.002, 9);
    expect(pricePerAskedCard([{ cost_usd: 0 }, {}])).toBeNull();
    expect(clefEstimate(summary, 0.00124)).toBe(1.99);
  });
  it("sums a spend ledger, skipping a line cut short", () => {
    expect(ledgerUsd('{"costUsd":0.5}\n{"costUsd":0.25}\n{"costU\n\n')).toBe(0.75);
  });
  it("sums the cards a spend ledger holds, skipping a line cut short", () => {
    const line = '{"at":"2026-12-20T10:00:00Z","source":"classify","provider":"cloudflare-workers-ai","model":"@cf/cloudflare/clef","cards":1,"inputTokens":3311,"costUsd":0.000795}';
    expect(ledgerCards(`${line}\n${line.replace('"cards":1', '"cards":4')}\n{"cards":\n\n`)).toBe(5);
    expect(ledgerCards("")).toBe(0);
    expect(ledgerCards('{"cards":"3"}\n{"cards":2}')).toBe(2);
  });
  it("estimates a rerun as what was spent plus the cards not yet asked", () => {
    expect(rerunEstimate(0, 0, 1000, 0.001)).toBe(1);
    expect(rerunEstimate(3.6842, 3034, 4245, 0.0013)).toBe(5.26);
    expect(rerunEstimate(2.5, 2000, 1813, 0.00127)).toBe(2.5); // more asked than Tier 0 leaves now: nothing more
  });
});

describe("corpus build: ids and repeats", () => {
  it("names a build by corpus, agent model and Tier-1 use, and a rebuild with its number", () => {
    expect(buildStem("miniflux", "opus", true)).toBe("miniflux-opus");
    expect(buildStem("miniflux", "opus", false)).toBe("miniflux-opus-tier0");
    expect(nextBuildId([], "miniflux-opus")).toBe("miniflux-opus");
    expect(nextBuildId([build()], "miniflux-opus")).toBe("miniflux-opus-r2");
    expect(nextBuildId([build(), build({ id: "miniflux-opus-r3" })], "miniflux-opus")).toBe("miniflux-opus-r4");
    expect(nextBuildId([build({ id: "miniflux-opus-tier0" })], "miniflux-opus")).toBe("miniflux-opus");
  });
  it("finds the builds of the same corpus, agent model and Tier-1 use", () => {
    const tier0 = build({ id: "miniflux-opus-tier0", extraction: { tier1: null, tier1Off: "--tier0-only", cards: null, clefEstimateUsd: null } });
    const sonnet = build({ id: "miniflux-sonnet", agentModel: "sonnet" });
    const all = [build(), tier0, sonnet, build({ id: "umami-opus", corpus: "umami" })];
    expect(sameBuilds(all, "miniflux", "opus", true).map((b) => b.id)).toEqual(["miniflux-opus"]);
    expect(sameBuilds(all, "miniflux", "opus", false).map((b) => b.id)).toEqual(["miniflux-opus-tier0"]);
  });
  it("refuses a build already made (a capped one too) unless forced, and lets a failed one run again", () => {
    expect(buildRefusal([], false)).toBeNull();
    expect(buildRefusal([build()], false)).toContain("already built");
    expect(buildRefusal([build({ status: "max-turns" })], false)).toContain("already built");
    expect(buildRefusal([build({ status: "running" })], false)).toContain("running");
    expect(buildRefusal([build()], true)).toBeNull();
    expect(buildRefusal([build({ status: "failed" })], false)).toBeNull();
    expect(buildRefusal([build({ test: true })], false)).toContain("a test run");
  });
  it("reruns a failed build in place only when it is the last of its kind and kept a scratch copy", () => {
    const failed = build({ status: "failed" });
    expect(reusableBuild([failed])?.id).toBe("miniflux-opus");
    expect(reusableBuild([build({ id: "a", status: "failed" }), build({ id: "b", status: "failed" })])?.id).toBe("b");
    expect(reusableBuild([build({ status: "complete" })])).toBeNull();
    expect(reusableBuild([build({ status: "running" })])).toBeNull();
    expect(reusableBuild([])).toBeNull();
    expect(reusableBuild([build({ id: "a", status: "failed" }), build({ id: "b", status: "complete" })])).toBeNull();
    expect(reusableBuild([build({ id: "a", status: "failed" }), build({ id: "b", status: "running" })])).toBeNull();
    expect(reusableBuild([build({ status: "failed", scratchDir: "" })])).toBeNull();
  });
  it("records a stop as a build status, and an error that built nothing as failed", () => {
    const some = { elements: 12 };
    expect(buildStatusOf("complete", some)).toBe("complete");
    expect(buildStatusOf("timeout", some)).toBe("timeout");
    expect(buildStatusOf("budget", some)).toBe("error");
    expect(buildStatusOf("error", some)).toBe("error");
    expect(buildStatusOf("error", { elements: 0 })).toBe("failed");
    expect(buildStatusOf("error", null)).toBe("failed");
  });
  it("puts scratch copies outside the repository, one per experiment and build", () => {
    expect(buildsDir(undefined, {}, "/home/u")).toBe(path.resolve("/home/u/.dr-eval/builds"));
    expect(buildsDir(undefined, { DR_EVAL_BUILDS_DIR: "/x" }, "/home/u")).toBe(path.resolve("/x"));
    expect(buildsDir("/flag", { DR_EVAL_BUILDS_DIR: "/x" }, "/home/u")).toBe(path.resolve("/flag"));
    expect(scratchDirFor("/r", "exp-1", "miniflux-opus")).toBe(path.join("/r", "exp-1", "miniflux-opus"));
  });
});

describe("corpus build: the agent", () => {
  it("reads the builder's sign-in from `claude auth status --json` before anything spends", () => {
    expect(agentSignInProblem('{"loggedIn":true,"authMethod":"claude.ai"}')).toBeNull();
    const out = agentSignInProblem('{"loggedIn":false,"authMethod":"none"}');
    expect(out).toContain("not signed in");
    expect(out).toContain("claude auth login");
    expect(out).toContain("claude setup-token");
    expect(out).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(agentSignInProblem("not json")).toContain("claude auth login");
    expect(agentSignInProblem("")).toContain("unconfirmed");
    expect(agentSignInProblem("null")).toContain("unconfirmed");
    expect(agentSignInProblem('{"authMethod":"claude.ai"}')).toContain("not signed in");
    expect(agentSignInProblem('{"loggedIn":"true"}')).toContain("not signed in");
  });
  it("refuses a sign-in the builder's session would be ended for: another provider or an API key", () => {
    expect(agentSignInProblem('{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}')).toBeNull();
    expect(agentSignInProblem('{"loggedIn":true,"authMethod":"third_party","apiProvider":"bedrock"}')).toContain("through bedrock");
    expect(agentSignInProblem('{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}')).toContain("signed in with api_key");
  });
  const prompt = buildPrompt({ corpus: "miniflux", sourceRepository: "miniflux/v2", commit: "fb043227ef6ad98569c848e8cdade0d237dab87e", cbmProject: "p", maxTurns: 400, maxMinutes: 150, tier1: true });
  it("asks for a whole-repository model through the extract flow, interpreting every suggestion, and landing the work", () => {
    expect(prompt).toContain("miniflux/v2 at fb043227ef6a");
    expect(prompt).toContain("codebase_extract");
    expect(prompt).toContain("never a rule");
    expect(prompt).toContain("whole repository");
    expect(prompt).toContain("changeset_commit");
    expect(prompt).toContain("400 turns and 150 minutes");
  });
  it("names no completeness question, criterion or suite: the questions are held out from the builder", () => {
    expect(prompt).not.toMatch(/completeness|yes_when|suite|question/i);
  });
  it("may read the code and use the two servers, and nothing that changes the code", () => {
    expect(BUILDER_ALLOWED_TOOLS.slice(0, 1)).toEqual(["mcp__dr"]);
    expect(BUILDER_ALLOWED_TOOLS.slice(-3)).toEqual(["Read", "Grep", "Glob"]);
    expect(BUILDER_ALLOWED_TOOLS).toContain("mcp__codebase-memory-mcp__search_graph");
    // the code graph's write tools are left out by name; the whole server is never allowed
    for (const write of ["delete_project", "index_repository", "ingest_traces", "manage_adr"]) expect(BUILDER_ALLOWED_TOOLS).not.toContain(`mcp__codebase-memory-mcp__${write}`);
    expect(BUILDER_ALLOWED_TOOLS).not.toContain("mcp__codebase-memory-mcp");
  });
});

describe("corpus build: the model", () => {
  it("sizes the model from dr stats, by populated layer", () => {
    const stats = { statistics: { totalElements: 12, totalRelationships: 30 }, layers: [{ name: "application", totalElements: 10 }, { name: "api", totalElements: 2 }, { name: "ux", totalElements: 0 }] };
    expect(modelSizeOf(stats, 1)).toEqual({ elements: 12, relationships: 30, byLayer: { application: 10, api: 2 }, unlanded: 1 });
  });
  it("reads a changeset's status as the CLI does, quoted or not", () => {
    expect(changesetStatus("id: x\nstatus: staged\nname: y\n")).toBe("staged");
    expect(changesetStatus('status: "committed"\n')).toBe("committed");
    expect(changesetStatus("name: y\n")).toBeNull();
  });
});

describe("registry: test entries", () => {
  const entry = (over: Partial<ExperimentEntry>): ExperimentEntry =>
    ({
      schema: 1,
      id: "x",
      name: "x",
      changes: "",
      source: { kind: "branch", location: "/r", ref: "main", commit: "a".repeat(40) },
      configuration: cfg(),
      configKey: "k",
      rerunOf: null,
      created: "2026-12-13T00:00:00.000Z",
      updated: "2026-12-13T00:00:00.000Z",
      status: "complete",
      note: null,
      checkout: null,
      perCard: { tag: "x", maxUsd: null, corpora: {} },
      outputs: [],
      cost: { perCardUsd: 0 },
      endToEnd: null,
      comparison: null,
      ...over,
    }) as ExperimentEntry;
  it("never counts a test entry as the same experiment as a real run, nor as something to compare with", () => {
    const real = entry({ id: "real" });
    const test = entry({ id: "test-real", testRun: true });
    expect(sameExperiment([real, test], "a".repeat(40), "k").map((e) => e.id)).toEqual(["real"]);
    expect(sameExperiment([test], "a".repeat(40), "k")).toEqual([]);
    expect(comparableTo([real, test], cfg()).map((e) => e.id)).toEqual(["real"]);
  });
});

describe("recordBuild", () => {
  const model = { elements: 40, relationships: 30, byLayer: { application: 40 }, unlanded: 0 };
  const entry = (): ExperimentEntry =>
    ({
      id: "x",
      outputs: [{ kind: "model", corpus: "miniflux", path: "/good/documentation-robotics" }],
      endToEnd: { judgments: [{ corpus: "miniflux" }] },
      cost: { perCardUsd: 0.5, judge: { usd: 1 } },
    }) as unknown as ExperimentEntry;
  it("keeps the judge's keys and totals the builds' Clef", () => {
    const e = entry();
    recordBuild(e, build({ id: "a", model, cost: { ...build().cost, clefUsd: 1.25 } }));
    recordBuild(e, build({ id: "b", model, cost: { ...build().cost, clefUsd: 0.5 } }));
    recordBuild(e, build({ id: "b", model, cost: { ...build().cost, clefUsd: 0.75 } }));
    expect((e.endToEnd as Record<string, unknown>).judgments).toEqual([{ corpus: "miniflux" }]);
    expect((e.cost as Record<string, unknown>).judge).toEqual({ usd: 1 });
    expect(e.endToEnd?.builds?.map((b) => b.id)).toEqual(["a", "b"]);
    expect(e.cost.buildClefUsd).toBe(2);
  });
  it("points the judge at a build's model only when the build ended with one", () => {
    const e = entry();
    recordBuild(e, build({ id: "r", status: "running", modelDir: "/new/documentation-robotics" }));
    recordBuild(e, build({ id: "f", status: "failed", modelDir: "/new/documentation-robotics" }));
    recordBuild(e, build({ id: "z", status: "complete", model: { ...model, elements: 0 }, modelDir: "/new/documentation-robotics" }));
    expect(e.outputs.find((o) => o.kind === "model")?.path).toBe("/good/documentation-robotics");
    recordBuild(e, build({ id: "ok", status: "max-turns", model, modelDir: "/new/documentation-robotics" }));
    expect(e.outputs.find((o) => o.kind === "model")?.path).toBe("/new/documentation-robotics");
  });
});

describe("withModelOutput", () => {
  it("replaces the corpus's earlier model and keeps every other output", () => {
    const outputs = [
      { kind: "model", corpus: "miniflux", path: "/b/old/documentation-robotics" },
      { kind: "model", corpus: "umami", path: "/b/umami/documentation-robotics" },
      { kind: "predictions", corpus: "miniflux", path: "data/miniflux/pred.jsonl" },
    ];
    const next = withModelOutput(outputs, "miniflux", "/b/new/documentation-robotics");
    expect(next.filter((o) => o.kind === "model" && o.corpus === "miniflux")).toEqual([{ kind: "model", corpus: "miniflux", path: "/b/new/documentation-robotics" }]);
    expect(next).toHaveLength(3);
    expect(next.find((o) => o.corpus === "umami")?.path).toBe("/b/umami/documentation-robotics");
  });
});
