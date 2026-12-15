/**
 * The CLI command bugs found while checking the README (#2120), run against the built CLI: the
 * removed `dr docs` commands, an error printed once, the hint when `dr list --type` matches
 * nothing, and the formats `dr export --help` lists.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";
import { createExportManager } from "../../src/export/default-exporters.js";
import { noElementsOfTypeHint } from "../../src/commands/list.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";

/** How many times `needle` occurs in `text`. */
function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("CLI fixes from the README check (#2120)", () => {
  let root: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const workdir = await createTestWorkdir();
    root = workdir.path;
    cleanup = workdir.cleanup;
    clearModelCache();
  });

  afterEach(async () => {
    clearModelCache();
    await cleanup().catch(() => undefined);
  });

  describe("item 1: dr docs generate and dr docs validate are removed", () => {
    it("lists no docs command, and the removed ones are unknown", async () => {
      const top = await runDr(["--help"], { cwd: root });
      expect(top.stdout).not.toMatch(/^\s+docs\b/m);
      for (const args of [["docs", "generate"], ["docs", "validate"]]) {
        const result = await runDr(args, { cwd: root });
        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain("unknown command");
      }
    });
  });

  describe("item 2: an error prints once in text mode", () => {
    it("prints a not-found error and its suggestions once", async () => {
      const result = await runDr(["show", "nonexistent.thing.x"], { cwd: root });
      expect(result.exitCode).not.toBe(0);
      expect(count(result.stderr, "nonexistent.thing.x")).toBeGreaterThan(0);
      expect(count(result.stderr, "Error:")).toBe(1);
    });

    it("prints an invalid relationship once", async () => {
      const result = await runDr(["relationship", "add", "no.such.a", "no.such.b", "--predicate", "depends-on"], { cwd: root });
      expect(result.exitCode).not.toBe(0);
      expect(count(result.stderr, "Error:")).toBe(1);
    });

    it("still prints one JSON error object with --json", async () => {
      const result = await runDr(["show", "nonexistent.thing.x", "--json"], { cwd: root });
      expect(result.exitCode).not.toBe(0);
      expect(count(result.stdout, '"status":"error"')).toBe(1);
    });
  });

  describe("item 4: dr list --type with no match names the layer's types", () => {
    it("names applicationcomponent for --type component", async () => {
      const result = await runDr(["list", "application", "--type", "component"], { cwd: root });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('No elements of type "component" in application layer');
      expect(result.stdout).toContain("applicationcomponent");
    });

    it("says a type of the layer is one, and one that is not is not", async () => {
      const hint = noElementsOfTypeHint("application", "applicationcomponent");
      expect(hint[0]).toContain('No elements of type "applicationcomponent"');
      expect(hint.join("\n")).not.toContain("is not a application type");
      expect(noElementsOfTypeHint("application", "component").join("\n")).toContain("is not a application type");
    });

    it("points an all-layers --type at the per-layer form", async () => {
      const result = await runDr(["list", "--type", "nosuchtype"], { cwd: root });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("dr list <layer> --type nosuchtype");
    });
  });

  describe("item 5: dr export --help lists the formats the command registers", () => {
    it("lists every registered format, mermaid-markdown included", async () => {
      const help = await runDr(["export", "--help"], { cwd: root });
      expect(help.exitCode).toBe(0);
      const formats = createExportManager().getAllFormats().map((info) => info.format);
      expect(formats).toContain("mermaid-markdown");
      for (const format of formats) expect(help.stdout).toMatch(new RegExp(`^\\s+${format}\\s`, "m"));
    });

    it("lists only formats the command accepts", async () => {
      const help = await runDr(["export", "--help"], { cwd: root });
      const section = help.stdout.split("Supported formats:")[1].split("Examples:")[0];
      const listed = section.split("\n").map((line) => line.trim().split(/\s+/)[0]).filter(Boolean);
      expect(listed.length).toBeGreaterThan(0);
      const registered = createExportManager().listFormats();
      for (const format of listed) expect(registered).toContain(format);
    });
  });
});
