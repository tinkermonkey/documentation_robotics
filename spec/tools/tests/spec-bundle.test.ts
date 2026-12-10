/**
 * The DR spec as a Context Studio bundle (#1604, #1607) and the round trip check (#1704).
 * Most tests build the bundle from this repository's own spec, so they also fail when a spec change
 * produces a bundle Context Studio would refuse.
 */
import { describe, expect, it } from "bun:test";
import path from "node:path";
import { readFileSync } from "node:fs";
import { buildSpecBundle } from "../src/lib/spec-bundle.js";
import { diffBundles } from "../src/lib/bundle-diff.js";
import { attributeIdentifier, relationshipIdentifiers, slugifySpecNodeId, type RelationshipRecord } from "../src/lib/spec-reader.js";

const spec = path.resolve(import.meta.dir, "..", "..");
const { bundle } = buildSpecBundle(spec);
const manifest = JSON.parse(readFileSync(path.join(spec, "dist", "manifest.json"), "utf8"));

const rel = (source: string, predicate: string, destination: string): RelationshipRecord => ({
  sourceSpecNodeId: source,
  destinationSpecNodeId: destination,
  predicate,
  title: "",
  description: null,
  cardinality: null,
  strength: null,
  evidence: [],
});

describe("buildSpecBundle", () => {
  it("is a v3 bundle of the dr_spec taxonomy at the spec's version", () => {
    expect(bundle.format).toBe("context-studio-bundle");
    expect(bundle.version).toBe(3);
    expect(bundle.source).toBe("dr_spec");
    expect(bundle.revision.version).toBe(manifest.specVersion);
    expect(bundle.taxonomy.vision).toContain("Design Charter");
    expect(bundle.mappings).toEqual([]);
  });

  it("has a scheme per layer and a class per node type", () => {
    expect(bundle.schemes.map((s: any) => s.identifier)).toContain("data_model");
    expect(bundle.schemes).toHaveLength(manifest.layers.length);
    expect(bundle.classes).toHaveLength(manifest.layers.reduce((n: number, l: any) => n + l.nodeTypeCount, 0));
    const goal = bundle.classes.find((c: any) => c.identifier === "motivation_goal");
    expect(goal.scheme).toBe("motivation");
    expect(goal.external_references).toEqual([{ source: "documentation_robotics", identifier: "motivation.goal" }]);
  });

  it("has a relationship type per relationship schema, each between two classes of the bundle", () => {
    expect(bundle.properties).toHaveLength(manifest.layers.reduce((n: number, l: any) => n + l.relationshipCount, 0));
    const classes = new Set(bundle.classes.map((c: any) => c.identifier));
    const predicates = new Set(bundle.predicates.map((p: any) => p.identifier));
    const identifiers = bundle.properties.map((p: any) => p.identifier);
    expect(new Set(identifiers).size).toBe(identifiers.length);
    for (const prop of bundle.properties) {
      expect(classes.has(prop.domain)).toBe(true);
      expect(classes.has(prop.range)).toBe(true);
      expect(predicates.has(prop.predicate)).toBe(true);
      expect(prop.identifier.length).toBeLessThanOrEqual(64);
      expect([0]).toContain(prop.cardinality.min_per_source);
    }
  });

  it("carries the predicate catalog with its inverse and characteristics", () => {
    const composes = bundle.predicates.find((p: any) => p.identifier === "composes");
    expect(composes.inverse).toBe("composed-of");
    expect(composes.external_references[0].metadata.semantics).toBeDefined();
    const dependsOn = bundle.predicates.find((p: any) => p.identifier === "depends-on");
    expect(dependsOn.transitive).toBe(true);
    expect(dependsOn.functional).toBe(false);
    const sorted = bundle.predicates.map((p: any) => p.identifier);
    expect(sorted).toEqual([...sorted].sort());
  });

  it("keeps the identifiers it is given where the computed ones differ", () => {
    const first = bundle.properties[0];
    const full = first.external_references[0].identifier;
    const attr = bundle.classes.find((c: any) => c.attributes?.length);
    const kept = buildSpecBundle(spec, { identifiers: { relationships: { [full]: "kept_id" }, attributes: { [`${attr.external_references[0].identifier}.${attr.attributes[0].title}`]: "kept_attr" } } }).bundle;
    expect(kept.properties.find((p: any) => p.external_references[0].identifier === full).identifier).toBe("kept_id");
    expect(kept.classes.find((c: any) => c.identifier === attr.identifier).attributes[0].identifier).toBe("kept_attr");
  });

  it("carries a node type's standard, evidence and distinguish-from as the class's operational definition", () => {
    const instrument = bundle.classes.find((c: any) => c.identifier === "apm_metricinstrument");
    expect(instrument.standard_reference).toContain("OpenTelemetry Metrics API");
    expect(instrument.evidence_signals.length).toBeGreaterThan(0);
    expect(instrument.evidence_signals.every((e: unknown) => typeof e === "string")).toBe(true);
    const span = instrument.distinguish_from.find((d: any) => d.class === "apm_span");
    expect(span.when).toContain("Tracer.startSpan");
    const classes = new Set(bundle.classes.map((c: any) => c.identifier));
    for (const c of bundle.classes) for (const d of c.distinguish_from ?? []) {
      expect(classes.has(d.class)).toBe(true);
      expect(d.class).not.toBe(c.identifier);
      expect(Object.keys(d).sort()).toEqual(["class", "when"]);
    }
  });

  it("carries an attribute's remaining JSON Schema as `schema`, and nothing the bundle already holds", () => {
    const schemas = bundle.classes.flatMap((c: any) => (c.attributes ?? []).filter((a: any) => a.schema));
    expect(schemas.length).toBeGreaterThan(0);
    expect(schemas.some((a: any) => a.schema.items !== undefined)).toBe(true);
    expect(schemas.some((a: any) => a.schema.minimum !== undefined)).toBe(true);
    for (const a of schemas) {
      for (const held of ["type", "description"]) expect(held in a.schema).toBe(false);
      if (a.allowed_values) expect("enum" in a.schema).toBe(false);
      if (a.datatype === "date") expect("format" in a.schema).toBe(false);
    }
  });

  it("lists no gap for them", () => {
    expect(buildSpecBundle(spec).gaps.some((g) => /x-dr-|JSON Schema/.test(g))).toBe(false);
  });

  it("agrees with itself", () => {
    expect(diffBundles(bundle, JSON.parse(JSON.stringify(bundle)))).toEqual([]);
  });
});

describe("identifiers", () => {
  it("slugs a node id, snake-cases an attribute name", () => {
    expect(slugifySpecNodeId("data-model.jsonschema")).toBe("data_model_jsonschema");
    expect(attributeIdentifier("operationId")).toBe("operation_id");
    expect(attributeIdentifier("HTTPMethod")).toBe("http_method");
    expect(attributeIdentifier("x-dr-name")).toBe("x_dr_name");
  });

  it("strips the layers, and hashes a form over 64 characters or shared by two relationships", () => {
    const ids = relationshipIdentifiers([
      rel("api.operation", "delivers", "api.response"),
      rel("ux.view", "uses", "ux.view"),
      rel("data-store.view", "uses", "data-store.view"),
      rel("testing.a" + "b".repeat(40), "tests", "security.c" + "d".repeat(40)),
    ]);
    expect(ids.get("api.operation.delivers.api.response")).toBe("operation_delivers_response");
    expect(ids.get("ux.view.uses.ux.view")).toMatch(/^view_uses_view_[0-9a-f]{4}$/);
    expect(ids.get("data-store.view.uses.data-store.view")).toMatch(/^view_uses_view_[0-9a-f]{4}$/);
    expect(ids.get("ux.view.uses.ux.view")).not.toBe(ids.get("data-store.view.uses.data-store.view"));
    const long = ids.get(`testing.a${"b".repeat(40)}.tests.security.c${"d".repeat(40)}`)!;
    expect(long.length).toBe(64);
  });

  it("hashes a form another entity already holds", () => {
    const ids = relationshipIdentifiers([rel("api.operation", "delivers", "api.response")], new Set(["operation_delivers_response"]));
    expect(ids.get("api.operation.delivers.api.response")).toMatch(/^operation_delivers_response_[0-9a-f]{4}$/);
  });
});

describe("diffBundles", () => {
  it("round trips the operational definition and attribute schema, and reports a copy that lost them", () => {
    const held = JSON.parse(JSON.stringify(bundle));
    expect(diffBundles(bundle, held)).toEqual([]);
    const instrument = held.classes.find((c: any) => c.identifier === "apm_metricinstrument");
    const owner = held.classes.find((c: any) => c.attributes?.some((a: any) => a.schema));
    const attr = owner.attributes.find((a: any) => a.schema);
    delete instrument.standard_reference;
    delete instrument.evidence_signals;
    instrument.distinguish_from = instrument.distinguish_from.slice(1);
    delete attr.schema;
    const out = diffBundles(bundle, held);
    expect(out.some((l) => l.startsWith("class apm_metricinstrument standard_reference: spec "))).toBe(true);
    expect(out.some((l) => l.startsWith("class apm_metricinstrument evidence_signals: spec "))).toBe(true);
    expect(out.some((l) => l.startsWith("class apm_metricinstrument distinguish_from: spec "))).toBe(true);
    expect(out.some((l) => l.startsWith(`attribute ${owner.identifier}.${attr.identifier} schema: spec `))).toBe(true);
  });

  const base = () => JSON.parse(JSON.stringify(bundle));

  it("lists what is only on one side and what differs, with both values", () => {
    const there = base();
    there.classes = there.classes.filter((c: any) => c.identifier !== "motivation_goal");
    there.classes.find((c: any) => c.identifier === "motivation_driver").title = "Old title";
    there.properties.pop();
    there.predicates[0].inverse = null;
    const out = diffBundles(bundle, there);
    expect(out).toContain("class motivation_goal: only in the spec");
    expect(out.some((l) => l.startsWith("class motivation_driver title: spec "))).toBe(true);
    expect(out.some((l) => l.startsWith("relationship type ") && l.endsWith("only in the spec"))).toBe(true);
    expect(out.some((l) => l.startsWith(`predicate ${bundle.predicates[0].identifier} inverse:`))).toBe(true);
  });

  it("compares attributes, treating a missing required flag as false", () => {
    const there = base();
    const owner = there.classes.find((c: any) => c.attributes?.some((a: any) => !a.required));
    const attr = owner.attributes.find((a: any) => !a.required);
    attr.required = false;
    expect(diffBundles(bundle, there)).toEqual([]);
    attr.datatype = "integer";
    expect(diffBundles(bundle, there).some((l) => l.includes(`attribute ${owner.identifier}.${attr.identifier} datatype`))).toBe(true);
  });
});
