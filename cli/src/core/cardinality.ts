/**
 * The one-parent rule (#1563, #2047), in one place for the three things that apply it: relationship
 * staging (`relationship_add`, `model_add` relationships), `codebase_extract`'s `acceptLinks`, and
 * the model validator. They ask the same questions of the same catalog, so a link one lets through
 * the others do not call a violation afterwards.
 *
 * A catalog entry's cardinality is about one (source type, predicate, target type), but the slot it
 * limits is held by every link with that predicate into the target (or out of the source), whatever
 * type the other end has. `ux.view composes ux.actioncomponent` is one-to-many and
 * `ux.subview composes ux.actioncomponent` is many-to-many, yet an action composed by a subview
 * already has its parent: a view may not be a second one, nor another subview. So the limits come
 * from every entry for the target type (and predicate), not only the new link's own.
 */

import { RELATIONSHIPS_BY_DESTINATION, RELATIONSHIPS_BY_SOURCE, getValidRelationships } from "../generated/relationship-index.js";

/** A relationship by its two ends and predicate, however the ends are spelled. */
export interface LinkTriple {
  source: string;
  predicate: string;
  target: string;
}

/** The catalog entry that limits a slot, when it is not the link's own. */
export interface LimitingEntry {
  sourceSpec: string;
  predicate: string;
  targetSpec: string;
  cardinality: string;
}

/** What the catalog limits for a link: whether its target takes one parent, whether its source gives one link. */
export interface CardinalityLimits {
  /** The link's own catalog entry's cardinality (`many-to-many` when it has none). */
  cardinality: string;
  /** A target takes one link with this predicate. */
  limitsTarget: boolean;
  /** A source gives one link with this predicate. */
  limitsSource: boolean;
  /** The entry that limits the target, when another entry than the link's own does. */
  targetVia?: LimitingEntry;
  /** The entry that limits the source, when another entry than the link's own does. */
  sourceVia?: LimitingEntry;
}

const limitsTarget = (cardinality: string) => cardinality === "one-to-many" || cardinality === "one-to-one";
const limitsSource = (cardinality: string) => cardinality === "many-to-one" || cardinality === "one-to-one";

/**
 * The limits the catalog puts on a link of this predicate from a source of `sourceSpec` to a target
 * of `targetSpec` (spec node ids, `ux.view`): the link's own entry, and every other entry that has
 * the same predicate and the same target type (for the target's slot) or the same source type (for the
 * source's). Undefined when the catalog has no such link.
 */
export function cardinalityLimits(sourceSpec: string, predicate: string, targetSpec: string): CardinalityLimits | undefined {
  const own = getValidRelationships(sourceSpec, predicate, targetSpec)[0];
  if (!own) return undefined;
  const entry = (r: { sourceSpecNodeId: string; predicate: string; destinationSpecNodeId: string; cardinality: string }): LimitingEntry => ({
    sourceSpec: r.sourceSpecNodeId,
    predicate: r.predicate,
    targetSpec: r.destinationSpecNodeId,
    cardinality: r.cardinality,
  });
  const intoTarget = (RELATIONSHIPS_BY_DESTINATION.get(targetSpec) ?? []).filter((r) => r.predicate === predicate);
  const outOfSource = (RELATIONSHIPS_BY_SOURCE.get(sourceSpec) ?? []).filter((r) => r.predicate === predicate);
  const byTarget = limitsTarget(own.cardinality) ? undefined : intoTarget.find((r) => limitsTarget(r.cardinality));
  const bySource = limitsSource(own.cardinality) ? undefined : outOfSource.find((r) => limitsSource(r.cardinality));
  return {
    cardinality: own.cardinality,
    limitsTarget: limitsTarget(own.cardinality) || !!byTarget,
    limitsSource: limitsSource(own.cardinality) || !!bySource,
    ...(byTarget ? { targetVia: entry(byTarget) } : {}),
    ...(bySource ? { sourceVia: entry(bySource) } : {}),
  };
}

/** The cardinality a limit is stated as: `one-to-one`, `one-to-many` (a target takes one), `many-to-one` (a source gives one) or `many-to-many`. */
export function effectiveCardinality(limits: Pick<CardinalityLimits, "limitsTarget" | "limitsSource">): string {
  if (limits.limitsTarget && limits.limitsSource) return "one-to-one";
  if (limits.limitsTarget) return "one-to-many";
  if (limits.limitsSource) return "many-to-one";
  return "many-to-many";
}

/** What a limit says in a sentence: `"composes" is one-to-many` and, when another entry sets it, which one. */
export function limitDescription(limits: CardinalityLimits, predicate: string, end: "source" | "target"): string {
  const via = end === "target" ? limits.targetVia : limits.sourceVia;
  const cardinality = via ? via.cardinality : limits.cardinality;
  return via
    ? `"${predicate}" is ${cardinality} for ${via.sourceSpec} --[${via.predicate}]--> ${via.targetSpec}`
    : `"${predicate}" is ${cardinality}`;
}

/** The link that already holds a slot, and which end of the new link it shares. */
export interface CardinalityConflict {
  holder: LinkTriple;
  end: "source" | "target";
}

/**
 * The relationship that already holds a slot a cardinality limits, when adding `triple` would take
 * it a second time: a target takes one `predicate` (one-to-many, one-to-one), a source gives one
 * (many-to-one, one-to-one). `limits` is {@link cardinalityLimits}, or a cardinality alone for a link
 * judged by its own entry. `live` is what the projection holds and what the same batch has already
 * planned; the link being added, and any other between the same two elements, is not a second one.
 */
export function cardinalityConflict(
  limits: string | Pick<CardinalityLimits, "limitsTarget" | "limitsSource">,
  triple: LinkTriple,
  live: Iterable<LinkTriple>
): CardinalityConflict | undefined {
  const { limitsTarget: onTarget, limitsSource: onSource } =
    typeof limits === "string" ? { limitsTarget: limitsTarget(limits), limitsSource: limitsSource(limits) } : limits;
  for (const rel of live) {
    if (rel.predicate !== triple.predicate) continue;
    if (onTarget && rel.target === triple.target && rel.source !== triple.source) return { holder: rel, end: "target" };
    if (onSource && rel.source === triple.source && rel.target !== triple.target) return { holder: rel, end: "source" };
  }
  return undefined;
}

/** A suggested link that cannot be staged because its slot is held. */
export interface SuggestedLinkConflict extends CardinalityConflict {
  /** Where the holder is: in the model or changeset, or accepted earlier in the same call. */
  where: "model-or-changeset" | "this-call";
  /** The sentence the link's card carries. */
  message: string;
}

/**
 * Which of the suggested links would be a second parent (or a second link out of a source) the
 * catalog allows no second of, and the link that holds the slot. A suggestion is checked against
 * `live` (the changeset's projection) and, for an accepted one, against the links of the same call accepted before it
 * (in order); a suggestion that is not accepted is checked against everything the call stages. Nothing here rejects: the conflicting link stays a suggestion
 * with the holder named, for the agent to decide (move it, keep both under another predicate, or
 * reject it).
 *
 * `specOf` gives an element id's spec node id (`ux.view`), or undefined for an element it does not know.
 */
export function suggestedLinkConflicts(
  suggested: readonly LinkTriple[],
  live: Iterable<LinkTriple>,
  specOf: (id: string) => string | undefined,
  accepted?: ReadonlySet<string>
): Map<string, SuggestedLinkConflict> {
  const conflicts = new Map<string, SuggestedLinkConflict>();
  const held = [...live];
  const staged: LinkTriple[] = [];
  const limitsOf = (link: LinkTriple) => {
    const sourceSpec = specOf(link.source);
    const targetSpec = specOf(link.target);
    const limits = sourceSpec && targetSpec ? cardinalityLimits(sourceSpec, link.predicate, targetSpec) : undefined;
    return limits && (limits.limitsTarget || limits.limitsSource) ? limits : undefined;
  };
  // Whether a link is held back, and by what: the model or changeset first, then what this call stages.
  const check = (link: LinkTriple): boolean => {
    const limits = limitsOf(link);
    if (!limits) return false;
    const fromModel = cardinalityConflict(limits, link, held);
    const fromCall = fromModel ? undefined : cardinalityConflict(limits, link, staged);
    const found = fromModel ?? fromCall;
    if (!found) return false;
    const { holder, end } = found;
    const limit = limitDescription(limits, link.predicate, end);
    const where = fromCall ? "accepted earlier in this call" : "in the model or this changeset";
    conflicts.set(key(link), {
      ...found,
      where: fromCall ? "this-call" : "model-or-changeset",
      message:
        end === "target"
          ? `${link.target} already has a "${link.predicate}" parent, ${holder.source} (${where}): ${limit}, so a target takes one. ` +
            `Not staged. To move it, relationship_delete ${holder.source} --[${holder.predicate}]--> ${holder.target} and accept this link again; ` +
            "to keep both, say the second placement in the element's description; or reject this suggestion."
          : `${link.source} already has a "${link.predicate}" link to ${holder.target} (${where}): ${limit}, so a source gives one. ` +
            `Not staged. To move it, relationship_delete ${holder.source} --[${holder.predicate}]--> ${holder.target} and accept this link again; or reject this suggestion.`,
    });
    return true;
  };
  // The accepted links first, in order: each is staged unless a slot is held. Then every other suggestion is
  // checked against the model and everything this call stages, wherever it sits in the list.
  for (const link of suggested) if (accepted?.has(key(link)) && !check(link)) staged.push(link);
  for (const link of suggested) if (!accepted?.has(key(link))) check(link);
  return conflicts;
}

const key = (r: LinkTriple) => `${r.source}::${r.predicate}::${r.target}`;
