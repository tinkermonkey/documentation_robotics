/**
 * The classify-eval experiment runner (scripts/classify-eval/experiment.ts and lib/experiment-*.ts):
 * resolving a source to its commit, the registry (one file per experiment, refusing a repeat), the
 * classify.ts arguments and spend guard, the checkout's data link. Real git in temporary repositories;
 * no network, no model calls, no installs.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { run } from "../../../scripts/classify-eval/lib/exec.js";
import { backendSettings, corporaFor, DEFAULT_MAX_USD, experimentsDir, isClaudeBackend } from "../../../scripts/classify-eval/lib/experiment-config.js";
import { classifySource, looksLikeUrl, remoteCommit, resolveSource } from "../../../scripts/classify-eval/lib/experiment-source.js";
import {
  armKey,
  comparableTo,
  configKey,
  experimentId,
  fingerprintFiles,
  nextRun,
  readEntries,
  readEntry,
  refusal,
  sameExperiment,
  slugify,
  spentUsd,
  updateEntry,
  withRegistryLock,
  writeEntry,
  LOCK_NAME,
  type ExperimentConfiguration,
  type ExperimentEntry,
} from "../../../scripts/classify-eval/lib/experiment-registry.js";
import { applyRunnerFields, classifyArgsFor, countPredictions, expectedCards, findPredictionFile, qsetsAsked, remainingUsd, runNameOf } from "../../../scripts/classify-eval/lib/experiment-run.js";
import { checkoutDirFor, layoutOf, linkData, readMarker, setUpCheckout, unsupportedFlags } from "../../../scripts/classify-eval/lib/experiment-checkout.js";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "classify-eval-experiment-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => {
  const d = path.join(tmp, `${name}-${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const git = (cwd: string, ...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd });

/** A repository with two commits on `main`, a branch `exp` one commit ahead and a tag `v1` on the first. */
function repo(): { dir: string; first: string; second: string; third: string } {
  const dir = fresh("repo");
  git(dir, "init", "--quiet", "--initial-branch=main");
  writeFileSync(path.join(dir, "a.txt"), "one\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "--quiet", "-m", "one");
  const first = git(dir, "rev-parse", "HEAD");
  git(dir, "tag", "v1");
  writeFileSync(path.join(dir, "a.txt"), "two\n");
  git(dir, "commit", "--quiet", "-am", "two");
  const second = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "--quiet", "-b", "exp");
  writeFileSync(path.join(dir, "b.txt"), "three\n");
  git(dir, "add", "b.txt");
  git(dir, "commit", "--quiet", "-m", "three");
  const third = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "--quiet", "main");
  return { dir, first, second, third };
}

const cfg = (over: Partial<ExperimentConfiguration> = {}): ExperimentConfiguration => ({
  backend: "cloudflare:clef",
  qset: null,
  kindNarrow: true,
  tier0: true,
  effort: null,
  agentModel: "opus",
  corpora: ["jaeger-ui", "miniflux", "umami"],
  limit: null,
  ...over,
});

function entry(over: Partial<ExperimentEntry> = {}): ExperimentEntry {
  const configuration = cfg();
  const key = configKey(configuration);
  return {
    schema: 1,
    id: experimentId("exp", "a".repeat(40), key),
    name: "exp",
    changes: "a change",
    source: { kind: "branch", location: "/r", ref: "exp", commit: "a".repeat(40) },
    configuration,
    configKey: key,
    rerunOf: null,
    created: "2026-12-13T10:00:00.000Z",
    updated: "2026-12-13T10:00:00.000Z",
    status: "complete",
    note: null,
    checkout: null,
    perCard: { tag: "t", maxUsd: 1, corpora: {} },
    outputs: [],
    cost: { perCardUsd: 0 },
    endToEnd: null,
    comparison: null,
    ...over,
  };
}

/** What `corporaWithRole` reads from the corpora's meta.json, passed to `corporaFor`. */
const roles = { heldOut: ["jaeger-ui", "miniflux", "umami"], seen: ["viewer", "eshop"] };

describe("experiment config", () => {
  it("runs on the held-out corpora, adding the seen ones on request", () => {
    expect(corporaFor(undefined, false, roles)).toEqual(["jaeger-ui", "miniflux", "umami"]);
    expect(corporaFor(undefined, true, roles)).toEqual(["jaeger-ui", "miniflux", "umami", "viewer", "eshop"]);
  });
  it("takes named corpora as given, without repeats", () => {
    expect(corporaFor("umami, umami,viewer", true, roles)).toEqual(["umami", "viewer"]);
    expect(() => corporaFor(" , ", false, roles)).toThrow();
  });
  it("puts experiments in the flag's folder, else the environment's, else a folder in the home directory", () => {
    expect(experimentsDir("/x/y", { DR_EVAL_EXPERIMENTS_DIR: "/z" }, "/home/u")).toBe("/x/y");
    expect(experimentsDir(undefined, { DR_EVAL_EXPERIMENTS_DIR: "/z" }, "/home/u")).toBe("/z");
    expect(experimentsDir(undefined, {}, "/home/u")).toBe("/home/u/.dr-eval/experiments");
  });
  it("caps spend by default", () => {
    expect(DEFAULT_MAX_USD).toBeGreaterThan(0);
  });
});

describe("experiment source", () => {
  it("tells a path, a URL and a branch apart", () => {
    expect(looksLikeUrl("https://github.com/o/r.git")).toBe(true);
    expect(looksLikeUrl("git@github.com:o/r.git")).toBe(true);
    expect(looksLikeUrl("file:///tmp/r")).toBe(true);
    expect(looksLikeUrl("feature/x")).toBe(false);
    expect(classifySource("whatever", () => true)).toBe("path");
    expect(classifySource("feature/x", () => false)).toBe("branch");
    expect(classifySource("https://example.com/r.git", () => true)).toBe("url");
  });

  it("resolves a worktree to its HEAD and branch", () => {
    const r = repo();
    git(r.dir, "checkout", "--quiet", "exp");
    const s = resolveSource(r.dir, { repo: "/unused" });
    expect(s).toEqual({ kind: "path", location: r.dir, ref: "exp", commit: r.third });
  });

  it("records no ref for a detached worktree, and a named ref of it when asked", () => {
    const r = repo();
    git(r.dir, "checkout", "--quiet", "--detach", r.first);
    expect(resolveSource(r.dir, { repo: "/unused" })).toEqual({ kind: "path", location: r.dir, ref: null, commit: r.first });
    expect(resolveSource(r.dir, { ref: "exp", repo: "/unused" }).commit).toBe(r.third);
  });

  it("takes a folder inside a worktree for the worktree, so its top level is what is fetched", () => {
    const r = repo();
    mkdirSync(path.join(r.dir, "sub", "dir"), { recursive: true });
    const s = resolveSource(path.join(r.dir, "sub", "dir"), { repo: r.dir });
    expect(s.location).toBe(run("git", ["rev-parse", "--show-toplevel"], { cwd: r.dir }));
    expect(s.commit).toBe(run("git", ["rev-parse", "HEAD"], { cwd: r.dir }));
  });

  it("refuses a worktree with uncommitted changes to tracked files, because an experiment is a commit", () => {
    const r = repo();
    writeFileSync(path.join(r.dir, "a.txt"), "edited\n");
    expect(() => resolveSource(r.dir, { repo: "/unused" })).toThrow(/uncommitted changes/);
    // an explicit ref doesn't depend on the working tree
    expect(resolveSource(r.dir, { ref: "exp", repo: "/unused" }).commit).toBe(r.third);
    // untracked files aren't in the commit and don't matter
    git(r.dir, "checkout", "--quiet", "--", "a.txt");
    writeFileSync(path.join(r.dir, "scratch.txt"), "x");
    expect(resolveSource(r.dir, { repo: "/unused" }).commit).toBe(r.second);
  });

  it("refuses a directory that isn't a git checkout", () => {
    expect(() => resolveSource(fresh("plain"), { repo: "/unused" })).toThrow(/not a git checkout/);
  });

  it("resolves a branch of this repository", () => {
    const r = repo();
    const s = resolveSource("exp", { repo: r.dir });
    expect(s).toEqual({ kind: "branch", location: r.dir, ref: "exp", commit: r.third });
    expect(resolveSource("exp", { ref: "v1", repo: r.dir }).commit).toBe(r.first);
    expect(() => resolveSource("no-such-branch", { repo: r.dir })).toThrow();
  });

  it("resolves a fork's ref at its URL, defaulting to HEAD, and takes a full commit as it is", () => {
    const r = repo();
    const url = `file://${r.dir}`;
    expect(resolveSource(url, { repo: "/unused" })).toEqual({ kind: "url", location: url, ref: null, commit: r.second });
    expect(resolveSource(url, { ref: "exp", repo: "/unused" }).commit).toBe(r.third);
    expect(resolveSource(url, { ref: "v1", repo: "/unused" }).commit).toBe(r.first);
    expect(remoteCommit(url, r.first)).toBe(r.first);
    expect(() => remoteCommit(url, "no-such-ref")).toThrow(/no ref/);
  });

  it("takes a ref by its exact name: a ref that only ends in it is another ref", () => {
    const r = repo();
    git(r.dir, "branch", "team/feat", r.first);
    const url = `file://${r.dir}`;
    expect(() => remoteCommit(url, "feat")).toThrow(/no ref feat/);
    expect(remoteCommit(url, "team/feat")).toBe(r.first);
    git(r.dir, "branch", "feat", r.second);
    expect(remoteCommit(url, "feat")).toBe(r.second);
  });

  it("names a mistyped branch or path instead of reporting a bare git exit", () => {
    const r = repo();
    expect(() => resolveSource("no-such-branch", { repo: r.dir })).toThrow(/not a directory, nor a branch, tag or commit/);
  });
});

describe("experiment registry", () => {
  it("slugs a label into id-safe text", () => {
    expect(slugify("Feature/Cluster Evidence!")).toBe("feature-cluster-evidence");
    expect(slugify("///")).toBe("experiment");
    expect(slugify("x".repeat(80)).length).toBeLessThanOrEqual(40);
  });

  it("keys a configuration by what changes the measurement, not by the order of its corpora", () => {
    expect(configKey(cfg({ corpora: ["umami", "jaeger-ui", "miniflux"] }))).toBe(configKey(cfg()));
    expect(configKey(cfg({ limit: 5 }))).not.toBe(configKey(cfg()));
    expect(configKey(cfg({ tier0: false }))).not.toBe(configKey(cfg()));
    expect(configKey(cfg({ qset: "dr-qset-3" }))).not.toBe(configKey(cfg()));
    expect(configKey(cfg({ backend: "cloudflare:clef-flash" }))).not.toBe(configKey(cfg()));
    expect(configKey(cfg())).toMatch(/^[0-9a-f]{8}$/);
  });

  it("keys a configuration by effort and agent model too, and a baseline by everything but the suggestions and the corpora", () => {
    const haiku = cfg({ backend: "claude-haiku", qset: null, effort: "medium", tier0: false, kindNarrow: false });
    expect(configKey(haiku)).not.toBe(configKey({ ...haiku, effort: "low" }));
    expect(configKey(haiku)).not.toBe(configKey({ ...haiku, agentModel: "sonnet" }));
    // the "with" and "without suggestions" arms of one backend share an arm key; another backend or effort does not
    expect(armKey({ ...haiku, tier0: true, kindNarrow: true })).toBe(armKey(haiku));
    expect(armKey({ ...haiku, effort: "high" })).not.toBe(armKey(haiku));
    expect(armKey(cfg())).not.toBe(armKey(haiku));
    expect(armKey({ ...haiku, corpora: ["miniflux"] })).toBe(armKey(haiku));
    expect(armKey(cfg({ qset: "dr-qset-2" }))).not.toBe(armKey(cfg()));
    const clefWith = entry();
    const haikuWith = entry({ configuration: { ...haiku, tier0: true, kindNarrow: true } });
    expect(comparableTo([clefWith, haikuWith], haiku)).toEqual([haikuWith]);
    expect(comparableTo([clefWith, haikuWith], cfg({ tier0: false }))).toEqual([clefWith]);
  });

  it("takes a Claude backend with an effort and no question set, a decision model with a question set and no effort", () => {
    expect(backendSettings("claude-haiku", { effort: "medium" })).toEqual({ qset: null, effort: "medium" });
    expect(backendSettings("claude-haiku", {})).toEqual({ qset: null, effort: "low" });
    expect(backendSettings("cloudflare:clef", { qset: "dr-qset-3" })).toEqual({ qset: "dr-qset-3", effort: null });
    expect(() => backendSettings("claude-haiku", { qset: "dr-qset-2" })).toThrow(/--qset/);
    expect(() => backendSettings("claude-haiku", { effort: "max" })).toThrow(/low, medium or high/);
    expect(() => backendSettings("cloudflare:clef", { effort: "low" })).toThrow(/--effort/);
    expect(isClaudeBackend("claude-opus")).toBe(true);
    expect(isClaudeBackend("cloudflare:clef")).toBe(false);
  });

  it("names an experiment by its label, commit and configuration, and a re-run with its number", () => {
    const k = configKey(cfg());
    expect(experimentId("My Exp", "abcdef0123456789".repeat(3).slice(0, 40), k)).toBe(`my-exp-abcdef0-${k.slice(0, 6)}`);
    expect(experimentId("e", "a".repeat(40), k, 2)).toBe(`e-aaaaaaa-${k.slice(0, 6)}-r2`);
  });

  it("writes one file per experiment, reads them back oldest first, and updates one in place", () => {
    const dir = fresh("registry");
    const a = entry({ id: "a-1", created: "2026-12-13T09:00:00.000Z" });
    const b = entry({ id: "b-1", created: "2026-12-13T08:00:00.000Z" });
    writeEntry(dir, a);
    writeEntry(dir, b);
    expect(readEntries(dir).map((e) => e.id)).toEqual(["b-1", "a-1"]);
    expect(readEntry(dir, "a-1")?.changes).toBe("a change");
    expect(readEntry(dir, "missing")).toBeNull();
    const updated = updateEntry(dir, "a-1", (e) => {
      e.endToEnd = { corpora: { umami: { completeness: 0.5 } } };
      e.cost.agentTurns = 40;
    });
    expect(updated.endToEnd).toEqual({ corpora: { umami: { completeness: 0.5 } } });
    expect(readEntry(dir, "a-1")?.cost).toEqual({ perCardUsd: 0, agentTurns: 40 });
    expect(readEntry(dir, "a-1")?.comparison).toBeNull();
    expect(() => updateEntry(dir, "missing", () => {})).toThrow(/no experiment/);
    expect(readEntries(path.join(dir, "none"))).toEqual([]);
  });

  it("keeps a build's and a judgment's record when the runner writes its own fields between them", () => {
    const dir = fresh("registry-concurrent-runner");
    const id = "run-1";
    writeEntry(dir, entry({ id, status: "running" }));
    // the runner's in-memory copy, as it holds it from the start of its run
    const mine = readEntry(dir, id)!;
    const predictions = (corpus: string) => ({ kind: "predictions", corpus, path: `data/${corpus}/pred.jsonl` });
    const corpusRun = (answered: number) => ({ predictions: "p", expected: 5, answered, failed: 0, costUsd: 0.1, dataSha256: "h", finishedAt: null });
    mine.perCard.corpora.umami = corpusRun(5);
    mine.outputs.push(predictions("umami"));
    mine.cost.perCardUsd = 0.1;
    updateEntry(dir, id, (e) => applyRunnerFields(e, mine));

    // a build records its running record, then a result, and the judge its verdicts: all between two of the runner's corpus writes
    updateEntry(dir, id, (e) => {
      e.endToEnd = { builds: [{ id: "umami-opus", status: "running" }] as never };
      e.outputs.push({ kind: "model", corpus: "umami", path: "/scratch/umami/documentation-robotics" });
    });
    updateEntry(dir, id, (e) => {
      e.endToEnd = { ...e.endToEnd, builds: [{ id: "umami-opus", status: "complete" }] as never, judgments: [{ corpus: "umami", completeness: 0.5 }] };
      e.cost.buildTurns = 12;
    });

    // the runner's next corpus
    mine.perCard.corpora.miniflux = corpusRun(3);
    mine.outputs.push(predictions("miniflux"));
    mine.cost.perCardUsd = 0.2;
    mine.status = "partial";
    mine.note = "the cap was reached";
    updateEntry(dir, id, (e) => applyRunnerFields(e, mine));

    const after = readEntry(dir, id)!;
    // what the runner owns is the runner's ...
    expect(after.status).toBe("partial");
    expect(after.note).toBe("the cap was reached");
    expect(Object.keys(after.perCard.corpora)).toEqual(["umami", "miniflux"]);
    expect(after.outputs.filter((o) => o.kind === "predictions").map((o) => o.corpus)).toEqual(["umami", "miniflux"]);
    expect(after.cost).toEqual({ perCardUsd: 0.2, buildTurns: 12 });
    // ... and what the build and the judge recorded is still there, including the build's end state
    expect(after.outputs.filter((o) => o.kind === "model")).toEqual([{ kind: "model", corpus: "umami", path: "/scratch/umami/documentation-robotics" }]);
    expect(after.endToEnd).toEqual({ builds: [{ id: "umami-opus", status: "complete" }], judgments: [{ corpus: "umami", completeness: 0.5 }] });
  });

  it("takes turns between processes that update the same entry at once, so no change is lost", async () => {
    const dir = fresh("registry-two-writers");
    writeEntry(dir, entry({ id: "shared", cost: { perCardUsd: 0 } }));
    const script = path.join(fresh("writer-script"), "writer.ts");
    const registry = path.resolve(import.meta.dir, "../../../scripts/classify-eval/lib/experiment-registry.ts");
    writeFileSync(
      script,
      `import { updateEntry } from ${JSON.stringify(registry)};
const [dir, key, times] = process.argv.slice(2);
for (let i = 0; i < Number(times); i++) updateEntry(dir, "shared", (e) => { e.cost[key] = ((e.cost[key] as number) ?? 0) + 1; });
`
    );
    const child = (key: string) =>
      new Promise<number>((resolve, reject) => {
        const p = spawn(process.execPath, [script, dir, key, "25"], { stdio: ["ignore", "ignore", "inherit"] });
        p.on("error", reject);
        p.on("exit", (code) => resolve(code ?? 1));
      });
    // each writer counts its own key, so a lost update shows as a count short of 25
    expect(await Promise.all([child("a"), child("b")])).toEqual([0, 0]);
    expect(readEntry(dir, "shared")!.cost).toEqual({ perCardUsd: 0, a: 25, b: 25 });
    expect(existsSync(path.join(dir, LOCK_NAME))).toBe(false);
  });

  it("regenerates the list of experiments on each write and leaves no lock behind, even when the change throws", () => {
    const dir = fresh("registry-list-lock");
    writeEntry(dir, entry({ id: "a-1" }));
    const list = path.join(dir, "experiments.md");
    expect(readFileSync(list, "utf8")).toContain("a-1");
    writeEntry(dir, entry({ id: "b-1" }));
    expect(readFileSync(list, "utf8")).toContain("b-1");
    updateEntry(dir, "a-1", (e) => {
      e.note = "changed";
    });
    expect(existsSync(path.join(dir, LOCK_NAME))).toBe(false);
    expect(() => updateEntry(dir, "a-1", () => { throw new Error("boom"); })).toThrow("boom");
    expect(existsSync(path.join(dir, LOCK_NAME))).toBe(false);
    // the failed change wrote nothing, and a later write still goes ahead
    expect(readEntry(dir, "a-1")!.note).toBe("changed");
    updateEntry(dir, "a-1", (e) => {
      e.note = "again";
    });
    expect(readEntry(dir, "a-1")!.note).toBe("again");
  });

  it("breaks a lock a crashed process left behind, and says it did", () => {
    const dir = fresh("registry-dead-lock");
    // a process that has exited: its pid is no longer alive
    const dead = spawnSync(process.execPath, ["-e", "0"]);
    writeFileSync(path.join(dir, LOCK_NAME), JSON.stringify({ pid: dead.pid, host: os.hostname(), since: new Date().toISOString() }));
    const said: string[] = [];
    const warn = console.error;
    console.error = (m: string) => said.push(String(m));
    try {
      expect(withRegistryLock(dir, () => "ran")).toBe("ran");
    } finally {
      console.error = warn;
    }
    expect(said.join("\n")).toMatch(/breaking the registry lock .*\.registry\.lock.*is gone/);
    expect(existsSync(path.join(dir, LOCK_NAME))).toBe(false);
  });

  it("breaks a lock too old for any write, even from a holder it cannot check, and one that was never fully written", () => {
    const dir = fresh("registry-old-lock");
    const lock = path.join(dir, LOCK_NAME);
    const opts = { waitMs: 1_000, staleMs: 50 };
    const quiet = <T>(fn: () => T): T => {
      const warn = console.error;
      console.error = () => {};
      try {
        return fn();
      } finally {
        console.error = warn;
      }
    };
    // another machine's lock (a shared folder): the pid says nothing there, only its age does
    writeFileSync(lock, JSON.stringify({ pid: process.pid, host: "another-machine", since: new Date(Date.now() - 60_000).toISOString() }));
    expect(quiet(() => withRegistryLock(dir, () => 1, opts))).toBe(1);
    // a lock file that was created and never written to
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(quiet(() => withRegistryLock(dir, () => 2, opts))).toBe(2);
  });

  it("stops waiting on a lock a live process holds, naming the lock file and how to clear it", () => {
    const dir = fresh("registry-live-lock");
    const lock = path.join(dir, LOCK_NAME);
    // held by this very process, so it is alive, and young enough that nothing breaks it
    writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), since: new Date().toISOString() }));
    let message = "";
    try {
      withRegistryLock(dir, () => {}, { waitMs: 150, staleMs: 60_000 });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain(lock);
    expect(message).toContain(`process ${process.pid}`);
    expect(message).toMatch(/delete that file/);
    // a lock that is not ours is never removed
    expect(existsSync(lock)).toBe(true);
  });

  it("finds the entries of the same commit and configuration", () => {
    const a = entry();
    const other = entry({ id: "o", source: { ...a.source, commit: "b".repeat(40) } });
    const otherCfg = entry({ id: "c", configKey: "ffffffff" });
    expect(sameExperiment([a, other, otherCfg], a.source.commit, a.configKey).map((e) => e.id)).toEqual([a.id]);
  });

  it("refuses a second run of the same commit and configuration unless forced", () => {
    const done = entry({ status: "complete" });
    const none = { force: false, resume: false };
    expect(refusal([], none)).toBeNull();
    expect(refusal([done], none)).toMatch(/already run/);
    expect(refusal([done], { force: true, resume: false })).toBeNull();
    expect(refusal([done], { force: false, resume: true })).toMatch(/nothing to resume/);
    // --resume with nothing registered is not a first run in disguise (a changed --limit is another configuration)
    expect(refusal([], { force: false, resume: true })).toMatch(/nothing to resume/);
  });

  it("lets an unfinished experiment be resumed, and says so when it refuses", () => {
    for (const status of ["running", "partial", "failed"] as const) {
      const e = entry({ status });
      expect(refusal([e], { force: false, resume: false })).toMatch(/--resume continues it/);
      expect(refusal([e], { force: false, resume: true })).toBeNull();
    }
  });

  it("numbers a forced re-run after the ones registered", () => {
    expect(nextRun([])).toBe(1);
    expect(nextRun([entry()])).toBe(2);
    expect(nextRun([entry(), entry({ id: "x-r2" })])).toBe(3);
    // an entry removed from the middle never makes a number come round again
    expect(nextRun([entry({ id: "x-r3" })])).toBe(4);
  });

  it("names a registry file that isn't JSON, so one corrupt entry can be found and repaired", () => {
    const dir = fresh("registry-corrupt");
    writeFileSync(path.join(dir, "broken.json"), "{ not json");
    expect(() => readEntries(dir)).toThrow(/broken\.json is not valid JSON/);
    expect(() => readEntry(dir, "broken")).toThrow(/broken\.json is not valid JSON/);
  });

  it("sums an experiment's per-card spend over its corpora", () => {
    const run = (costUsd: number) => ({ predictions: "p", expected: 1, answered: 1, failed: 0, costUsd, dataSha256: "h", finishedAt: null });
    expect(spentUsd({ perCard: { tag: "t", maxUsd: 1, corpora: { a: run(0.1), b: run(0.25) } } })).toBeCloseTo(0.35, 6);
  });

  it("fingerprints files by name and content, and a missing file differs from an empty one", () => {
    const dir = fresh("fp");
    const a = path.join(dir, "a.jsonl");
    writeFileSync(a, "x\n");
    const h = fingerprintFiles([a]);
    expect(fingerprintFiles([a])).toBe(h);
    writeFileSync(a, "y\n");
    expect(fingerprintFiles([a])).not.toBe(h);
    expect(fingerprintFiles([path.join(dir, "missing")])).not.toBe(fingerprintFiles([a]));
  });
});

describe("running per card", () => {
  it("builds classify.ts's arguments from the configuration, the tag and what is left to spend", () => {
    const args = classifyArgsFor(cfg(), "umami", "exp-1", { remaining: 12, maxUsd: 0.5, concurrency: null });
    expect(args).toEqual(["classify.ts", "--corpus", "umami", "--backend", "cloudflare:clef", "--tag", "exp-1", "--kind-narrow", "--tier0", "--limit", "12", "--max-usd", "0.5000"]);
    const claude = classifyArgsFor(cfg({ backend: "claude-haiku", effort: "medium", kindNarrow: false, tier0: false }), "umami", "t", { remaining: 2, maxUsd: 0.5, concurrency: null });
    expect(claude).toEqual(["classify.ts", "--corpus", "umami", "--backend", "claude-haiku", "--tag", "t", "--effort", "medium", "--limit", "2", "--max-usd", "0.5000"]);
    const plain = classifyArgsFor(cfg({ kindNarrow: false, tier0: false, qset: "dr-qset-3" }), "umami", "t", { remaining: 3, maxUsd: 0.0123456, concurrency: 8 });
    expect(plain).toEqual(["classify.ts", "--corpus", "umami", "--backend", "cloudflare:clef", "--tag", "t", "--qset", "dr-qset-3", "--limit", "3", "--max-usd", "0.0123", "--concurrency", "8"]);
  });

  it("never sends --dry-run, --force or a different data directory: the run is the checkout's own, resumable", () => {
    const args = classifyArgsFor(cfg(), "umami", "t", { remaining: 1, maxUsd: 1, concurrency: null });
    for (const f of ["--dry-run", "--force", "--root", "--all"]) expect(args).not.toContain(f);
  });

  it("works out what is left of the cap, and how many cards a corpus asks", () => {
    expect(remainingUsd(1, 0.25)).toBe(0.75);
    expect(remainingUsd(1, 1.2)).toBe(0);
    expect(remainingUsd(null, 5)).toBe(Infinity);
    expect(expectedCards(200, null)).toBe(200);
    expect(expectedCards(200, 5)).toBe(5);
    expect(expectedCards(3, 5)).toBe(3);
  });

  it("finds the experiment's prediction file by its tag, whatever the backend names it", () => {
    const dir = fresh("preds");
    writeFileSync(path.join(dir, "pred-clef@exp-a.jsonl"), "");
    writeFileSync(path.join(dir, "pred-clef@exp-a-r2.jsonl"), "");
    writeFileSync(path.join(dir, "pred-clef@other.jsonl"), "");
    expect(findPredictionFile(dir, "exp-a")).toBe(path.join(dir, "pred-clef@exp-a.jsonl"));
    expect(findPredictionFile(dir, "exp-a-r2")).toBe(path.join(dir, "pred-clef@exp-a-r2.jsonl"));
    expect(findPredictionFile(dir, "nope")).toBeNull();
    expect(findPredictionFile(path.join(dir, "missing"), "exp-a")).toBeNull();
    writeFileSync(path.join(dir, "pred-openrouter-x@exp-a.jsonl"), "");
    expect(() => findPredictionFile(dir, "exp-a")).toThrow(/more than one/);
    expect(runNameOf("/d/pred-clef@exp-a.jsonl")).toBe("clef@exp-a");
  });

  it("counts cards, not rows: a card answered on a retry isn't failed, and a failed call's bill still counts", () => {
    const rows = [
      { card_id: "a", error: null, cost_usd: 0.001 },
      { card_id: "b", error: "timeout", cost_usd: 0.0005 },
      { card_id: "b", error: null, cost_usd: 0.001 },
      { card_id: "c", error: "boom", cost_usd: null },
    ];
    expect(countPredictions(rows)).toEqual({ answered: 2, failed: 1, costUsd: 0.0025 });
    expect(countPredictions([])).toEqual({ answered: 0, failed: 0, costUsd: 0 });
    expect(qsetsAsked([{ qset: "dr-qset-2" }, {}, { qset: "dr-qset-1+core" }, { qset: "dr-qset-2" }])).toEqual(["dr-qset-1+core", "dr-qset-2"]);
    expect(qsetsAsked([{}])).toEqual([]);
  });
});

describe("experiment checkout", () => {
  it("links a checkout's data to the main repository's, and relinks idempotently", () => {
    const root = fresh("experiments");
    const main = fresh("main-data");
    const dir = checkoutDirFor(root, "c".repeat(40), main);
    const { harnessDir } = layoutOf(dir);
    mkdirSync(path.join(harnessDir, "data", "umami"), { recursive: true });
    writeFileSync(path.join(harnessDir, "data", "umami", "cards.jsonl"), "its own copy\n");
    linkData(dir, main, root);
    const link = path.join(harnessDir, "data");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(path.resolve(path.dirname(link), readlinkSync(link))).toBe(path.resolve(main));
    linkData(dir, main, root);
    const other = fresh("other-data");
    linkData(dir, other, root);
    expect(path.resolve(path.dirname(link), readlinkSync(link))).toBe(path.resolve(other));
  });

  it("never relinks data outside the experiments folder: a repository's own data is not touched", () => {
    const root = fresh("experiments");
    const repoLike = fresh("repo-like");
    mkdirSync(path.join(layoutOf(repoLike).harnessDir, "data"), { recursive: true });
    expect(() => linkData(repoLike, fresh("main-data"), root)).toThrow(/not under/);
    expect(lstatSync(path.join(layoutOf(repoLike).harnessDir, "data")).isSymbolicLink()).toBe(false);
    // a sibling that merely starts with the root's name is outside it too
    expect(() => linkData(`${root}-evil`, fresh("main-data"), root)).toThrow(/not under/);
  });

  it("lays a checkout out as the CLI does, one directory per commit", () => {
    const l = layoutOf("/e/checkouts/abc");
    expect(l).toEqual({ cliDir: "/e/checkouts/abc/cli", harnessDir: "/e/checkouts/abc/cli/scripts/classify-eval", dr: "/e/checkouts/abc/cli/dist/cli.js" });
    expect(checkoutDirFor("/e", "abcdef0123456789abcdef", "/main/data")).toMatch(/^\/e\/checkouts\/abcdef012345-[0-9a-f]{6}$/);
    // another worktree's data is another checkout, so two worktrees never share a data link
    expect(checkoutDirFor("/e", "abcdef0123456789abcdef", "/other/data")).not.toBe(checkoutDirFor("/e", "abcdef0123456789abcdef", "/main/data"));
  });

  it("reuses a checkout already set up at the commit, and sets nothing up again", () => {
    const root = fresh("experiments");
    const main = fresh("main-data");
    const commit = "d".repeat(40);
    const dir = checkoutDirFor(root, commit, main);
    const l = layoutOf(dir);
    mkdirSync(path.dirname(l.dr), { recursive: true });
    mkdirSync(path.join(l.harnessDir, "data"), { recursive: true });
    writeFileSync(l.dr, "// built\n");
    const marker = { dir, cliDir: l.cliDir, harnessDir: l.harnessDir, dr: l.dr, cliVersion: "0.0.0", builtAt: "2026-12-13T00:00:00.000Z", commit };
    writeFileSync(path.join(dir, ".dr-experiment.json"), JSON.stringify(marker));
    expect(readMarker(dir, commit)).toEqual(marker);
    expect(readMarker(dir, "e".repeat(40))).toBeNull();
    const said: string[] = [];
    const got = setUpCheckout({ kind: "path", location: "/nowhere", ref: null, commit }, { experimentsRoot: root, mainData: main, log: (l) => said.push(l) });
    expect(got).toEqual(marker);
    expect(said.join(" ")).toMatch(/already set up/);
    expect(path.resolve(readlinkSync(path.join(l.harnessDir, "data")))).toBe(path.resolve(main));
    expect(existsSync(l.dr)).toBe(true);
  });

  it("treats a marker cut short by a crash as no marker, so set-up starts again", () => {
    const dir = fresh("half-marker");
    writeFileSync(path.join(dir, ".dr-experiment.json"), '{"commit": "abc');
    expect(readMarker(dir, "a".repeat(40))).toBeNull();
  });

  it("finds the flags a checkout's classify.ts doesn't read, so a commit that would ignore the cap or the tag isn't run", () => {
    const dir = fresh("old-harness");
    writeFileSync(path.join(dir, "classify.ts"), 'const a = flagStr(flags, "corpus"); const b = flagNum(flags, "limit", 1); const c = flags["kind-narrow"]; const d = !!flags.tier0;\n');
    expect(unsupportedFlags(dir, ["corpus", "limit", "kind-narrow", "tier0", "tag", "max-usd"])).toEqual(["tag", "max-usd"]);
    expect(unsupportedFlags(dir, ["corpus"])).toEqual([]);
  });

  it("refuses a commit with no harness, naming the log, and leaves no marker", () => {
    const r = repo();
    const root = fresh("experiments");
    const source = resolveSource("exp", { repo: r.dir });
    const main = fresh("main-data");
    expect(() => setUpCheckout(source, { experimentsRoot: root, mainData: main })).toThrow(/predates the harness/);
    expect(readMarker(checkoutDirFor(root, source.commit, main), source.commit)).toBeNull();
    // the set-up lock is gone after a failure, so the next try is not refused
    expect(existsSync(`${checkoutDirFor(root, source.commit, main)}.lock`)).toBe(false);
  });
});
