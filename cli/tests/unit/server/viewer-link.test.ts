/**
 * Deep links into the shared viewer (issue 1279, design section 9): the route and the token in
 * the fragment, never the query string, with every name URL-encoded.
 */
import { describe, expect, it } from "bun:test";
import { viewerUrl } from "../../../src/server/viewer-link.js";

const record = { port: 8080 };
const ref = { project: "documentation-robotics", checkout: "main" };

describe("viewerUrl", () => {
  it("links to a checkout", () => {
    expect(viewerUrl(record, ref)).toEqual({
      url: "http://127.0.0.1:8080/#/p/documentation-robotics/c/main/",
      project: "documentation-robotics",
      checkout: "main",
    });
  });

  it("links to a changeset with the token in the fragment", () => {
    const link = viewerUrl(record, { ...ref, checkout: "t11-test-reliability-4a7e32" }, { changeset: "changeset-1" }, "tok");
    expect(link.url).toBe(
      "http://127.0.0.1:8080/#/p/documentation-robotics/c/t11-test-reliability-4a7e32/changesets/changeset-1?token=tok"
    );
    expect(link.changeset).toBe("changeset-1");
    expect(link.element).toBeUndefined();
  });

  it("links to an element, alone or in a changeset", () => {
    expect(viewerUrl(record, ref, { element: "api.endpoint.x" }, "tok").url).toBe(
      "http://127.0.0.1:8080/#/p/documentation-robotics/c/main/elements/api.endpoint.x?token=tok"
    );
    const both = viewerUrl(record, ref, { changeset: "cs", element: "api.endpoint.x" }, "tok");
    expect(both.url).toBe("http://127.0.0.1:8080/#/p/documentation-robotics/c/main/changesets/cs?element=api.endpoint.x&token=tok");
    expect(both).toMatchObject({ changeset: "cs", element: "api.endpoint.x" });
  });

  it("never puts the route or the token in the query string", () => {
    const url = new URL(viewerUrl(record, ref, { changeset: "cs" }, "s3cret/+=").url);
    expect(url.search).toBe("");
    expect(url.pathname).toBe("/");
    expect(url.hash).toContain("token=");
    // The token round-trips through the fragment's parameters.
    expect(new URLSearchParams(url.hash.split("?")[1]).get("token")).toBe("s3cret/+=");
  });

  it("URL-encodes names, so a name can't change the route", () => {
    const link = viewerUrl(record, { project: "my proj", checkout: "feat/x?y#z" }, { changeset: "a/b" });
    expect(link.url).toBe("http://127.0.0.1:8080/#/p/my%20proj/c/feat%2Fx%3Fy%23z/changesets/a%2Fb");
    expect(link).toMatchObject({ project: "my proj", checkout: "feat/x?y#z", changeset: "a/b" });
  });

  it("refuses a record without a usable port, or a ref without names", () => {
    expect(() => viewerUrl({ port: 0 }, ref)).toThrow(/port/);
    expect(() => viewerUrl({ port: 70000 }, ref)).toThrow(/port/);
    expect(() => viewerUrl(record, { project: "", checkout: "main" })).toThrow(/project/);
  });

  it("links to a layer's graph", () => {
    const link = viewerUrl(record, ref, { layer: "data-model" }, "tok");
    expect(link.url).toBe("http://127.0.0.1:8080/#/p/documentation-robotics/c/main/model/graph?layer=data-model&token=tok");
    expect(link.layer).toBe("data-model");
  });

  it("links to an element's neighbourhood or trace, with the dotted id in the route", () => {
    expect(viewerUrl(record, ref, { element: "api.operation.get-mcp", show: "trace" }, "tok").url).toBe(
      "http://127.0.0.1:8080/#/p/documentation-robotics/c/main/elements/api.operation.get-mcp?show=trace&token=tok"
    );
    expect(viewerUrl(record, ref, { element: "api.operation.get-mcp", show: "neighbourhood" }).url).toEndWith(
      "/elements/api.operation.get-mcp?show=neighbourhood"
    );
  });

  it("links to a relationship from its source element", () => {
    const link = viewerUrl(record, ref, { element: "api.operation.get-mcp", relationship: { predicate: "realizes", target: "application.applicationservice.mcp" } });
    const [route, query] = link.url.split("#")[1].split("?");
    expect(route).toBe("/p/documentation-robotics/c/main/elements/api.operation.get-mcp");
    expect(new URLSearchParams(query).get("relationship")).toBe("realizes:application.applicationservice.mcp");
  });

  it("links to an annotation thread on its element, or in the changeset that holds it", () => {
    expect(viewerUrl(record, ref, { element: "api.operation.x", annotation: "ann-1-abc" }, "tok").url).toBe(
      "http://127.0.0.1:8080/#/p/documentation-robotics/c/main/elements/api.operation.x?annotation=ann-1-abc&token=tok"
    );
    const staged = viewerUrl(record, ref, { changeset: "cs-1", element: "api.operation.x", annotation: "ann-1-abc" });
    expect(staged.url).toBe("http://127.0.0.1:8080/#/p/documentation-robotics/c/main/changesets/cs-1?element=api.operation.x&annotation=ann-1-abc");
    expect(staged.annotation).toBe("ann-1-abc");
  });

  it("links to a spec type on its layer", () => {
    const link = viewerUrl(record, ref, { layer: "api", specType: "api.operation" }, "tok");
    expect(link.url).toBe("http://127.0.0.1:8080/#/p/documentation-robotics/c/main/spec/graph?layer=api&node=api.operation&token=tok");
    expect(link.specType).toBe("api.operation");
  });

  it("links to the C4 diagram at a level, focused on an element, with a plan laid over it", () => {
    const context = viewerUrl(record, ref, { diagram: { level: "context" }, element: "application.applicationcomponent.cli" });
    const [route, query] = context.url.split("#")[1].split("?");
    expect(route).toBe("/p/documentation-robotics/c/main/architecture/diagram");
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({ level: "context", node: "application.applicationcomponent.cli" });

    const component = viewerUrl(record, ref, { diagram: { level: "component", scope: "technology.node.cli" }, changeset: "cs-1" }, "tok");
    expect(Object.fromEntries(new URLSearchParams(component.url.split("?")[1]))).toEqual({
      level: "component",
      scope: "technology.node.cli",
      changeset: "cs-1",
      token: "tok",
    });

    // The scope belongs to the component level alone.
    const container = viewerUrl(record, ref, { diagram: { level: "container", scope: "technology.node.cli" } });
    expect(container.url).not.toContain("scope=");
  });
});
