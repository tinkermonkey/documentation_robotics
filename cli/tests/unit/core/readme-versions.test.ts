import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stampReadmeVersions } from "@/core/readme-versions.js";

const README = [
  "# Model",
  "",
  "| Metric              | Value      |",
  "| ------------------- | ---------- |",
  "| Total Elements      | 12         |",
  "| CLI Version         | 0.9.0      |",
  "| Spec Version        | 0.16.0     |",
  "",
  "CLI Version 0.9.0 in prose stays.",
  "",
].join("\n");

describe("stampReadmeVersions (#1655)", () => {
  it("sets the two version rows and nothing else, keeping the column width", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dr-readme-versions-"));
    try {
      const file = join(dir, "README.md");
      await writeFile(file, README);
      expect(await stampReadmeVersions(file, { cliVersion: "0.11.0", specVersion: "0.17.0" })).toBe(true);
      const text = await readFile(file, "utf-8");
      expect(text).toContain("| CLI Version         | 0.11.0     |");
      expect(text).toContain("| Spec Version        | 0.17.0     |");
      expect(text).toContain("| Total Elements      | 12         |");
      expect(text).toContain("CLI Version 0.9.0 in prose stays.");
      // Already current: nothing is written.
      expect(await stampReadmeVersions(file, { cliVersion: "0.11.0", specVersion: "0.17.0" })).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves a missing README alone", async () => {
    expect(await stampReadmeVersions(join(tmpdir(), "dr-no-such-readme", "README.md"), { cliVersion: "1.0.0" })).toBe(false);
  });
});
