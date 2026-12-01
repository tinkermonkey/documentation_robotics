import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// @ts-expect-error plain JS script without types
import { ensureBun, localBunBroken } from "../../../scripts/ensure-bun.js";

describe("ensure-bun (#1517)", () => {
  let cliDir: string;
  let pkgDir: string;

  beforeEach(() => {
    cliDir = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-bun-"));
    pkgDir = path.join(cliDir, "node_modules", "bun");
    fs.mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(cliDir, { recursive: true, force: true });
  });

  it("does nothing when the bun package is not installed", () => {
    fs.rmSync(path.join(cliDir, "node_modules"), { recursive: true, force: true });
    expect(localBunBroken(cliDir)).toBe(false);
    expect(ensureBun(cliDir)).toBe(false);
  });

  it("runs the package's install.js when the binary does not run", () => {
    fs.writeFileSync(
      path.join(pkgDir, "install.js"),
      "require('fs').writeFileSync('ran.txt', 'yes');\n"
    );
    fs.writeFileSync(path.join(pkgDir, "bin", "bun.exe"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755
    });
    expect(localBunBroken(cliDir)).toBe(true);
    expect(ensureBun(cliDir)).toBe(true);
    expect(fs.readFileSync(path.join(pkgDir, "ran.txt"), "utf8")).toBe("yes");
  });

  it("leaves a working binary alone", () => {
    fs.writeFileSync(path.join(pkgDir, "install.js"), "throw new Error('should not run');\n");
    fs.writeFileSync(path.join(pkgDir, "bin", "bun.exe"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755
    });
    expect(ensureBun(cliDir)).toBe(false);
  });
});
