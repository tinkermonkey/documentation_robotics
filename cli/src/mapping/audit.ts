/**
 * How well a spec mapping covers the spec and the models it reads (#1400). Three questions:
 *
 *  - which DR node types and predicates does no rule name (`unmappedTypes`, `unusedPredicates`);
 *  - which rules never fire on the models given (`neverFired`), counted from the engine's own `fired`;
 *  - which element rules can never apply, because an earlier unguarded rule for the same type matches
 *    first (`unreachable`).
 *
 * This is evidence for whoever maintains the mapping, never a verdict: a type no rule names may be
 * rightly outside the reading (a test sketch is not a C4 element), and a rule that never fires on
 * these models may fire on others. Nothing here changes the mapping.
 */

import type { MappedGraph, SpecMapping } from './types.js';

export interface SpecNames {
  /** Node type ids, 'layer.type'. */
  types: Iterable<string>;
  predicates: Iterable<string>;
}

export interface MappingAudit {
  mapping: string;
  /** Node types in the spec that no rule names. */
  unmappedTypes: string[];
  /** Predicates in the spec that no rule names. */
  unusedPredicates: string[];
  /** Rules that fired on none of the graphs, with how many graphs were read. */
  neverFired: string[];
  graphs: number;
  /** Element rules shadowed by an earlier unguarded rule for the same type: the shadowed one, then the rule that wins. */
  unreachable: Array<{ rule: string; shadowedBy: string }>;
  totals: { types: number; predicates: number; rules: number };
}

/** The node types and predicates the rules name. */
export function namedBy(mapping: SpecMapping): { types: Set<string>; predicates: Set<string> } {
  const types = new Set<string>();
  const predicates = new Set<string>();
  const r = mapping.rules;
  for (const x of r.elements ?? []) types.add(x.type);
  for (const x of r.containment ?? []) {
    types.add(x.source_type);
    types.add(x.target_type);
    predicates.add(x.predicate);
    if (x.through) {
      types.add(x.through.type);
      predicates.add(x.through.predicate);
    }
  }
  for (const x of r.sequences ?? []) {
    types.add(x.scenario.type);
    types.add(x.steps.type);
    predicates.add(x.steps.predicate);
    for (const paths of [x.actor.paths, ...x.interactions.map((i) => i.to)])
      for (const path of paths)
        for (const hop of path) {
          predicates.add(hop.predicate);
          if (hop.type) types.add(hop.type);
        }
  }
  for (const x of r.placements ?? []) {
    types.add(x.source_type);
    types.add(x.target_type);
    predicates.add(x.predicate);
  }
  for (const x of r.identities ?? []) predicates.add(x.predicate);
  for (const x of r.folds ?? []) {
    predicates.add(x.predicate);
    for (const t of x.types ?? []) types.add(t);
  }
  for (const x of r.relationships ?? []) predicates.add(x.predicate);
  for (const x of r.instance_relationships ?? []) for (const p of x.predicates) predicates.add(p);
  for (const x of r.derived ?? []) {
    for (const t of x.via) types.add(t);
    predicates.add(x.from.predicate);
    predicates.add(x.to.predicate);
  }
  return { types, predicates };
}

export function auditMapping(mapping: SpecMapping, spec: SpecNames, results: readonly MappedGraph[]): MappingAudit {
  const named = namedBy(mapping);
  const types = [...spec.types].sort();
  const predicates = [...spec.predicates].sort();

  const ids = Object.values(mapping.rules)
    .flat()
    .map((r) => (r as { id: string }).id);
  const neverFired = ids.filter((id) => !results.some((m) => (m.fired[id] ?? 0) > 0));

  const unreachable: MappingAudit['unreachable'] = [];
  const winner = new Map<string, string>();
  for (const rule of mapping.rules.elements ?? []) {
    const earlier = winner.get(rule.type);
    if (earlier) unreachable.push({ rule: rule.id, shadowedBy: earlier });
    else if (!rule.when) winner.set(rule.type, rule.id);
  }

  return {
    mapping: mapping.id,
    unmappedTypes: types.filter((t) => !named.types.has(t)),
    unusedPredicates: predicates.filter((p) => !named.predicates.has(p)),
    neverFired: results.length === 0 ? [] : neverFired,
    graphs: results.length,
    unreachable,
    totals: { types: types.length, predicates: predicates.length, rules: ids.length },
  };
}

/** The audit as text, for a person or an agent. */
export function renderAudit(a: MappingAudit): string {
  const lines = [`Coverage of the ${a.mapping} mapping`];
  lines.push(
    `  node types named by a rule: ${a.totals.types - a.unmappedTypes.length} of ${a.totals.types}`,
    `  predicates named by a rule: ${a.totals.predicates - a.unusedPredicates.length} of ${a.totals.predicates}`,
    a.graphs === 0
      ? `  rules that fire: not checked (no models given)`
      : `  rules that fire on the ${a.graphs} model(s): ${a.totals.rules - a.neverFired.length} of ${a.totals.rules}`,
    `  rules that can never apply: ${a.unreachable.length}`,
  );
  const list = (title: string, items: string[]) => {
    if (items.length) lines.push('', `${title} (${items.length}):`, ...items.map((i) => `  ${i}`));
  };
  list('Node types no rule names (check each: outside the reading, or missing a rule?)', a.unmappedTypes);
  list('Predicates no rule names', a.unusedPredicates);
  list('Rules that fired on none of the models', a.neverFired);
  list('Element rules an earlier unguarded rule for the same type shadows', a.unreachable.map((u) => `${u.rule} (shadowed by ${u.shadowedBy})`));
  return lines.join('\n');
}
