/**
 * `dr analyzer tier1 enable|disable|set|status|test` and `tier1 cache status|clear`, end to end in
 * temporary git repositories. Never sends a request: `enable` runs with --no-test, the
 * credentials are fake, and `test` is only run where it must refuse before sending.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempWorkdir, runDr, stripAnsi } from "../../helpers/cli-runner.js";

const FAKE_ACCOUNT = "fake-account-00009z9z";
const FAKE_TOKEN = "fake-token-SECRET-never-printed";
/** No provider credentials, whatever the developer's shell holds. */
const NO_CREDS = { CLOUDFLARE_ACCOUNT_ID: "", CLOUDFLARE_API_TOKEN: "", OPENROUTER_API_KEY: "" };
const CREDS = { CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT, CLOUDFLARE_API_TOKEN: FAKE_TOKEN, OPENROUTER_API_KEY: "" };

let dir: { path: string; cleanup: () => Promise<void> };
const configPath = () => join(dir.path, ".dr/analyzers/cbm/tier1.json");
const out = (r: { stdout: string; stderr: string }) => stripAnsi(r.stdout + r.stderr);

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: dir.path, stdio: "pipe", encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
const dr = (args: string[], env: Record<string, string> = NO_CREDS) => runDr(args, { cwd: dir.path, env });

describe("dr analyzer tier1", () => {
  beforeEach(async () => {
    dir = await createTempWorkdir();
    git("init", "-q");
    const init = await dr(["init", "--name", "Tier1 Test"]);
    expect(init.exitCode).toBe(0);
    // Start without the rule dr init adds, to see enable add it.
    writeFileSync(join(dir.path, ".gitignore"), "node_modules/\n");
  });
  afterEach(async () => {
    await dir.cleanup();
  });

  it("enable refuses where git can't read the repository, and --use-env goes on with a warning (#2745)", async () => {
    writeFileSync(join(dir.path, ".git/HEAD"), "");
    const enable = ["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--no-test"];
    const refused = await dr(enable, CREDS);
    expect(refused.exitCode).not.toBe(0);
    expect(out(refused)).toContain("Could not check that .dr/ is git-ignored, so keys won't be written to tier1.json");
    expect(out(refused)).toContain("git could not read the repository");
    expect(existsSync(configPath())).toBe(false);

    const kept = await dr([...enable, "--use-env"], CREDS);
    expect(kept.exitCode).toBe(0);
    expect(out(kept)).toContain("Could not check that .dr/ is git-ignored: git could not read the repository");
    expect(readFileSync(configPath(), "utf8")).not.toContain(FAKE_TOKEN);
    expect(readFileSync(join(dir.path, ".gitignore"), "utf8")).toBe("node_modules/\n");
  });

  for (const linked of [false, true]) {
    const where = linked ? "a linked .gitignore beside info/exclude" : ".gitignore";
    it(`enable keeps no key in a tier1.json that ${where} leaves git seeing`, async () => {
      const rules = "/.dr/*\n!/.dr/analyzers/\n";
      if (linked) {
        rmSync(join(dir.path, ".gitignore"));
        writeFileSync(join(dir.path, "rules"), rules);
        symlinkSync("rules", join(dir.path, ".gitignore"));
        writeFileSync(join(dir.path, ".git/info/exclude"), rules);
      } else {
        writeFileSync(join(dir.path, ".gitignore"), rules);
      }
      const before = JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", credentials: { CLOUDFLARE_API_TOKEN: FAKE_TOKEN } });
      mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
      writeFileSync(configPath(), before);
      const r = await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--use-env", "--no-test"], CREDS);
      expect(r.exitCode).not.toBe(0);
      expect(out(r)).toContain("git would add .dr/analyzers/cbm/tier1.json");
      expect(out(r)).toContain("so keys won't be written to tier1.json");
      expect(readFileSync(configPath(), "utf8")).toBe(before);
    });
  }

  it("is off by default and says provider variables are set and unused", async () => {
    const r = await dr(["analyzer", "tier1", "status", "--json"], CREDS);
    expect(r.exitCode).toBe(0);
    const s = JSON.parse(r.stdout);
    expect(s.state).toBe("off");
    expect(s.reason).toContain("CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN are set and unused");
    expect(r.stdout).not.toContain(FAKE_TOKEN);
  });

  it("enable adds /.dr/ to .gitignore, writes a 0600 file without keys, and status says where keys come from", async () => {
    const r = await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--use-env", "--no-test", "--monthly-cap", "5"], CREDS);
    expect(r.exitCode).toBe(0);
    expect(out(r)).toContain("Tier 1 enabled");
    expect(out(r)).toContain("Added /.dr/ to");
    expect(readFileSync(join(dir.path, ".gitignore"), "utf8")).toContain("node_modules/\n");
    expect(readFileSync(join(dir.path, ".gitignore"), "utf8")).toContain("/.dr/");
    expect(git("check-ignore", "--no-index", ".dr/analyzers/cbm/tier1.json").trim()).toBe(".dr/analyzers/cbm/tier1.json");
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    const file = JSON.parse(readFileSync(configPath(), "utf8"));
    expect(file).toEqual({ version: 1, provider: "cloudflare-workers-ai", model: "clef", monthlyCapUsd: 5 });

    const status = await dr(["analyzer", "tier1", "status", "--json"], CREDS);
    expect(status.exitCode).toBe(0);
    const s = JSON.parse(status.stdout);
    expect(s).toMatchObject({ state: "on", provider: "cloudflare-workers-ai", model: "clef", monthlyCapUsd: 5, dotDrIgnored: true });
    expect(s.credentials).toEqual({ accountId: { set: true, from: "CLOUDFLARE_ACCOUNT_ID" }, apiToken: { set: true, from: "CLOUDFLARE_API_TOKEN" } });
    expect(s.month).toMatchObject({ spentUsd: 0, capUsd: 5, remainingUsd: 5 });
    const text = await dr(["analyzer", "tier1", "status"], CREDS);
    for (const shown of [status.stdout, text.stdout, text.stderr, r.stdout, r.stderr]) {
      expect(shown).not.toContain(FAKE_TOKEN);
      expect(shown).not.toContain(FAKE_ACCOUNT);
    }
    expect(out(text)).toContain("set monthly-cap");

    const none = await dr(["analyzer", "tier1", "status", "--json"]);
    expect(JSON.parse(none.stdout)).toMatchObject({ state: "no-credentials" });
  });

  it("set monthly-cap changes the cap and keeps keys and mode", async () => {
    writeFileSync(join(dir.path, ".gitignore"), "/.dr/\n");
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", credentials: { accountId: FAKE_ACCOUNT, apiToken: FAKE_TOKEN } }), { mode: 0o600 });
    const r = await dr(["analyzer", "tier1", "set", "monthly-cap", "40"]);
    expect(r.exitCode).toBe(0);
    expect(out(r)).toContain("monthly cap set to $40.00");
    expect(out(r)).toContain("This month: $0.00 of the $40.00 cap");
    const file = JSON.parse(readFileSync(configPath(), "utf8"));
    expect(file.monthlyCapUsd).toBe(40);
    expect(file.credentials).toEqual({ accountId: FAKE_ACCOUNT, apiToken: FAKE_TOKEN });
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(out(r)).not.toContain(FAKE_TOKEN);
    const bad = await dr(["analyzer", "tier1", "set", "monthly-cap", "-1"]);
    expect(bad.exitCode).not.toBe(0);
    const status = JSON.parse((await dr(["analyzer", "tier1", "status", "--json"])).stdout);
    expect(status.credentials.apiToken).toEqual({ set: true, from: "tier1.json" });
    expect(JSON.stringify(status)).not.toContain(FAKE_TOKEN);
  });

  it("set mode suggest and auto are both accepted (Tier 1 only suggests), status shows it; keys kept", async () => {
    writeFileSync(join(dir.path, ".gitignore"), "/.dr/\n");
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", credentials: { accountId: FAKE_ACCOUNT, apiToken: FAKE_TOKEN } }), { mode: 0o600 });
    const r = await dr(["analyzer", "tier1", "set", "mode", "suggest"]);
    expect(r.exitCode).toBe(0);
    expect(out(r)).toContain("mode set to suggest");
    expect(JSON.parse(readFileSync(configPath(), "utf8"))).toMatchObject({ mode: "suggest", credentials: { accountId: FAKE_ACCOUNT, apiToken: FAKE_TOKEN } });
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    const status = JSON.parse((await dr(["analyzer", "tier1", "status", "--json"])).stdout);
    expect(status.mode).toBe("suggest");
    expect(status.modeReason).toContain("suggestions");
    const text = await dr(["analyzer", "tier1", "status"]);
    expect(out(text)).toContain("Mode:        suggest");
    expect((await dr(["analyzer", "tier1", "set", "mode", "auto"])).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(configPath(), "utf8")).mode).toBeUndefined();
    const bad = await dr(["analyzer", "tier1", "set", "mode", "stage"]);
    expect(bad.exitCode).not.toBe(0);
    expect(out(bad)).not.toContain(FAKE_TOKEN);
  });

  it("a negation that un-ignores .dr/ makes enable refuse to keep keys in the file", async () => {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", credentials: { apiToken: FAKE_TOKEN } }), { mode: 0o600 });
    writeFileSync(join(dir.path, ".gitignore"), "/.dr/\n!/.dr/\n");
    const r = await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--no-test"]);
    expect(r.exitCode).not.toBe(0);
    expect(out(r)).toContain("git would add .dr/analyzers/cbm/tier1.json");
    expect(out(r)).toContain("!/.dr/");
    expect(readFileSync(join(dir.path, ".gitignore"), "utf8")).toBe("/.dr/\n!/.dr/\n");
    expect(out(r)).not.toContain(FAKE_TOKEN);
  });

  // Every way a key already in tier1.json could be written again where git would add it (#2766)
  /** Ignores what is in .dr/ but re-includes the analyzer folders, so git would add tier1.json. */
  const REINCLUDED = "/.dr/*\n!/.dr/analyzers/\n";
  const KEYED = JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", credentials: { apiToken: FAKE_TOKEN } });
  const ENABLE_ENV = ["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--use-env", "--no-test"];
  const SET_CAP = ["analyzer", "tier1", "set", "monthly-cap", "40"];
  const ADVICE = "add /.dr/analyzers/cbm/tier1.json* as the last line of the project's .gitignore";

  function writeKeyed(): void {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), KEYED, { mode: 0o600 });
  }

  /** The command refused, left the file as it was and showed no key. */
  async function expectRefused(args: string[], says: string, env: Record<string, string> = CREDS): Promise<void> {
    const r = await dr(args, env);
    expect(r.exitCode).not.toBe(0);
    expect(out(r)).toContain(says);
    expect(out(r)).not.toContain(FAKE_TOKEN);
    expect(readFileSync(configPath(), "utf8")).toBe(KEYED);
  }

  it("set rewrites no key into a tier1.json git would add (#2766)", async () => {
    writeKeyed();
    writeFileSync(join(dir.path, ".gitignore"), REINCLUDED);
    await expectRefused(SET_CAP, "git would add .dr/analyzers/cbm/tier1.json");
    await expectRefused(SET_CAP, "!/.dr/analyzers/");
    await expectRefused(SET_CAP, ADVICE);

    // What the message says to do works
    appendFileSync(join(dir.path, ".gitignore"), "/.dr/analyzers/cbm/tier1.json*\n");
    expect((await dr(SET_CAP, CREDS)).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(configPath(), "utf8")).monthlyCapUsd).toBe(40);
  });

  it("enable succeeds, and keeps the line, once it does what the refusal says (#2766)", async () => {
    writeKeyed();
    // The developer's own arrangement, which enable doesn't rewrite
    writeFileSync(join(dir.path, ".gitignore"), REINCLUDED);
    await expectRefused(ENABLE_ENV, ADVICE);

    appendFileSync(join(dir.path, ".gitignore"), "/.dr/analyzers/cbm/tier1.json*\n");
    expect((await dr(ENABLE_ENV, CREDS)).exitCode).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toContain(FAKE_TOKEN);
    expect(readFileSync(join(dir.path, ".gitignore"), "utf8")).toContain("/.dr/analyzers/cbm/tier1.json*");
    expect(git("status", "--porcelain", "-uall")).not.toContain("tier1.json");
  });

  it("upgrade and enable name a keyed tier1.json where the line that hid it is replaced (#2782)", async () => {
    const HIDDEN_BY = "/.dr/\n!*/\n/.dr/analyzers/\n";
    const why = "/.dr/analyzers/cbm/tier1.json* goes last in .gitignore";
    writeKeyed();
    const rules = () => readFileSync(join(dir.path, ".gitignore"), "utf8");
    for (const [args, says] of [[["upgrade", "--dry-run"], why], [["upgrade", "--yes"], why], [ENABLE_ENV, why]] as const) {
      writeFileSync(join(dir.path, ".gitignore"), HIDDEN_BY);
      const r = await dr([...args], CREDS);
      expect(r.exitCode).toBe(0);
      expect(out(r).replace(/\s+/g, " ")).toContain(says);
      expect(out(r)).not.toContain(FAKE_TOKEN);
      if (args.includes("--dry-run")) expect(rules()).toBe(HIDDEN_BY);
      expect(git("status", "--porcelain", "-uall")).not.toContain("tier1.json");
    }
    const written = rules();
    expect((await dr(["upgrade", "--yes"])).exitCode).toBe(0);
    expect(rules()).toBe(written);
  });

  it("init names a keyed tier1.json where the line that hid it is replaced (#2782)", async () => {
    writeKeyed();
    rmSync(join(dir.path, "documentation-robotics"), { recursive: true, force: true });
    writeFileSync(join(dir.path, ".gitignore"), "/.dr/\n!*/\n/.dr/analyzers/cbm/*.json\n");
    const r = await dr(["init", "--name", "Again"]);
    expect(r.exitCode).toBe(0);
    expect(out(r).replace(/\s+/g, " ")).toContain("/.dr/analyzers/cbm/tier1.json* goes last in .gitignore");
    expect(out(r)).not.toContain(FAKE_TOKEN);
    expect(git("status", "--porcelain", "-uall")).not.toContain("tier1.json");
  });

  it("set rewrites no key into a tier1.json git tracks (#2766)", async () => {
    writeKeyed();
    writeFileSync(join(dir.path, ".gitignore"), "/.dr/\n");
    git("add", "-f", configPath());
    await expectRefused(SET_CAP, "git tracks .dr/analyzers/cbm/tier1.json");
    await expectRefused(SET_CAP, "git rm --cached -f .dr/analyzers/cbm/tier1.json");

    // Staged, then changed: git refuses to untrack this without -f
    writeFileSync(configPath(), `${KEYED}\n`, { mode: 0o600 });
    git("rm", "-q", "--cached", "-f", ".dr/analyzers/cbm/tier1.json");
    appendFileSync(join(dir.path, ".gitignore"), "/.dr/analyzers/cbm/tier1.json*\n");
    expect((await dr(SET_CAP, CREDS)).exitCode).toBe(0);
  });

  it("enable and set rewrite no key where there is a .git and git can't be run (#2766)", async () => {
    writeKeyed();
    writeFileSync(join(dir.path, ".gitignore"), REINCLUDED);
    const bin = join(dir.path, "bin");
    mkdirSync(bin);
    symlinkSync(Bun.which("node")!, join(bin, "node"));
    const noGit = { ...CREDS, PATH: bin };
    await expectRefused(ENABLE_ENV, "git isn't installed though there is a .git", noGit);
    await expectRefused(SET_CAP, "git isn't installed though there is a .git", noGit);
    // With no key to keep, enable still writes the file: the environment supplies them
    rmSync(configPath());
    expect((await dr(ENABLE_ENV, noGit)).exitCode).toBe(0);
    expect(readFileSync(configPath(), "utf8")).not.toContain(FAKE_TOKEN);
  });

  it("set rewrites no key where git can't read the repository (#2766)", async () => {
    writeKeyed();
    writeFileSync(join(dir.path, ".git/HEAD"), "");
    await expectRefused(SET_CAP, "git couldn't say whether it would add .dr/analyzers/cbm/tier1.json");
  });

  it("after enable outside git and then git init, the next tier1 command says git would add the key (#2766)", async () => {
    rmSync(join(dir.path, ".git"), { recursive: true, force: true });
    writeFileSync(join(dir.path, ".gitignore"), REINCLUDED);
    writeKeyed();
    expect((await dr(ENABLE_ENV, CREDS)).exitCode).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toContain(FAKE_TOKEN);
    const status = async () => JSON.parse((await dr(["analyzer", "tier1", "status", "--json"], CREDS)).stdout);
    expect((await status()).warnings.join("\n")).not.toContain("holds a key");

    git("init", "-q");
    const warnings = (await status()).warnings.join("\n");
    expect(warnings).toContain("tier1.json holds a key, and git would add");
    expect(warnings).not.toContain(FAKE_TOKEN);
    const text = await dr(["analyzer", "tier1", "status"], CREDS);
    expect(out(text)).toContain("holds a key, and git would add");
    expect(out(text)).not.toContain(FAKE_TOKEN);
    // A cap of 0, so `test` sends nothing
    writeFileSync(configPath(), JSON.stringify({ ...JSON.parse(readFileSync(configPath(), "utf8")), monthlyCapUsd: 0 }), { mode: 0o600 });
    for (const json of [[], ["--json"]]) {
      const capped = await dr(["analyzer", "tier1", "test", ...json], { ...CREDS, CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT });
      expect(out(capped)).toContain("holds a key, and git would add");
      expect(out(capped)).toContain("The probe was not sent");
      expect(out(capped)).not.toContain(FAKE_TOKEN);
    }
    // With no account id Tier 1 isn't ready, and the warning is still shown
    const unready = await dr(["analyzer", "tier1", "test"], { CLOUDFLARE_ACCOUNT_ID: "", CLOUDFLARE_API_TOKEN: "" });
    expect(out(unready)).toContain("Tier 1 is no-credentials");
    expect(out(unready)).toContain("holds a key, and git would add");
  });

  it("enable refuses outright when git tracks tier1.json, even with /.dr/ in .gitignore, before any key is written", async () => {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    const keyless = JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef" });
    writeFileSync(configPath(), keyless, { mode: 0o600 });
    git("add", "-f", configPath());
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "tracked tier1.json");
    writeFileSync(join(dir.path, ".gitignore"), "/.dr/\n");
    const r = await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--no-test"], CREDS);
    expect(r.exitCode).not.toBe(0);
    expect(out(r)).toContain("git tracks 1 file(s) under .dr/analyzers/cbm/");
    expect(out(r)).toContain("git rm -r --cached -f .dr/analyzers/cbm");
    expect(readFileSync(configPath(), "utf8")).toBe(keyless);
    expect(git("diff", "--", configPath())).toBe("");
    expect(out(r)).not.toContain(FAKE_TOKEN);
  });

  it("test refuses when the month's remainder is below the probe's cost, not only at zero", async () => {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", monthlyCapUsd: 0.001 }), { mode: 0o600 });
    const t = await dr(["analyzer", "tier1", "test"], CREDS);
    expect(t.exitCode).not.toBe(0);
    expect(out(t)).toContain("The probe was not sent: it costs about $0.0029");
    expect(existsSync(join(dir.path, ".dr/analyzers/cbm/tier1-spend.jsonl"))).toBe(false);
  });

  it("a tracked tier1.json is refused, and test refuses before sending anything", async () => {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef" }), { mode: 0o600 });
    git("add", "-f", configPath());
    const s = JSON.parse((await dr(["analyzer", "tier1", "status", "--json"], CREDS)).stdout);
    expect(s.state).toBe("misconfigured");
    expect(s.reason).toContain("tracked by git");
    const t = await dr(["analyzer", "tier1", "test"], CREDS);
    expect(t.exitCode).not.toBe(0);
    expect(out(t)).toContain("misconfigured");
  });

  it("test refuses at a cap of 0, so nothing is sent", async () => {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", monthlyCapUsd: 0 }), { mode: 0o600 });
    const t = await dr(["analyzer", "tier1", "test"], CREDS);
    expect(t.exitCode).not.toBe(0);
    expect(out(t)).toContain("The probe was not sent");
    expect(existsSync(join(dir.path, ".dr/analyzers/cbm/tier1-spend.jsonl"))).toBe(false);
  });

  it("cache status and clear; disable keeps the cache, disable --clear-cache deletes it", async () => {
    await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--use-env", "--no-test"], CREDS);
    const cacheFile = join(dir.path, ".dr/analyzers/cbm/tier1-cache/dr-qset-2/cloudflare-workers-ai/clef.jsonl");
    const seed = () => {
      mkdirSync(join(cacheFile, ".."), { recursive: true });
      const entry = (i: number) =>
        JSON.stringify({
          v: 1,
          key: String(i).padStart(64, "0"),
          at: new Date().toISOString(),
          qset: "dr-qset-2",
          model: "clef",
          host: "cloudflare-workers-ai",
          criteriaDigest: "c",
          stages: [{ shapes: { layer: { type: "choice" } }, raw: { layer: { probabilities: { none: 1 } } } }],
          usage: { inputTokens: 5000, costUsd: 0.0012 },
        });
      writeFileSync(cacheFile, [entry(1), entry(2)].join("\n") + "\n");
    };
    seed();
    const status = JSON.parse((await dr(["analyzer", "tier1", "cache", "status", "--json"])).stdout);
    expect(status.entries).toBe(2);
    const clear = await dr(["analyzer", "tier1", "cache", "clear"]);
    expect(clear.exitCode).toBe(0);
    expect(out(clear)).toContain("Cleared 2 cached answers");
    expect(out(clear)).toContain("Refilling them costs about $0.00");
    expect(existsSync(cacheFile)).toBe(false);

    seed();
    const disable = await dr(["analyzer", "tier1", "disable"]);
    expect(disable.exitCode).toBe(0);
    expect(existsSync(configPath())).toBe(false);
    expect(existsSync(cacheFile)).toBe(true);
    await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--use-env", "--no-test"], CREDS);
    const both = await dr(["analyzer", "tier1", "disable", "--clear-cache"]);
    expect(both.exitCode).toBe(0);
    expect(existsSync(configPath())).toBe(false);
    expect(existsSync(cacheFile)).toBe(false);
  });

  it("enable refuses an unknown provider or model, openrouter without --upstreams, an alias, or a bad slug", async () => {
    const p = await dr(["analyzer", "tier1", "enable", "--provider", "acme", "--model", "clef", "--use-env", "--no-test"]);
    expect(p.exitCode).not.toBe(0);
    expect(out(p)).toContain('Unknown provider "acme"');
    const m = await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "gpt", "--use-env", "--no-test"]);
    expect(m.exitCode).not.toBe(0);
    expect(out(m)).toContain("clef, clef-flash");
    const o = await dr(["analyzer", "tier1", "enable", "--provider", "openrouter", "--model", "cloudflare/clef", "--use-env", "--no-test"]);
    expect(o.exitCode).not.toBe(0);
    expect(out(o)).toContain("--upstreams is required");
    const alias = await dr(["analyzer", "tier1", "enable", "--provider", "openrouter", "--model", "~typesafe/jev-latest", "--upstreams", "typesafe", "--use-env", "--no-test"]);
    expect(alias.exitCode).not.toBe(0);
    expect(out(alias)).toContain("is an alias");
    const slug = await dr(["analyzer", "tier1", "enable", "--provider", "openrouter", "--model", "cloudflare/clef", "--upstreams", "cloud flare", "--use-env", "--no-test"]);
    expect(slug.exitCode).not.toBe(0);
    expect(out(slug)).toContain("not an OpenRouter provider slug");
    const wrong = await dr(["analyzer", "tier1", "enable", "--provider", "cloudflare-workers-ai", "--model", "clef", "--upstreams", "cloudflare", "--use-env", "--no-test"]);
    expect(wrong.exitCode).not.toBe(0);
    expect(out(wrong)).toContain("apply to --provider openrouter only");
    expect(existsSync(configPath())).toBe(false);
  });

  it("enable --provider openrouter writes the upstreams and fixed routing, says the API is alpha; set upstreams and status show them", async () => {
    const OR_KEY = "sk-or-v1-fake-SECRET-never-printed-0123456789";
    const env = { ...NO_CREDS, OPENROUTER_API_KEY: OR_KEY };
    const r = await dr(["analyzer", "tier1", "enable", "--provider", "openrouter", "--model", "cloudflare/clef", "--upstreams", "Cloudflare,deepinfra/fp8", "--use-env", "--no-test"], env);
    expect(r.exitCode).toBe(0);
    expect(out(r)).toContain("Upstreams allowed to receive card text: cloudflare, deepinfra/fp8");
    expect(out(r)).toContain("Decisions API is in alpha and may change");
    expect(out(r)).toContain("apiKey: set (from OPENROUTER_API_KEY)");
    expect(out(r)).not.toContain(OR_KEY);
    const file = JSON.parse(readFileSync(configPath(), "utf8"));
    expect(file).toMatchObject({ provider: "openrouter", model: "cloudflare/clef", openrouter: { only: ["cloudflare", "deepinfra/fp8"], allowFallbacks: false, dataCollection: "deny" } });
    expect(file.credentials).toBeUndefined();

    const set = await dr(["analyzer", "tier1", "set", "upstreams", "deepinfra/fp8"], env);
    expect(set.exitCode).toBe(0);
    expect(out(set)).toContain("upstreams set to deepinfra/fp8");
    expect(out(set)).toContain("alpha");
    expect(JSON.parse(readFileSync(configPath(), "utf8")).openrouter).toEqual({ only: ["deepinfra/fp8"], allowFallbacks: false, dataCollection: "deny" });

    const status = await dr(["analyzer", "tier1", "status", "--json"], env);
    expect(status.exitCode).toBe(0);
    const s = JSON.parse(status.stdout);
    expect(s).toMatchObject({ state: "on", provider: "openrouter", model: "cloudflare/clef", routing: { only: ["deepinfra/fp8"], allowFallbacks: false, dataCollection: "deny" } });
    expect(status.stdout).not.toContain(OR_KEY);
    const text = await dr(["analyzer", "tier1", "status"], env);
    expect(out(text)).toContain("Upstreams:   deepinfra/fp8");
    expect(out(text)).not.toContain(OR_KEY);
  });
});

/** The analyzer binary: the end-to-end classify tests index a real (tiny) project with it. */
const cbmInstalled = spawnSync("codebase-memory-mcp", ["--version"], { stdio: "pipe" }).error === undefined;

describe.skipIf(!cbmInstalled)("dr analyzer classify --json and the tier1 block (needs codebase-memory-mcp)", () => {
  beforeEach(async () => {
    dir = await createTempWorkdir();
    git("init", "-q");
    mkdirSync(join(dir.path, "src"));
    writeFileSync(
      join(dir.path, "src/ledger.ts"),
      "export class Ledger {\n  private rows: number[] = [];\n  add(n: number): void {\n    this.rows.push(n);\n  }\n  total(): number {\n    return this.rows.reduce((a, b) => a + b, 0);\n  }\n}\n"
    );
    git("add", "src");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "code");
    expect((await dr(["init", "--name", "Classify Test"])).exitCode).toBe(0);
    expect((await runDr(["analyzer", "discover"], { cwd: dir.path, env: { ...NO_CREDS, CI: "true" } })).exitCode).toBe(0);
    expect((await dr(["analyzer", "index"])).exitCode).toBe(0);
  });
  afterEach(async () => {
    await dir.cleanup();
  });

  it("off: Tier 0 runs and the block says why Tier 1 is off", async () => {
    const r = await dr(["analyzer", "classify", "--json"], CREDS);
    expect(r.exitCode).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.mode).toBe("tier0");
    expect(report.tier1.state).toBe("off");
    expect(report.tier1.notice).toContain("Tier 1 is off");
    expect(report.tier1.notice).toContain("set and unused");
    expect(report.summary.cards).toBeGreaterThan(0);
    expect(r.stdout).not.toContain(FAKE_TOKEN);
  });

  it("misconfigured: Tier 0 runs and the block quotes the reason, not the file", async () => {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), `{"version":1,"provider":"cloudflare-workers-ai","credentials":{"apiToken":"${FAKE_TOKEN}"`, { mode: 0o600 });
    const r = await dr(["analyzer", "classify", "--json"], CREDS);
    expect(r.exitCode).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.mode).toBe("tier0");
    expect(report.tier1).toMatchObject({ state: "misconfigured" });
    expect(report.tier1.reason).toContain("not valid JSON");
    expect(r.stdout + r.stderr).not.toContain(FAKE_TOKEN);
  });

  it("--tier0-only with a ready tier1.json: no tier1 block, nothing sent (cap 0 as a backstop)", async () => {
    mkdirSync(join(dir.path, ".dr/analyzers/cbm"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ version: 1, provider: "cloudflare-workers-ai", model: "clef", monthlyCapUsd: 0 }), { mode: 0o600 });
    const r = await dr(["analyzer", "classify", "--tier0-only", "--json"], CREDS);
    expect(r.exitCode).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.mode).toBe("tier0");
    expect(report.tier1).toBeUndefined();
    expect(existsSync(join(dir.path, ".dr/analyzers/cbm/classify"))).toBe(false);
    expect(existsSync(join(dir.path, ".dr/analyzers/cbm/tier1-spend.jsonl"))).toBe(false);
  });
});
