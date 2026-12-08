/**
 * The shipped c4 mapping (spec/mappings/c4), built for real against a small model with a UX application
 * and a backend: a view or a component the UX application holds belongs to its container, not to
 * "Unassigned" (#1800). The engine's own behaviour is in engine.test.ts.
 */
import { describe, test, expect } from "bun:test";
import { applyMapping, loadMapping, type NeutralGraph, type NeutralLink, type NeutralNode } from "../../../src/mapping/index.js";

const node = (id: string, type: string, name: string, attributes?: Record<string, unknown>): NeutralNode => ({ id, type, name, attributes });
let counter = 0;
const link = (source: string, predicate: string, target: string): NeutralLink => ({ id: `l${++counter}`, source, predicate, target });

/** A web app (a UX application whose spec aggregates views) and an API (a runnable unit composing a module). */
const base = (): NeutralGraph => {
  counter = 0;
  return {
    nodes: [
      node("webapp", "ux.uxapplication", "Web app", { channel: "web" }),
      node("spec", "ux.uxspec", "Web spec"),
      node("v-cart", "ux.view", "Cart view"),
      node("store", "application.applicationcomponent", "State store", { type: "library" }),
      node("api", "application.applicationcomponent", "Orders API", { type: "runnable-unit" }),
      node("handler", "application.applicationcomponent", "Order handler", { type: "library" })
    ],
    links: [
      link("webapp", "aggregates", "spec"),
      link("spec", "aggregates", "v-cart"),
      link("webapp", "aggregates", "store"),
      link("api", "composes", "handler")
    ]
  };
};

describe("c4 mapping: containment into a UX application", () => {
  test("a view the UX application's spec aggregates sits in that container", async () => {
    const mapped = applyMapping(await loadMapping("c4"), base());
    const view = mapped.elements.find((e) => e.id === "v-cart");
    expect(view?.kind).toBe("component");
    expect(view?.parentId).toBe("webapp");
    expect(mapped.elements.some((e) => e.id === "container:unassigned")).toBe(false);
  });

  test("a component the UX application aggregates sits in that container", async () => {
    const mapped = applyMapping(await loadMapping("c4"), base());
    expect(mapped.elements.find((e) => e.id === "store")?.parentId).toBe("webapp");
  });

  test("a runnable unit holds the module components it composes", async () => {
    const mapped = applyMapping(await loadMapping("c4"), base());
    expect(mapped.elements.find((e) => e.id === "api")?.kind).toBe("container");
    expect(mapped.elements.find((e) => e.id === "handler")?.parentId).toBe("api");
  });

  test("a view in two UX applications goes to what holds them both", async () => {
    const input = base();
    input.nodes.push(node("desktop", "ux.uxapplication", "Desktop app"), node("spec2", "ux.uxspec", "Desktop spec"));
    input.links.push(link("desktop", "aggregates", "spec2"), link("spec2", "aggregates", "v-cart"));
    const mapped = applyMapping(await loadMapping("c4"), input);
    const parent = mapped.elements.find((e) => e.id === "v-cart")?.parentId;
    expect(parent).not.toBe("webapp");
    expect(parent).not.toBe("desktop");
  });

  test("a view no UX application holds stays unassigned", async () => {
    const input = base();
    input.nodes.push(node("v-orphan", "ux.view", "Orphan view"));
    const mapped = applyMapping(await loadMapping("c4"), input);
    expect(mapped.elements.find((e) => e.id === "v-orphan")?.parentId).toBe("container:unassigned");
  });

  test("the rules fire and the c4-dynamic mapping places the view the same way", async () => {
    const mapped = applyMapping(await loadMapping("c4"), base());
    expect(mapped.fired["containment.ux-uxapplication-aggregates-ux-uxspec-aggregates-ux-view"]).toBeGreaterThan(0);
    const dynamic = applyMapping(await loadMapping("c4-dynamic"), base());
    expect(dynamic.elements.find((e) => e.id === "v-cart")?.parentId).toBe("webapp");
  });
});
