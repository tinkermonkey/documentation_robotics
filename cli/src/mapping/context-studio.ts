/**
 * The translation between a spec mapping file (spec/mappings/{id}/{id}.mapping.json) and the
 * `mappings` section of Context Studio's bundle (v2), both ways. Context Studio holds mappings in its
 * generic form and knows nothing of DR: it names entities by identifier (`security_actor`,
 * `security_actor.type`, `c4:c4_person`). DR owns this translation, resolving those names to spec ids
 * (and back) through the DR taxonomy's own bundle, where each class, relationship type and
 * attribute carries the DR id it stands for.
 *
 * What Context Studio's rules hold and the file holds are not quite the same, so:
 *
 *  - A file's `technology_from`, `technology_suffix` and `shape` are setters of the target's
 *    `technology` and `shape` attributes, and a fold's `technology: true` is a setter taking the
 *    folded node's name. They come back the same way.
 *  - A containment rule's `parent_kind` and `child_kind` are not in Context Studio: they are read
 *    from the element rules (the kind the type is mapped to).
 *  - `placements` rules have no kind in Context Studio's bundle yet, so they stay in the file as it
 *    has them (`toBundleMapping` lists each as not carried) and `fromBundleMapping` keeps them.
 *  - `instance_relationships` rules (a relationship drawn between the instances of its two ends) have
 *    no kind in Context Studio's bundle either (context-studio#2018): they stay in the file the same way.
 *  - `sequences` rules (an ordered scenario of interactions between elements) have no kind in Context
 *    Studio's bundle either: they stay in the file the same way. A containment rule's `through` hop is
 *    not carried either (`toBundleMapping` lists it): `fromBundleMapping` keeps it where the file had it.
 *  - `structure` (the root or the environments, what sits under it, where orphans go), the target's `shapes` and the
 *    mapping-level curation are DR's reading of how to build a diagram. Context Studio has no place
 *    for them, so they stay as the file has them: `fromBundleMapping` applies a bundle's rules onto
 *    the existing file and carries them over.
 *
 * Nothing here is silent: what could not be carried either way is in `issues`.
 */

import type {
  AttributeGuard,
  ContainmentRule,
  Curation,
  DerivedRule,
  ElementRule,
  FoldRule,
  IdentityRule,
  RelationshipRule,
  SpecMapping,
} from './types.js';

// ─── Names ───────────────────────────────────────────────────────────────────

interface BundleClassLike {
  identifier: string;
  attributes?: Array<{ identifier: string; title?: string }>;
  external_references?: Array<{ source: string; identifier: string }>;
}
interface BundlePropertyLike {
  identifier: string;
  external_references?: Array<{ source: string; identifier: string }>;
}

/** The DR taxonomy's bundle, as far as the translation reads it. */
export interface DrBundleLike {
  classes?: BundleClassLike[];
  properties?: BundlePropertyLike[];
}

const DR_REFERENCE = 'documentation_robotics';
const drId = (refs?: Array<{ source: string; identifier: string }>) => refs?.find((r) => r.source === DR_REFERENCE)?.identifier;

/** The DR attribute name of a bundle attribute: its title when that is the camelCase of the identifier, else the identifier. */
const attributeName = (a: { identifier: string; title?: string }): string => {
  const camel = a.identifier.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
  return a.title === camel ? camel : a.identifier;
};

/** Resolves DR spec ids to the names a bundle gives them, and back. */
export class DrNames {
  private readonly classOfType = new Map<string, string>();
  private readonly typeOfClass = new Map<string, string>();
  private readonly propertyOfTriple = new Map<string, string>();
  private readonly tripleOfProperty = new Map<string, string>();
  /** `type|drAttribute` → bundle attribute identifier. */
  private readonly attributeOf = new Map<string, string>();
  /** `class.attribute` → `{type, name}`. */
  private readonly attributeByName = new Map<string, { type: string; name: string }>();

  constructor(bundle: DrBundleLike) {
    for (const c of bundle.classes ?? []) {
      const type = drId(c.external_references);
      if (!type) continue;
      this.classOfType.set(type, c.identifier);
      this.typeOfClass.set(c.identifier, type);
      for (const a of c.attributes ?? []) {
        const name = attributeName(a);
        this.attributeOf.set(`${type}|${name}`, a.identifier);
        this.attributeByName.set(`${c.identifier}.${a.identifier}`, { type, name });
      }
    }
    for (const p of bundle.properties ?? []) {
      const id = drId(p.external_references);
      if (!id) continue;
      // layer.type.predicate.layer.type
      const [l1, t1, predicate, l2, t2] = id.split('.');
      const triple = `${l1}.${t1}|${predicate}|${l2}.${t2}`;
      this.propertyOfTriple.set(triple, p.identifier);
      this.tripleOfProperty.set(p.identifier, triple);
    }
  }

  classOf(type: string): string {
    const found = this.classOfType.get(type);
    if (!found) throw new TranslationError(`the DR taxonomy has no class for node type ${type}`);
    return found;
  }
  typeOf(className: string): string {
    const found = this.typeOfClass.get(className);
    if (!found) throw new TranslationError(`no DR node type for the class ${className}`);
    return found;
  }
  propertyOf(sourceType: string, predicate: string, targetType: string): string {
    const found = this.propertyOfTriple.get(`${sourceType}|${predicate}|${targetType}`);
    if (!found) throw new TranslationError(`the DR taxonomy has no relationship type ${sourceType} ${predicate} ${targetType}`);
    return found;
  }
  tripleOf(property: string): { sourceType: string; predicate: string; targetType: string } {
    const found = this.tripleOfProperty.get(property);
    if (!found) throw new TranslationError(`no DR relationship type for the property ${property}`);
    const [sourceType, predicate, targetType] = found.split('|') as [string, string, string];
    return { sourceType, predicate, targetType };
  }
  attribute(type: string, name: string): string {
    const found = this.attributeOf.get(`${type}|${name}`);
    if (!found) throw new TranslationError(`the DR taxonomy has no attribute ${name} on ${type}`);
    return `${this.classOf(type)}.${found}`;
  }
  attributeBy(ref: string): { type: string; name: string } {
    const found = this.attributeByName.get(ref);
    if (!found) throw new TranslationError(`no DR attribute for ${ref}`);
    return found;
  }
}

export class TranslationError extends Error {}

// ─── The bundle's shape ──────────────────────────────────────────────────────

export interface BundleCuration {
  justification?: string;
  confidence?: number;
  author_id?: string;
  reviewer_id?: string;
  mapping_date?: string;
  comment?: string;
}
export interface BundleRule {
  kind: 'element' | 'identity' | 'containment' | 'fold' | 'relationship' | 'derived';
  identifier?: string;
  description?: string;
  params: Record<string, any>;
  curation?: BundleCuration;
}
export interface BundleMapping {
  identifier: string;
  title: string;
  description?: string | null;
  /** The target taxonomy's identifier. */
  target: string;
  settings: { merge_by_name?: string[]; fold_depth?: number };
  rules: BundleRule[];
}

export interface Translated<T> {
  value: T;
  /** What could not be carried, for a person or an agent to read. */
  issues: string[];
}

// ─── File → bundle ───────────────────────────────────────────────────────────

const curationOut = (c?: Curation): BundleCuration | undefined => {
  if (!c) return undefined;
  const out: BundleCuration = {};
  if (c.justification !== undefined) out.justification = c.justification;
  if (c.confidence !== undefined) out.confidence = c.confidence;
  if (c.author !== undefined) out.author_id = c.author;
  if (c.reviewer !== undefined) out.reviewer_id = c.reviewer;
  if (c.date !== undefined) out.mapping_date = c.date;
  if (c.comment !== undefined) out.comment = c.comment;
  return Object.keys(out).length ? out : undefined;
};
const curationIn = (c?: BundleCuration): Curation | undefined => {
  if (!c) return undefined;
  const out: Curation = {};
  if (c.justification !== undefined) out.justification = c.justification;
  if (c.confidence !== undefined) out.confidence = c.confidence;
  if (c.author_id !== undefined) out.author = c.author_id;
  if (c.reviewer_id !== undefined) out.reviewer = c.reviewer_id;
  if (c.mapping_date !== undefined) out.date = c.mapping_date;
  if (c.comment !== undefined) out.comment = c.comment;
  return Object.keys(out).length ? out : undefined;
};

/** A spec mapping as the bundle's `mappings` entry. Throws TranslationError for a name the DR bundle lacks. */
export function toBundleMapping(mapping: SpecMapping, dr: DrNames): Translated<BundleMapping> {
  const issues: string[] = [];
  const vocab = mapping.target.vocabulary;
  const kind = (id: string): string => {
    const k = mapping.target.kinds.find((x) => x.id === id);
    if (!k?.class) throw new TranslationError(`target kind ${id} has no taxonomy class`);
    return `${vocab}:${k.class}`;
  };
  const relation = (id: string | undefined, rule: string): string | undefined => {
    if (id === undefined) {
      issues.push(`rule ${rule} names no target relation, so Context Studio cannot hold it`);
      return undefined;
    }
    const r = mapping.target.relations.find((x) => x.id === id);
    if (!r) throw new TranslationError(`target relation ${id} is not declared`);
    return `${vocab}:${r.id}`;
  };
  const rules: BundleRule[] = [];
  const push = (r: BundleRule, curation?: Curation, id?: string) => {
    if (id) r.identifier = id;
    const c = curationOut(curation);
    if (c) r.curation = c;
    rules.push(r);
  };

  for (const rule of mapping.rules.elements ?? []) {
    const params: Record<string, any> = { source_class: dr.classOf(rule.type), target_class: kind(rule.kind) };
    if (rule.when) params.when = guardOut(rule.when, rule.type, dr);
    const set: any[] = [];
    if (rule.technology_from !== undefined) {
      const s: any = { attribute: `${kind(rule.kind)}.technology`, from: dr.attribute(rule.type, rule.technology_from) };
      if (rule.technology_suffix !== undefined) s.suffix = rule.technology_suffix;
      set.push(s);
    }
    if (rule.shape !== undefined) set.push({ attribute: `${kind(rule.kind)}.shape`, value: rule.shape });
    if (set.length) params.set = set;
    if (rule.match) params.match = rule.match;
    push({ kind: 'element', params }, rule.curation, rule.id);
  }
  for (const rule of mapping.rules.identities ?? []) {
    push({ kind: 'identity', params: { predicate: rule.predicate, target_class: kind(rule.kind) } }, rule.curation, rule.id);
  }
  for (const rule of mapping.rules.containment ?? []) {
    if (rule.through) {
      issues.push(`rule ${rule.id} reads a containment through a second link, which Context Studio has no rule kind for, so it stays in the file`);
      continue;
    }
    push(
      {
        kind: 'containment',
        params: { relationship_type: dr.propertyOf(rule.source_type, rule.predicate, rule.target_type), parent: rule.parent, mode: rule.mode },
      },
      rule.curation,
      rule.id,
    );
  }
  for (const rule of mapping.rules.placements ?? []) {
    issues.push(`rule ${rule.id} is a placement, which Context Studio has no rule kind for, so it stays in the file`);
  }
  for (const rule of mapping.rules.instance_relationships ?? []) {
    issues.push(`rule ${rule.id} is an instance relationship, which Context Studio has no rule kind for, so it stays in the file`);
  }
  for (const rule of mapping.rules.sequences ?? []) {
    issues.push(`rule ${rule.id} is a sequence, which Context Studio has no rule kind for, so it stays in the file`);
  }
  for (const rule of mapping.rules.folds ?? []) {
    const params: Record<string, any> = { predicate: rule.predicate, folded: rule.folded };
    if (rule.types?.length) params.classes = rule.types.map((t) => dr.classOf(t));
    if (rule.technology) {
      // The technology line is the component's, else the container's (a deployment mapping has no component kind and its first kind is the environment, which has none).
      const owner = ['component', 'container'].map((id) => mapping.target.kinds.find((k) => k.id === id)).find(Boolean) ?? mapping.target.kinds[0]!;
      params.set = [{ attribute: `${kind(owner.id)}.technology`, from_name: true }];
    }
    push({ kind: 'fold', params }, rule.curation, rule.id);
  }
  for (const rule of mapping.rules.relationships ?? []) {
    const target = relation(rule.relation, rule.id);
    if (!target) continue;
    const params: Record<string, any> = { predicate: rule.predicate, target_relation: target, direction: rule.direction };
    if (rule.label !== undefined) params.label = rule.label;
    push({ kind: 'relationship', params }, rule.curation, rule.id);
  }
  for (const rule of mapping.rules.derived ?? []) {
    const target = relation(rule.relation, rule.id);
    if (!target) continue;
    if (rule.symmetric) issues.push(`rule ${rule.id} is symmetric (one relationship per pair), which Context Studio has no setting for, so it stays in the file`);
    const leg = (l: DerivedRule['from']) => ({
      predicate: l.predicate,
      via_end: l.via_end,
      ...(l.kinds?.length ? { target_classes: l.kinds.map(kind) } : {}),
    });
    push(
      { kind: 'derived', params: { via_classes: rule.via.map((t) => dr.classOf(t)), from: leg(rule.from), to: leg(rule.to), target_relation: target, label: rule.label } },
      rule.curation,
      rule.id,
    );
  }

  const settings: BundleMapping['settings'] = {};
  if (mapping.options?.merge_by_name?.length) settings.merge_by_name = mapping.options.merge_by_name.map(kind);
  if (mapping.options?.fold_depth !== undefined) settings.fold_depth = mapping.options.fold_depth;
  return {
    value: { identifier: mapping.id, title: mapping.title, description: mapping.description ?? null, target: vocab, settings, rules },
    issues,
  };
}

function guardOut(g: AttributeGuard, type: string, dr: DrNames) {
  const out: Record<string, any> = { attribute: dr.attribute(type, g.attribute) };
  if (g.in) out.in = g.in;
  if (g.not_in) out.not_in = g.not_in;
  return out;
}

// ─── Bundle → file ───────────────────────────────────────────────────────────

/**
 * A bundle's mapping applied onto the existing file: the rules, options, title and description come
 * from the bundle; the structure, shapes, mapping curation and the declared kinds and relations stay
 * as `existing` has them (a class or predicate the file doesn't declare yet is added).
 */
export function fromBundleMapping(entry: BundleMapping, dr: DrNames, existing: SpecMapping): Translated<SpecMapping> {
  const issues: string[] = [];
  const vocab = existing.target.vocabulary;
  const prefix = `${vocab}:`;
  const kinds = [...existing.target.kinds];
  const relations = [...existing.target.relations];

  const kindOf = (name: string): string => {
    if (!name.startsWith(prefix)) throw new TranslationError(`${name} is not a ${vocab} term`);
    const local = name.slice(prefix.length);
    const known = kinds.find((k) => k.class === local);
    if (known) return known.id;
    const id = local.replace(new RegExp(`^${vocab}_`), '').replace(/_/g, '-');
    kinds.push({ id, title: id, class: local });
    issues.push(`target class ${local} is new to the file: added as kind ${id}, give it a title`);
    return id;
  };
  const relationOf = (name: string): string => {
    if (!name.startsWith(prefix)) throw new TranslationError(`${name} is not a ${vocab} term`);
    const id = name.slice(prefix.length);
    if (!relations.some((r) => r.id === id)) {
      relations.push({ id, title: id });
      issues.push(`target relation ${id} is new to the file: added, give it a title`);
    }
    return id;
  };

  const out: Required<SpecMapping['rules']> = {
    elements: [],
    identities: [],
    containment: [],
    placements: [...(existing.rules.placements ?? [])],
    folds: [],
    relationships: [],
    derived: [],
    instance_relationships: [...(existing.rules.instance_relationships ?? [])],
    sequences: [...(existing.rules.sequences ?? [])],
  };
  const used = new Set<string>([...out.placements, ...out.instance_relationships, ...out.sequences].map((r) => r.id));
  let counter = 0;
  const idOf = (rule: BundleRule): string => {
    let id = rule.identifier ?? `${rule.kind}.${++counter}`;
    if (!rule.identifier) issues.push(`a ${rule.kind} rule has no identifier: called ${id}`);
    if (used.has(id)) {
      issues.push(`rule identifier ${id} is used twice: the later one is called ${id}-${++counter}`);
      id = `${id}-${counter}`;
    }
    used.add(id);
    return id;
  };

  for (const rule of entry.rules) {
    const p = rule.params;
    const curation = curationIn(rule.curation);
    const base = { id: idOf(rule), ...(curation ? { curation } : {}) };
    try {
      if (rule.kind === 'element') {
        const type = dr.typeOf(p.source_class);
        const el: ElementRule = { ...base, type, kind: kindOf(p.target_class) };
        if (p.when) {
          const { name } = dr.attributeBy(p.when.attribute);
          el.when = { attribute: name, ...(p.when.in ? { in: p.when.in } : {}), ...(p.when.not_in ? { not_in: p.when.not_in } : {}) };
        }
        for (const s of p.set ?? []) {
          const target = String(s.attribute).split('.').pop();
          if (target === 'technology' && s.from !== undefined) {
            el.technology_from = dr.attributeBy(s.from).name;
            if (s.suffix !== undefined) el.technology_suffix = s.suffix;
          } else if (target === 'shape' && s.value !== undefined) {
            el.shape = s.value;
          } else {
            issues.push(`rule ${base.id}: setter of ${s.attribute} is not one the file can hold, so it was left out`);
          }
        }
        if (p.match) el.match = p.match;
        out.elements.push(el);
      } else if (rule.kind === 'identity') {
        out.identities.push({ ...base, predicate: p.predicate, kind: kindOf(p.target_class) } as IdentityRule);
      } else if (rule.kind === 'containment') {
        const t = dr.tripleOf(p.relationship_type);
        out.containment.push({
          ...base,
          predicate: t.predicate,
          source_type: t.sourceType,
          target_type: t.targetType,
          parent: p.parent,
          mode: p.mode,
          parent_kind: '',
          child_kind: '',
        } as ContainmentRule);
      } else if (rule.kind === 'fold') {
        const f: FoldRule = { ...base, predicate: p.predicate, folded: p.folded };
        if (p.classes?.length) f.types = p.classes.map((c: string) => dr.typeOf(c));
        for (const s of p.set ?? []) {
          if (s.from_name === true) f.technology = true;
          else issues.push(`rule ${base.id}: setter of ${s.attribute} is not one the file can hold, so it was left out`);
        }
        out.folds.push(f);
      } else if (rule.kind === 'relationship') {
        const r: RelationshipRule = { ...base, predicate: p.predicate, direction: p.direction, relation: relationOf(p.target_relation) };
        if (p.label !== undefined) r.label = p.label;
        out.relationships.push(r);
      } else if (rule.kind === 'derived') {
        const leg = (l: any) => ({
          predicate: l.predicate,
          via_end: l.via_end,
          ...(l.target_classes?.length ? { kinds: l.target_classes.map(kindOf) } : {}),
        });
        out.derived.push({
          ...base,
          via: p.via_classes.map((c: string) => dr.typeOf(c)),
          from: leg(p.from),
          to: leg(p.to),
          label: p.label,
          relation: relationOf(p.target_relation),
        } as DerivedRule);
      }
    } catch (error) {
      if (!(error instanceof TranslationError)) throw error;
      issues.push(`rule ${base.id}: ${error.message}, so it was left out`);
    }
  }

  // A derived rule's `symmetric` is not in the bundle: the file's setting stays.
  const wasSymmetric = new Set((existing.rules.derived ?? []).filter((r) => r.symmetric).map((r) => r.id));
  for (const rule of out.derived) if (wasSymmetric.has(rule.id)) rule.symmetric = true;

  // A containment rule's kinds are the kinds its two types are mapped to.
  const kindOfType = (type: string): string | undefined =>
    (out.elements.find((e) => e.type === type && !e.when) ?? out.elements.find((e) => e.type === type))?.kind;
  // A type with several element rules (a runnable unit and a library component are both application
  // components) can be several kinds: the file's own kind for the rule stays when the type can still be it.
  const kindsOfType = (type: string): string[] => out.elements.filter((e) => e.type === type).map((e) => e.kind);
  const previous = new Map((existing.rules.containment ?? []).map((r) => [r.id, r]));
  for (const rule of out.containment) {
    const parentType = rule.parent === 'source' ? rule.source_type : rule.target_type;
    const childType = rule.parent === 'source' ? rule.target_type : rule.source_type;
    const before = previous.get(rule.id);
    const kindFor = (type: string, was: string | undefined): string =>
      (was && kindsOfType(type).includes(was) ? was : kindOfType(type)) ?? was ?? '';
    rule.parent_kind = kindFor(parentType, before?.parent_kind);
    rule.child_kind = kindFor(childType, before?.child_kind);
    if (!rule.parent_kind || !rule.child_kind) {
      issues.push(`rule ${rule.id}: no element rule maps ${!rule.parent_kind ? parentType : childType}, so the rule's kinds are not known`);
    }
  }

  // A containment rule with a `through` hop has no kind in Context Studio: the file's rule stays where it was.
  if ((existing.rules.containment ?? []).some((r) => r.through)) {
    const returned = new Map(out.containment.map((r) => [r.id, r]));
    const merged: ContainmentRule[] = [];
    for (const rule of existing.rules.containment ?? []) {
      const kept = rule.through ? rule : returned.get(rule.id);
      if (kept) merged.push(kept);
      returned.delete(rule.id);
    }
    out.containment = [...merged, ...returned.values()];
  }

  const options: NonNullable<SpecMapping['options']> = {};
  if (entry.settings.fold_depth !== undefined) options.fold_depth = entry.settings.fold_depth;
  if (entry.settings.merge_by_name?.length) options.merge_by_name = entry.settings.merge_by_name.map(kindOf);

  const mapping: SpecMapping = {
    ...existing,
    title: entry.title,
    ...(entry.description ? { description: entry.description } : {}),
    target: { ...existing.target, kinds, relations },
    options: Object.keys(options).length ? options : undefined,
    rules: Object.fromEntries(Object.entries(out).filter(([, v]) => v.length)) as SpecMapping['rules'],
  };
  if (!entry.description) delete mapping.description;
  if (!mapping.options) delete mapping.options;
  return { value: mapping, issues };
}
