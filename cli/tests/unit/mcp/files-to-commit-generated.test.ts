/** filesToCommit names the README and layer reports a landing regenerates, when git keeps them (#1649). */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Changeset } from "../../../src/core/changeset.js";
import { filesToCommit } from "../../../src/mcp/tools/changeset-landed.js";

let dir: string;
const plan = () => new Changeset({ id: "changeset-1", name: "plan", description: "", created: "2026-12-01T00:00:00Z", modified: "2026-12-01T00:00:00Z", status: "staged", baseSnapshot: "x", changes: [] } as any);

beforeEach(async () => {
  dir = join(tmpdir(), `dr-files-to-commit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, "documentation-robotics", "reports"), { recursive: true });
  await writeFile(join(dir, "documentation-robotics", "README.md"), "# model\n");
  await writeFile(join(dir, "documentation-robotics", "reports", "05-application-layer-report.md"), "# report\n");
  spawnSync("git", ["init", "-q"], { cwd: dir });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("filesToCommit and the generated README and reports (#1649)", () => {
  it("names the README and the reports folder when git tracks them", async () => {
    const files = await filesToCommit(dir, plan());
    expect(files).toContain(join("documentation-robotics", "README.md"));
    expect(files).toContain(join("documentation-robotics", "reports"));
  });

  it("leaves out what git ignores, and names nothing that does not exist", async () => {
    await writeFile(join(dir, ".gitignore"), "documentation-robotics/README.md\ndocumentation-robotics/reports/\n");
    const ignored = await filesToCommit(dir, plan());
    expect(ignored.some((f) => f.endsWith("README.md") || f.endsWith("reports"))).toBe(false);
    await rm(join(dir, "documentation-robotics", "reports"), { recursive: true });
    await rm(join(dir, ".gitignore"));
    const readmeOnly = await filesToCommit(dir, plan());
    expect(readmeOnly).toContain(join("documentation-robotics", "README.md"));
    expect(readmeOnly).not.toContain(join("documentation-robotics", "reports"));
  });
});
