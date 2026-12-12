/**
 * The shipped c4-dynamic mapping (spec/mappings/c4-dynamic), built for real against a small model of
 * navigation flows: a flow's steps in order, the person opening each view, the container that holds
 * the view calling the service a step (or its route, or an operation that serves it) uses, and what
 * the rule says it could not place. The engine's own behaviour is in engine.test.ts.
 */
import { describe, test, expect } from "bun:test";
import {
  applyMapping,
  loadMapping,
  type NeutralGraph,
  type NeutralLink,
  type NeutralNode
} from "../../../src/mapping/index.js";
import { MappedGraphSchema } from "../../../src/server/schemas.js";

const node = (
  id: string,
  type: string,
  name: string,
  attributes?: Record<string, unknown>,
  description?: string
): NeutralNode => ({ id, type, name, attributes, description });
let counter = 0;
const link = (source: string, predicate: string, target: string): NeutralLink => ({
  id: `l${++counter}`,
  source,
  predicate,
  target
});

/** A web app (a UX application with a spec and views) and an API (a runnable unit realizing services). */
const base = (): NeutralGraph => {
  counter = 0;
  return {
    nodes: [
      node("webapp", "ux.uxapplication", "Web app", { channel: "web" }),
      node("spec", "ux.uxspec", "Web spec"),
      node("v-cart", "ux.view", "Cart view"),
      node("v-pay", "ux.view", "Payment view"),
      node("api", "application.applicationcomponent", "Orders API", { type: "runnable-unit" }),
      node("handler", "application.applicationcomponent", "Order handler", { type: "library" }),
      node("pay-svc", "application.applicationservice", "Payment service"),
      node("cart-svc", "application.applicationservice", "Cart service"),
      node("op-pay", "api.operation", "POST /pay"),
      node("shopper", "business.businessrole", "Shopper"),
      node("r-cart", "navigation.route", "Cart route"),
      node("r-pay", "navigation.route", "Payment route"),
      node("flow", "navigation.navigationflow", "Checkout", undefined, "Cart to payment"),
      node("s2", "navigation.flowstep", "Pay", { sequence: 2, route: "r-pay", description: "Enter card and pay" }),
      node("s1", "navigation.flowstep", "Review cart", { sequence: 1, route: "r-cart" })
    ],
    links: [
      link("webapp", "aggregates", "spec"),
      link("spec", "aggregates", "v-cart"),
      link("spec", "aggregates", "v-pay"),
      link("api", "composes", "handler"),
      link("handler", "realizes", "pay-svc"),
      link("api", "realizes", "cart-svc"),
      link("r-cart", "maps-to", "v-cart"),
      link("r-pay", "maps-to", "v-pay"),
      link("v-cart", "serves", "shopper"),
      link("v-pay", "serves", "shopper"),
      link("flow", "composes", "s1"),
      link("flow", "composes", "s2"),
      link("s1", "navigates-to", "r-cart"),
      link("s2", "navigates-to", "r-pay"),
      link("op-pay", "references", "pay-svc"),
      link("op-pay", "serves", "s2")
    ]
  };
};

describe("c4-dynamic mapping", () => {
  test("is bundled and read as a scenario for each flow", async () => {
    const mapping = await loadMapping("c4-dynamic");
    expect(mapping.rules.sequences).toHaveLength(1);
    const mapped = applyMapping(mapping, base());
    expect(mapped.sequences.map((s) => s.id)).toEqual(["flow"]);
    expect(mapped.sequences[0].name).toBe("Checkout");
    expect(mapped.sequences[0].description).toBe("Cart to payment");
    expect(mapped.sequences[0].sources).toEqual(["flow"]);
  });

  test("orders steps by sequence and numbers the interactions 1..n", async () => {
    const mapped = applyMapping(await loadMapping("c4-dynamic"), base());
    const steps = mapped.sequences[0].steps;
    expect(steps.map((s) => s.sequence)).toEqual([1, 2, 3]);
    expect(steps.map((s) => [s.stepId, s.stepSequence, s.rule])).toEqual([
      ["s1", 1, "interaction.opens-view"],
      ["s2", 2, "interaction.opens-view"],
      ["s2", 2, "interaction.calls-service"]
    ]);
  });

  test("the person opens the view in the UX application that holds it, then that container calls the API", async () => {
    const mapped = applyMapping(await loadMapping("c4-dynamic"), base());
    const [one, two, three] = mapped.sequences[0].steps;
    expect([one.sourceId, one.targetId, one.label]).toEqual(["shopper", "webapp", "Review cart"]);
    expect([two.sourceId, two.targetId, two.label]).toEqual(["shopper", "webapp", "Enter card and pay"]);
    // the service is realized by a component inside the API container: the call goes to the API
    expect([three.sourceId, three.targetId, three.label]).toEqual(["webapp", "api", "Payment service"]);
    expect(three.linkIds.length).toBeGreaterThan(0);
    expect(mapped.sequences[0].participants).toEqual(["shopper", "webapp", "api"]);
    expect(mapped.fired["sequence.navigation-flow"]).toBe(1);
    expect(mapped.fired["interaction.calls-service"]).toBe(1);
  });

  test("a step or its route that uses a service calls it; one operation and one service make one arrow", async () => {
    const input = base();
    input.links.push(link("s1", "uses", "cart-svc"), link("r-pay", "uses", "pay-svc"), link("s2", "uses", "pay-svc"));
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    const calls = mapped.sequences[0].steps.filter((s) => s.rule === "interaction.calls-service");
    expect(calls.map((c) => [c.stepId, c.targetId, c.label])).toEqual([
      ["s1", "api", "Cart service"],
      ["s2", "api", "Payment service"]
    ]);
  });

  test("elements keep the ids the c4 mapping gives them", async () => {
    const input = base();
    const dynamic = applyMapping(await loadMapping("c4-dynamic"), input);
    const c4 = applyMapping(await loadMapping("c4"), input);
    const c4Ids = new Set(c4.elements.map((e) => e.id));
    for (const e of dynamic.elements.filter((x) => !x.synthetic)) expect(c4Ids.has(e.id)).toBe(true);
    for (const s of dynamic.sequences[0].steps) {
      expect(dynamic.elements.some((e) => e.id === s.sourceId)).toBe(true);
      expect(dynamic.elements.some((e) => e.id === s.targetId)).toBe(true);
    }
  });

  test("without a person, a synthetic User acts and an issue says so", async () => {
    const input = base();
    input.links = input.links.filter((l) => l.predicate !== "serves" || l.target !== "shopper");
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    const user = mapped.elements.find((e) => e.id === "person:user");
    expect(user?.synthetic).toBe(true);
    expect(user?.kind).toBe("person");
    expect(mapped.sequences[0].steps[0].sourceId).toBe("person:user");
    expect(mapped.sequences[0].issues.some((i) => i.includes("stand-in User"))).toBe(true);
  });

  test("a flow with no steps is a scenario with an issue, not dropped", async () => {
    const input = base();
    input.nodes.push(node("empty", "navigation.navigationflow", "Empty flow"));
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    const empty = mapped.sequences.find((s) => s.id === "empty");
    expect(empty?.steps).toEqual([]);
    expect(empty?.issues.some((i) => i.includes("no navigation.flowstep"))).toBe(true);
  });

  test("a call inside one container is counted, not drawn", async () => {
    const input = base();
    // a UX-application component realizes the cart service, so the call from the cart view stays in the web app
    input.nodes.push(node("store", "application.applicationcomponent", "State store", { type: "library" }));
    input.links.push(link("webapp", "aggregates", "store"), link("store", "realizes", "cart-svc"), link("s1", "uses", "cart-svc"));
    input.links = input.links.filter((l) => !(l.predicate === "realizes" && l.source === "api" && l.target === "cart-svc"));
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    const sequence = mapped.sequences[0];
    expect(sequence.steps.filter((s) => s.stepId === "s1" && s.rule === "interaction.calls-service")).toHaveLength(0);
    expect(sequence.issues.some((i) => i.includes("1 interaction(s) stay inside one container"))).toBe(true);
  });

  test("a service an external component realizes ends the call at the external system", async () => {
    const input = base();
    // the pay service now belongs to a system outside the model's own code
    input.nodes.push(node("gateway", "application.applicationcomponent", "Payment gateway", { type: "external" }));
    input.links = input.links.filter((l) => !(l.predicate === "realizes" && l.target === "pay-svc"));
    input.links.push(link("gateway", "realizes", "pay-svc"));
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    const calls = mapped.sequences[0].steps.filter((s) => s.rule === "interaction.calls-service");
    expect(calls.map((c) => [c.sourceId, c.targetId, c.label])).toEqual([["webapp", "gateway", "Payment service"]]);
    expect(mapped.elements.find((e) => e.id === "gateway")?.kind).toBe("external-system");
    expect(mapped.sequences[0].participants).toEqual(["shopper", "webapp", "gateway"]);
    expect(mapped.sequences[0].issues).toEqual([]);
  });

  test("a service realized by a component an external component composes also ends at the external system", async () => {
    const input = base();
    input.nodes.push(node("gateway", "application.applicationcomponent", "Payment gateway", { type: "external" }), node("gw-core", "application.applicationcomponent", "Gateway core", { type: "library" }));
    input.links = input.links.filter((l) => !(l.predicate === "realizes" && l.target === "pay-svc"));
    input.links.push(link("gateway", "composes", "gw-core"), link("gw-core", "realizes", "pay-svc"));
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    const calls = mapped.sequences[0].steps.filter((s) => s.rule === "interaction.calls-service");
    expect(calls.map((c) => [c.sourceId, c.targetId])).toEqual([["webapp", "gateway"]]);
  });

  test("a service no component realizes is inside the container that calls it", async () => {
    const input = base();
    input.nodes.push(node("orphan-svc", "application.applicationservice", "Orphan service"));
    input.links.push(link("s1", "uses", "orphan-svc"));
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    // two containers (web app, API) and nothing says which holds it: not a call to an Unassigned container
    expect(mapped.elements.some((e) => e.id === "container:unassigned")).toBe(true);
    const sequence = mapped.sequences[0];
    expect(sequence.steps.some((s) => s.targetId === "container:unassigned" || s.label === "Orphan service")).toBe(false);
    expect(sequence.participants).not.toContain("container:unassigned");
    expect(sequence.issues.some((i) => i.includes("1 interaction(s) stay inside one container or external-system"))).toBe(true);
    expect(sequence.issues.some((i) => i.includes("stand-in"))).toBe(false);
  });

  test("a view no UX application holds still draws the person's arrow to the stand-in", async () => {
    const input = base();
    input.nodes.push(node("v-lost", "ux.view", "Lost view"), node("r-lost", "navigation.route", "Lost route"), node("s3", "navigation.flowstep", "Lost", { sequence: 3 }));
    input.links.push(link("r-lost", "maps-to", "v-lost"), link("flow", "composes", "s3"), link("s3", "navigates-to", "r-lost"));
    const mapped = applyMapping(await loadMapping("c4-dynamic"), input);
    const open = mapped.sequences[0].steps.find((s) => s.stepId === "s3");
    expect(open?.targetId).toBe("container:unassigned");
    expect(mapped.sequences[0].issues.some((i) => i.includes("stand-in"))).toBe(true);
  });

  test("the server's response schema describes it", async () => {
    const mapping = await loadMapping("c4-dynamic");
    const mapped = applyMapping(mapping, base());
    const parsed = MappedGraphSchema.safeParse({ ...mapped, specVersion: mapping.specVersion ?? null, sourceIssues: [] });
    expect(parsed.success).toBe(true);
  });

  test("is the same for the same model in any order", async () => {
    const mapping = await loadMapping("c4-dynamic");
    const a = base();
    const b = base();
    b.nodes.reverse();
    b.links.reverse();
    expect(JSON.stringify(applyMapping(mapping, b).sequences)).toBe(JSON.stringify(applyMapping(mapping, a).sequences));
  });
});
