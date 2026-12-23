/**
 * The model reads answer for the committed model when asked, whatever changeset is active
 * (#2069, #2164), and model_trace narrows its lists by layer (#2241).
 *
 * The plan these tests keep active deletes the recorder and adds a decoder. `base: true` reads the
 * model as if no plan were active: the recorder is there, the decoder is not.
 *
 * Each test builds its own project (the unit suite runs under `bun test --concurrent`).
 */

import { describe, it, expect } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { modelListHandler } from "../../../src/mcp/tools/model-list.js";
import { modelSearchHandler } from "../../../src/mcp/tools/model-search.js";
import { modelShowHandler } from "../../../src/mcp/tools/model-show.js";
import { modelTraceHandler } from "../../../src/mcp/tools/model-trace.js";
import { modelValidateHandler } from "../../../src/mcp/tools/model-validate.js";
import { vocabularyArgumentOf } from "../../../src/mcp/argument-vocabulary.js";
import { registeredTools } from "../../../src/mcp/tool-registry.js";

const RECORDER = "application.applicationcomponent.recorder";
const ENCODER = "application.applicationcomponent.encoder";
const ELECTRON = "technology.systemsoftware.electron";
const DECODER = "application.applicationcomponent.decoder";

function parse(result: any): any {
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return JSON.parse(result.content[0].text);
}

function refusal(result: any): string {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0].text).error;
}

/** A project with a recorder (using an encoder, served by Electron) and a plan that deletes it and adds a decoder. */
async function withPlan(fn: (rootPath: string) => Promise<void>): Promise<void> {
  const rootPath = join(tmpdir(), `dr-mcp-base-reads-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Base Reads Test Model", version: "0.1.0" });
  try {
    const component = (name: string) => ({ layer: "application", type: "applicationcomponent", name, attributes: { type: "internal" }, sourceFile: `src/${name}.ts` });
    parse(
      await modelAddHandler({
        elements: [
          component("recorder"),
          component("encoder"),
          { layer: "technology", type: "systemsoftware", name: "electron", attributes: { softwareType: "middleware" }, sourceFile: "package.json" },
        ],
        relationships: [
          { source: RECORDER, predicate: "uses", target: ENCODER },
          { source: ELECTRON, predicate: "serves", target: RECORDER },
        ],
        rootPath,
      })
    );
    parse(await changesetCreateHandler({ name: "swap-recorder", rootPath }));
    parse(await modelDeleteHandler({ id: RECORDER, rootPath }));
    parse(await modelAddHandler({ ...component("decoder"), rootPath }));
    await fn(rootPath);
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
}

describe("model_trace base: true (#2069)", () => {
  it("traces an element the active plan deletes, in the committed model", async () => {
    await withPlan(async (rootPath) => {
      const trace = parse(await modelTraceHandler({ id: RECORDER, direction: "down", base: true, rootPath }));
      expect(trace.layer).toBe("application");
      expect(trace.dependencies.direct.sort()).toEqual([ELECTRON, ENCODER].sort());
      expect(trace.changeset).toBeUndefined();
    });
  });

  it("does not find an element the plan adds", async () => {
    await withPlan(async (rootPath) => {
      expect(refusal(await modelTraceHandler({ id: DECODER, base: true, rootPath }))).toContain(`Element ${DECODER} not found`);
      expect(parse(await modelTraceHandler({ id: DECODER, rootPath })).changeset.elementStatus).toBe("added");
    });
  });
});

describe("model_trace layers and excludeLayers (#2241)", () => {
  it("narrows the lists to the layers asked for, counts what it left out, and walks the whole graph", async () => {
    await withPlan(async (rootPath) => {
      const whole = parse(await modelTraceHandler({ id: RECORDER, direction: "down", base: true, rootPath }));
      expect(whole.filter).toBeUndefined();

      const without = parse(await modelTraceHandler({ id: RECORDER, direction: "down", base: true, excludeLayers: ["technology"], rootPath }));
      expect(without.dependencies.direct).toEqual([ENCODER]);
      expect(without.filter).toEqual({ excludeLayers: ["technology"], leftOut: { dependencies: 1 } });
      expect(without.page.totals["dependencies.direct"]).toBe(1);

      const only = parse(await modelTraceHandler({ id: RECORDER, direction: "down", base: true, layers: ["technology"], rootPath }));
      expect(only.dependencies.direct).toEqual([ELECTRON]);
      expect(only.filter.leftOut).toEqual({ dependencies: 1 });
    });
  });

  it("filters a changeset trace's changed elements and edges too", async () => {
    await withPlan(async (rootPath) => {
      const whole = parse(await modelTraceHandler({ id: RECORDER, direction: "down", rootPath }));
      expect(whole.changedElements[RECORDER]).toBe("deleted");
      const narrowed = parse(await modelTraceHandler({ id: RECORDER, direction: "down", excludeLayers: ["application"], rootPath }));
      expect(narrowed.changedElements).toEqual({});
      expect(narrowed.changedEdges).toEqual([]);
      expect(narrowed.filter.leftOut.changedElements).toBeGreaterThan(0);
    });
  });

  it("refuses a layer that is not one rather than answering empty", async () => {
    await withPlan(async (rootPath) => {
      expect(refusal(await modelTraceHandler({ id: RECORDER, excludeLayers: ["tests"], rootPath }))).toContain("Not a layer: tests");
    });
  });
});

describe("model_list base: true (#2164)", () => {
  it("lists the committed model: the element the plan deletes, not the one it adds", async () => {
    await withPlan(async (rootPath) => {
      const ids = (listing: any) => listing.elements.map((e: any) => e.id);
      const projected = parse(await modelListHandler({ layer: "application", rootPath }));
      expect(ids(projected)).toContain(DECODER);
      expect(ids(projected)).not.toContain(RECORDER);
      expect(projected.view).toBeUndefined();

      const base = parse(await modelListHandler({ layer: "application", base: true, rootPath }));
      expect(ids(base)).toContain(RECORDER);
      expect(ids(base)).not.toContain(DECODER);
      expect(base.view.model).toBe("base");
      expect(base.view.note).toContain("active changeset");
    });
  });
});

describe("model_show base: true (#2164)", () => {
  it("shows an element the plan deletes whole, with its relationships and no change status", async () => {
    await withPlan(async (rootPath) => {
      const shown = parse(await modelShowHandler({ id: RECORDER, base: true, rootPath }));
      expect(shown.view.model).toBe("base");
      expect(shown.changeset).toBeUndefined();
      expect(shown.relationships.outgoing.map((r: any) => r.target)).toContain(ENCODER);
      expect(shown.relationships.incoming.map((r: any) => r.source)).toContain(ELECTRON);

      const cards = parse(await modelShowHandler({ ids: [RECORDER, DECODER], base: true, rootPath }));
      expect(cards.notFound).toEqual([DECODER]);
      expect(cards.changeset).toBeUndefined();
    });
  });
});

describe("model_search base: true (#2164)", () => {
  it("searches the committed model: finds the deleted element, not the added one, and marks no change status", async () => {
    await withPlan(async (rootPath) => {
      const base = parse(await modelSearchHandler({ query: "recorder", base: true, rootPath }));
      expect(base.results.map((r: any) => r.id)).toEqual([RECORDER]);
      expect(base.results[0].changeStatus).toBeUndefined();
      expect(base.changeset).toBeUndefined();
      expect(base.view.model).toBe("base");
      expect(parse(await modelSearchHandler({ query: "decoder", base: true, rootPath })).count).toBe(0);

      const projected = parse(await modelSearchHandler({ query: "decoder", rootPath }));
      expect(projected.results.map((r: any) => r.id)).toEqual([DECODER]);
      expect(projected.changeset.name).toBe("swap-recorder");
    });
  });
});

describe("model_validate base: true (#2164)", () => {
  it("validates the committed model, says so, and refuses base with changeset", async () => {
    await withPlan(async (rootPath) => {
      const projected = parse(await modelValidateHandler({ detail: "full", rootPath }));
      expect(projected.view.model).toBe("changeset");
      const base = parse(await modelValidateHandler({ detail: "full", base: true, rootPath }));
      expect(base.view.model).toBe("base");
      expect(base.view.note).toContain("active changeset");
      expect(refusal(await modelValidateHandler({ base: true, changeset: "swap-recorder", rootPath }))).toContain('Pass either "base" or "changeset"');
    });
  });
});

describe("Model.asBase (#2164)", () => {
  it("carries its own data fields, so a spread of the view keeps the manifest and rootPath", async () => {
    await withPlan(async (rootPath) => {
      const loaded = await Model.load(rootPath, { lazyLoad: false });
      expect(loaded.getActiveChangesetId()).toBeTruthy();
      const view = loaded.asBase();
      expect(view.getActiveChangesetId()).toBeNull();
      const spread = { ...view } as any;
      expect(spread.manifest).toBe(loaded.manifest);
      expect(spread.rootPath).toBe(loaded.rootPath);
    });
  });

  it("model_validate base: true with layers answers for the committed model while a plan is active", async () => {
    await withPlan(async (rootPath) => {
      const base = parse(await modelValidateHandler({ detail: "full", base: true, layers: ["application"], rootPath }));
      expect(base.view.model).toBe("base");
    });
  });
});

describe("every model read takes the shared base (#2164)", () => {
  it("builds base from the one fragment on each of the five model reads", () => {
    for (const name of ["model_trace", "model_list", "model_validate", "model_show", "model_search"]) {
      const tool = registeredTools().find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(`${name}.base: ${vocabularyArgumentOf(tool!.inputSchema.base as any)}`).toBe(`${name}.base: base`);
    }
  });
});
