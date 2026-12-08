/**
 * The shipped c4-deployment mapping (spec/mappings/c4-deployment), built for real against a small
 * technology-layer model: nodes and their nesting, instances of a container on each host, one
 * root per environment, and one arrow per path. The engine's own behaviour is in engine.test.ts.
 */
import { beforeAll, describe, test, expect } from "bun:test";
import {
  applyMapping,
  auditMapping,
  listMappingIds,
  loadMapping,
  type MappedGraph,
  type NeutralGraph,
  type NeutralLink,
  type NeutralNode,
  type SpecMapping
} from "../../../src/mapping/index.js";

const node = (
  id: string,
  type: string,
  name: string,
  attributes?: Record<string, unknown>
): NeutralNode => ({ id, type, name, attributes });
let counter = 0;
const link = (
  source: string,
  predicate: string,
  target: string
): NeutralLink => ({ id: `l${++counter}`, source, predicate, target });

const graph = (): NeutralGraph => {
  counter = 0;
  return {
    nodes: [
      node("cluster", "technology.node", "Production cluster", {
        nodeType: "cluster",
        environment: "production",
        zone: "eu-west-1"
      }),
      node("vm-a", "technology.node", "VM A", {
        nodeType: "virtual-machine",
        environment: "production"
      }),
      node("vm-b", "technology.node", "VM B", {
        nodeType: "virtual-machine",
        environment: "production"
      }),
      node("vm-c", "technology.node", "VM C", {
        nodeType: "virtual-machine",
        environment: "production"
      }),
      node("docker", "technology.systemsoftware", "Docker", {
        softwareType: "container-runtime"
      }),
      node("spring", "technology.systemsoftware", "Spring Boot", {
        softwareType: "library"
      }),
      node("lb", "technology.node", "Load balancer", {
        nodeType: "network-infrastructure",
        environment: "production"
      }),
      node("staging-vm", "technology.node", "Staging VM", {
        nodeType: "virtual-machine",
        environment: "staging"
      }),
      node("switch", "technology.device", "Edge switch", {
        deviceType: "network-device"
      }),
      node("laptop", "technology.device", "Laptop", {
        deviceType: "workstation"
      }),
      node("orders", "application.applicationcomponent", "Orders API", {
        type: "service-component"
      }),
      node("admin", "application.applicationcomponent", "Admin tool"),
      node("batch", "application.applicationcomponent", "Batch job"),
      node("reports", "application.applicationcomponent", "Reports"),
      node("path-lb", "technology.path", "LB to A", {
        pathType: "point-to-point"
      }),
      node("path-lb-again", "technology.path", "LB to A, admin", {
        pathType: "point-to-point"
      }),
      node("path-ab", "technology.path", "A to B", {
        pathType: "bidirectional"
      }),
      node("net", "technology.communicationnetwork", "Subnet", {
        networkType: "lan"
      })
    ],
    links: [
      link("cluster", "composes", "vm-a"),
      link("cluster", "composes", "vm-b"),
      link("cluster", "composes", "vm-c"),
      link("vm-a", "composes", "docker"),
      link("vm-a", "serves", "orders"),
      link("vm-b", "serves", "orders"),
      link("vm-c", "serves", "orders"),
      link("docker", "serves", "admin"),
      link("staging-vm", "serves", "reports"),
      link("spring", "serves", "orders"),
      // a path joins its ends, each way round in the model, and says nothing of direction
      link("path-lb", "connects", "lb"),
      link("path-lb", "connects", "vm-a"),
      link("path-lb-again", "connects", "vm-a"),
      link("path-lb-again", "connects", "lb"),
      link("path-ab", "connects", "vm-b"),
      link("path-ab", "connects", "vm-a"),
      link("net", "connects", "vm-a"),
      link("net", "connects", "vm-b"),
      link("net", "connects", "vm-c")
    ]
  };
};

describe("the c4-deployment mapping", () => {
  let mapping: SpecMapping;
  let mapped: MappedGraph;
  const byId = (id: string) => mapped.elements.find((e) => e.id === id)!;
  const instancesOf = (id: string) =>
    mapped.elements.filter((e) => e.instanceOf === id);

  // Loaded once for every test below, so they hold in any order and under --concurrent.
  beforeAll(async () => {
    mapping = await loadMapping("c4-deployment");
    mapped = applyMapping(mapping, graph());
  });

  test("is carried beside c4", async () => {
    expect(await listMappingIds()).toEqual(["c4", "c4-deployment", "c4-dynamic"]);
    expect(mapping.id).toBe("c4-deployment");
    expect(mapping.specVersion).toBeDefined();
    expect(mapped.mapping).toBe("c4-deployment");
  });

  test("reads hosts as deployment nodes and managed or appliance network gear as infrastructure nodes", () => {
    const kinds = Object.fromEntries(
      mapped.elements
        .filter((e) => !e.synthetic && !e.instanceOf)
        .map((e) => [e.id, e.kind])
    );
    expect(kinds).toEqual({
      cluster: "deployment-node",
      "vm-a": "deployment-node",
      "vm-b": "deployment-node",
      "vm-c": "deployment-node",
      docker: "deployment-node",
      lb: "infrastructure-node",
      "staging-vm": "deployment-node",
      switch: "infrastructure-node",
      laptop: "deployment-node",
      orders: "container",
      admin: "container",
      batch: "container",
      reports: "container"
    });
  });

  test("nests hosts by composition and groups the top ones under one root per environment", () => {
    expect(byId("vm-a").parentId).toBe("cluster");
    expect(byId("vm-c").parentId).toBe("cluster");
    expect(byId("docker").parentId).toBe("vm-a");
    expect(byId("cluster").parentId).toBe("environment:production");
    expect(byId("lb").parentId).toBe("environment:production");
    expect(byId("staging-vm").parentId).toBe("environment:staging");
    // no environment: the unassigned root, and an issue says so
    expect(byId("switch").parentId).toBe("environment:unassigned");
    expect(byId("laptop").parentId).toBe("environment:unassigned");
    expect(mapped.rootId).toBeNull();
    expect(mapped.rootIds).toEqual([
      "environment:production",
      "environment:staging",
      "environment:unassigned"
    ]);
    expect(byId("environment:production")).toMatchObject({
      kind: "deployment-environment",
      name: "production",
      synthetic: true,
      parentId: null
    });
    expect(mapped.issues).toEqual([
      "2 deployment node/infrastructure node(s) carry no environment, so they sit in the Unassigned deployment environment"
    ]);
  });

  test("shows the zone on the technology line", () => {
    expect(byId("cluster").technology).toBe("eu-west-1");
    expect(byId("vm-a").technology).toBeUndefined();
  });

  test("makes one instance of a container on each node that serves it", () => {
    const orders = instancesOf("orders");
    expect(orders.map((i) => i.id)).toEqual([
      "orders@vm-a",
      "orders@vm-b",
      "orders@vm-c"
    ]);
    expect(orders.map((i) => [i.kind, i.parentId, i.name])).toEqual([
      ["container-instance", "vm-a", "Orders API"],
      ["container-instance", "vm-b", "Orders API"],
      ["container-instance", "vm-c", "Orders API"]
    ]);
    expect(byId("orders").instanceCount).toBe(3);
    expect(orders.every((i) => i.rule === "placement.container-on-node")).toBe(
      true
    );
  });

  test("places a container on system software that hosts it, and leaves an unserved one without instances", () => {
    expect(instancesOf("admin").map((i) => [i.id, i.parentId, i.rule])).toEqual(
      [["admin@docker", "docker", "placement.container-on-systemsoftware"]]
    );
    expect(instancesOf("reports").map((i) => i.parentId)).toEqual([
      "staging-vm"
    ]);
    expect(instancesOf("batch")).toEqual([]);
    expect(byId("batch").instanceCount).toBeUndefined();
  });

  test("puts what runs a container without being a box on its technology line, instances included", () => {
    expect(byId("orders").technology).toBe("Spring Boot");
    expect(byId("orders@vm-b").technology).toBe("Spring Boot");
    expect(mapped.elementOf.spring).toBeUndefined();
  });

  test("draws one arrow for each pair of nodes a path joins, not one each way", () => {
    expect(mapped.relationships.map((r) => r.id).sort()).toEqual([
      "lb>vm-a",
      "vm-a>vm-b"
    ]);
    const lb = mapped.relationships.find((r) => r.id === "lb>vm-a")!;
    expect(lb.labels).toEqual({ connects: 2 }); // two paths between the pair
    expect(lb.relations).toEqual(["connects"]);
    expect(lb.derivedBy).toEqual(["derived.nodes-joined-by-a-path"]);
  });

  test("draws no arrow from a network that joins many, and none to or from an instance", () => {
    expect(mapped.relationships.some((r) => r.id.includes("vm-c"))).toBe(false);
    expect(
      mapped.relationships.some(
        (r) => r.sourceId.includes("@") || r.targetId.includes("@")
      )
    ).toBe(false);
  });

  test("is the same for the same graph in any order", () => {
    const g = graph();
    const reversed: NeutralGraph = {
      nodes: [...g.nodes].reverse(),
      links: [...g.links].reverse()
    };
    expect(JSON.stringify(applyMapping(mapping, reversed))).toBe(
      JSON.stringify(applyMapping(mapping, g))
    );
  });

  test("has no rule another shadows", async () => {
    const audit = auditMapping(mapping, { types: [], predicates: [] }, [
      mapped
    ]);
    expect(audit.unreachable).toEqual([]);
  });

  test("leaves c4 as it was: the technology-line fold and the external-system rule", async () => {
    const c4 = await loadMapping("c4");
    expect(
      c4.rules.folds?.find((f) => f.id === "fold.serves-source")?.technology
    ).toBe(true);
    expect(
      c4.rules.elements?.find(
        (e) => e.id === "element.technology-systemsoftware-product"
      )?.kind
    ).toBe("external-system");
    expect(c4.rules.placements).toBeUndefined();
    expect(c4.structure?.environments).toBeUndefined();
  });
});

describe("the c4-deployment mapping: a user-facing client", () => {
  test("is a container, drawn as an instance on the node that serves it", async () => {
    const mapped = applyMapping(await loadMapping("c4-deployment"), {
      nodes: [
        node("vite", "technology.node", "Vite dev server", { nodeType: "runtime-host", environment: "development" }),
        node("viewer", "ux.uxapplication", "Viewer SPA", { channel: "web" })
      ],
      links: [link("vite", "serves", "viewer")]
    });
    const byId = (id: string) => mapped.elements.find((e) => e.id === id)!;
    expect(byId("viewer")).toMatchObject({ kind: "container", technology: "web app", instanceCount: 1 });
    expect(byId("viewer@vite")).toMatchObject({
      kind: "container-instance",
      parentId: "vite",
      rule: "placement.uxapplication-on-node"
    });
    expect(byId("vite").parentId).toBe("environment:development");
  });
});

describe("a symmetric derived rule", () => {
  const mapping: SpecMapping = {
    format: "dr-spec-mapping",
    version: 1,
    id: "t",
    title: "T",
    source: { vocabulary: "dr-spec" },
    target: {
      vocabulary: "t",
      kinds: [{ id: "host", title: "Host" }],
      relations: [{ id: "links", title: "links" }]
    },
    rules: {
      elements: [{ id: "e.host", type: "x.host", kind: "host" }],
      derived: [
        {
          id: "d.joined",
          via: ["x.path"],
          from: { predicate: "connects", via_end: "source", kinds: ["host"] },
          to: { predicate: "connects", via_end: "source", kinds: ["host"] },
          label: "connects",
          relation: "links"
        }
      ]
    }
  };
  const g: NeutralGraph = {
    nodes: [
      node("a", "x.host", "A"),
      node("b", "x.host", "B"),
      node("c", "x.host", "C"),
      node("p", "x.path", "P")
    ],
    links: [
      { id: "1", source: "p", predicate: "connects", target: "b" },
      { id: "2", source: "p", predicate: "connects", target: "a" },
      { id: "3", source: "p", predicate: "connects", target: "c" }
    ]
  };

  test("without symmetric, a path reads both ways round", () => {
    expect(
      applyMapping(mapping, g)
        .relationships.map((r) => r.id)
        .sort()
    ).toEqual(["a>b", "a>c", "b>a", "b>c", "c>a", "c>b"]);
  });

  test("with it, each pair is one relationship from the lower id", () => {
    const symmetric = {
      ...mapping,
      rules: {
        ...mapping.rules,
        derived: [{ ...mapping.rules.derived![0]!, symmetric: true }]
      }
    };
    expect(
      applyMapping(symmetric, g)
        .relationships.map((r) => r.id)
        .sort()
    ).toEqual(["a>b", "a>c", "b>c"]);
  });
});

describe("the c4-deployment mapping: arrows between container instances", () => {
  const app = (id: string, name: string) =>
    node(id, "application.applicationcomponent", name);
  const vm = (id: string, env = "production") =>
    node(id, "technology.node", id, { nodeType: "virtual-machine", environment: env });
  const model = (): NeutralGraph => {
    counter = 0;
    return {
      nodes: [
        node("cluster", "technology.node", "Cluster", { nodeType: "cluster", environment: "production" }),
        vm("vm-a"),
        vm("vm-b"),
        vm("vm-c"), // outside the cluster, joined to nothing
        vm("vm-e"), // outside the cluster, joined to vm-c by a path
        node("lb", "technology.node", "Load balancer", { nodeType: "network-infrastructure" }),
        node("docker", "technology.systemsoftware", "Docker", { softwareType: "container-runtime" }),
        node("kiosk", "technology.device", "Kiosk", { deviceType: "workstation" }),
        node("laptop", "technology.device", "Laptop", { deviceType: "workstation" }),
        node("edge-switch", "technology.device", "Edge switch", { deviceType: "network-device" }),
        app("web", "Web"),
        app("orders", "Orders"),
        app("auth", "Auth"),
        app("admin", "Admin"),
        app("batch", "Batch"),
        app("cli", "Cli"),
        app("kiosk-app", "Kiosk app"),
        node("path-ce", "technology.path", "C to E", { pathType: "point-to-point" })
      ],
      links: [
        link("cluster", "composes", "vm-a"),
        link("cluster", "composes", "vm-b"),
        link("cluster", "composes", "lb"), // an infrastructure node nested in a deployment node
        link("vm-a", "composes", "docker"),
        link("vm-b", "composes", "kiosk"), // a device nested in a deployment node
        link("vm-a", "composes", "edge-switch"), // a network device (infrastructure) nested in one
        ...["vm-a", "vm-b", "vm-c"].flatMap((h) => [link(h, "serves", "orders"), link(h, "serves", "web")]),
        link("vm-a", "serves", "auth"),
        link("docker", "serves", "admin"),
        link("vm-e", "serves", "batch"),
        link("laptop", "serves", "cli"), // a device hosting a container
        link("kiosk", "serves", "kiosk-app"),
        link("path-ce", "connects", "vm-c"),
        link("path-ce", "connects", "vm-e"),
        link("web", "uses", "orders"),
        link("admin", "uses", "orders"),
        link("batch", "uses", "orders"),
        link("cli", "uses", "orders"),
        link("kiosk-app", "uses", "orders"),
        link("orders", "uses", "auth"),
        link("admin", "composes", "orders") // structure, not use: not drawn
      ]
    };
  };
  let mapping: SpecMapping;
  const arrows = (m: MappedGraph, rule: string) =>
    m.relationships.filter((r) => r.rules.includes(rule)).map((r) => r.id).sort();
  const uses = "instance-relationship.container-uses-container";

  beforeAll(async () => {
    mapping = await loadMapping("c4-deployment");
  });

  test("connected (the default) draws only between hosts that share a node or are joined by a path", async () => {
    const m = applyMapping(mapping, model());
    const ids = arrows(m, uses);
    expect(ids).toEqual([
      // web and orders on a, b and the vm-c outside the cluster: a and b share the cluster, c stands alone
      "web@vm-a>orders@vm-a",
      "web@vm-a>orders@vm-b",
      "web@vm-b>orders@vm-a",
      "web@vm-b>orders@vm-b",
      "web@vm-c>orders@vm-c",
      // admin sits on docker in vm-a: one node holds the other, and the cluster joins it to vm-b
      "admin@docker>orders@vm-a",
      "admin@docker>orders@vm-b",
      // batch on vm-e reaches only the orders on vm-c, which a path joins it to
      "batch@vm-e>orders@vm-c",
      // a device nested in vm-b shares the cluster; the laptop is on no node and joined to none
      "kiosk-app@kiosk>orders@vm-a",
      "kiosk-app@kiosk>orders@vm-b",
      // orders uses auth, which is on vm-a only: reached from the orders that share the cluster with it
      "orders@vm-a>auth@vm-a",
      "orders@vm-b>auth@vm-a"
    ].sort());
    expect(ids.some((id) => id.startsWith("cli@"))).toBe(false);
    // 3 x 3 would be 9 for web and orders alone
    expect(ids.filter((id) => id.startsWith("web@")).length).toBe(5);
  });

  test("an arrow is made from the link, carries its label and relation, and runs between instances", async () => {
    const m = applyMapping(mapping, model());
    const rel = m.relationships.find((r) => r.id === "batch@vm-e>orders@vm-c")!;
    expect(rel.labels).toEqual({ uses: 1 });
    expect(rel.relations).toEqual(["uses"]);
    expect(rel.derivedBy).toEqual([]);
    expect(rel.linkIds.length).toBe(1);
    const ids = new Set(m.elements.map((e) => e.id));
    for (const r of m.relationships.filter((r) => r.rules.includes(uses))) {
      expect(ids.has(r.sourceId) && ids.has(r.targetId)).toBe(true);
      expect(m.elements.find((e) => e.id === r.sourceId)!.instanceOf).toBeDefined();
    }
    expect(m.fired[uses]).toBeGreaterThan(0);
  });

  test("a use between containers is drawn once per connected pair; a node serving a container is not a use", async () => {
    const m = applyMapping(mapping, model());
    expect(arrows(m, uses)).toContain("orders@vm-a>auth@vm-a");
    expect(arrows(m, uses)).toContain("orders@vm-b>auth@vm-a");
    expect(arrows(m, uses).some((id) => id.startsWith("orders@vm-c>"))).toBe(false);
    expect(m.relationships.some((r) => r.id.startsWith("vm-a>") || r.targetId === "vm-a")).toBe(false);
    expect(m.relationships.some((r) => r.labels.composes)).toBe(false);
  });

  test("a device hosts a container, an infrastructure node nests in a deployment node, and the instances sit in them", () => {
    const m = applyMapping(mapping, model());
    const get = (id: string) => m.elements.find((e) => e.id === id)!;
    expect(get("cli@laptop").parentId).toBe("laptop");
    expect(get("laptop").kind).toBe("deployment-node");
    expect(get("lb").kind).toBe("infrastructure-node");
    expect(get("lb").parentId).toBe("cluster");
    expect(get("edge-switch").kind).toBe("infrastructure-node");
    expect(get("edge-switch").parentId).toBe("vm-a");
    expect(get("kiosk-app@kiosk").parentId).toBe("kiosk");
  });

  test("pairs: all draws every instance of the source to every instance of the target", () => {
    const all = structuredClone(mapping);
    all.rules.instance_relationships![0]!.pairs = "all";
    const ids = arrows(applyMapping(all, model()), uses);
    expect(ids.filter((id) => id.startsWith("web@")).length).toBe(9);
    expect(ids).toContain("cli@laptop>orders@vm-c");
  });

});

describe("an instance_relationships rule", () => {
  const mapping: SpecMapping = {
    format: "dr-spec-mapping",
    version: 1,
    id: "t",
    title: "T",
    source: { vocabulary: "dr-spec" },
    target: {
      vocabulary: "t",
      kinds: [
        { id: "host", title: "Host" },
        { id: "thing", title: "Thing" },
        { id: "inst", title: "Instance" }
      ],
      relations: [{ id: "joins", title: "joins" }, { id: "calls", title: "calls" }]
    },
    rules: {
      elements: [
        { id: "e.host", type: "x.host", kind: "host" },
        { id: "e.thing", type: "x.thing", kind: "thing" }
      ],
      containment: [
        { id: "c.host", predicate: "composes", source_type: "x.host", target_type: "x.host", parent: "source", mode: "strict", parent_kind: "host", child_kind: "host" }
      ],
      placements: [
        { id: "p.on", predicate: "serves", source_type: "x.host", target_type: "x.thing", host: "source", of_kind: "thing", host_kind: "host", kind: "inst" }
      ],
      derived: [
        { id: "d.joined", via: ["x.path"], from: { predicate: "connects", via_end: "source", kinds: ["host"] }, to: { predicate: "connects", via_end: "source", kinds: ["host"] }, label: "joins", relation: "joins", symmetric: true }
      ],
      instance_relationships: [
        { id: "ir.calls", predicates: ["calls"], direction: "keep", of_kind: "thing", relation: "calls", connected_by: "joins" }
      ]
    }
  };
  const base = (): NeutralGraph => ({
    nodes: [
      node("outer", "x.host", "Outer"),
      node("h1", "x.host", "H1"),
      node("h2", "x.host", "H2"),
      node("far", "x.host", "Far"),
      node("a", "x.thing", "A"),
      node("b", "x.thing", "B"),
      node("p", "x.path", "P")
    ],
    links: [
      { id: "1", source: "outer", predicate: "composes", target: "h1" },
      { id: "2", source: "outer", predicate: "composes", target: "h2" },
      ...["h1", "h2", "far"].flatMap((h, i) => [
        { id: `a${i}`, source: h, predicate: "serves", target: "a" },
        { id: `b${i}`, source: h, predicate: "serves", target: "b" }
      ]),
      { id: "call", source: "a", predicate: "calls", target: "b" }
    ]
  });
  const ids = (m: MappedGraph) => m.relationships.map((r) => r.id).filter((id) => id.includes("@")).sort();

  test("defaults to connected: a shared containing node joins, a lone host does not", () => {
    expect(ids(applyMapping(mapping, base()))).toEqual(["a@h1>b@h1", "a@h1>b@h2", "a@h2>b@h1", "a@h2>b@h2", "a@far>b@far"].sort());
  });

  test("a path between hosts joins them, in either direction", () => {
    const g = base();
    g.links.push({ id: "pa", source: "p", predicate: "connects", target: "far" }, { id: "pb", source: "p", predicate: "connects", target: "h1" });
    expect(ids(applyMapping(mapping, g))).toEqual(
      ["a@h1>b@h1", "a@h1>b@h2", "a@h2>b@h1", "a@h2>b@h2", "a@far>b@far", "a@far>b@h1", "a@h1>b@far"].sort()
    );
  });

  test("a path to the containing node joins what sits inside it", () => {
    const g = base();
    g.links.push({ id: "pa", source: "p", predicate: "connects", target: "far" }, { id: "pb", source: "p", predicate: "connects", target: "outer" });
    const out = ids(applyMapping(mapping, g));
    expect(out).toContain("a@far>b@h2");
    expect(out).toContain("a@h2>b@far");
  });

  test("without connected_by only a shared node connects, and pairs: all ignores hosts", () => {
    const g = base();
    g.links.push({ id: "pa", source: "p", predicate: "connects", target: "far" }, { id: "pb", source: "p", predicate: "connects", target: "h1" });
    const without = structuredClone(mapping);
    delete without.rules.instance_relationships![0]!.connected_by;
    expect(ids(applyMapping(without, g))).toHaveLength(5);
    const all = structuredClone(mapping);
    all.rules.instance_relationships![0]!.pairs = "all";
    expect(ids(applyMapping(all, g))).toHaveLength(9);
  });

  test("flip runs the arrow the other way, with the rule's label, for several predicates", () => {
    const flipped = structuredClone(mapping);
    Object.assign(flipped.rules.instance_relationships![0]!, { predicates: ["calls", "feeds"], direction: "flip", label: "uses", pairs: "all" });
    const g = base();
    g.links.push({ id: "f", source: "b", predicate: "feeds", target: "a" });
    const m = applyMapping(flipped, g);
    expect(ids(m)).toContain("b@h1>a@h2");
    expect(ids(m)).toContain("a@h2>b@h1");
    expect(m.relationships.find((r) => r.id === "b@h1>a@h2")!.labels).toEqual({ uses: 1 });
  });

  test("a thing without instances draws nothing, and a link between other kinds is not read", () => {
    const g = base();
    g.nodes.push(node("c", "x.thing", "C"));
    g.links.push({ id: "c1", source: "a", predicate: "calls", target: "c" }, { id: "c2", source: "h1", predicate: "calls", target: "h2" });
    expect(ids(applyMapping(mapping, g))).toHaveLength(5);
  });

  test("is the same in any order, and fires once for each link read", () => {
    const g = base();
    const reversed = { nodes: [...g.nodes].reverse(), links: [...g.links].reverse() };
    expect(JSON.stringify(applyMapping(mapping, reversed))).toBe(JSON.stringify(applyMapping(mapping, g)));
    expect(applyMapping(mapping, g).fired["ir.calls"]).toBe(5);
  });
});
