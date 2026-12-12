/**
 * The spec mapping engine (#1399): `applyMapping(mapping, graph)` reads a neutral
 * typed graph by a mapping's rules and returns the target graph.
 *
 * Pure and deterministic: no I/O, no clock, no randomness, no locale. The same
 * mapping and graph give byte-identical output. Ported from the viewer's
 * `c4Model.ts`, with everything C4 specific moved into the mapping
 * (`structure`, `options`, the rules' kinds).
 *
 * Rules apply in this order:
 *  1. elements       a node type (plus an attribute guard) becomes a target kind
 *  2. identities     two elements of one kind that a predicate joins are one
 *  3. containment    which element is inside which
 *  4. placements     a hosting link makes an instance of the hosted element in each host
 *                    (after `structure.environments` has grouped the top-level hosts)
 *  5. folds          a node that isn't an element attaches to the one it tests,
 *                    realizes, accesses, ...
 *  6. relationships  which predicates become relationships, and which way
 *  7. derived        relationships the graph holds only as a two-link path
 *  8. instance_relationships  a relationship between two hosted elements, drawn between their
 *                    instances (all pairs, or only those whose hosts are connected)
 *  9. sequences      one ordered scenario per scenario node (a navigation flow): numbered interactions
 *                    between elements, found by walking hops from each step and lifting to a kind
 *
 * Every element and relationship keeps the nodes and links it came from, so
 * nothing is drawn that the input doesn't hold. What no rule places is counted in
 * `unplaced`, and a link to a node the graph lacks is listed in `unresolvedLinks`:
 * both are for the reader to check, never dropped silently. What the input does
 * not say, the engine does not guess: a stand-in the mapping's `structure` asks for
 * is flagged `synthetic` and an issue says why it exists.
 */

import type {
  AttributeGuard,
  DerivedLeg,
  HopPath,
  LabelSource,
  MappedElement,
  MappedGraph,
  MappedInteraction,
  MappedSequence,
  MappedRelationship,
  NeutralGraph,
  NeutralLink,
  NeutralNode,
  SpecMapping,
} from './types.js';

export interface ApplyOptions {
  /** The root element's name, when the mapping has a root (the model's project name, say). */
  rootName?: string;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byName = (a: MappedElement, b: MappedElement): number => compare(a.name, b.name) || compare(a.id, b.id);

function passes(node: NeutralNode, guard: AttributeGuard | undefined): boolean {
  if (!guard) return true;
  const raw = node.attributes?.[guard.attribute];
  // An attribute the node doesn't carry satisfies no guard: an actor of unknown type is neither
  // a person nor an external system.
  if (typeof raw !== 'string' && typeof raw !== 'number') return false;
  const value = String(raw);
  if (guard.in && !guard.in.includes(value)) return false;
  if (guard.not_in && guard.not_in.includes(value)) return false;
  return true;
}

const keyOf = (node: NeutralNode): string => node.key ?? node.id;

export function applyMapping(mapping: SpecMapping, input: NeutralGraph, options: ApplyOptions = {}): MappedGraph {
  // The same graph in any order gives the same output, to the byte: what "first" means (the node a
  // merged element takes its id from, the parent a strict rule claims) is decided on sorted input.
  const graph: NeutralGraph = {
    nodes: [...input.nodes].sort((a, b) => compare(keyOf(a), keyOf(b)) || compare(a.id, b.id)),
    links: [...input.links].sort(
      (a, b) => compare(a.id, b.id) || compare(a.source, b.source) || compare(a.predicate, b.predicate) || compare(a.target, b.target),
    ),
  };
  const rules = mapping.rules;
  const foldDepth = mapping.options?.fold_depth ?? 1;
  const mergeByName = mapping.options?.merge_by_name ?? [];
  const structure = mapping.structure;
  const issues: string[] = [];

  const fired: Record<string, number> = {};
  for (const list of Object.values(rules)) for (const rule of list ?? []) fired[rule.id] = 0;
  const fire = (id: string) => void (fired[id] = (fired[id] ?? 0) + 1);

  const nodeById = new Map<string, NeutralNode>();
  for (const node of graph.nodes) nodeById.set(node.id, node);

  const links: NeutralLink[] = [];
  const unresolvedLinks: string[] = [];
  for (const link of graph.links) {
    if (nodeById.has(link.source) && nodeById.has(link.target)) links.push(link);
    else unresolvedLinks.push(link.id);
  }
  const sourceNode = (link: NeutralLink) => nodeById.get(link.source)!;
  const targetNode = (link: NeutralLink) => nodeById.get(link.target)!;

  // ── 1. Elements ───────────────────────────────────────────────────────────
  const byId = new Map<string, MappedElement>();
  const elementOf = new Map<string, string>();
  const mergeKeys = new Map<string, string>();

  for (const node of graph.nodes) {
    const rule = (rules.elements ?? []).find((r) => r.type === node.type && passes(node, r.when));
    if (!rule) continue;
    fire(rule.id);
    const mergeKey = mergeByName.includes(rule.kind) ? `${rule.kind}:${node.name.trim().toLowerCase()}` : null;
    const existing = mergeKey ? mergeKeys.get(mergeKey) : undefined;
    if (existing) {
      byId.get(existing)!.sources.push(node.id);
      elementOf.set(node.id, existing);
      continue;
    }
    const id = keyOf(node);
    if (byId.has(id)) {
      // Two nodes with one key (same layer, type and name): one element.
      byId.get(id)!.sources.push(node.id);
      elementOf.set(node.id, id);
      continue;
    }
    const attribute = rule.technology_from ? node.attributes?.[rule.technology_from] : undefined;
    const technology =
      typeof attribute === 'string' && attribute ? `${attribute}${rule.technology_suffix ?? ''}` : undefined;
    byId.set(id, {
      id,
      kind: rule.kind,
      name: node.name,
      description: node.description || undefined,
      technology,
      shape: rule.shape,
      parentId: null,
      sources: [node.id],
      folded: {},
      rule: rule.id,
    });
    elementOf.set(node.id, id);
    if (mergeKey) mergeKeys.set(mergeKey, id);
  }

  // ── 2. Identity: two elements that are one ────────────────────────────────
  // A link's source end is the whole and its target end a part of it (an actor is assigned to the
  // roles it fills, a persona references them), so the source survives and the target's nodes are
  // kept among its sources: nothing a person is made of disappears. Several links can join one
  // set; the survivor is then an element no link absorbs, the first by id, whatever order the
  // links came in.
  const absorbs: Array<[string, string]> = [];
  for (const link of links) {
    const rule = (rules.identities ?? []).find((r) => r.predicate === link.predicate);
    if (!rule) continue;
    const whole = elementOf.get(link.source);
    const part = elementOf.get(link.target);
    if (!whole || !part || whole === part) continue;
    if (byId.get(whole)!.kind !== rule.kind || byId.get(part)!.kind !== rule.kind) continue;
    fire(rule.id);
    absorbs.push([whole, part]);
  }
  const joined = new Map<string, string>(); // element id to its set's representative
  const find = (id: string): string => {
    let root = id;
    while (joined.has(root)) root = joined.get(root)!;
    return root;
  };
  for (const [whole, part] of absorbs) {
    const a = find(whole);
    const b = find(part);
    if (a !== b) joined.set(b, a);
  }
  const groups = new Map<string, string[]>();
  for (const [whole, part] of absorbs) {
    for (const id of [whole, part]) {
      const group = groups.get(find(id)) ?? [];
      if (!group.includes(id)) group.push(id);
      groups.set(find(id), group);
    }
  }
  const absorbed = new Set(absorbs.map(([, part]) => part));
  for (const members of groups.values()) {
    members.sort(compare);
    const survivor = members.find((id) => !absorbed.has(id)) ?? members[0];
    const into = byId.get(survivor)!;
    for (const id of members) {
      if (id === survivor) continue;
      into.sources.push(...byId.get(id)!.sources);
      for (const [nodeId, elementId] of elementOf) if (elementId === id) elementOf.set(nodeId, survivor);
      byId.delete(id);
    }
  }

  // ── 3. Containment ────────────────────────────────────────────────────────
  const rootSpec = structure?.root;
  const root: MappedElement | null = rootSpec
    ? {
        id: rootSpec.id,
        kind: rootSpec.kind,
        name: options.rootName?.trim() || rootSpec.name,
        parentId: null,
        sources: [],
        folded: {},
        synthetic: true,
      }
    : null;
  if (root) {
    for (const element of byId.values()) if (structure?.under_root?.includes(element.kind)) element.parentId = root.id;
  }

  /** `id`, its parent, its parent's parent, … (stops where a parent is not an element). */
  const chain = (id: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    let current: MappedElement | undefined = byId.get(id);
    while (current && !seen.has(current.id)) {
      out.push(current.id);
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return out;
  };

  // A containment rule `through` a second link reads the two-link path `a predicate m through.predicate b`
  // as one link from `a` to `b` (a UX application aggregates a UX spec that aggregates a view).
  const throughLinks = (
    sourceType: string,
    predicate: string,
    through: { predicate: string; type: string },
    targetType: string,
  ): NeutralLink[] => {
    const out: NeutralLink[] = [];
    for (const first of links) {
      if (first.predicate !== predicate || sourceNode(first).type !== sourceType || targetNode(first).type !== through.type) continue;
      for (const second of links) {
        if (second.source !== first.target || second.predicate !== through.predicate || targetNode(second).type !== targetType) continue;
        out.push({ id: `${first.id}+${second.id}`, source: first.source, predicate, target: second.target });
      }
    }
    return out;
  };
  for (const rule of rules.containment ?? []) {
    const ends = (link: NeutralLink) => {
      const parentNode = rule.parent === 'source' ? link.source : link.target;
      const childNode = rule.parent === 'source' ? link.target : link.source;
      const parentEl = byId.get(elementOf.get(parentNode) ?? '');
      const childEl = byId.get(elementOf.get(childNode) ?? '');
      if (!parentEl || !childEl || parentEl === childEl) return null;
      if (parentEl.kind !== rule.parent_kind || childEl.kind !== rule.child_kind) return null;
      return { parentEl, childEl };
    };
    const matching = rule.through
      ? throughLinks(rule.source_type, rule.predicate, rule.through, rule.target_type)
      : links.filter(
          (l) =>
            l.predicate === rule.predicate &&
            sourceNode(l).type === rule.source_type &&
            targetNode(l).type === rule.target_type,
        );
    if (rule.mode === 'strict') {
      for (const link of matching) {
        const pair = ends(link);
        if (!pair || pair.childEl.parentId) continue;
        if (chain(pair.parentEl.id).includes(pair.childEl.id)) continue; // would close a cycle
        pair.childEl.parentId = pair.parentEl.id;
        fire(rule.id);
      }
      continue;
    }
    // shared: every parent that claims the child, then their nearest common ancestor
    const claims = new Map<string, Set<string>>();
    for (const link of matching) {
      const pair = ends(link);
      if (!pair || pair.childEl.parentId) continue;
      let set = claims.get(pair.childEl.id);
      if (!set) claims.set(pair.childEl.id, (set = new Set()));
      set.add(pair.parentEl.id);
    }
    for (const [childId, parents] of claims) {
      const chains = [...parents].map(chain);
      const common = chains[0].find((id) => chains.every((c) => c.includes(id)));
      if (!common || chain(common).includes(childId)) continue;
      byId.get(childId)!.parentId = common;
      fire(rule.id);
    }
  }

  const titleOf = (id: string) => (mapping.target.kinds.find((k) => k.id === id)?.title ?? id).toLowerCase();

  // Elements nothing owns go to the home the mapping names.
  const orphans = structure?.orphans;
  if (orphans) {
    const homes = [...byId.values()].filter((e) => e.kind === orphans.home_kind && !(orphans.home_excludes_shape && e.shape === orphans.home_excludes_shape));
    const unowned = [...byId.values()].filter((e) => e.kind === orphans.kind && !e.parentId);
    if (unowned.length > 0) {
      let home: MappedElement;
      if (homes.length === 1) {
        home = homes[0];
      } else if (homes.length === 0) {
        home = {
          id: orphans.stand_in.id,
          kind: orphans.home_kind,
          name: root?.name ?? orphans.stand_in.id,
          parentId: root?.id ?? null,
          sources: [],
          folded: {},
          synthetic: true,
        };
        byId.set(home.id, home);
        issues.push(`the input has no ${titleOf(orphans.home_kind)}, so its ${titleOf(orphans.kind)}s sit in a stand-in one`);
      } else {
        home = {
          id: orphans.unassigned.id,
          kind: orphans.home_kind,
          name: orphans.unassigned.name,
          parentId: root?.id ?? null,
          sources: [],
          folded: {},
          synthetic: true,
        };
        byId.set(home.id, home);
        issues.push(
          `the input has ${homes.length} ${titleOf(orphans.home_kind)}s and nothing says which one ${unowned.length} ${titleOf(orphans.kind)}s belong to`,
        );
      }
      for (const element of unowned) element.parentId = home.id;
    }
  }
  if (root) byId.set(root.id, root);

  // Environments: one synthetic root per value of the attribute, for the top-level elements of the
  // kinds the mapping names. The value is read from the element's first source node.
  const environments = structure?.environments;
  const rootIds = root ? [root.id] : [];
  if (environments) {
    const roots = new Map<string, MappedElement>();
    const rootFor = (id: string, name: string): MappedElement => {
      let made = roots.get(id);
      if (!made) {
        made = { id, kind: environments.kind, name, parentId: null, sources: [], folded: {}, synthetic: true };
        roots.set(id, made);
        byId.set(id, made);
      }
      return made;
    };
    const unassigned: MappedElement[] = [];
    for (const element of [...byId.values()]) {
      if (element.synthetic || element.parentId || !environments.kinds.includes(element.kind)) continue;
      const raw = nodeById.get(element.sources[0] ?? '')?.attributes?.[environments.attribute];
      const value = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
      if (value) element.parentId = rootFor(`${environments.id}:${value}`, value).id;
      else unassigned.push(element);
    }
    if (unassigned.length > 0) {
      const home = rootFor(environments.unassigned.id, environments.unassigned.name);
      for (const element of unassigned) element.parentId = home.id;
      issues.push(`${unassigned.length} ${[...new Set(unassigned.map((e) => titleOf(e.kind)))].join('/')}(s) carry no ${environments.attribute}, so they sit in the ${home.name} ${titleOf(environments.kind)}`);
    }
    rootIds.push(...[...roots.keys()].sort(compare));
  }

  // Placements: one instance of the hosted element for each host that holds it. An instance is an
  // element of its own (its id is `<element>@<host>`), `instanceOf` the hosted element, with the
  // host as its parent. Two links between one pair are one instance.
  for (const rule of rules.placements ?? []) {
    for (const link of links) {
      if (link.predicate !== rule.predicate) continue;
      if (sourceNode(link).type !== rule.source_type || targetNode(link).type !== rule.target_type) continue;
      const hostedNode = rule.host === 'source' ? link.target : link.source;
      const hostNode = rule.host === 'source' ? link.source : link.target;
      const hosted = byId.get(elementOf.get(hostedNode) ?? '');
      const host = byId.get(elementOf.get(hostNode) ?? '');
      if (!hosted || !host || hosted === host) continue;
      if (hosted.kind !== rule.of_kind || host.kind !== rule.host_kind) continue;
      const id = `${hosted.id}@${host.id}`;
      const existing = byId.get(id);
      if (existing) {
        if (existing.linkIds && !existing.linkIds.includes(link.id)) existing.linkIds.push(link.id);
        continue;
      }
      byId.set(id, {
        id,
        kind: rule.kind,
        name: hosted.name,
        description: hosted.description,
        shape: hosted.shape,
        parentId: host.id,
        sources: [...hosted.sources],
        folded: {},
        rule: rule.id,
        instanceOf: hosted.id,
        linkIds: [link.id],
      });
      hosted.instanceCount = (hosted.instanceCount ?? 0) + 1;
      fire(rule.id);
    }
  }

  // ── 4. Folds ──────────────────────────────────────────────────────────────
  const anchors = new Map<string, Set<string>>();
  const technology = new Map<string, Set<string>>();
  const technologyNodes = new Set<string>();
  const resolve = (node: NeutralNode): string[] => {
    const direct = elementOf.get(node.id);
    return direct ? [direct] : [...(anchors.get(node.id) ?? [])];
  };

  for (let depth = 1; depth <= foldDepth; depth++) {
    const additions: Array<[string, string]> = [];
    for (const link of links) {
      for (const rule of rules.folds ?? []) {
        if (rule.predicate !== link.predicate) continue;
        const folded = rule.folded === 'source' ? sourceNode(link) : targetNode(link);
        const other = rule.folded === 'source' ? targetNode(link) : sourceNode(link);
        if (elementOf.has(folded.id)) continue;
        if (rule.types && !rule.types.includes(folded.type)) continue;
        if (rule.technology) {
          const target = depth === 1 ? elementOf.get(other.id) : undefined;
          if (!target) continue;
          let names = technology.get(target);
          if (!names) technology.set(target, (names = new Set()));
          names.add(folded.name);
          technologyNodes.add(folded.id);
          fire(rule.id);
          continue;
        }
        if (technologyNodes.has(other.id)) continue; // nothing folds through a technology node
        for (const target of resolve(other)) {
          if (!anchors.get(folded.id)?.has(target)) {
            additions.push([folded.id, target]);
            fire(rule.id);
          }
        }
      }
    }
    if (additions.length === 0) break;
    for (const [nodeId, target] of additions) {
      let set = anchors.get(nodeId);
      if (!set) anchors.set(nodeId, (set = new Set()));
      set.add(target);
    }
  }
  /** Depth-1 anchors only are trusted to stand for a node in a derived rule. */
  const directAnchors = new Map<string, Set<string>>();
  for (const link of links) {
    for (const rule of rules.folds ?? []) {
      if (rule.predicate !== link.predicate || rule.technology) continue;
      const folded = rule.folded === 'source' ? sourceNode(link) : targetNode(link);
      const other = rule.folded === 'source' ? targetNode(link) : sourceNode(link);
      const target = elementOf.get(other.id);
      if (!target || elementOf.has(folded.id)) continue;
      if (rule.types && !rule.types.includes(folded.type)) continue;
      let set = directAnchors.get(folded.id);
      if (!set) directAnchors.set(folded.id, (set = new Set()));
      set.add(target);
    }
  }

  for (const [nodeId, targets] of anchors) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    for (const target of targets) {
      const element = byId.get(target);
      if (element) element.folded[node.type] = (element.folded[node.type] ?? 0) + 1;
    }
  }
  for (const [elementId, names] of technology) {
    const element = byId.get(elementId);
    if (!element) continue;
    const list = [...names].sort(compare);
    element.technology = [element.technology, ...list].filter(Boolean).join(', ');
  }
  // An instance shows what its element runs on, folded technology included, so it is read last.
  for (const element of byId.values()) {
    if (element.instanceOf) element.technology = byId.get(element.instanceOf)?.technology;
  }

  // ── 5. Relationships ──────────────────────────────────────────────────────
  const relationships = new Map<string, MappedRelationship>();
  const addRelationship = (
    sourceId: string,
    targetId: string,
    label: string,
    linkIds: string[],
    ruleId: string,
    relation: string | undefined,
    derived: boolean,
  ) => {
    if (sourceId === targetId) return;
    const id = `${sourceId}>${targetId}`;
    let rel = relationships.get(id);
    if (!rel) {
      relationships.set(id, (rel = { id, sourceId, targetId, labels: {}, relations: [], linkIds: [], derivedBy: [], rules: [] }));
    }
    rel.labels[label] = (rel.labels[label] ?? 0) + 1;
    for (const linkId of linkIds) if (!rel.linkIds.includes(linkId)) rel.linkIds.push(linkId);
    if (relation && !rel.relations.includes(relation)) rel.relations.push(relation);
    if (derived && !rel.derivedBy.includes(ruleId)) rel.derivedBy.push(ruleId);
    if (!rel.rules.includes(ruleId)) rel.rules.push(ruleId);
    fire(ruleId);
  };

  for (const link of links) {
    const rule = (rules.relationships ?? []).find((r) => r.predicate === link.predicate);
    if (!rule) continue;
    const source = elementOf.get(link.source);
    const target = elementOf.get(link.target);
    if (!source || !target) continue;
    const label = rule.label ?? link.predicate;
    if (rule.direction === 'flip') addRelationship(target, source, label, [link.id], rule.id, rule.relation, false);
    else addRelationship(source, target, label, [link.id], rule.id, rule.relation, false);
  }

  // ── 6. Derived relationships ──────────────────────────────────────────────
  const linksAt = new Map<string, NeutralLink[]>();
  for (const link of links) {
    for (const nodeId of [link.source, link.target]) {
      let list = linksAt.get(nodeId);
      if (!list) linksAt.set(nodeId, (list = []));
      list.push(link);
    }
  }
  const farEnds = (via: NeutralNode, leg: DerivedLeg): Array<{ elementId: string; linkId: string }> => {
    const out: Array<{ elementId: string; linkId: string }> = [];
    for (const link of linksAt.get(via.id) ?? []) {
      if (link.predicate !== leg.predicate) continue;
      const viaId = leg.via_end === 'source' ? link.source : link.target;
      if (viaId !== via.id) continue;
      const far = leg.via_end === 'source' ? link.target : link.source;
      const direct = elementOf.get(far);
      const targets = direct ? [direct] : [...(directAnchors.get(far) ?? [])];
      for (const elementId of targets) {
        const element = byId.get(elementId);
        if (!element || (leg.kinds && !leg.kinds.includes(element.kind))) continue;
        out.push({ elementId, linkId: link.id });
      }
    }
    return out;
  };
  for (const rule of rules.derived ?? []) {
    for (const via of graph.nodes) {
      if (!rule.via.includes(via.type) || elementOf.has(via.id)) continue;
      const from = farEnds(via, rule.from);
      if (from.length === 0) continue;
      const to = farEnds(via, rule.to);
      for (const a of from) {
        for (const b of to) {
          // A symmetric rule reads the ends as a set: one relationship per pair, lower id first.
          if (rule.symmetric && compare(a.elementId, b.elementId) >= 0) continue;
          addRelationship(a.elementId, b.elementId, rule.label, [a.linkId, b.linkId], rule.id, rule.relation, true);
        }
      }
    }
  }

  // ── 7. Instance relationships ─────────────────────────────────────────────
  // The model relates the hosted elements (container A uses container B); the diagram draws it
  // between instances. Read last: `connected` asks which hosts the rules above joined.
  const instancesOf = new Map<string, MappedElement[]>();
  for (const element of byId.values()) {
    if (!element.instanceOf) continue;
    let list = instancesOf.get(element.instanceOf);
    if (!list) instancesOf.set(element.instanceOf, (list = []));
    list.push(element);
  }
  // A host and each element that contains it; a synthetic root (an environment) is not a node.
  const chainOf = (instance: MappedElement): Set<string> => {
    const chain = new Set<string>();
    let current = instance.parentId ? byId.get(instance.parentId) : undefined;
    while (current && !current.synthetic && !chain.has(current.id)) {
      chain.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return chain;
  };
  for (const rule of rules.instance_relationships ?? []) {
    const pairs = rule.pairs ?? 'connected';
    const joined = new Set<string>();
    if (pairs === 'connected' && rule.connected_by) {
      for (const rel of relationships.values()) {
        if (!rel.relations.includes(rule.connected_by)) continue;
        joined.add(`${rel.sourceId}|${rel.targetId}`);
        joined.add(`${rel.targetId}|${rel.sourceId}`);
      }
    }
    const connected = (a: Set<string>, b: Set<string>): boolean => {
      for (const id of a) {
        if (b.has(id)) return true;
        for (const other of b) if (joined.has(`${id}|${other}`)) return true;
      }
      return false;
    };
    for (const link of links) {
      if (!rule.predicates.includes(link.predicate)) continue;
      const from = byId.get(elementOf.get(link.source) ?? '');
      const to = byId.get(elementOf.get(link.target) ?? '');
      if (!from || !to || from === to || from.kind !== rule.of_kind || to.kind !== rule.of_kind) continue;
      const [caller, callee] = rule.direction === 'flip' ? [to, from] : [from, to];
      for (const a of instancesOf.get(caller.id) ?? []) {
        const chainA = pairs === 'connected' ? chainOf(a) : undefined;
        for (const b of instancesOf.get(callee.id) ?? []) {
          if (chainA && !connected(chainA, chainOf(b))) continue;
          addRelationship(a.id, b.id, rule.label ?? link.predicate, [link.id], rule.id, rule.relation, false);
        }
      }
    }
  }

  // ── 8. Sequences ──────────────────────────────────────────────────────────
  // One scenario for each scenario node, read after containment so the tree it lifts through is settled.
  const sequences: MappedSequence[] = [];
  for (const rule of rules.sequences ?? []) {
    const outLinks = new Map<string, NeutralLink[]>();
    const inLinks = new Map<string, NeutralLink[]>();
    for (const link of links) {
      for (const [map, id] of [[outLinks, link.source], [inLinks, link.target]] as const) {
        const list = map.get(id) ?? [];
        list.push(link);
        map.set(id, list);
      }
    }
    /** The nodes a path ends on from `start`, each with the links walked to reach it. */
    const walk = (start: NeutralNode, paths: HopPath[]): Array<{ node: NeutralNode; linkIds: string[] }> => {
      const found = new Map<string, { node: NeutralNode; linkIds: string[] }>();
      for (const path of paths) {
        let frontier = [{ node: start, linkIds: [] as string[] }];
        for (const hop of path) {
          const next: typeof frontier = [];
          for (const at of frontier) {
            for (const link of (hop.direction === 'out' ? outLinks : inLinks).get(at.node.id) ?? []) {
              if (link.predicate !== hop.predicate) continue;
              const node = hop.direction === 'out' ? targetNode(link) : sourceNode(link);
              if (hop.type && node.type !== hop.type) continue;
              next.push({ node, linkIds: [...at.linkIds, link.id] });
            }
          }
          frontier = next;
        }
        for (const end of frontier) if (!found.has(end.node.id)) found.set(end.node.id, end);
      }
      return [...found.values()].sort((a, b) => compare(keyOf(a.node), keyOf(b.node)));
    };
    const participantKinds = Array.isArray(rule.participants) ? rule.participants : [rule.participants];
    const participantNames = participantKinds.join(' or ');
    /** The nearest element of one of the rule's participant kinds at or above the one this node is. */
    const lift = (node: NeutralNode): MappedElement | undefined => {
      let current = byId.get(elementOf.get(node.id) ?? '');
      const seen = new Set<string>();
      while (current && !seen.has(current.id)) {
        if (participantKinds.includes(current.kind)) return current;
        seen.add(current.id);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return undefined;
    };
    const labelOf = (label: LabelSource, step: NeutralNode, end: NeutralNode): string => {
      const node = label.from === 'step' ? step : end;
      for (const attribute of label.attributes) {
        const value = attribute === 'name' ? node.name : attribute === 'description' ? node.description || node.attributes?.description : node.attributes?.[attribute];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
      return node.name;
    };
    const order = (node: NeutralNode): number | null => {
      const raw = node.attributes?.[rule.steps.order_by];
      return typeof raw === 'number' ? raw : null;
    };

    for (const scenario of graph.nodes.filter((n) => n.type === rule.scenario.type)) {
      const issues: string[] = [];
      const steps = (outLinks.get(scenario.id) ?? [])
        .filter((l) => l.predicate === rule.steps.predicate && targetNode(l).type === rule.steps.type)
        .map((l) => targetNode(l))
        .sort((a, b) => (order(a) ?? Infinity) - (order(b) ?? Infinity) || compare(keyOf(a), keyOf(b)));
      const interactions: MappedInteraction[] = [];
      const participants: string[] = [];
      const seenParticipant = (id: string) => void (participants.includes(id) || participants.push(id));
      let inside = 0;
      let standIn = false;

      for (const step of steps) {
        const label = (what: string) => `step ${keyOf(step)}: ${what}`;
        // Who acts: a person the step's own paths reach, else the rule's stand-in.
        const people = walk(step, rule.actor.paths)
          .map((end) => ({ end, element: byId.get(elementOf.get(end.node.id) ?? '') }))
          .filter((x) => x.element?.kind === rule.actor.kind);
        let actor: MappedElement;
        let actorLinks: string[] = [];
        if (people.length > 0) {
          actor = people[0].element!;
          actorLinks = people[0].end.linkIds;
          if (new Set(people.map((p) => p.element!.id)).size > 1) issues.push(label(`${people.length} people could act, the first by id (${actor.name}) is drawn`));
        } else {
          const spec = rule.actor.stand_in;
          let made = byId.get(spec.id);
          if (!made) {
            made = { id: spec.id, kind: rule.actor.kind, name: spec.name, parentId: null, sources: [], folded: {}, synthetic: true };
            byId.set(made.id, made);
          }
          actor = made;
          standIn = true;
        }
        const starts = new Map<string, MappedElement[]>([['actor', [actor]]]);
        for (const interaction of rule.interactions) {
          const origin = starts.get(interaction.from) ?? [];
          const targets: Array<{ element: MappedElement; text: string; linkIds: string[]; unowned?: boolean }> = [];
          // A caller that is a participant: `unowned: "caller"` keeps what a stand-in holds inside it.
          const callerIsParticipant = rule.unowned === 'caller' && origin.length > 0 && origin.every((o) => participantKinds.includes(o.kind));
          for (const end of walk(step, interaction.to)) {
            const element = lift(end.node);
            if (!element) {
              issues.push(label(`${end.node.name} sits in no ${participantNames}, so ${interaction.id} skips it`));
              continue;
            }
            const unowned = element.synthetic && callerIsParticipant;
            if (element.synthetic && !unowned) issues.push(label(`${end.node.name} is in the stand-in ${element.name} ${participantNames}, nothing says which one holds it`));
            targets.push({ element, text: labelOf(interaction.label, step, end.node), linkIds: end.linkIds, unowned });
          }
          // What holds an unowned end is the caller, so the next interaction starts there.
          const reached = targets.flatMap((t) => (t.unowned ? origin : [t.element]));
          starts.set(interaction.id, [...new Map(reached.map((e) => [e.id, e])).values()]);
          for (const from of origin) {
            for (const to of targets) {
              if (from.id === to.element.id || to.unowned) {
                inside++;
                continue;
              }
              if (interactions.some((i) => i.stepId === keyOf(step) && i.rule === interaction.id && i.sourceId === from.id && i.targetId === to.element.id && i.label === to.text)) continue;
              interactions.push({
                sequence: 0,
                sourceId: from.id,
                targetId: to.element.id,
                label: to.text,
                stepId: keyOf(step),
                stepSequence: order(step),
                rule: interaction.id,
                linkIds: [...new Set([...actorLinks, ...to.linkIds])],
              });
              seenParticipant(from.id);
              seenParticipant(to.element.id);
              fire(interaction.id);
            }
          }
        }
      }
      issues.splice(0, issues.length, ...new Set(issues));
      interactions.forEach((interaction, index) => (interaction.sequence = index + 1));
      if (standIn) issues.push(`no person acts in this scenario, so a stand-in ${rule.actor.stand_in.name} does`);
      if (inside > 0) issues.push(`${inside} interaction(s) stay inside one ${participantNames} and are not drawn`);
      if (steps.length === 0) issues.push(`no ${rule.steps.type} step is linked to it by ${rule.steps.predicate}`);
      fire(rule.id);
      sequences.push({
        id: keyOf(scenario),
        name: scenario.name,
        description: scenario.description || undefined,
        rule: rule.id,
        sources: [scenario.id],
        participants,
        steps: interactions,
        issues,
      });
    }
  }
  sequences.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));

  // ── Result ────────────────────────────────────────────────────────────────
  const unplaced = { total: 0, byType: {} as Record<string, number> };
  for (const node of graph.nodes) {
    if (elementOf.has(node.id) || anchors.has(node.id) || technologyNodes.has(node.id)) continue;
    unplaced.total++;
    unplaced.byType[node.type] = (unplaced.byType[node.type] ?? 0) + 1;
  }

  const anchorsOf: Record<string, string[]> = {};
  for (const [nodeId, targets] of anchors) anchorsOf[nodeId] = [...targets];

  return {
    mapping: mapping.id,
    rootId: root?.id ?? null,
    rootIds,
    elements: [...byId.values()].sort(byName),
    relationships: [...relationships.values()],
    elementOf: Object.fromEntries(elementOf),
    anchorsOf,
    unplaced,
    unresolvedLinks,
    fired,
    issues,
    sequences,
  };
}

/** `id`, then each ancestor up to the root. */
export function ancestorsOf(mapped: MappedGraph, id: string): string[] {
  const byId = new Map(mapped.elements.map((e) => [e.id, e]));
  const out: string[] = [];
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current && !seen.has(current.id)) {
    out.push(current.id);
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return out;
}
