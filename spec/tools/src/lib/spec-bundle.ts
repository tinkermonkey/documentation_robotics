/**
 * The DR spec as a Context Studio bundle (v3): the taxonomy with its vision, a scheme per layer, the
 * predicate catalog, a class per node type with its attributes, and a relationship type per
 * relationship schema with its cardinality (#1604, #1607). Context Studio holds nothing specific to
 * DR, so this is the whole translation; `mappings` is left empty because each mapping travels in
 * its own bundle (mapping-context-studio.ts) and an empty section leaves a taxonomy's mappings alone.
 *
 * A node type's x-dr-standard, x-dr-evidence and x-dr-distinguish are a class's `standard_reference`,
 * `evidence_signals` and `distinguish_from` ([{class, when}]), and an attribute's remaining JSON
 * Schema (items, minimum, format...) is its `schema` (optional keys of bundle v3, context-studio#2030).
 * Anything the bundle format could not hold would be listed by `gaps`.
 */
import path from "node:path";
import {
  DR_SOURCE,
  DR_TAXONOMY_IDENTIFIER,
  DR_TAXONOMY_TITLE,
  attributeIdentifier,
  cardinalityFields,
  fullIdentifier,
  readCharter,
  readLayers,
  readManifest,
  readNodes,
  readPredicateCatalog,
  readRelationships,
  relationshipIdentifiers,
  schemeIdentifier,
  slugifySpecNodeId,
  type Json,
} from "./spec-reader.js";
import { currentSpecRevision } from "./revision.js";

const PREDICATE_KEYS = ["inverse", "category", "archimate_alignment", "semantics"] as const;

/**
 * The identifiers Context Studio already holds where they differ from the computed ones, so a
 * re-import recreates nothing: a relationship's full id ("api.operation.delivers.api.response") and
 * an attribute's "{node id}.{attribute name}" to the identifier kept for it.
 */
export interface KeptIdentifiers {
  relationships?: Record<string, string>;
  attributes?: Record<string, string>;
}

export interface BuildOptions {
  /** Identifiers to keep where the ones computed from the spec would differ (see KeptIdentifiers). */
  identifiers?: KeptIdentifiers;
  /** The repository the spec is in, for the bundle's revision; omit for none. */
  repo?: string;
}

export interface BuiltBundle {
  bundle: Json;
  /** What the bundle format can't hold, for the person running the export to see. */
  gaps: string[];
}

function predicateEntry(id: string, entry: Json): Json {
  const metadata: Json = {};
  for (const key of PREDICATE_KEYS) if (key in entry) metadata[key] = entry[key];
  const semantics: Json = entry.semantics ?? {};
  return {
    identifier: id,
    title: id,
    description: entry.description ?? null,
    inverse: entry.inverse ?? null,
    transitive: semantics.transitivity === true,
    symmetric: semantics.symmetry === true,
    reflexive: semantics.reflexivity === true,
    functional: false,
    external_references: [{ source: DR_SOURCE, identifier: id, metadata }],
  };
}

const byIdentifier = (a: Json, b: Json) => (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0);

export function buildSpecBundle(spec: string, options: BuildOptions = {}): BuiltBundle {
  const { specVersion } = readManifest(spec);
  const { vision, summary } = readCharter(spec);
  const layers = readLayers(spec);
  const nodes = readNodes(spec);
  const relationships = readRelationships(spec);
  const catalog = readPredicateCatalog(spec);

  const layerIds = new Set(layers.map((l) => l.id));
  const slugs = new Map<string, string>();
  for (const node of nodes) {
    if (!layerIds.has(node.layerId)) throw new Error(`Node schema '${node.specNodeId}' references layer '${node.layerId}', which is not in spec/dist/manifest.json`);
    const slug = slugifySpecNodeId(node.specNodeId);
    const clash = [...slugs].find(([, s]) => s === slug);
    if (clash) throw new Error(`Node schema identifiers collide after slugification: ${clash[0]} and ${node.specNodeId} are both '${slug}'`);
    slugs.set(node.specNodeId, slug);
  }

  const computed = relationshipIdentifiers(relationships, new Set([...slugs.values(), ...layers.map((l) => schemeIdentifier(l.id)), DR_TAXONOMY_IDENTIFIER]));
  const kept = options.identifiers?.relationships ?? {};
  const keptAttributes = options.identifiers?.attributes ?? {};
  const used = new Set<string>();
  const propertyIdentifier = (id: string): string => {
    const identifier = kept[id] ?? computed.get(id)!;
    if (used.has(identifier)) throw new Error(`Relationship '${id}': identifier '${identifier}' is already another relationship's`);
    used.add(identifier);
    return identifier;
  };

  const gaps: string[] = [];
  const classes = nodes.map((node) => {
    const attributes = node.attributes.map((attr) => ({
      identifier: keptAttributes[`${node.specNodeId}.${attr.name}`] ?? attributeIdentifier(attr.name),
      title: attr.name,
      datatype: attr.datatype,
      description: attr.description,
      ...(attr.required ? { required: true } : {}),
      ...(attr.allowedValues?.length ? { allowed_values: attr.allowedValues } : {}),
      ...(attr.schema ? { schema: attr.schema } : {}),
    }));
    const distinguish = node.distinguish.map((d) => {
      const other = slugs.get(d.specNodeId);
      if (!other) throw new Error(`Node schema ${node.specNodeId}: x-dr-distinguish names '${d.specNodeId}', which has no node schema`);
      if (other === slugs.get(node.specNodeId)) throw new Error(`Node schema ${node.specNodeId}: x-dr-distinguish names the node type itself`);
      return { class: other, when: d.when };
    });
    const identifiers = attributes.map((a) => a.identifier);
    const clash = identifiers.find((id, i) => identifiers.indexOf(id) !== i);
    if (clash) throw new Error(`Node schema ${node.specNodeId}: two attributes have the identifier '${clash}'`);
    return {
      identifier: slugs.get(node.specNodeId)!,
      scheme: schemeIdentifier(node.layerId),
      title: node.title,
      description: node.description,
      derived: false,
      constraints: {},
      external_references: [{ source: DR_SOURCE, identifier: node.specNodeId }],
      ...(node.standard ? { standard_reference: node.standard } : {}),
      ...(node.evidence.length ? { evidence_signals: node.evidence } : {}),
      ...(distinguish.length ? { distinguish_from: distinguish } : {}),
      ...(attributes.length ? { attributes } : {}),
    };
  });

  const properties = relationships.map((rel) => {
    const id = fullIdentifier(rel);
    const domain = slugs.get(rel.sourceSpecNodeId);
    const range = slugs.get(rel.destinationSpecNodeId);
    if (!domain) throw new Error(`Relationship '${id}' references source node type '${rel.sourceSpecNodeId}', which has no node schema`);
    if (!range) throw new Error(`Relationship '${id}' references destination node type '${rel.destinationSpecNodeId}', which has no node schema`);
    if (!(rel.predicate in catalog)) throw new Error(`Relationship '${id}' uses predicate '${rel.predicate}', which is not in the predicate catalog`);
    const metadata: Json = {};
    if (rel.strength !== null) metadata.strength = rel.strength;
    if (rel.evidence.length) metadata.evidence = rel.evidence;
    return {
      identifier: propertyIdentifier(id),
      title: `${rel.sourceSpecNodeId} ${rel.predicate} ${rel.destinationSpecNodeId}`,
      description: rel.description,
      predicate: rel.predicate,
      domain,
      range,
      derived: false,
      cardinality: cardinalityFields(rel.cardinality),
      hierarchy: false,
      symmetric: false,
      constraints: {},
      external_references: [{ source: DR_SOURCE, identifier: id, ...(Object.keys(metadata).length ? { metadata } : {}) }],
    };
  });

  const revision = currentSpecRevision(options.repo ?? path.dirname(path.resolve(spec)));
  if (revision.dirty.length) gaps.push(`The spec has uncommitted changes (${revision.dirty.length} files), so the bundle's revision names no commit.`);
  const bundle: Json = {
    format: "context-studio-bundle",
    version: 3,
    source: DR_TAXONOMY_IDENTIFIER,
    revision: {
      ...(revision.repo ? { repo: revision.repo } : {}),
      ...(revision.commit && !revision.dirty.length ? { commit: revision.commit } : {}),
      version: specVersion,
    },
    taxonomy: {
      identifier: DR_TAXONOMY_IDENTIFIER,
      title: DR_TAXONOMY_TITLE,
      description: summary ?? `Documentation Robotics architecture ontology (spec version ${specVersion})`,
      vision,
    },
    schemes: layers
      .map((layer) => ({
        identifier: schemeIdentifier(layer.id),
        title: layer.name,
        description: layer.description ?? `DR spec layer '${layer.id}': ${layer.nodeTypeCount} node types, ${layer.relationshipCount} relationship types`,
      }))
      .sort(byIdentifier),
    predicates: Object.entries(catalog).map(([id, entry]) => predicateEntry(id, entry)),
    classes: classes.sort(byIdentifier),
    properties: properties.sort(byIdentifier),
    mappings: [],
  };
  return { bundle, gaps };
}
