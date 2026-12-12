/**
 * Types of the spec mapping engine (#1399): a mapping (the format in
 * spec/schemas/base/spec-mapping.schema.json), the neutral typed graph the
 * engine reads, and the mapped graph it writes.
 *
 * The engine is a pure function of a mapping and a graph. Types, predicates and
 * attributes are named as the mapping names them, so the same engine reads a DR
 * model as C4, or a taxonomy's individuals as DR elements. A mapping's rules are
 * suggestions about how things usually read in the target; what an input has
 * that no rule places is listed, never dropped.
 */

// ─── The input: a neutral typed graph ────────────────────────────────────────

export interface NeutralNode {
  /** Unique in the graph. Links name nodes by it. */
  id: string;
  /** The type a rule names (a DR 'layer.type', or a taxonomy class identifier). */
  type: string;
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
  /**
   * The id a target element made from this node takes. Defaults to `id`. A DR model's nodes are
   * keyed by UUID and read as C4 under their dotted ids (`layer.type.name`), so a box has a stable
   * name across checkouts.
   */
  key?: string;
}

export interface NeutralLink {
  id: string;
  /** A node id. */
  source: string;
  predicate: string;
  /** A node id. */
  target: string;
  attributes?: Record<string, unknown>;
}

export interface NeutralGraph {
  nodes: NeutralNode[];
  links: NeutralLink[];
}

// ─── The mapping (the compiled file, as the engine reads it) ─────────────────

export interface Curation {
  justification?: string;
  confidence?: number;
  author?: string;
  reviewer?: string;
  date?: string;
  comment?: string;
}

export interface AttributeGuard {
  attribute: string;
  in?: string[];
  not_in?: string[];
}

export interface ElementRule {
  id: string;
  type: string;
  kind: string;
  when?: AttributeGuard;
  match?: string;
  shape?: string;
  technology_from?: string;
  technology_suffix?: string;
  curation?: Curation;
}

export interface IdentityRule {
  id: string;
  predicate: string;
  kind: string;
  curation?: Curation;
}

export interface ContainmentRule {
  id: string;
  predicate: string;
  source_type: string;
  target_type: string;
  parent: 'source' | 'target';
  mode: 'strict' | 'shared';
  parent_kind: string;
  child_kind: string;
  /**
   * A second link: the rule's link joins the parent to a node of `type`, and `predicate` joins that
   * node to the child (a UX application aggregates a UX spec that aggregates a view, so the view is
   * inside the application). The middle node need not be a target element.
   */
  through?: { predicate: string; type: string };
  curation?: Curation;
}

/**
 * A hosting link makes one element per host: a container hosted on three nodes is three instances,
 * each with its own id, `instanceOf` the container and the host node as its parent. The link's two
 * ends are element rules' kinds: `of_kind` is the hosted element's and `host_kind` the host's.
 */
export interface PlacementRule {
  id: string;
  predicate: string;
  source_type: string;
  target_type: string;
  /** Which end of the link is the host. */
  host: 'source' | 'target';
  of_kind: string;
  host_kind: string;
  /** The kind each instance gets. */
  kind: string;
  curation?: Curation;
}

export interface FoldRule {
  id: string;
  predicate: string;
  folded: 'source' | 'target';
  types?: string[];
  technology?: boolean;
  curation?: Curation;
}

export interface RelationshipRule {
  id: string;
  predicate: string;
  direction: 'keep' | 'flip';
  label?: string;
  relation?: string;
  curation?: Curation;
}

export interface DerivedLeg {
  predicate: string;
  via_end: 'source' | 'target';
  kinds?: string[];
}

export interface DerivedRule {
  id: string;
  via: string[];
  from: DerivedLeg;
  to: DerivedLeg;
  label: string;
  relation?: string;
  /**
   * The two legs read the middle node's ends as an unordered set (a path joining nodes): each pair
   * gets one relationship, from the element with the lower id to the other, not one each way.
   */
  symmetric?: boolean;
  curation?: Curation;
}

/**
 * A relationship between two hosted elements, drawn between their instances: the application layer
 * says container A uses container B, and the deployment diagram draws it between the instances of
 * A and the instances of B. Applied after `derived`, because `connected` reads the arrows between
 * hosts.
 *
 * `pairs: "all"` draws every instance of the source to every instance of the target (3 callers and 3
 * callees are 9 arrows). `pairs: "connected"` (the default) keeps a pair only when their hosts are
 * connected: the host chains (a host and each element containing it, a synthetic root left out)
 * share an element (the same host, one hosting the other, or a common containing node), or an
 * element of one chain and an element of the other are joined by a relationship carrying the
 * `connected_by` relation (either way round). Without `connected_by`, only a shared element connects.
 */
export interface InstanceRelationshipRule {
  id: string;
  /** Links with one of these predicates between two elements of `of_kind` are read. */
  predicates: string[];
  direction: 'keep' | 'flip';
  /** The kind of both ends (the hosted element the instances are of). */
  of_kind: string;
  pairs?: 'all' | 'connected';
  /** A target relation (declared in target.relations) whose relationships between hosts connect them. */
  connected_by?: string;
  label?: string;
  relation?: string;
  curation?: Curation;
}

/** One step of a path through the input graph, from the node reached so far. */
export interface Hop {
  predicate: string;
  /** `out`: the node is the link's source; `in`: it is the target. */
  direction: 'out' | 'in';
  /** The type the node reached must have. */
  type?: string;
}

/** A path is a list of hops; the nodes it ends on are what the rule reads. */
export type HopPath = Hop[];

/** Which attribute of a node a label reads: the first of `attributes` it has (`name` is its name). */
export interface LabelSource {
  from: 'step' | 'end';
  attributes: string[];
}

export interface SequenceInteraction {
  id: string;
  /** `actor`, or the id of an earlier interaction: its target is where this one starts. */
  from: string;
  /** Every path is walked; each end node gives one interaction. */
  to: HopPath[];
  label: LabelSource;
  curation?: Curation;
}

/**
 * An ordered scenario for each node of `scenario.type` (a C4 Dynamic diagram). Its steps are the
 * nodes `steps.type` its `steps.predicate` links reach, ordered by `steps.order_by`. For each step
 * every interaction's hops are walked from the step node, and each end (and the start) lifts to the
 * nearest element of any kind in `participants` at or above the element it reached. Applied after
 * containment and placements, so the tree it lifts through is settled.
 *
 * With `unowned: "caller"`, an end that lifts only to a stand-in the mapping made (nothing in the
 * model says which participant holds it) reads as inside the participant that makes the call, so
 * it is counted and not drawn. A person opening a view is not a call from a participant, so it
 * keeps the stand-in.
 */
export interface SequenceRule {
  id: string;
  scenario: { type: string };
  steps: { predicate: string; type: string; order_by: string };
  /** The kinds interactions run between (`container`, or `container` and `external-system` so a call can end at a system outside). One kind may be a bare string. */
  participants: string | string[];
  /** What an end held by a stand-in participant reads as; absent, it is drawn to the stand-in with an issue. */
  unowned?: 'caller';
  actor: { kind: string; paths: HopPath[]; stand_in: { id: string; name: string } };
  interactions: SequenceInteraction[];
  curation?: Curation;
}

export interface MappingRules {
  elements?: ElementRule[];
  identities?: IdentityRule[];
  containment?: ContainmentRule[];
  placements?: PlacementRule[];
  folds?: FoldRule[];
  relationships?: RelationshipRule[];
  derived?: DerivedRule[];
  instance_relationships?: InstanceRelationshipRule[];
  sequences?: SequenceRule[];
}

/**
 * One synthetic root per value of an attribute, instead of the single `root`: the top-level
 * elements of `kinds` (a deployment node nothing contains) go under the root of their environment.
 * The attribute is read from the element's first source node, and is mapping data.
 */
export interface EnvironmentGrouping {
  /** The kind each environment root gets. */
  kind: string;
  /** Prefix of a root's id: `<id>:<value>`. */
  id: string;
  attribute: string;
  /** Kinds whose parentless elements are grouped. */
  kinds: string[];
  /** The root made for elements that carry no value. */
  unassigned: { id: string; name: string };
}

export interface MappingStructure {
  root?: { kind: string; id: string; name: string };
  environments?: EnvironmentGrouping;
  under_root?: string[];
  orphans?: {
    kind: string;
    home_kind: string;
    home_excludes_shape?: string;
    stand_in: { id: string };
    unassigned: { id: string; name: string };
  };
}

export interface SpecMapping {
  format: 'dr-spec-mapping';
  version: 1;
  /** Stamped by build:spec on the compiled file. */
  specVersion?: string;
  id: string;
  title: string;
  description?: string;
  source: { vocabulary: string };
  target: {
    vocabulary: string;
    kinds: Array<{ id: string; title: string; class?: string }>;
    relations: Array<{ id: string; title: string; property?: string }>;
    shapes?: string[];
  };
  curation?: Curation;
  options?: { fold_depth?: number; merge_by_name?: string[] };
  structure?: MappingStructure;
  rules: MappingRules;
}

// ─── The output: the mapped graph ────────────────────────────────────────────

export interface MappedElement {
  /** The `key` (else the id) of its first source node, or the structure's id for a synthetic element. */
  id: string;
  kind: string;
  name: string;
  description?: string;
  /** Technology line: an attribute of the source, then the nodes folded onto it as technology. */
  technology?: string;
  shape?: string;
  parentId: string | null;
  /** Ids of the input nodes behind it. */
  sources: string[];
  /** Input nodes folded onto it, counted by their type. */
  folded: Record<string, number>;
  /** Not made from an input node: the root, or a stand-in home. */
  synthetic?: true;
  /** The element rule (or placement rule) that made it (unset for a synthetic element). */
  rule?: string;
  /** For an instance a placement rule made: the element it is an instance of. */
  instanceOf?: string;
  /** For an instance: the input links (hosting links) behind it. */
  linkIds?: string[];
  /** How many instances placements made of this element (unset when none). */
  instanceCount?: number;
}

export interface MappedRelationship {
  /** `sourceId>targetId`. */
  id: string;
  sourceId: string;
  targetId: string;
  /** Label to how many input links carry it. */
  labels: Record<string, number>;
  /** The target relations (declared in the mapping) the rules gave it. */
  relations: string[];
  /** The input links behind it. */
  linkIds: string[];
  /** Ids of the derived rules that made it (empty for a direct link). */
  derivedBy: string[];
  /** Ids of every rule that made it, direct or derived. */
  rules: string[];
}

/** One numbered interaction of a scenario. */
export interface MappedInteraction {
  /** The diagram number: 1..n over the scenario, with no gaps. */
  sequence: number;
  /** An element id of the mapped graph (a participant, or the actor). */
  sourceId: string;
  targetId: string;
  label: string;
  /** The input step it comes from: its `key` (else id), and its own `sequence` attribute. */
  stepId: string;
  stepSequence: number | null;
  /** The interaction rule that made it. */
  rule: string;
  /** The input links walked to find its ends. */
  linkIds: string[];
}

/** One scenario: a navigation flow read as ordered interactions between elements. */
export interface MappedSequence {
  /** The `key` (else the id) of the scenario node. */
  id: string;
  name: string;
  description?: string;
  rule: string;
  /** Ids of the input nodes behind it. */
  sources: string[];
  /** Element ids in order of first appearance. */
  participants: string[];
  steps: MappedInteraction[];
  /** What the rule could not place for this scenario. */
  issues: string[];
}

export interface MappedGraph {
  /** The mapping's id. */
  mapping: string;
  /** The root element's id, when the mapping has one (null when it groups by environment). */
  rootId: string | null;
  /** Every synthetic root: the root, or one per environment. */
  rootIds: string[];
  /** Ordered by name, then id, in code-unit order (never by locale), so the output is the same everywhere. */
  elements: MappedElement[];
  relationships: MappedRelationship[];
  /** Input node id to the element it is. */
  elementOf: Record<string, string>;
  /** Input node id to the elements it is folded onto. */
  anchorsOf: Record<string, string[]>;
  /** Input nodes no rule placed, to check. */
  unplaced: { total: number; byType: Record<string, number> };
  /** Links whose source or target is not a node of the graph: not read, listed here. */
  unresolvedLinks: string[];
  /** How many times each rule fired (every rule of the mapping is a key). */
  fired: Record<string, number>;
  /** Placements the input left open, and what the engine added to stand in. */
  issues: string[];
  /** One scenario per node a `sequences` rule reads; empty when the mapping has none. */
  sequences: MappedSequence[];
}
