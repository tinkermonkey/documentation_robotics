/**
 * Does a spec mapping still agree with the spec? (spec/mappings/{id}/{id}.mapping.json)
 *
 * A mapping names DR spec ids: node types ('layer.type'), predicates, the attributes of a node
 * type and the values a guard tests. The spec moves on its own (types are added, predicates
 * renamed, an enum loses a value), so build-spec.ts runs this on every build and fails one whose
 * spec orphans a rule. A problem says which rule and what the spec no longer has.
 *
 * Also checked: the mapping is consistent with itself. Rule ids are unique, and every target kind,
 * shape and relation a rule uses is declared in `target`.
 *
 * Depends on nothing but this file's own types, so spec/scripts, cli/scripts and the tests can all
 * import it.
 */

/** What the compiled spec defines, as far as a mapping can name it. */
export interface SpecCatalog {
  /** Node type id ('layer.type') → its attributes. */
  types: ReadonlyMap<string, ReadonlyMap<string, AttributeInfo>>;
  predicates: ReadonlySet<string>;
  /** `sourceType|predicate|targetType` for every relationship schema. */
  relationships: ReadonlySet<string>;
}

export interface AttributeInfo {
  /** The attribute's allowed values, when its schema lists them. */
  values?: readonly string[];
}

interface LayerLike {
  layer: { id: string };
  nodeSchemas: Record<string, unknown>;
  relationshipSchemas: Record<
    string,
    { source_spec_node_id: string; destination_spec_node_id: string; predicate: string }
  >;
}

/** The catalog of the compiled layer files and the predicate catalog. */
export function buildSpecCatalog(layers: readonly LayerLike[], predicates: Record<string, unknown>): SpecCatalog {
  const types = new Map<string, Map<string, AttributeInfo>>();
  const relationships = new Set<string>();
  for (const layer of layers) {
    for (const [type, schema] of Object.entries(layer.nodeSchemas)) {
      types.set(`${layer.layer.id}.${type}`, attributesOf(schema));
    }
    for (const rel of Object.values(layer.relationshipSchemas)) {
      relationships.add(`${rel.source_spec_node_id}|${rel.predicate}|${rel.destination_spec_node_id}`);
    }
  }
  return { types, predicates: new Set(Object.keys(predicates)), relationships };
}

function attributesOf(schema: unknown): Map<string, AttributeInfo> {
  const properties = (schema as { properties?: { attributes?: { properties?: Record<string, unknown> } } })
    ?.properties?.attributes?.properties;
  const out = new Map<string, AttributeInfo>();
  for (const [name, value] of Object.entries(properties ?? {})) {
    const spec = value as { enum?: unknown[]; const?: unknown } | undefined;
    if (Array.isArray(spec?.enum)) out.set(name, { values: spec.enum.map(String) });
    else if (spec && 'const' in spec) out.set(name, { values: [String(spec.const)] });
    else out.set(name, {});
  }
  return out;
}

// ─── The mapping, as far as the check reads it ───────────────────────────────

interface Guard {
  attribute: string;
  in?: string[];
  not_in?: string[];
}

interface Leg {
  predicate: string;
  kinds?: string[];
}

export interface MappingLike {
  id: string;
  source: { vocabulary: string };
  target: {
    vocabulary: string;
    kinds: { id: string }[];
    relations: { id: string }[];
    shapes?: string[];
  };
  options?: { merge_by_name?: string[] };
  structure?: {
    root?: { kind: string };
    environments?: { kind: string; attribute: string; kinds: string[] };
    under_root?: string[];
    orphans?: { kind: string; home_kind: string; home_excludes_shape?: string };
  };
  rules: {
    elements?: {
      id: string;
      type: string;
      kind: string;
      when?: Guard;
      shape?: string;
      technology_from?: string;
    }[];
    identities?: { id: string; predicate: string; kind: string }[];
    containment?: {
      id: string;
      predicate: string;
      source_type: string;
      target_type: string;
      parent_kind: string;
      child_kind: string;
      through?: { predicate: string; type: string };
    }[];
    placements?: {
      id: string;
      predicate: string;
      source_type: string;
      target_type: string;
      host: 'source' | 'target';
      of_kind: string;
      host_kind: string;
      kind: string;
    }[];
    folds?: { id: string; predicate: string; types?: string[] }[];
    relationships?: { id: string; predicate: string; relation?: string }[];
    derived?: { id: string; via: string[]; from: Leg; to: Leg; relation?: string }[];
    sequences?: {
      id: string;
      scenario: { type: string };
      steps: { predicate: string; type: string; order_by: string };
      participants: string | string[];
      actor: { kind: string; paths: Hop[][] };
      interactions: { id: string; from: string; to: Hop[][] }[];
    }[];
    instance_relationships?: {
      id: string;
      predicates: string[];
      of_kind: string;
      pairs?: 'all' | 'connected';
      connected_by?: string;
      relation?: string;
    }[];
  };
}

/** One line per rule the spec or the mapping itself doesn't support. Empty when it conforms. */
/** A hop of a sequence path: the link's predicate, the direction the walk takes it, the type reached. */
interface Hop {
  predicate: string;
  direction: 'out' | 'in';
  type?: string;
}

export function checkMappingConformance(mapping: MappingLike, catalog: SpecCatalog): string[] {
  const problems: string[] = [];
  const at = (rule: string, what: string) => problems.push(`${mapping.id}: rule ${rule}: ${what}`);

  const kinds = new Set(mapping.target.kinds.map((k) => k.id));
  const relations = new Set(mapping.target.relations.map((r) => r.id));
  const shapes = new Set(mapping.target.shapes ?? []);

  // A rule names the spec only on the reading side of a dr-spec mapping. The other way round, the rules
  // name a taxonomy's terms (not checked here) and the target's kinds and relations are spec ids.
  const readsSpec = mapping.source.vocabulary === 'dr-spec';
  const checkType = (rule: string, type: string) => {
    if (readsSpec && !catalog.types.has(type)) at(rule, `the spec has no node type ${type}`);
  };
  const checkPredicate = (rule: string, predicate: string) => {
    if (readsSpec && !catalog.predicates.has(predicate)) at(rule, `the spec has no predicate ${predicate}`);
  };
  if (mapping.target.vocabulary === 'dr-spec') {
    for (const kind of mapping.target.kinds) {
      if (!catalog.types.has(kind.id)) at(`target.kinds.${kind.id}`, `the spec has no node type ${kind.id}`);
    }
    for (const relation of mapping.target.relations) {
      if (!catalog.predicates.has(relation.id)) {
        at(`target.relations.${relation.id}`, `the spec has no predicate ${relation.id}`);
      }
    }
  }
  const checkKind = (rule: string, kind: string | undefined) => {
    if (kind !== undefined && !kinds.has(kind)) at(rule, `target kind ${kind} is not declared in target.kinds`);
  };
  const checkRelation = (rule: string, relation: string | undefined) => {
    if (relation !== undefined && !relations.has(relation)) {
      at(rule, `target relation ${relation} is not declared in target.relations`);
    }
  };

  const seen = new Set<string>();
  const all = [
    ...(Object.values(mapping.rules).flat() as { id: string }[]),
    ...(mapping.rules.sequences ?? []).flatMap((rule) => rule.interactions),
  ];
  for (const rule of all) {
    if (seen.has(rule.id)) at(rule.id, 'the id is used by more than one rule');
    seen.add(rule.id);
  }

  for (const rule of mapping.rules.elements ?? []) {
    checkType(rule.id, rule.type);
    checkKind(rule.id, rule.kind);
    if (rule.shape !== undefined && !shapes.has(rule.shape)) {
      at(rule.id, `shape ${rule.shape} is not declared in target.shapes`);
    }
    const attributes = readsSpec ? catalog.types.get(rule.type) : undefined;
    if (!attributes) continue; // a missing type is already reported; a taxonomy class has no spec attributes
    if (rule.technology_from !== undefined && !attributes.has(rule.technology_from)) {
      at(rule.id, `${rule.type} has no attribute ${rule.technology_from} to take the technology line from`);
    }
    if (rule.when) {
      const info = attributes.get(rule.when.attribute);
      if (!info) {
        at(rule.id, `${rule.type} has no attribute ${rule.when.attribute} to test`);
      } else if (info.values) {
        const values = info.values;
        for (const value of [...(rule.when.in ?? []), ...(rule.when.not_in ?? [])]) {
          if (!values.includes(value)) {
            at(rule.id, `${rule.type}.${rule.when.attribute} is never '${value}' (allowed: ${values.join(', ')})`);
          }
        }
      }
    }
  }

  for (const rule of mapping.rules.identities ?? []) {
    checkPredicate(rule.id, rule.predicate);
    checkKind(rule.id, rule.kind);
  }

  for (const rule of mapping.rules.containment ?? []) {
    // With `through`, two links: source_type predicate through.type, then through.type through.predicate target_type.
    const links = rule.through
      ? [
          [rule.source_type, rule.predicate, rule.through.type],
          [rule.through.type, rule.through.predicate, rule.target_type],
        ]
      : [[rule.source_type, rule.predicate, rule.target_type]];
    for (const [from, predicate, to] of links) {
      if (readsSpec && !catalog.relationships.has(`${from}|${predicate}|${to}`)) {
        at(rule.id, `the spec has no relationship ${from} ${predicate} ${to}`);
      }
    }
    checkKind(rule.id, rule.parent_kind);
    checkKind(rule.id, rule.child_kind);
  }

  for (const rule of mapping.rules.placements ?? []) {
    const triple = `${rule.source_type}|${rule.predicate}|${rule.target_type}`;
    if (readsSpec && !catalog.relationships.has(triple)) {
      at(rule.id, `the spec has no relationship ${rule.source_type} ${rule.predicate} ${rule.target_type}`);
    }
    for (const kind of [rule.of_kind, rule.host_kind, rule.kind]) checkKind(rule.id, kind);
  }

  for (const rule of mapping.rules.folds ?? []) {
    checkPredicate(rule.id, rule.predicate);
    for (const type of rule.types ?? []) checkType(rule.id, type);
  }

  for (const rule of mapping.rules.relationships ?? []) {
    checkPredicate(rule.id, rule.predicate);
    checkRelation(rule.id, rule.relation);
  }

  for (const rule of mapping.rules.derived ?? []) {
    for (const type of rule.via) checkType(rule.id, type);
    for (const leg of [rule.from, rule.to]) {
      checkPredicate(rule.id, leg.predicate);
      for (const kind of leg.kinds ?? []) checkKind(rule.id, kind);
    }
    checkRelation(rule.id, rule.relation);
  }

  for (const rule of mapping.rules.instance_relationships ?? []) {
    for (const predicate of rule.predicates) checkPredicate(rule.id, predicate);
    checkKind(rule.id, rule.of_kind);
    checkRelation(rule.id, rule.relation);
    checkRelation(rule.id, rule.connected_by);
    if (rule.connected_by !== undefined && rule.pairs === 'all') {
      at(rule.id, 'connected_by has no effect with pairs: all');
    }
    // An instance exists only if a placement rule makes instances of this kind.
    if (!(mapping.rules.placements ?? []).some((p) => p.of_kind === rule.of_kind)) {
      at(rule.id, `no placement rule makes instances of ${rule.of_kind}, so there is nothing to draw between`);
    }
  }

  for (const rule of mapping.rules.sequences ?? []) {
    checkType(rule.id, rule.scenario.type);
    checkType(rule.id, rule.steps.type);
    checkPredicate(rule.id, rule.steps.predicate);
    if (readsSpec && !catalog.relationships.has(`${rule.scenario.type}|${rule.steps.predicate}|${rule.steps.type}`)) {
      at(rule.id, `the spec has no relationship ${rule.scenario.type} ${rule.steps.predicate} ${rule.steps.type}`);
    }
    const order = readsSpec ? catalog.types.get(rule.steps.type) : undefined;
    if (order && !order.has(rule.steps.order_by)) at(rule.id, `${rule.steps.type} has no attribute ${rule.steps.order_by} to order by`);
    for (const kind of Array.isArray(rule.participants) ? rule.participants : [rule.participants]) checkKind(rule.id, kind);
    checkKind(rule.id, rule.actor.kind);
    // A path's hops must be links the spec has, in the direction the hop names, from the type reached so far.
    const checkPaths = (start: string, paths: Hop[][]) => {
      for (const path of paths) {
        let at_: string | undefined = start;
        for (const hop of path) {
          checkPredicate(rule.id, hop.predicate);
          if (hop.type) checkType(rule.id, hop.type);
          if (readsSpec && at_ && hop.type) {
            const triple = hop.direction === 'out' ? `${at_}|${hop.predicate}|${hop.type}` : `${hop.type}|${hop.predicate}|${at_}`;
            if (!catalog.relationships.has(triple)) {
              at(rule.id, `the spec has no relationship ${triple.split('|').join(' ')} (a ${hop.direction} hop from ${at_})`);
            }
          }
          at_ = hop.type;
        }
      }
    };
    checkPaths(rule.steps.type, rule.actor.paths);
    const known = new Set(['actor']);
    for (const interaction of rule.interactions) {
      if (!known.has(interaction.from)) at(rule.id, `interaction ${interaction.id} starts from ${interaction.from}, which is not the actor or an earlier interaction`);
      known.add(interaction.id);
      checkPaths(rule.steps.type, interaction.to);
    }
  }

  for (const kind of mapping.options?.merge_by_name ?? []) checkKind('options.merge_by_name', kind);
  const { root, environments, under_root, orphans } = mapping.structure ?? {};
  checkKind('structure.root', root?.kind);
  checkKind('structure.environments', environments?.kind);
  for (const kind of environments?.kinds ?? []) checkKind('structure.environments', kind);
  if (root && environments) at('structure', 'root and environments are alternatives: a mapping has one or the other');
  if (environments && readsSpec) {
    // The attribute is read from the first source node of a grouped element. Some of the types behind
    // the kinds may lack it (a device has no environment: it goes to the unassigned root), so one type
    // carrying it is enough; none is a mapping that can never group.
    const types = [...new Set((mapping.rules.elements ?? []).filter((e) => environments.kinds.includes(e.kind)).map((e) => e.type))];
    const known = types.filter((type) => catalog.types.has(type));
    if (known.length > 0 && !known.some((type) => catalog.types.get(type)!.has(environments.attribute))) {
      at('structure.environments', `${known.join(', ')} ${known.length === 1 ? 'has' : 'have'} no attribute ${environments.attribute} to group by`);
    }
  }
  for (const kind of under_root ?? []) checkKind('structure.under_root', kind);
  checkKind('structure.orphans', orphans?.kind);
  checkKind('structure.orphans', orphans?.home_kind);
  if (orphans?.home_excludes_shape !== undefined && !shapes.has(orphans.home_excludes_shape)) {
    at('structure.orphans', `shape ${orphans.home_excludes_shape} is not declared in target.shapes`);
  }

  return problems;
}
