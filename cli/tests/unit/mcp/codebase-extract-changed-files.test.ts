import { describe, it, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { filesChangedBetween } from "../../../src/mcp/tools/codebase-extract.js";

describe("filesChangedBetween (#1697)", () => {
  it("names the files two commits differ in, and says nothing when git can't compare them", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dr-changed-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf-8" }).trim();
      git("init", "-q");
      writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
      git("add", ".");
      git("commit", "-q", "-m", "one");
      const first = git("rev-parse", "HEAD");
      writeFileSync(path.join(dir, "spec.e2e.ts"), "test();\n");
      git("add", ".");
      git("commit", "-q", "-m", "two");
      const second = git("rev-parse", "HEAD");

      expect(filesChangedBetween(dir, first, second)).toEqual(["spec.e2e.ts"]);
      expect(filesChangedBetween(dir, first, first)).toEqual([]);
      expect(filesChangedBetween(dir, "1".repeat(40), second)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
