import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// @ts-expect-error plain JS script without types
import { setupProblem } from "../../../scripts/check-setup.js";

describe("check-setup (#1740, #1987)", () => {
  let root: string;
  let cliDir: string;

  const touch = (...parts: string[]) => {
    const file = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  };
  const installCli = () => touch("cli", "node_modules", ".bin", "tsc");
  const installRoot = () => touch("node_modules", "ajv", "package.json");
  const buildCli = () => touch("cli", "src", "generated", "layer-registry.ts");

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "check-setup-"));
    cliDir = path.join(root, "cli");
    fs.mkdirSync(cliDir, { recursive: true });
    touch("spec", "scripts", "build-spec.ts"); // this directory is the repo
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names the repo-root install when only that is missing", () => {
    installCli();
    buildCli();
    const problem = setupProblem(cliDir, { root: true });
    expect(problem).toContain("npm ci");
    expect(problem).toContain("repo root");
    expect(problem).toContain("build-spec");
  });

  it("names the repo-root install even for the deps-only check", () => {
    installCli();
    expect(setupProblem(cliDir, { depsOnly: true, root: true })).toContain("repo root");
  });

  it("leaves the repo-root install alone unless asked: building needs only cli/ (CI builds so)", () => {
    installCli();
    expect(setupProblem(cliDir, { depsOnly: true })).toBeNull();
    buildCli();
    expect(setupProblem(cliDir)).toBeNull();
  });

  it("names both installs when neither was run", () => {
    const problem = setupProblem(cliDir, { root: true });
    expect(problem).toContain("at the repo root and in cli/");
  });

  it("names the cli install when only that is missing", () => {
    installRoot();
    const problem = setupProblem(cliDir, { root: true });
    expect(problem).toContain("npm ci` in cli/");
    expect(problem).not.toContain("build-spec tests");
  });

  it("names the missing build once both installs are there", () => {
    installCli();
    installRoot();
    expect(setupProblem(cliDir, { root: true })).toContain("npm run build");
    expect(setupProblem(cliDir, { depsOnly: true, root: true })).toBeNull();
    buildCli();
    expect(setupProblem(cliDir, { root: true })).toBeNull();
  });

  it("does not ask for a root install outside the repository", () => {
    fs.rmSync(path.join(root, "spec"), { recursive: true, force: true });
    installCli();
    buildCli();
    expect(setupProblem(cliDir, { root: true })).toBeNull();
  });

  it("names the fs-compatibility suite's own install when --suite is asked and it is missing (#2153)", () => {
    installCli();
    installRoot();
    buildCli();
    touch("cli-validation", "test-suite", "package.json");
    expect(setupProblem(cliDir, { suite: true })).toBe("run `npm ci` in cli-validation/test-suite");
    expect(setupProblem(cliDir)).toBeNull(); // only the suite's scripts ask for it
    touch("cli-validation", "test-suite", "node_modules", "yaml", "package.json");
    expect(setupProblem(cliDir, { suite: true })).toBeNull();
  });

  it("names the dist build when --dist is asked and dist/ is missing, offline-safe (#2236)", () => {
    installCli();
    installRoot();
    const problem = setupProblem(cliDir, { depsOnly: true, root: true, dist: true });
    expect(problem).toContain("npm run build:dist");
    expect(problem).toContain("tests import it");
    expect(setupProblem(cliDir, { depsOnly: true, root: true })).toBeNull(); // only the test scripts ask for it
    touch("cli", "dist", "cli.js");
    expect(setupProblem(cliDir, { depsOnly: true, root: true, dist: true })).toBeNull();
  });

  it("offers the build that skips the viewer download for the generated sources too (#2236)", () => {
    installCli();
    expect(setupProblem(cliDir)).toContain("npm run build:dist");
  });

  it("does not ask for the suite install where the suite does not exist", () => {
    installCli();
    buildCli();
    expect(setupProblem(cliDir, { suite: true })).toBeNull();
  });

  it("still runs when the script is reached through a symlink (it exits 1 on a missing install)", () => {
    const script = path.resolve(__dirname, "../../../scripts/check-setup.js");
    const scriptsDir = path.join(cliDir, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.copyFileSync(script, path.join(scriptsDir, "check-setup.js"));
    const link = path.join(root, "link");
    fs.symlinkSync(root, link);
    const run = Bun.spawnSync(["node", path.join(link, "cli", "scripts", "check-setup.js")]);
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("npm ci");
  });
});
