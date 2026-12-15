/**
 * Whether `dr mcp` serves in process or bridges (#2042): the override first, else whether the binary
 * running it is the installed `dr` (the `dr` the PATH names and the global node_modules beside node,
 * through symlinks to a package named @documentation-robotics/cli).
 * (`application.applicationfunction.decide-mcp-serving`, `application.applicationfunction.find-installed-cli-roots`,
 * `application.applicationfunction.serving-mode`)
 */

import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getCliBundledSpecVersion, getCliVersion } from "../../../src/utils/spec-version.js";
import {
  CLI_PACKAGE_NAME,
  decideMcpServing,
  describeMcpServing,
  findInstalledCliRoots,
  isServingInProcess,
  installedCliVersions,
  resetServing,
  servingInfo,
  setServingInProcess,
} from "../../../src/utils/serving-mode.js";

const scratches: string[] = [];
afterAll(async () => {
  for (const dir of scratches.splice(0)) await rm(dir, { recursive: true, force: true });
});
afterEach(() => resetServing());

/** A fake install: `<root>/<name>/package.json` named for the CLI, with dist/cli.js, and a `dr` symlink in `<root>/bin`. */
async function install(root: string, name: string): Promise<{ pkg: string; bin: string }> {
  const pkg = path.join(root, name);
  await mkdir(path.join(pkg, "dist"), { recursive: true });
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: CLI_PACKAGE_NAME, version: "0.20.0" }));
  await writeFile(path.join(pkg, "dist", "cli.js"), "#!/usr/bin/env node\n");
  await chmod(path.join(pkg, "dist", "cli.js"), 0o755);
  const bin = path.join(root, `${name}-bin`);
  await mkdir(bin, { recursive: true });
  await symlink(path.join(pkg, "dist", "cli.js"), path.join(bin, "dr"));
  return { pkg: await realpath(pkg), bin };
}

async function scratch(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "dr-serving-")));
  scratches.push(dir);
  return dir;
}

describe("findInstalledCliRoots", () => {
  it("names the package the `dr` on the PATH resolves to, through its symlink", async () => {
    const root = await scratch();
    const installed = await install(root, "global");
    const found = await findInstalledCliRoots({ env: { PATH: `${path.join(root, "nothing")}${path.delimiter}${installed.bin}` }, execPath: path.join(root, "nonode", "node") });
    expect(found).toEqual([installed.pkg]);
  });

  it("names the global node_modules beside the running node when no dr is on the PATH", async () => {
    const root = await scratch();
    const globalPkg = path.join(root, "prefix", "lib", "node_modules", CLI_PACKAGE_NAME);
    await mkdir(globalPkg, { recursive: true });
    await writeFile(path.join(globalPkg, "package.json"), JSON.stringify({ name: CLI_PACKAGE_NAME, version: "0.20.0" }));
    await mkdir(path.join(root, "prefix", "bin"), { recursive: true });
    const found = await findInstalledCliRoots({ env: { PATH: "" }, execPath: path.join(root, "prefix", "bin", "node"), platform: "linux" });
    expect(found).toEqual([await realpath(globalPkg)]);
  });

  it("names the package beside a PATH folder whose `dr` is a script, not a symlink (npm's Windows prefix)", async () => {
    const root = await scratch();
    const prefix = path.join(root, "npm");
    const globalPkg = path.join(prefix, "node_modules", CLI_PACKAGE_NAME);
    await mkdir(globalPkg, { recursive: true });
    await writeFile(path.join(globalPkg, "package.json"), JSON.stringify({ name: CLI_PACKAGE_NAME, version: "0.20.0" }));
    await writeFile(path.join(prefix, "dr.cmd"), "@echo off\r\nnode \"%~dp0\\node_modules\\@documentation-robotics\\cli\\dist\\cli.js\" %*\r\n");
    const found = await findInstalledCliRoots({ env: { PATH: prefix }, execPath: path.join(root, "elsewhere", "node.exe"), platform: "win32" });
    expect(found).toEqual([await realpath(globalPkg)]);
  });

  it("names the package under lib/node_modules of a PATH folder's prefix (a Unix prefix whose node lives elsewhere)", async () => {
    const root = await scratch();
    const globalPkg = path.join(root, "homebrew", "lib", "node_modules", CLI_PACKAGE_NAME);
    await mkdir(globalPkg, { recursive: true });
    await writeFile(path.join(globalPkg, "package.json"), JSON.stringify({ name: CLI_PACKAGE_NAME, version: "0.20.0" }));
    await mkdir(path.join(root, "homebrew", "bin"), { recursive: true });
    const found = await findInstalledCliRoots({ env: { PATH: path.join(root, "homebrew", "bin") }, execPath: path.join(root, "Cellar", "node", "bin", "node"), platform: "linux" });
    expect(found).toEqual([await realpath(globalPkg)]);
  });

  it("ignores a `dr` that is not this package, and finds nothing when there is none", async () => {
    const root = await scratch();
    const bin = path.join(root, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "dr"), "#!/bin/sh\n");
    await chmod(path.join(bin, "dr"), 0o755);
    expect(await findInstalledCliRoots({ env: { PATH: bin }, execPath: path.join(root, "x", "node") })).toEqual([]);
    expect(await findInstalledCliRoots({ env: { PATH: path.join(root, "empty") }, execPath: path.join(root, "x", "node") })).toEqual([]);
  });
});

describe("decideMcpServing", () => {
  it("bridges when this binary is the installed dr", async () => {
    const root = await scratch();
    const installed = await install(root, "global");
    const decision = await decideMcpServing({ env: {}, packageRoot: installed.pkg, findInstalled: async () => [installed.pkg] });
    expect(decision).toMatchObject({ inProcess: false, reason: "installed-dr", packageRoot: installed.pkg });
  });

  it("recognises the installed dr through a symlinked package folder (npm link)", async () => {
    const root = await scratch();
    const installed = await install(root, "checkout");
    const link = path.join(root, "linked");
    await symlink(installed.pkg, link);
    const decision = await decideMcpServing({ env: {}, packageRoot: link, findInstalled: async () => [installed.pkg] });
    expect(decision.inProcess).toBe(false);
  });

  it("serves in process when this binary is not the installed dr, and says which one is", async () => {
    const root = await scratch();
    const installed = await install(root, "global");
    const checkout = await install(root, "checkout");
    const decision = await decideMcpServing({ env: {}, packageRoot: checkout.pkg, findInstalled: async () => [installed.pkg] });
    expect(decision).toMatchObject({ inProcess: true, reason: "not-installed-dr", installed: [installed.pkg] });
    const said = describeMcpServing(decision, "0.20.0");
    expect(said).toContain("serving in process");
    expect(said).toContain("CLI 0.20.0");
    expect(said).toContain(checkout.pkg);
    expect(said).toContain(installed.pkg);
    expect(said).toContain("register no root in the user farm");
    expect(said).toContain("viewer tools");
  });

  it("serves in process when no installed dr is found at all", async () => {
    const root = await scratch();
    const checkout = await install(root, "checkout");
    const decision = await decideMcpServing({ env: {}, packageRoot: checkout.pkg, findInstalled: async () => [] });
    expect(decision.inProcess).toBe(true);
    expect(describeMcpServing(decision)).toContain("no installed dr was found");
  });

  it("serves in process when the lookup fails", async () => {
    const root = await scratch();
    const checkout = await install(root, "checkout");
    const decision = await decideMcpServing({ env: {}, packageRoot: checkout.pkg, findInstalled: async () => Promise.reject(new Error("boom")) });
    expect(decision.inProcess).toBe(true);
  });

  it("lets DR_MCP_IN_PROCESS decide either way, without looking for the installed dr", async () => {
    const root = await scratch();
    const installed = await install(root, "global");
    const checkout = await install(root, "checkout");
    const looked: string[] = [];
    const findInstalled = async () => (looked.push("looked"), [installed.pkg]);
    for (const value of ["1", "true", "YES", " on "]) {
      expect(await decideMcpServing({ env: { DR_MCP_IN_PROCESS: value }, packageRoot: installed.pkg, findInstalled })).toMatchObject({ inProcess: true, reason: "override-in-process" });
    }
    for (const value of ["0", "false", "No", "off"]) {
      const decision = await decideMcpServing({ env: { DR_MCP_IN_PROCESS: value }, packageRoot: checkout.pkg, findInstalled });
      expect(decision).toMatchObject({ inProcess: false, reason: "override-bridge" });
      expect(describeMcpServing(decision)).toContain("bridging");
    }
    expect(looked).toEqual([]);
    // Anything else leaves it to the binary.
    expect((await decideMcpServing({ env: { DR_MCP_IN_PROCESS: "maybe" }, packageRoot: checkout.pkg, findInstalled })).reason).toBe("not-installed-dr");
  });

  it("says a bridging installed dr bridges, with its CLI version", async () => {
    const root = await scratch();
    const installed = await install(root, "global");
    const said = describeMcpServing(await decideMcpServing({ env: {}, packageRoot: installed.pkg, findInstalled: async () => [installed.pkg] }), "0.20.0");
    expect(said).toContain("bridging");
    expect(said).toContain("CLI 0.20.0");
  });
});

describe("what this process serves as", () => {
  it("is the central process until it records serving in process", () => {
    expect(isServingInProcess()).toBe(false);
    const info = servingInfo();
    expect(info).toMatchObject({ mode: "central" });
    expect(info.summary).toContain("shared DR process");
    expect(info.packageRoot).toBeUndefined();
  });

  it("says in process, with the serving version, the spec it bundles and why", () => {
    setServingInProcess({ inProcess: true, reason: "not-installed-dr", packageRoot: "/checkout/cli", installed: ["/usr/lib/node_modules/@documentation-robotics/cli"] });
    expect(isServingInProcess()).toBe(true);
    const info = servingInfo();
    expect(info).toMatchObject({ mode: "in-process", packageRoot: "/checkout/cli" });
    expect(info.summary).toContain("other than the installed dr");
    expect(info.summary).toContain("viewer tools");
  });

  it("reads the installed dr's version from its package folder, and says none when it bridges", async () => {
    expect(await installedCliVersions()).toEqual([]);
    const root = await scratch();
    const installed = await install(root, "global");
    setServingInProcess({ inProcess: true, reason: "not-installed-dr", packageRoot: "/checkout/cli", installed: [installed.pkg, path.join(root, "gone")] });
    expect(await installedCliVersions()).toEqual(["0.20.0"]);
  });
});
