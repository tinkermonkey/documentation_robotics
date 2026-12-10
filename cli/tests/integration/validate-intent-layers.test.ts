/**
 * `dr validate` asks for a source reference only of elements that have an implementation to point
 * at. Motivation, business and product elements state why the system exists, so they are exempt,
 * through the helper model_validate, the viewer's model view and project_upgrade use (#1880).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Model } from "@/core/model";
import { Layer } from "@/core/layer";
import { Element } from "@/core/element";
import { validateCommand } from "@/commands/validate";
import { createTestWorkdir } from "../helpers/golden-copy.js";

async function captureConsole(fn: () => Promise<void>): Promise<string> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: any[]) => logs.push(args.join(" "));
  try {
    await fn();
  } catch {
    // validateCommand throws when validation fails; output was already captured
  } finally {
    console.log = originalLog;
  }
  return logs.join("\n");
}

describe("dr validate source-reference warning", () => {
  let workdir: Awaited<ReturnType<typeof createTestWorkdir>>;

  beforeEach(async () => {
    workdir = await createTestWorkdir();
    const model = await Model.init(
      workdir.path,
      { name: "Intent Layers", version: "1.0.0", description: "intent exemption", specVersion: "0.8.4", created: new Date().toISOString() },
      { lazyLoad: false }
    );
    const motivation = new Layer("motivation");
    motivation.addElement(
      new Element({ id: "motivation.goal.ship-it", spec_node_id: "motivation.goal", layer_id: "motivation", type: "goal", name: "Ship it", description: "A goal" })
    );
    model.addLayer(motivation);
    const application = new Layer("application");
    application.addElement(
      new Element({ id: "application.service.billing", spec_node_id: "application.service", layer_id: "application", type: "service", name: "Billing", description: "A service" })
    );
    model.addLayer(application);
    await model.saveManifest();
    await model.saveLayer("motivation");
    await model.saveLayer("application");
  });

  afterEach(async () => {
    await workdir.cleanup();
  });

  it("does not ask an intent-layer element for a source reference, and still asks an implementation element", async () => {
    const output = await captureConsole(() => validateCommand({ model: workdir.path, verbose: true }));
    expect(output).not.toContain("motivation.goal.ship-it' has no source reference");
    expect(output).toContain("application.service.billing' has no source reference");
  });
});
