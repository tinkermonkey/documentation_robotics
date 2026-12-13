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
    const problem = setupProblem(cliDir);
    expect(problem).toContain("npm ci");
    expect(problem).toContain("repo root");
    expect(problem).toContain("build-spec");
  });

  it("names the repo-root install even for the deps-only check", () => {
    installCli();
    expect(setupProblem(cliDir, { depsOnly: true })).toContain("repo root");
  });

  it("names both installs when neither was run", () => {
    const problem = setupProblem(cliDir);
    expect(problem).toContain("at the repo root and in cli/");
  });

  it("names the cli install when only that is missing", () => {
    installRoot();
    const problem = setupProblem(cliDir);
    expect(problem).toContain("npm ci` in cli/");
    expect(problem).not.toContain("build-spec tests");
  });

  it("names the missing build once both installs are there", () => {
    installCli();
    installRoot();
    expect(setupProblem(cliDir)).toContain("npm run build");
    expect(setupProblem(cliDir, { depsOnly: true })).toBeNull();
    buildCli();
    expect(setupProblem(cliDir)).toBeNull();
  });

  it("does not ask for a root install outside the repository", () => {
    fs.rmSync(path.join(root, "spec"), { recursive: true, force: true });
    installCli();
    buildCli();
    expect(setupProblem(cliDir)).toBeNull();
  });
});
