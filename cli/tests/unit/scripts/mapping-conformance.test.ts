/**
 * Spec mappings (spec/mappings/{id}/{id}.mapping.json): the format, the C4 mapping, and the
 * conformance check that keeps a mapping in step with the spec (spec/scripts/lib/mapping-conformance.ts).
 */

import { describe, it, expect } from "bun:test";
import { readFileSync, readdirSync } from "fs";
import { join, resolve } from "path";
import Ajv from "ajv";
import {
  buildSpecCatalog,
  checkMappingConformance,
  type MappingLike,
  type SpecCatalog,
} from "../../../../spec/scripts/lib/mapping-conformance.js";

const SPEC_DIR = resolve(import.meta.dir, "../../../../spec");
const readJson = (...parts: string[]) => JSON.parse(readFileSync(join(SPEC_DIR, ...parts), "utf-8"));

const base = readJson("dist", "base.json");
const manifest = readJson("dist", "manifest.json");
const layers = manifest.layers.map((l: { id: string }) => readJson("dist", `${l.id}.json`));
const catalog: SpecCatalog = buildSpecCatalog(layers, base.predicates);

const c4 = (): any => readJson("mappings", "c4", "c4.mapping.json");

describe("spec mapping format", () => {
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(readJson("schemas", "base", "spec-mapping.schema.json"));

  it("accepts the C4 mapping", () => {
    expect(validate(c4())).toBe(true);
  });

  it("refuses a rule kind it doesn't define and a rule without an id", () => {
    const withoutId = c4();
    delete withoutId.rules.folds[0].id;
    expect(validate(withoutId)).toBe(false);

    const extra = c4();
    extra.rules.folds[0].colour = "red";
    expect(validate(extra)).toBe(false);
  });

  it("takes the SSSOM curation fields on a rule and refuses a confidence outside 0..1", () => {
    const ok = c4();
    ok.rules.elements[0].curation = {
      justification: "semapv:ManualMappingCuration",
      confidence: 0.8,
      author: "a",
      reviewer: "b",
      date: "2026-12-03",
      comment: "c",
    };
    ok.rules.elements[0].match = "skos:closeMatch";
    expect(validate(ok)).toBe(true);

    const bad = c4();
    bad.rules.elements[0].curation = { confidence: 1.5 };
    expect(validate(bad)).toBe(false);
  });
});

describe("the C4 mapping", () => {
  it("conforms to the spec", () => {
    expect(checkMappingConformance(c4() as MappingLike, catalog)).toEqual([]);
  });

  it("is the viewer's rules: its kinds, the ux components and their containment", () => {
    const m = c4();
    expect(Object.keys(m.rules)).toEqual(["elements", "identities", "containment", "folds", "relationships", "derived"]);
    const elementTypes = m.rules.elements.map((r: any) => `${r.type}>${r.kind}`);
    for (const type of ["ux.view", "ux.subview", "ux.librarycomponent"]) {
      expect(elementTypes).toContain(`${type}>component`);
    }
    const containment = m.rules.containment.map((r: any) => `${r.source_type} ${r.predicate} ${r.target_type} ${r.mode}`);
    expect(containment).toContain("ux.librarycomponent composes ux.librarycomponent strict");
    expect(containment).toContain("ux.view composes ux.subview shared");
    expect(m.options.fold_depth).toBe(2);
  });

  it("keeps the first-match order of guarded element rules before the unguarded one for their type", () => {
    const rules = c4().rules.elements as Array<{ type: string; when?: unknown }>;
    const firstUnguarded = new Map<string, number>();
    rules.forEach((r, i) => {
      if (!r.when && !firstUnguarded.has(r.type)) firstUnguarded.set(r.type, i);
    });
    rules.forEach((r, i) => {
      if (r.when) expect(firstUnguarded.get(r.type) ?? Infinity).toBeGreaterThan(i);
    });
  });

  it("is compiled into spec/dist/mappings with the spec version", () => {
    const index = readJson("dist", "mappings", "manifest.json");
    expect(index.specVersion).toBe(readFileSync(join(SPEC_DIR, "VERSION"), "utf-8").trim());
    expect(index.mappings.map((m: any) => m.id)).toContain("c4");
    const compiled = readJson("dist", "mappings", "c4.json");
    expect(compiled.specVersion).toBe(index.specVersion);
    expect(compiled.rules).toEqual(c4().rules);
  });

  it("has a compiled copy for every mapping source directory that holds a mapping", () => {
    const sources = readdirSync(join(SPEC_DIR, "mappings")).filter((d) => {
      try {
        return readdirSync(join(SPEC_DIR, "mappings", d)).includes(`${d}.mapping.json`);
      } catch {
        return false;
      }
    });
    const compiled = readdirSync(join(SPEC_DIR, "dist", "mappings")).filter((f) => f !== "manifest.json");
    expect(compiled.sort()).toEqual(sources.map((d) => `${d}.json`).sort());
  });
});

describe("the conformance check", () => {
  const problemsAfter = (change: (m: any) => void) => {
    const m = c4();
    change(m);
    return checkMappingConformance(m as MappingLike, catalog);
  };

  it("fails a rule whose node type the spec doesn't have", () => {
    const problems = problemsAfter((m) => (m.rules.elements[0].type = "product.nosuchtype"));
    expect(problems).toEqual([expect.stringContaining("the spec has no node type product.nosuchtype")]);
    expect(problems[0]).toContain("element.product-persona");
  });

  it("fails a rule whose predicate the spec doesn't have", () => {
    expect(problemsAfter((m) => (m.rules.folds[0].predicate = "frobnicates"))).toEqual([
      expect.stringContaining("the spec has no predicate frobnicates"),
    ]);
    expect(problemsAfter((m) => (m.rules.derived[0].to.predicate = "frobnicates"))).toEqual([
      expect.stringContaining("the spec has no predicate frobnicates"),
    ]);
  });

  it("fails a containment rule for a relationship the spec doesn't define", () => {
    const problems = problemsAfter((m) => (m.rules.containment[0].predicate = "tests"));
    expect(problems).toEqual([expect.stringContaining("the spec has no relationship")]);
  });

  it("fails a guard on an attribute the type doesn't have, and a guard value outside its allowed values", () => {
    const guarded = (m: any) => m.rules.elements.find((r: any) => r.when);
    expect(problemsAfter((m) => (guarded(m).when.attribute = "nosuchattribute"))).toEqual([
      expect.stringContaining("has no attribute nosuchattribute to test"),
    ]);
    const problems = problemsAfter((m) => (guarded(m).when.in = ["human", "alien"]));
    expect(problems).toEqual([expect.stringContaining("is never 'alien'")]);
    expect(problems[0]).toContain("allowed: ");
  });

  it("fails a technology line taken from an attribute the type doesn't have", () => {
    const problems = problemsAfter((m) => {
      m.rules.elements.find((r: any) => r.technology_from).technology_from = "nosuchattribute";
    });
    expect(problems).toEqual([expect.stringContaining("to take the technology line from")]);
  });

  it("fails a target kind, relation or shape the mapping doesn't declare, and a repeated rule id", () => {
    expect(problemsAfter((m) => (m.rules.elements[0].kind = "deployment-node"))).toEqual([
      expect.stringContaining("target kind deployment-node is not declared"),
    ]);
    expect(problemsAfter((m) => (m.rules.relationships[0].relation = "owns"))).toEqual([
      expect.stringContaining("target relation owns is not declared"),
    ]);
    expect(problemsAfter((m) => (m.rules.elements.find((r: any) => r.shape).shape = "cylinder"))).toEqual([
      expect.stringContaining("shape cylinder is not declared"),
    ]);
    expect(problemsAfter((m) => (m.rules.folds[1].id = m.rules.folds[0].id))).toEqual([
      expect.stringContaining("the id is used by more than one rule"),
    ]);
    expect(problemsAfter((m) => (m.options.merge_by_name = ["person", "stakeholder"]))).toEqual([
      expect.stringContaining("target kind stakeholder is not declared"),
    ]);
  });

  it("catches a spec change that orphans a rule: the same mapping against a spec without the type", () => {
    const withoutUxView: SpecCatalog = {
      ...catalog,
      types: new Map([...catalog.types].filter(([type]) => type !== "ux.view")),
    };
    const problems = checkMappingConformance(c4() as MappingLike, withoutUxView);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((p) => p.includes("ux.view"))).toBe(true);
  });
});

describe("a mapping the other way round (a taxonomy onto the spec)", () => {
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(readJson("schemas", "base", "spec-mapping.schema.json"));
  const reverse = (): any => ({
    format: "dr-spec-mapping",
    version: 1,
    id: "value-stream",
    title: "Value stream onto DR",
    source: { vocabulary: "value-stream" },
    target: {
      vocabulary: "dr-spec",
      kinds: [{ id: "business.businessprocess", title: "Business process" }],
      relations: [{ id: "realizes", title: "realizes" }],
    },
    rules: {
      elements: [{ id: "element.stage", type: "vs.stage", kind: "business.businessprocess" }],
      relationships: [{ id: "relationship.delivers", predicate: "vs.delivers", direction: "keep", relation: "realizes" }],
    },
  });

  it("is a valid mapping whose source rules name the taxonomy, not the spec", () => {
    expect(validate(reverse())).toBe(true);
    expect(checkMappingConformance(reverse() as MappingLike, catalog)).toEqual([]);
  });

  it("checks the target's kinds and relations against the spec instead", () => {
    const bad = reverse();
    bad.target.kinds[0].id = "business.nothing";
    bad.rules.elements[0].kind = "business.nothing";
    bad.target.relations[0].id = "not-a-predicate";
    bad.rules.relationships[0].relation = "not-a-predicate";
    const problems = checkMappingConformance(bad as MappingLike, catalog);
    expect(problems).toEqual([
      expect.stringContaining("the spec has no node type business.nothing"),
      expect.stringContaining("the spec has no predicate not-a-predicate"),
    ]);
  });
});

describe("placements and environments", () => {
  const fixture = (): any =>
    JSON.parse(readFileSync(resolve(import.meta.dir, "../../fixtures/mapping/deployment.mapping.json"), "utf-8"));
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(readJson("schemas", "base", "spec-mapping.schema.json"));
  // The spec change that gives technology.node an environment attribute is proposed separately, so the
  // catalog here carries it: the check is of the mapping, not of the spec as it is today.
  const withEnvironment: SpecCatalog = {
    ...catalog,
    types: new Map([...catalog.types, ["technology.node", new Map([...catalog.types.get("technology.node")!, ["environment", {}]])]]),
  };

  it("accepts a placement rule and environments, and conforms when the spec has the pieces", () => {
    expect(validate(fixture())).toBe(true);
    expect(checkMappingConformance(fixture() as MappingLike, withEnvironment)).toEqual([]);
  });

  it("refuses a placement rule missing a field, with a field it doesn't define, or beside a root", () => {
    const missing = fixture();
    delete missing.rules.placements[0].host;
    expect(validate(missing)).toBe(false);
    const extra = fixture();
    extra.rules.placements[0].count = 3;
    expect(validate(extra)).toBe(false);
    const both = fixture();
    both.structure.root = { kind: "deployment-environment", id: "system", name: "System" };
    expect(validate(both)).toBe(false);
  });

  it("names the rule when the spec has no such hosting relationship, or a kind isn't declared", () => {
    const m = fixture();
    m.rules.placements[0].predicate = "composes";
    m.rules.placements[0].kind = "nowhere";
    const problems = checkMappingConformance(m as MappingLike, withEnvironment);
    expect(problems.some((p) => p.includes("placement.container-on-node") && p.includes("the spec has no relationship"))).toBe(true);
    expect(problems.some((p) => p.includes("target kind nowhere is not declared"))).toBe(true);
  });

  it("accepts an instance_relationships rule, and names it when a field is missing, unknown or undeclared", () => {
    const rule = { id: "instance-relationship.uses", predicates: ["depends-on"], direction: "keep", of_kind: "container", connected_by: "connects" };
    const m = fixture();
    m.target.relations = [...(m.target.relations ?? []), { id: "connects", title: "connects" }];
    m.rules.instance_relationships = [rule];
    expect(validate(m)).toBe(true);
    expect(checkMappingConformance(m as MappingLike, withEnvironment)).toEqual([]);

    const noPredicates: any = structuredClone(m);
    delete noPredicates.rules.instance_relationships[0].predicates;
    expect(validate(noPredicates)).toBe(false);
    const extra: any = structuredClone(m);
    extra.rules.instance_relationships[0].count = 2;
    expect(validate(extra)).toBe(false);
    const badPairs: any = structuredClone(m);
    badPairs.rules.instance_relationships[0].pairs = "some";
    expect(validate(badPairs)).toBe(false);

    const bad: any = structuredClone(m);
    Object.assign(bad.rules.instance_relationships[0], { predicates: ["nonesuch"], of_kind: "nowhere", connected_by: "gone", pairs: "all" });
    const problems = checkMappingConformance(bad as MappingLike, withEnvironment).join("\n");
    expect(problems).toContain("the spec has no predicate nonesuch");
    expect(problems).toContain("target kind nowhere is not declared");
    expect(problems).toContain("target relation gone is not declared");
    expect(problems).toContain("connected_by has no effect with pairs: all");
    expect(problems).toContain("no placement rule makes instances of nowhere");
  });

  it("says when none of the types behind the grouped kinds has the attribute the environments group by", () => {
    const m = fixture();
    m.structure.environments.attribute = "region";
    const problems = checkMappingConformance(m as MappingLike, withEnvironment);
    expect(problems.filter((p) => p.includes("region"))).toEqual([
      "deployment-fixture: rule structure.environments: technology.node has no attribute region to group by",
    ]);
  });

  it("lets a type without the attribute sit beside one that has it (a device goes to the unassigned root)", () => {
    const m = fixture();
    m.rules.elements.push({ id: "element.device", type: "technology.device", kind: "deployment-node" });
    expect(checkMappingConformance(m as MappingLike, withEnvironment)).toEqual([]);
  });
});
