/**
 * viewer_link (issue 1430): one tool that returns an authenticated link into the viewer to the
 * model, a layer, an element, an element's neighbourhood or trace, the C4 diagram on an element, a
 * spec type, a relationship, an annotation thread or a changeset. It works with no changeset active
 * and takes the same central process as review_open.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { annotationCreateHandler } from "../../../src/mcp/tools/annotation-create.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { createViewerLinkHandler } from "../../../src/mcp/tools/viewer-link.js";
import type { ReviewOpenDeps } from "../../../src/mcp/tools/review-open.js";
import { centralFarm, fakeEnsure, fakeFind, serverRecord, type CentralFarm } from "./central-farm-fixture.js";

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

const COMPONENT = "application.applicationcomponent.recorder";
const SERVICE = "application.applicationservice.recording";
const BASE = "http://127.0.0.1:4567/#/p/project/c/main/";

let farm: CentralFarm;
let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Viewer Link Test Model");
  rootPath = farm.project;
  await modelAddHandler({
    elements: [
      { layer: "application", type: "applicationcomponent", name: "recorder", attributes: { type: "internal" }, sourceFile: "src/recorder.ts" },
    ],
    rootPath,
  });
});

afterEach(async () => {
  clearModelCache();
  await farm.cleanup();
});

/** A handler over the test farm, with a central process that answers on port 4567 with token tok. */
function handlerFor(overrides: Partial<ReviewOpenDeps> = {}) {
  const ensure = fakeEnsure({ record: serverRecord(farm.farmRoot), token: "tok", started: false });
  const handler = createViewerLinkHandler({
    openRegistry: farm.openRegistry,
    findRunningServer: fakeFind(null),
    ensureCentralServer: ensure,
    stopCentralServer: async () => {},
    cliVersion: "999.0.0",
    ...overrides,
  });
  return { handler, ensure };
}

describe("viewer_link", () => {
  it("links to the project's checkout by default, with no changeset active", async () => {
    const { handler, ensure } = handlerFor();
    const result = parse(await handler({ rootPath }));
    expect(result).toMatchObject({ project: "project", checkout: "main", target: "model", port: 4567, started: false });
    expect(result.url).toBe(`${BASE}?token=tok`);
    expect(ensure.calls).toEqual([{ cwd: rootPath }]);
  });

  it("links to a layer, refusing one that isn't", async () => {
    const { handler } = handlerFor();
    expect(parse(await handler({ target: "layer", layer: "api", rootPath })).url).toBe(`${BASE}model/graph?layer=api&token=tok`);

    const unknown = await handler({ target: "layer", layer: "datamodel", rootPath });
    expect(unknown.isError).toBe(true);
    expect(parse(unknown).suggestions.join(" ")).toContain("data-model");
    expect((await handler({ target: "layer", rootPath })).isError).toBe(true);
  });

  it("links to an element by its dotted id, and to its neighbourhood or trace", async () => {
    const { handler } = handlerFor();
    const element = parse(await handler({ target: "element", element: COMPONENT, rootPath }));
    expect(element.url).toBe(`${BASE}elements/${COMPONENT}?token=tok`);
    expect(element.link).toMatchObject({ element: COMPONENT });
    expect(element).not.toHaveProperty("notice");

    const trace = parse(await handler({ target: "element", element: COMPONENT, show: "trace", rootPath }));
    expect(trace.url).toBe(`${BASE}elements/${COMPONENT}?show=trace&token=tok`);
  });

  it("says when the model has no such element, and still gives the link", async () => {
    const { handler } = handlerFor();
    const result = parse(await handler({ target: "element", element: "api.operation.not-there", rootPath }));
    expect(result.url).toContain("elements/api.operation.not-there");
    expect(result.notice).toContain("No element api.operation.not-there");
  });

  it("opens an element in a named changeset's review", async () => {
    const created = parse(await changesetCreateHandler({ name: "plan-it", rootPath }));
    const { handler } = handlerFor();
    const result = parse(await handler({ target: "element", element: COMPONENT, changeset: "plan-it", rootPath }));
    expect(result.url).toBe(`${BASE}changesets/${created.id}?element=${COMPONENT}&token=tok`);
    expect((await handler({ target: "element", element: COMPONENT, changeset: "no-such-plan", rootPath })).isError).toBe(true);
  });

  it("links to the C4 diagram at a level, focused on an element", async () => {
    const { handler } = handlerFor();
    const result = parse(await handler({ target: "diagram", level: "container", element: COMPONENT, rootPath }));
    const [route, query] = result.url.split("#")[1].split("?");
    expect(route).toBe("/p/project/c/main/architecture/diagram");
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({ level: "container", node: COMPONENT, token: "tok" });

    const plain = parse(await handler({ target: "diagram", rootPath }));
    expect(Object.fromEntries(new URLSearchParams(plain.url.split("?")[1]))).toEqual({ level: "context", token: "tok" });
  });

  it("links to a spec type by its dotted id or by layer and type name, refusing an unknown type", async () => {
    const { handler } = handlerFor();
    const dotted = parse(await handler({ target: "spec_type", type: "api.operation", rootPath }));
    expect(dotted.url).toBe(`${BASE}spec/graph?layer=api&node=api.operation&token=tok`);
    expect(dotted.link).toMatchObject({ specType: "api.operation", layer: "api" });
    expect(parse(await handler({ target: "spec_type", type: "operation", layer: "api", rootPath })).url).toBe(dotted.url);

    const missing = await handler({ target: "spec_type", type: "api.operatoin", rootPath });
    expect(missing.isError).toBe(true);
    expect(parse(missing).suggestions.join(" ")).toContain("api.operation");
    expect((await handler({ target: "spec_type", type: "operation", rootPath })).isError).toBe(true);
  });

  it("links to a relationship from its source element", async () => {
    const { handler } = handlerFor();
    const result = parse(await handler({ target: "relationship", element: COMPONENT, predicate: "realizes", to: SERVICE, rootPath }));
    const [route, query] = result.url.split("#")[1].split("?");
    expect(route).toBe(`/p/project/c/main/elements/${COMPONENT}`);
    expect(new URLSearchParams(query).get("relationship")).toBe(`realizes:${SERVICE}`);
    expect((await handler({ target: "relationship", element: COMPONENT, rootPath })).isError).toBe(true);
  });

  it("links to an annotation thread: on its element, or in the changeset holding it", async () => {
    const base = parse(await annotationCreateHandler({ elementId: COMPONENT, content: "Base note", rootPath }));
    const { handler } = handlerFor();
    const onElement = parse(await handler({ target: "annotation", annotation: base.id, rootPath }));
    expect(onElement.url).toBe(`${BASE}elements/${COMPONENT}?annotation=${base.id}&token=tok`);

    const created = parse(await changesetCreateHandler({ name: "plan-it", rootPath }));
    const staged = parse(await annotationCreateHandler({ elementId: COMPONENT, content: "Staged note", rootPath }));
    const inPlan = parse(await handler({ target: "annotation", annotation: staged.id, rootPath }));
    expect(inPlan.url).toBe(`${BASE}changesets/${created.id}?element=${COMPONENT}&annotation=${staged.id}&token=tok`);
    expect(inPlan).toMatchObject({ changesetId: created.id, changesetName: "plan-it" });

    const missing = await handler({ target: "annotation", annotation: "ann-0-nothere", rootPath });
    expect(parse(missing).category).toBe("not_found");
  });

  it("links to a changeset, the active one by default, as review_open does", async () => {
    const created = parse(await changesetCreateHandler({ name: "plan-it", rootPath }));
    const { handler } = handlerFor();
    const result = parse(await handler({ target: "changeset", rootPath }));
    expect(result).toMatchObject({ changesetId: created.id, changesetName: "plan-it" });
    expect(result.url).toBe(`${BASE}changesets/${created.id}?token=tok`);

    await changesetDeactivateHandler({ rootPath });
    const none = await handler({ target: "changeset", rootPath });
    expect(none.isError).toBe(true);
    expect(parse(none).error).toBe("No changeset named and none is active");
  });

  it("starts nothing when the target is refused, and relays the process's notice with its own", async () => {
    const { handler, ensure } = handlerFor();
    await handler({ target: "layer", layer: "nope", rootPath });
    expect(ensure.calls).toHaveLength(0);

    const outdated = handlerFor({
      ensureCentralServer: fakeEnsure({ record: serverRecord(farm.farmRoot, { cliVersion: "0.0.1" }), token: "tok", started: false }),
    }).handler;
    const result = parse(await outdated({ target: "element", element: "api.operation.not-there", rootPath }));
    expect(result.outdated).toBe(true);
    expect(result.notice).toContain("CLI 0.0.1");
    expect(result.notice).toContain("No element api.operation.not-there");
  });
});

describe("viewer_link from an in-process dr mcp (a checkout build, #2270)", () => {
  it("registers and starts nothing when the checkout is newer than the shared process, and links when it is not", async () => {
    const running = (cliVersion: string) => fakeFind({ record: serverRecord(farm.farmRoot, { cliVersion }), token: "tok" });

    const newer = handlerFor({ inProcess: () => true, installedVersions: async () => [], findRunningServer: running("0.20.0"), cliVersion: "0.21.0" });
    const refused = await newer.handler({ rootPath });
    expect(refused.isError).toBe(true);
    expect(parse(refused).error).toContain("newer than the running shared DR process");
    expect(newer.ensure.calls).toHaveLength(0);
    expect(await (await farm.openRegistry(rootPath)).resolvePath(rootPath)).toBeNull();

    const same = handlerFor({ inProcess: () => true, installedVersions: async () => [], findRunningServer: running("0.21.0"), cliVersion: "0.21.0" });
    expect(parse(await same.handler({ rootPath })).url).toBe(`${BASE}?token=tok`);
    expect(same.ensure.calls).toEqual([{ cwd: rootPath }]);
  });
});
