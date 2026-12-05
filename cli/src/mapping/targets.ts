/**
 * Helpers that read the engine's output (types.ts) for each kind of target.
 *
 *  - Another taxonomy as the target: the mapped graph itself, as the viewer's C4
 *    diagrams use it. Nothing to convert.
 *  - DR as the target (`toDrOperations`): the elements and relationships, as the
 *    lists `model_add` and `relationship_add` take, to stage in a changeset for an
 *    agent to review. Nothing is written here, and nothing is staged until the
 *    agent decides: the output is a suggestion, as every mapping is.
 *
 * A mapping onto DR names spec ids on its target side: a kind is a node type
 * (`business.businessprocess`) and a relationship's relation is a predicate.
 */

import { toKebabCase } from '../utils/id-generator.js';
import type { MappedGraph } from './types.js';

export interface DrElementOp {
  layer: string;
  type: string;
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
  /** The id the element gets: `layer.type.kebab-name`. */
  id: string;
  /** The input nodes it was made from (the taxonomy's individuals). */
  sources: string[];
}

export interface DrRelationshipOp {
  /** Element ids (`DrElementOp.id`). */
  source: string;
  predicate: string;
  target: string;
}

export interface DrOperations {
  elements: DrElementOp[];
  relationships: DrRelationshipOp[];
  /** What could not be placed in DR, for the agent to read. */
  issues: string[];
}

/** A mapped graph whose target is the DR spec, as operations to stage. */
export function toDrOperations(mapped: MappedGraph): DrOperations {
  const issues: string[] = [];
  const elements: DrElementOp[] = [];
  const idOf = new Map<string, string>();
  const taken = new Map<string, string>();

  for (const element of mapped.elements) {
    if (element.synthetic) continue;
    if (element.instanceOf) continue; // an instance is a hosting link in DR, not an element of its own
    const [layer, ...rest] = element.kind.split('.');
    const type = rest.join('.');
    if (!layer || !type) {
      issues.push(`element ${element.id}: kind ${element.kind} is not a DR node type ('layer.type')`);
      continue;
    }
    const id = `${layer}.${type}.${toKebabCase(element.name)}`;
    const clash = taken.get(id);
    if (clash) {
      issues.push(`elements ${clash} and ${element.id} would both be ${id}: only the first is proposed`);
      idOf.set(element.id, id);
      continue;
    }
    taken.set(id, element.id);
    idOf.set(element.id, id);
    elements.push({
      layer,
      type,
      name: element.name,
      description: element.description,
      id,
      sources: element.sources,
    });
  }

  const relationships: DrRelationshipOp[] = [];
  const seen = new Set<string>();
  for (const rel of mapped.relationships) {
    const source = idOf.get(rel.sourceId);
    const target = idOf.get(rel.targetId);
    if (!source || !target) {
      issues.push(`relationship ${rel.id}: an end is not a DR element`);
      continue;
    }
    for (const predicate of rel.relations) {
      const key = `${source}|${predicate}|${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      relationships.push({ source, predicate, target });
    }
    if (rel.relations.length === 0) issues.push(`relationship ${rel.id}: its rule names no target relation, so no DR predicate`);
  }

  if (mapped.unplaced.total > 0) {
    issues.push(`${mapped.unplaced.total} input node(s) no rule placed: ${JSON.stringify(mapped.unplaced.byType)}`);
  }
  for (const id of mapped.unresolvedLinks) issues.push(`link ${id} names a node the input does not hold`);
  return { elements, relationships, issues };
}
