/**
 * cs-landed.ts reports a landed proposal to Context Studio (context-studio#1463): the commit that
 * holds its change record, the spec version there, and the repository.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { landingFor } from "../src/cs-landed.js";

describe("cs-landed.ts", () => {
  let repo: string;
  const record = "spec/tools/data/cs-decisions/applied-cs-p-1.json";
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };

  // `git remote get-url` applies url.<base>.insteadOf rules from the user's, the system's or the
  // environment's git config (GIT_CONFIG_COUNT/KEY_n/VALUE_n), so the URL expected here would depend
  // on the machine. Run these tests against no git config but the repo's own.
  let savedEnv: Record<string, string | undefined>;
  const isGitConfigVar = (key: string) => key.startsWith("GIT_CONFIG");

  beforeEach(() => {
    savedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => isGitConfigVar(key)));
    for (const key of Object.keys(savedEnv)) delete process.env[key];
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    repo = fs.mkdtempSync(path.join("/tmp", "test-cs-landed-"));
    git("init", "-q");
    git("remote", "add", "origin", "git@github.com:tinkermonkey/documentation_robotics.git");
    write("spec/VERSION", "0.11.0\n");
    git("add", ".");
    git("commit", "-qm", "base");
  });

  afterEach(() => {
    for (const key of Object.keys(process.env).filter(isGitConfigVar)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("reports the commit that holds the change record and the spec version there", () => {
    write(record, "{}\n");
    write("spec/VERSION", "0.12.0\n");
    git("add", ".");
    git("commit", "-qm", "land p-1");
    const landing = git("rev-parse", "HEAD");
    write("README.md", "later\n");
    git("add", ".");
    git("commit", "-qm", "later");

    expect(landingFor(repo, record)).toEqual({ repo: "git@github.com:tinkermonkey/documentation_robotics.git", commit: landing, spec_version: "0.12.0" });
  });

  it("refuses an uncommitted landing, or a commit without the record", () => {
    expect(() => landingFor(repo, record)).toThrow(/is not committed/);
    write(record, "{}\n");
    expect(() => landingFor(repo, record)).toThrow(/uncommitted changes/);
    git("add", ".");
    git("commit", "-qm", "land");
    expect(() => landingFor(repo, record, { commit: "HEAD~1", recordNamed: true })).toThrow(/doesn't hold this landing/);
    expect(landingFor(repo, record, { commit: "HEAD", repo: "other/repo" }).repo).toBe("other/repo");
  });

  it("takes a commit as the evidence of a landing made by hand, when no change record exists (#1786)", () => {
    write("spec/VERSION", "0.13.0\n");
    write("spec/DESIGN_CHARTER.md", "charter\n");
    git("add", ".");
    git("commit", "-qm", "land p-1 by hand");
    const sha = git("rev-parse", "HEAD");
    write("README.md", "later\n");
    git("add", ".");
    git("commit", "-qm", "later");

    expect(landingFor(repo, record, { commit: sha })).toEqual({ repo: "git@github.com:tinkermonkey/documentation_robotics.git", commit: sha, spec_version: "0.13.0" });
    // Without a commit there is nothing to go on, and a record the caller named must be in the commit.
    expect(() => landingFor(repo, record)).toThrow(/is not committed/);
    expect(() => landingFor(repo, record, { commit: sha, recordNamed: true })).toThrow(/doesn't hold this landing/);
    expect(() => landingFor(repo, record, { commit: "nope" })).toThrow(/is not a commit here/);
  });
});
