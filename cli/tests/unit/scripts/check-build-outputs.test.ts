import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// @ts-expect-error plain JS script without types
import {
  missingBuildOutputs,
  GENERATED_FILES
} from "../../../scripts/check-build-outputs.js";

const SCRIPT = path.resolve(
  import.meta.dir,
  "../../../scripts/check-build-outputs.js"
);

describe("check-build-outputs (#2537)", () => {
  let cliDir: string;

  const write = (file: string) => {
    const full = path.join(cliDir, "src", "generated", file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "");
  };

  beforeEach(() => {
    cliDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-build-outputs-"));
  });

  afterEach(() => {
    fs.rmSync(cliDir, { recursive: true, force: true });
  });

  it("names every file when src/generated was not written at all", () => {
    expect(missingBuildOutputs(cliDir)).toEqual(
      GENERATED_FILES.map((file: string) => path.join("src", "generated", file))
    );
  });

  it("names only what is missing", () => {
    for (const file of GENERATED_FILES)
      if (file !== "compiled-validators.ts") write(file);
    expect(missingBuildOutputs(cliDir)).toEqual([
      path.join("src", "generated", "compiled-validators.ts")
    ]);
  });

  it("reports nothing when every generated file is there", () => {
    for (const file of GENERATED_FILES) write(file);
    expect(missingBuildOutputs(cliDir)).toEqual([]);
  });

  it("lists the files the generators write", () => {
    const source = ["generate-registry.ts", "generate-validators.ts"]
      .map((script) =>
        fs.readFileSync(
          path.resolve(import.meta.dir, "../../../scripts", script),
          "utf-8"
        )
      )
      .join("\n");
    for (const file of GENERATED_FILES.filter(
      (f: string) => f !== "spec-fingerprint.json"
    )) {
      expect(source).toContain(file);
    }
  });

  it("exits 1 naming what is missing, as the build runs it, and 0 once it is all there", () => {
    // Run the real script, as a build does, in a scratch tree: it fails naming the files while
    // src/generated is empty and passes once they are all there.
    const copy = fs.mkdtempSync(
      path.join(os.tmpdir(), "check-build-outputs-copy-")
    );
    try {
      fs.mkdirSync(path.join(copy, "scripts"));
      fs.copyFileSync(
        SCRIPT,
        path.join(copy, "scripts", "check-build-outputs.js")
      );
      fs.writeFileSync(path.join(copy, "package.json"), '{"type":"module"}');
      const run = () =>
        spawnSync(
          "node",
          [path.join(copy, "scripts", "check-build-outputs.js")],
          { encoding: "utf-8" }
        );

      const empty = run();
      expect(empty.status).toBe(1);
      expect(empty.stderr).toContain("BUILD INCOMPLETE");
      expect(empty.stderr).toContain(
        path.join("src", "generated", "layer-registry.ts")
      );

      for (const file of GENERATED_FILES) {
        fs.mkdirSync(path.join(copy, "src", "generated"), { recursive: true });
        fs.writeFileSync(path.join(copy, "src", "generated", file), "");
      }
      expect(run().status).toBe(0);
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  });
});
