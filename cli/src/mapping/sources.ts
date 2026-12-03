/**
 * Helpers that build the engine's neutral graph (types.ts) from where a model
 * lives, one for each direction a mapping can run:
 *
 *  - DR as the source (`graphFromDrPayload`, `graphFromDrModel`): a DR model
 *    read by a mapping written in the spec's terms (C4 is one).
 *  - Another taxonomy as the source (`graphFromBundle`): a model in Context
 *    Studio's generic bundle form, its individuals and relationships, read by a
 *    mapping written in the taxonomy's terms (a value stream onto DR, say).
 *
 * Each says what it could not place, as a list for the caller to read. None of
 * them drops an input silently.
 *
 * A DR model under an active changeset already reads as the plan leaves it
 * (`Model` projects the staged changes), so a changeset overlay is a model loaded
 * with that changeset active, not a second code path here.
 */

import type { Model } from '../core/model.js';
import { toKebabCase } from '../utils/id-generator.js';
import type { NeutralGraph, NeutralLink, NeutralNode } from './types.js';

// ─── DR as the source ────────────────────────────────────────────────────────

/** An element as `/api/model` and the model files carry it. */
export interface DrPayloadNode {
  /** The element's UUID. */
  id: string;
  /** Its dotted id, `layer.type.name`, when it has one; derived from the name when not. */
  path?: string;
  type: string;
  layer_id: string;
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
}

export interface DrPayloadLink {
  id: string;
  /** A node's UUID or dotted id. */
  source: string;
  target: string;
  type: string;
}

export interface DrPayload {
  nodes: DrPayloadNode[];
  links: DrPayloadLink[];
}

export interface SourceGraph {
  graph: NeutralGraph;
  /** What the helper could not read, for the caller to check. */
  issues: string[];
}

/** The DR dotted id of a node: its `path`, else `layer.type.kebab-name`. */
export const dottedIdOf = (node: DrPayloadNode): string => node.path || `${node.layer_id}.${node.type}.${toKebabCase(node.name)}`;

/**
 * A DR model payload as a neutral graph. A node's type is `layer.type` and it is keyed by its
 * dotted id; a link endpoint is resolved from a UUID or a dotted id to the node's id. A link whose
 * end names no node keeps its raw endpoint, and the engine lists it in `unresolvedLinks`.
 */
export function graphFromDrPayload(payload: DrPayload): SourceGraph {
  const issues: string[] = [];
  const byEndpoint = new Map<string, string>();
  const nodes: NeutralNode[] = [];
  for (const node of payload.nodes) {
    const key = dottedIdOf(node);
    byEndpoint.set(node.id, node.id);
    byEndpoint.set(key, node.id);
    nodes.push({
      id: node.id,
      key,
      type: `${node.layer_id}.${node.type}`,
      name: node.name,
      description: node.description,
      attributes: node.attributes,
    });
  }
  const links: NeutralLink[] = payload.links.map((link) => ({
    id: link.id,
    source: byEndpoint.get(link.source) ?? link.source,
    predicate: link.type,
    target: byEndpoint.get(link.target) ?? link.target,
  }));
  const unresolved = links.filter((l) => !nodes.some((n) => n.id === l.source) || !nodes.some((n) => n.id === l.target));
  if (unresolved.length > 0) issues.push(`${unresolved.length} link(s) name an element the model doesn't hold`);
  return { graph: { nodes, links }, issues };
}

/** The model as loaded (with the active changeset projected, if one is active) as a neutral graph. */
export function graphFromDrModel(model: Model): SourceGraph {
  const nodes: DrPayloadNode[] = [];
  const nodeIdOf = new Map<string, string>();
  for (const node of model.graph.nodes.values()) {
    const uuid = node.uuid ?? node.id;
    nodeIdOf.set(node.id, uuid);
    nodes.push({
      id: uuid,
      path: node.id,
      type: node.type,
      layer_id: node.layer_id ?? node.layer,
      name: node.name,
      description: node.description,
      attributes: node.attributes,
    });
  }
  const links: DrPayloadLink[] = model.getAllEdges().map((edge) => ({
    id: edge.id,
    source: nodeIdOf.get(edge.source) ?? edge.source,
    target: nodeIdOf.get(edge.destination) ?? edge.destination,
    type: edge.predicate,
  }));
  return graphFromDrPayload({ nodes, links });
}

// ─── Another taxonomy as the source ──────────────────────────────────────────

/** The parts of a Context Studio bundle (format `context-studio-bundle`) a mapping reads. */
export interface BundleLike {
  individuals?: Array<{
    id: string;
    classes?: string[];
    title: string;
    description?: string;
    data?: Record<string, unknown>;
  }>;
  relationships?: Array<{ source: string; property: string; target: string }>;
}

/**
 * A bundle's individuals and relationships as a neutral graph. An individual's type is its first
 * class (all of them are in `attributes._classes`), its name its title, its attributes its `data`.
 * A relationship's predicate is the property's identifier. An individual with no class is not a
 * node, and a relationship that names an unknown individual is not a link: both are in `issues`.
 */
export function graphFromBundle(bundle: BundleLike): SourceGraph {
  const issues: string[] = [];
  const nodes: NeutralNode[] = [];
  const ids = new Set<string>();
  for (const individual of bundle.individuals ?? []) {
    const type = individual.classes?.[0];
    if (!type) {
      issues.push(`individual ${individual.id} has no class, so it is not read`);
      continue;
    }
    ids.add(individual.id);
    nodes.push({
      id: individual.id,
      type,
      name: individual.title,
      description: individual.description,
      attributes: { ...individual.data, _classes: individual.classes },
    });
  }
  const links: NeutralLink[] = [];
  for (const [index, rel] of (bundle.relationships ?? []).entries()) {
    if (!ids.has(rel.source) || !ids.has(rel.target)) {
      issues.push(`relationship ${rel.source} ${rel.property} ${rel.target} names an individual that is not read`);
      continue;
    }
    links.push({ id: `${rel.source}|${rel.property}|${rel.target}|${index}`, source: rel.source, predicate: rel.property, target: rel.target });
  }
  return { graph: { nodes, links }, issues };
}
