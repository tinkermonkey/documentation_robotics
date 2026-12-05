/**
 * A DR model as a Context Studio dataset bundle (bundle v3 with a `dataset`; #1609).
 *
 * The bundle is the spec's schema (the same bundle `spec-bundle.ts` builds, so a planner sees the
 * taxonomy unchanged) plus one individual per model element and one relationship per
 * `relationships.yaml` entry, named by the spec bundle's identifiers: an element is an individual of
 * its node type's class and keeps its DR path as its id, a relationship is the relationship type
 * `{source type}.{predicate}.{destination type}`. Each individual also carries a
 * `documentation_robotics` external reference with its path, so DR's own identity survives.
 *
 * Nothing is fabricated and nothing is dropped silently: an element or relationship that doesn't
 * resolve against the spec (an unknown type, an endpoint that is not an element, a self loop, a
 * second element with a class's title) is left out and listed with the reason.
 */
import path from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { DR_SOURCE, fullIdentifier, slugifySpecNodeId, type Json } from "./spec-reader.js";
import { buildSpecBundle, type KeptIdentifiers } from "./spec-bundle.js";
import { git, originUrl } from "./revision.js";

export interface ModelElement {
  path: string;
  spec_node_id: string;
  name: string;
  description?: string | null;
  layer_id?: string;
  attributes?: Json;
  source_reference?: Json;
}

export interface ModelRelationship {
  source: string;
  target: string;
  predicate: string;
}

export interface Skipped {
  kind: "element" | "relationship";
  key: string;
  reason: string;
}

export interface DatasetOptions {
  /** The dataset's identifier; its title is the identifier as words. */
  dataset: string;
  identifiers?: KeptIdentifiers;
}

export interface BuiltDataset {
  bundle: Json;
  skipped: Skipped[];
  gaps: string[];
}

/** The layer directories of a model (`01_motivation`, ...): `landings/` and the manifest are not elements. */
export function readModel(modelDir: string): { elements: ModelElement[]; relationships: ModelRelationship[]; project: Json } {
  if (!existsSync(modelDir)) throw new Error(`Model directory not found: ${modelDir}`);
  const elements: ModelElement[] = [];
  for (const layer of readdirSync(modelDir, { withFileTypes: true }).filter((d) => d.isDirectory() && /^\d\d_/.test(d.name)).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    for (const file of readdirSync(path.join(modelDir, layer.name)).filter((f) => f.endsWith(".yaml")).sort()) {
      const data = parse(readFileSync(path.join(modelDir, layer.name, file), "utf8")) ?? {};
      for (const element of Object.values<ModelElement>(data)) elements.push(element);
    }
  }
  const relationshipsFile = path.join(modelDir, "relationships.yaml");
  const relationships = existsSync(relationshipsFile) ? ((parse(readFileSync(relationshipsFile, "utf8")) ?? []) as ModelRelationship[]) : [];
  const manifestFile = path.join(modelDir, "manifest.yaml");
  const manifest = existsSync(manifestFile) ? (parse(readFileSync(manifestFile, "utf8")) ?? {}) : {};
  return { elements, relationships, project: manifest.project ?? {} };
}

const titleCase = (identifier: string) => identifier.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export function buildDatasetBundle(spec: string, modelDir: string, options: DatasetOptions): BuiltDataset {
  const { bundle: base, gaps } = buildSpecBundle(spec, { identifiers: options.identifiers });
  const { elements, relationships, project } = readModel(modelDir);

  const classBySpecNode = new Map<string, string>(base.classes.map((c: Json) => [c.external_references[0].identifier, c.identifier]));
  const typeByTriple = new Map<string, string>(base.properties.map((p: Json) => [p.external_references[0].identifier, p.identifier]));

  const skipped: Skipped[] = [];
  const individuals: Json[] = [];
  const specNodeByPath = new Map<string, string>();
  const seenTitle = new Set<string>();
  for (const element of elements) {
    const key = element?.path ?? "<unknown>";
    const missing = ["path", "spec_node_id", "name"].filter((f) => !(element as Json)?.[f]);
    if (missing.length) {
      skipped.push({ kind: "element", key, reason: `missing ${missing.join(", ")}` });
      continue;
    }
    const cls = classBySpecNode.get(element.spec_node_id);
    if (!cls) {
      skipped.push({ kind: "element", key, reason: `the spec has no node type '${element.spec_node_id}'` });
      continue;
    }
    const titleKey = `${cls}\u0000${element.name}`;
    if (seenTitle.has(titleKey)) {
      skipped.push({ kind: "element", key, reason: `another ${cls} is already titled '${element.name}'` });
      continue;
    }
    seenTitle.add(titleKey);
    const data: Json = {};
    if (element.attributes && Object.keys(element.attributes).length) data.attributes = element.attributes;
    if (element.source_reference && Object.keys(element.source_reference).length) data.source_reference = element.source_reference;
    individuals.push({
      id: element.path,
      classes: [cls],
      title: element.name,
      description: element.description || null,
      data,
      external_references: [{ source: DR_SOURCE, identifier: element.path }],
    });
    specNodeByPath.set(element.path, element.spec_node_id);
  }

  const edges: Json[] = [];
  const seenEdge = new Set<string>();
  for (const rel of relationships) {
    const key = `${rel?.source} ${rel?.predicate} ${rel?.target}`;
    if (!rel?.source || !rel.target || !rel.predicate) {
      skipped.push({ kind: "relationship", key, reason: "missing source, target or predicate" });
      continue;
    }
    if (rel.source === rel.target) {
      skipped.push({ kind: "relationship", key, reason: "a relationship from an element to itself" });
      continue;
    }
    const source = specNodeByPath.get(rel.source);
    const target = specNodeByPath.get(rel.target);
    if (!source || !target) {
      skipped.push({ kind: "relationship", key, reason: `${!source ? `source '${rel.source}'` : `target '${rel.target}'`} is not an element of the model` });
      continue;
    }
    const type = typeByTriple.get(`${source}.${rel.predicate}.${target}`);
    if (!type) {
      skipped.push({ kind: "relationship", key, reason: `the spec has no relationship '${source}.${rel.predicate}.${target}'` });
      continue;
    }
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    edges.push({ source: rel.source, property: type, target: rel.target, attributes: {} });
  }

  const head = git(path.dirname(path.resolve(modelDir)), "rev-parse", "HEAD");
  const repo = originUrl(path.dirname(path.resolve(modelDir)));
  const bundle: Json = {
    ...base,
    revision: { ...(repo ? { repo } : {}), ...(head.ok ? { commit: head.out } : {}), ...(project.version ? { version: String(project.version) } : {}) },
    individuals: individuals.sort((a, b) => (a.id < b.id ? -1 : 1)),
    relationships: edges.sort((a, b) => `${a.source} ${a.property} ${a.target}`.localeCompare(`${b.source} ${b.property} ${b.target}`)),
    dataset: { identifier: options.dataset, title: titleCase(options.dataset) },
  };
  if (!Object.keys(bundle.revision).length) delete bundle.revision;
  return { bundle, skipped, gaps };
}
