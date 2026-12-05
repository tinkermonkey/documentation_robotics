/**
 * The shipped c4-deployment mapping (spec/mappings/c4-deployment), built for real against a small
 * technology-layer model: nodes and their nesting, instances of a container on each host, one
 * root per environment, and one arrow per path. The engine's own behaviour is in engine.test.ts.
 */
import { describe, test, expect } from "bun:test";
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

  test("is carried beside c4", async () => {
    expect(await listMappingIds()).toEqual(["c4", "c4-deployment"]);
    mapping = await loadMapping("c4-deployment");
    mapped = applyMapping(mapping, graph());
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
