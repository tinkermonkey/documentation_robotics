/**
 * The server's watcher still hears every write now that a write is a rename over the file (#2869).
 */

import { describe, it, expect } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "../../../src/core/model.js";
import { CheckoutContext } from "../../../src/server/checkout-context.js";
import { atomicWrite } from "../../../src/utils/file-io.js";

async function until(what: () => boolean): Promise<boolean> {
  for (let waited = 0; waited < 5000 && !what(); waited += 20) await new Promise((r) => setTimeout(r, 20));
  return what();
}

describe("watching a checkout whose files are replaced (#2869)", () => {
  it("reports each write of the manifest, not only the first", async () => {
    const root = await mkdtemp(join(tmpdir(), "dr-watch-"));
    const manifest = join(root, "documentation-robotics", "model", "manifest.yaml");
    await mkdir(join(root, "documentation-robotics", "model"), { recursive: true });
    await writeFile(manifest, "version: 0\n");
    const context = new CheckoutContext({ project: "p", checkout: "main" }, { rootPath: root } as Model);
    let changes = 0;
    try {
      context.watch({
        onModelChanged: async () => void changes++,
        onChangesetsChanged: () => {},
        onAnnotationsChanged: () => {},
      });
      await context.watcherReady;
      for (const version of [1, 2, 3]) {
        const before = changes;
        await atomicWrite(manifest, `version: ${version}\n`);
        expect(await until(() => changes > before)).toBe(true);
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      context.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
