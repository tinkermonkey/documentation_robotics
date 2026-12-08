/**
 * The dr Claude Code plugin install from the copy bundled with the CLI, against a fake `claude`.
 */

import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import {
  BUNDLED_MARKETPLACE,
  ClaudeRunner,
  installBundledPlugin,
  removeBundledPlugin,
  updateBundledPlugin,
} from "../../../src/integrations/claude-plugin.js";

const pluginRoot = join(import.meta.dir, "../../../../integrations/claude_code");
const marketplaceDir = join(import.meta.dir, "../../../../integrations");

/** A fake claude: records the calls and answers `plugin list` and `marketplace list` from state */
function fakeClaude(state: { plugins?: string[]; marketplaces?: Array<{ name: string; path: string }>; failOn?: string }) {
  const calls: string[] = [];
  const run: ClaudeRunner = async (args) => {
    const line = args.join(" ");
    calls.push(line);
    if (state.failOn && line.startsWith(state.failOn)) return { code: 1, stdout: "", stderr: "boom" };
    if (line === "plugin list --json") {
      return { code: 0, stdout: JSON.stringify((state.plugins ?? []).map((id) => ({ id }))), stderr: "" };
    }
    if (line === "plugin marketplace list --json") {
      return { code: 0, stdout: JSON.stringify(state.marketplaces ?? []), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("bundled dr plugin", () => {
  it("ships a marketplace that lists the plugin folder next to it", async () => {
    const manifest = JSON.parse(await Bun.file(join(marketplaceDir, ".claude-plugin", "marketplace.json")).text());
    expect(manifest.name).toBe(BUNDLED_MARKETPLACE);
    expect(manifest.plugins[0].name).toBe("dr");
    expect(await Bun.file(join(marketplaceDir, manifest.plugins[0].source, ".claude-plugin", "plugin.json")).exists()).toBe(true);
  });

  it("adds the bundled marketplace and installs dr from it", async () => {
    const { run, calls } = fakeClaude({});
    const outcome = await installBundledPlugin(pluginRoot, run);
    expect(outcome).toEqual({ status: "installed", id: `dr@${BUNDLED_MARKETPLACE}` });
    expect(calls).toContain(`plugin marketplace add ${marketplaceDir}`);
    expect(calls).toContain(`plugin install dr@${BUNDLED_MARKETPLACE}`);
  });

  it("leaves a dr plugin installed from the GitHub marketplace alone", async () => {
    const { run, calls } = fakeClaude({ plugins: ["dr@documentation-robotics"] });
    const outcome = await installBundledPlugin(pluginRoot, run);
    expect(outcome).toEqual({ status: "already-installed", id: "dr@documentation-robotics", bundled: false });
    expect(calls.some((c) => c.includes("marketplace add") || c.includes("plugin install"))).toBe(false);
  });

  it("does not add the marketplace twice", async () => {
    const { run, calls } = fakeClaude({ marketplaces: [{ name: BUNDLED_MARKETPLACE, path: marketplaceDir }] });
    await installBundledPlugin(pluginRoot, run);
    expect(calls.some((c) => c.includes("marketplace add"))).toBe(false);
    expect(calls).toContain(`plugin install dr@${BUNDLED_MARKETPLACE}`);
  });

  it("re-points a bundled marketplace left at an old path", async () => {
    const { run, calls } = fakeClaude({ marketplaces: [{ name: BUNDLED_MARKETPLACE, path: "/old/prefix/integrations" }] });
    await installBundledPlugin(pluginRoot, run);
    expect(calls).toContain(`plugin marketplace remove ${BUNDLED_MARKETPLACE}`);
    expect(calls).toContain(`plugin marketplace add ${marketplaceDir}`);
  });

  it("reports a missing claude command", async () => {
    const run: ClaudeRunner = async () => ({ code: 127, stdout: "", stderr: "" });
    expect(await installBundledPlugin(pluginRoot, run)).toEqual({ status: "no-claude" });
  });

  it("reports the step that failed", async () => {
    const { run } = fakeClaude({ failOn: "plugin install" });
    const outcome = await installBundledPlugin(pluginRoot, run);
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") expect(outcome.message).toBe("boom");
  });

  it("updates and removes only a plugin it installed", async () => {
    const github = fakeClaude({ plugins: ["dr@documentation-robotics"] });
    expect((await updateBundledPlugin(github.run)).status).toBe("already-installed");
    expect((await removeBundledPlugin(github.run)).status).toBe("already-installed");
    expect(github.calls.some((c) => c.includes("update") || c.includes("uninstall"))).toBe(false);

    const bundled = fakeClaude({ plugins: [`dr@${BUNDLED_MARKETPLACE}`] });
    expect((await updateBundledPlugin(bundled.run)).status).toBe("updated");
    expect((await removeBundledPlugin(bundled.run)).status).toBe("removed");
  });
});
