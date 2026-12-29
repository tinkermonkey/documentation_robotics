/**
 * `dr changeset commit` and the viewer's Apply say what a landing leaves to link or rename, as
 * changeset_commit does (#2443).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";
import { startTestFarmServer } from "../helpers/test-farm-server.js";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";

const SKETCH = "testing.testcasesketch.loose";

describe("landing outside MCP names a loose test sketch", () => {
  let dir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ path: dir, cleanup } = await createTestWorkdir());
    expect((await runDr(["changeset", "create", "sketches"], { cwd: dir })).exitCode).toBe(0);
    const added = await runDr(["add", "testing", "testcasesketch", "loose", "--attributes", '{"status":"implemented"}'], { cwd: dir });
    expect(added.stderr).toBe("");
    expect(added.exitCode).toBe(0);
  });

  afterEach(async () => {
    await cleanup().catch(() => {});
  });

  it("dr changeset commit", async () => {
    const committed = await runDr(["changeset", "commit", "--force"], { cwd: dir });
    expect(committed.exitCode).toBe(0);
    expect(committed.stdout).toContain(`composed by no testing.testcoveragetarget: ${SKETCH}.`);
  });

  it("the viewer's commit endpoint", async () => {
    const model = await Model.load(dir, { lazyLoad: true });
    const id = await new StagingAreaManager(dir, model).getActiveId();
    const server = await startTestFarmServer(dir);
    try {
      const res = await server.request(`/changesets/${id}/commit`, { method: "POST" });
      expect(res.status).toBe(200);
      expect((await res.json()).warnings.join("\n")).toContain(SKETCH);
    } finally {
      await server.stop();
    }
  });
});
