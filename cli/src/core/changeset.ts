/**
 * Changeset - Represents a collection of model changes.
 *
 * Changesets group related modifications to the architecture model for:
 * - Staging changes before committing to the base model
 * - Audit trail of model changes with before/after snapshots
 * - Collaboration and change tracking across team members
 *
 * Uses the staging workflow (staged/committed/discarded).
 */

import type { ChangesetOrigin, ChangesetReview } from "./changeset-review.js";
import type { ChangesetPurpose, VerificationScope } from "./changeset-purpose.js";
import { resolveModel } from "../analyzers/classifier/decision-model/registry.js";
import { countStagedChanges } from "./changeset-summary.js";

/**
 * Who decided a staged change (docs/analyzers/TIER1_DESIGN.md section 7): codebase_extract sets it
 * on the adds and relationship-adds it stages, and a spec migration on the relationship deletes of
 * its upgrade record (upgrade-drop-record.ts). It sits beside `before` and `after`, never in them,
 * so landing the changeset never writes it into an element; it holds no secret.
 */
export interface ChangeOrigin {
  /**
   * `tier0`: a Tier-0 rule or the node or edge mapping; `tier1`: a decision model; `agent`: the
   * calling agent; `upgrade`: a spec migration, which dropped the relationship.
   */
  by: "tier0" | "tier1" | "agent" | "upgrade";
  /**
   * Tier 0: the rule (`node-mapping:Route`; `edge:CALLS` for a relationship between elements the
   * run didn't add); Tier 1: `tier1:<question set>`; upgrade: the retired relationship type and the
   * change record that retired it (`ux.view.serves.business.businessservice retired by cs-e08cc84a`).
   */
  rule?: string;
  /** Tier 1: the provider (`cloudflare-workers-ai`). */
  provider?: string;
  /** Tier 1: the model, as the response named it when it did. */
  model?: string;
  /** Tier 1 through OpenRouter: the upstream that served. */
  upstream?: string;
  /** Tier 1: the chosen layer's and type's probabilities. */
  p?: { layer: number; type: number | null };
  /** Tier 1: `agent` (the agent passed acceptTier1). `auto` is what an earlier CLI wrote in stage mode, which no longer exists. */
  confirmed?: "auto" | "agent";
  /**
   * `agent` only: the suggestion the agent accepted (`edge:CALLS` for a relationship suggested from
   * a call, `candidate-delete:file-deleted` for a suggested delete). The decision is the agent's;
   * this says what it rested on (#1492).
   */
  suggestedBy?: string;
  /** `agent` only: why the agent made the decision, in its own words (an acceptLinks item's `reason`, #2252). */
  reason?: string;
}

/**
 * Whether an origin is the agent's own decision (#1492, the founding rule): `agent`, or Tier 1's
 * answer the agent accepted (`acceptTier1` writes `confirmed: agent`). A Tier-0 rule, the node or
 * edge mapping, or a Tier-1 answer nobody confirmed only suggests, so it is never a reason to stage.
 */
export function isAgentDecided(origin: ChangeOrigin | undefined): boolean {
  if (!origin) return false;
  return origin.by === "agent" || (origin.by === "tier1" && origin.confirmed === "agent");
}

/**
 * The guard at codebase_extract's staging write: every element add, relationship add and delete it
 * stages must carry an agent decision as its origin. Throws, naming the change, when one does not, so
 * a code path that stages from a rule or a model without the agent fails here, not silently. Updates
 * carry no origin (they edit an element the model or the agent already has) and are not checked.
 */
export function assertAgentDecided(changes: ReadonlyArray<{ type: string; elementId: string; origin?: ChangeOrigin }>): void {
  for (const c of changes) {
    if (c.type === "update") continue;
    if (!isAgentDecided(c.origin)) {
      const by = c.origin ? `origin ${originLabel(c.origin)}` : "no origin";
      throw new Error(
        `Refusing to stage ${c.type} ${c.elementId} with ${by}: extraction stages only what the agent decided (origin agent, or a Tier-1 answer it accepted). Rules and models suggest; the agent decides.`
      );
    }
  }
}

/**
 * An origin in one short line, for the changeset views (`changeset_show`'s summary,
 * `changeset_brief`, `dr changeset staged`): `tier0 node-mapping:Route`, `agent`, or
 * `tier1 clef p=0.82/0.71` (the chosen layer's and type's probabilities, `-` for a type not asked),
 * with ` via <upstream>` for OpenRouter and ` confirmed=agent|auto` when it was confirmed, and `: <reason>` after an agent's own reason (#2252). The
 * model is the short name users configure (`clef`): the stored `model` is the provider's id
 * (`@cf/cloudflare/clef`), mapped through the decision-model registry, else shown as stored.
 */
export function originLabel(origin: ChangeOrigin): string {
  // Read from changes.yaml, so a hand-edited origin may lack fields.
  const by = typeof origin.by === "string" ? origin.by : "unknown";
  if (by !== "tier1") {
    const label = origin.rule ? `${by} ${origin.rule}` : origin.suggestedBy ? `${by} accepted ${origin.suggestedBy}` : by;
    // The agent's own reason for the decision (an acceptLinks item's), said in its words (#2252).
    return typeof origin.reason === "string" && origin.reason ? `${label}: ${origin.reason}` : label;
  }
  const p = (n: number | null | undefined) => (typeof n === "number" ? n.toFixed(2) : "-");
  const model =
    typeof origin.model === "string" && typeof origin.provider === "string"
      ? (resolveModel(origin.provider, origin.model)?.name ?? origin.model)
      : origin.model;
  return [
    "tier1",
    model ?? origin.provider ?? origin.rule,
    origin.upstream ? `via ${origin.upstream}` : undefined,
    origin.p ? `p=${p(origin.p.layer)}/${p(origin.p.type)}` : undefined,
    origin.confirmed ? `confirmed=${origin.confirmed}` : undefined,
  ]
    .filter((part): part is string => !!part)
    .join(" ");
}

/**
 * Represents a single change in a changeset.
 * Records element mutations with before/after snapshots for audit purposes.
 */
export interface Change {
  type: "add" | "update" | "delete" | "relationship-add" | "relationship-delete";
  elementId: string; // For relationships: composite key "source::predicate::target"
  layerName: string; // For relationships: source element's layer
  before?: Record<string, unknown>; // Element/relationship state before change
  after?: Record<string, unknown>;  // Element/relationship state after change
  timestamp?: string; // ISO timestamp; optional in interface but always set before storage
  /**
   * Who decided it, on the adds and relationship-adds codebase_extract stages and the relationship
   * deletes of an upgrade record; absent elsewhere and in older changesets.
   */
  origin?: ChangeOrigin;
  /**
   * The element the change was made on (#2775, #2866). Every change of an element says it (`withRecord`): an add, an edit or
   * a delete by its stored `id` alone, and the add or update a rename stages by all of it as the plan found it, with the
   * `path` it had (`movedFrom`). Such an update gives the id to that element and replaces the one in `before`
   * (`takerOf`); once the base has the one that took the id, this is the `before` to merge against. On a link it is `LinkEnds` (#2866): `{ source, target }`, each the stored `id` and `name` of the
   * element at that end, with the `path` it had where the plan moves it. An added link has the elements of the
   * plan's view after the call, a removed one those before it; `planLinks` reads it by them. Absent on
   * what an older version staged, or this one rewrote without knowing which element it is: only there is it worked out from
   * names, times and content. An older version that writes to the changeset drops it, and then merges the
   * update as an edit and lands the link by its dotted ids.
   */
  madeOn?: Record<string, unknown>;
  /**
   * On a link: the row only follows from a delete or a rename (#2866). It is written for an older version, which lands a
   * plan row by row, and is never read as someone's change (link-plan.ts). An older version that writes to the changeset
   * drops it.
   */
  implied?: true;
}

/**
 * Represents a staged change with sequence number for ordered replay.
 * Used in the staging workflow to ensure changes are applied in order during commit.
 */
export interface StagedChange extends Change {
  /**
   * Orders the change for commit replay. Assigned once when the change is staged, as one past the
   * highest number the changeset has used (`nextSequenceNumber`), and never renumbered: unstaging a
   * change leaves a gap, so a revision always names the same prefix of the plan. Changesets staged
   * before this numbered their changes 0..n-1, which reads the same way.
   */
  readonly sequenceNumber: number;
}

/**
 * A change that was unstaged, kept so the plan as it stood before the unstage can be rebuilt (see
 * `changesAtRevision` in changeset-graph.ts). Stored in the changeset's metadata, never among its
 * changes: commit, apply, preview and the projection do not see it.
 */
export interface UnstagedChange {
  /** The sequence number the change had. */
  sequence: number;
  /** The revision the unstage made: the sequence number it took (no change carries it). */
  removedAt: number;
  /** A compact copy of the change (see `compactChange`). */
  change: Change;
  /**
   * Set when the change was rewritten in place (an update folded into the add it updates), not
   * unstaged: the tombstone holds the version the change had before `removedAt`, and the change
   * itself is still staged under the same sequence number.
   */
  rewritten?: true;
}

/**
 * The change without what the plan's state does not depend on: an add's `before` (nothing was
 * there). Tombstones store this, and revision tokens hash it, so a change hashes the same staged
 * and unstaged. Its `origin` stays, so an unstaged change still says who decided it.
 */
export function compactChange(change: Change): Change {
  const { type, elementId, layerName, before, after, timestamp, origin, madeOn, implied } = change;
  const keepBefore = before !== undefined && before !== null && type !== "add" && type !== "relationship-add";
  return {
    type,
    elementId,
    layerName,
    ...(keepBefore ? { before } : {}),
    ...(after !== undefined && after !== null ? { after } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(origin ? { origin } : {}),
    ...(madeOn ? { madeOn } : {}),
    ...(implied ? { implied } : {}),
  };
}

/**
 * A change with the fields that are kept, in the order they are written in. It is the same each time, so that a change's
 * line in `changes.yaml` stays as it was first written: a line written anew is a change for git to merge.
 */
export function asStored<T extends Change>(change: T): T {
  const { type, elementId, layerName, before, after, timestamp, sequenceNumber, origin, madeOn, implied } = change as T & Partial<StagedChange>;
  return {
    type,
    elementId,
    layerName,
    before,
    after,
    timestamp,
    ...(typeof sequenceNumber === "number" ? { sequenceNumber } : {}),
    // Who decided it (codebase_extract's changes), kept through every load and save.
    ...(origin && typeof origin === "object" ? { origin } : {}),
    ...(madeOn && typeof madeOn === "object" ? { madeOn } : {}),
    ...(implied === true ? { implied } : {}),
  } as T;
}

/** A change's sequence number, or its position when it carries none (older in-memory changes). */
export function sequenceOf(change: Change, index: number): number {
  const sequence = (change as Partial<StagedChange>).sequenceNumber;
  return typeof sequence === "number" ? sequence : index;
}

/**
 * The sequence number the changeset's next change or unstage takes: one past every number it has
 * used, staged changes, unstaged ones and their unstage events included.
 */
export function nextSequenceNumber(changeset: {
  changes: Change[];
  lastSequence?: number;
  unstaged?: UnstagedChange[];
  unstagedPrunedThrough?: number;
}): number {
  let max = Math.max(changeset.lastSequence ?? -1, changeset.unstagedPrunedThrough ?? -1);
  changeset.changes.forEach((change, index) => {
    max = Math.max(max, sequenceOf(change, index));
  });
  for (const tombstone of changeset.unstaged ?? []) {
    max = Math.max(max, tombstone.sequence, tombstone.removedAt);
  }
  return max + 1;
}

/**
 * Gives every change its sequence number, assigning numbers to any that carry none.
 *
 * With no numbers at all the position is the number (how older changesets were written). Otherwise
 * an unnumbered change takes the next unused number, never below `floor`: pass
 * `nextSequenceNumber(changeset)` so a number an unstaged change or unstage event used (recorded in
 * `lastSequence` and the tombstones) is not given out again.
 */
export function withSequenceNumbers(changes: Change[], floor = 0): StagedChange[] {
  const used = changes
    .map((change) => (change as Partial<StagedChange>).sequenceNumber)
    .filter((sequence): sequence is number => typeof sequence === "number");
  let next = Math.max(floor, used.length > 0 ? Math.max(...used) + 1 : 0);
  return changes.map((change, index) => {
    if (typeof (change as Partial<StagedChange>).sequenceNumber === "number") return change as StagedChange;
    const assigned = used.length === 0 ? index : next++;
    return { ...change, sequenceNumber: assigned } as StagedChange;
  });
}

/**
 * Takes out of `changes` the ones a tombstone says were unstaged (#1929): the same sequence number, element and type,
 * as it was then or is since. Where git merges `changes.yaml` by line (no merge driver: a host's merge button), it cannot honour a removal beside another
 * branch's edit of a neighbouring line: it keeps both sides' lines, so an entry one branch unstaged
 * comes back, while the tombstone that branch appended to `unstaged.yaml` is kept too. The
 * tombstone wins: the unstage was decided, and restoring a change removes its tombstone. A
 * tombstone of a rewritten change (an update folded into its add) does not unstage anything, but says which times
 * the change has had. One of another time is another branch's own change, which counts from the same number (#2866).
 */
export function dropUnstagedChanges<T extends Change>(changes: T[], unstaged: UnstagedChange[]): T[] {
  const keyOf = (sequence: number, { type, elementId }: Change) => JSON.stringify([sequence, type, elementId]);
  const [gone, earlier] = [true, false].map((isGone) => {
    const byKey = new Map<string, Change[]>();
    for (const { sequence, change } of unstaged.filter((t) => !t.rewritten === isGone)) byKey.set(keyOf(sequence, change), [...(byKey.get(keyOf(sequence, change)) ?? []), change]);
    return byKey;
  });
  if (gone.size === 0) return changes;
  const kept = changes.filter((change) => {
    const sequence = (change as Partial<StagedChange>).sequenceNumber;
    if (typeof sequence !== "number") return true;
    const key = keyOf(sequence, change);
    const had = new Set(earlier.get(key)?.map(({ timestamp }) => timestamp));
    // A link's row staged anew with its mark is not the one without it that was taken out for it. And one that has lost
    // its mark stays beside another of its kind: taken out for that, not taken back, it shows two branches differ.
    const isOne = (was: Change) => !!change.implied === !!was.implied || (!change.implied && !changes.some((other) => other.type === change.type && other.elementId === change.elementId && other.timestamp !== change.timestamp));
    return !gone.get(key)?.some((was) => isOne(was) && (was.timestamp === change.timestamp || had.has(was.timestamp) || had.has(change.timestamp)));
  });
  return kept.length === changes.length ? changes : kept;
}

/** What tells a tombstone from any other, in whatever version of the changeset it is. */
export const tombstoneKey = (t: UnstagedChange): string =>
  `${t.sequence}\u0000${t.removedAt}\u0000${t.rewritten ? 1 : 0}\u0000${t.change.timestamp}\u0000${t.change.type}\u0000${t.change.elementId}`;

/**
 * The tombstones with a repeat taken out: two branches that unstage the same change each write its
 * tombstone (same sequence, element and revision), and a merge by line keeps both. The first stays.
 */
export function dedupeTombstones(unstaged: UnstagedChange[]): UnstagedChange[] {
  const seen = new Set<string>();
  return unstaged.filter((t) => {
    const key = tombstoneKey(t);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const isLinkChange = (change: Pick<Change, "type">): boolean => change.type === "relationship-add" || change.type === "relationship-delete";

/**
 * Gives a later change that repeats an earlier change's sequence number a new one, so every number
 * names one change (#1705). Two branches that each stage into one changeset number their changes
 * from the same point, and a merge of `changes.yaml` by line keeps both sides' entries: the
 * duplicates are the second side's, which sit after the first side's in the file. Walking the file
 * in order, the first change with a number keeps it and a later one takes the next number not used
 * by any change (never below `floor`: pass `nextSequenceNumber(changeset)` so a number an unstaged
 * change used is not reused). So does every change that followed one of those, repeated or not: the
 * second side staged it after, and a link removed and made again must stay in that order (#2866). The result depends only on the file's order, so both checkouts of a
 * merged changeset renumber it the same way. Changes with no number are left alone.
 */
export function renumberDuplicateSequences<T extends Change>(changes: T[], floor = 0): T[] {
  const seen = new Set<number>();
  let duplicates = false;
  let max = floor - 1;
  for (const change of changes) {
    const sequence = (change as Partial<StagedChange>).sequenceNumber;
    if (typeof sequence !== "number") continue;
    max = Math.max(max, sequence);
    if (seen.has(sequence)) duplicates = true;
    seen.add(sequence);
  }
  if (!duplicates) return changes;
  const taken = new Set<number>();
  let next = max + 1;
  /** The lowest number that was repeated so far. */
  let moved = Infinity;
  return changes.map((change) => {
    const sequence = (change as Partial<StagedChange>).sequenceNumber;
    if (typeof sequence !== "number") return change;
    if (!taken.has(sequence) && sequence < moved) {
      taken.add(sequence);
      return change;
    }
    moved = Math.min(moved, sequence);
    const assigned = next++;
    taken.add(assigned);
    return { ...change, sequenceNumber: assigned } as T;
  });
}

/**
 * Status values for changesets in the staging workflow.
 *
 * - 'staged': Created and active for staging changes (can accept new changes)
 * - 'committed': Changes have been committed to base model
 * - 'discarded': Changes were discarded without committing
 * - 'recorded': A verification record whose plan landed (changeset-purpose.ts): kept in git with
 *   the plan as the record of what was built, no longer staged work. It never lands; a discard
 *   still removes it.
 */
export type ChangesetStatus = "staged" | "committed" | "discarded" | "recorded";

/**
 * Changeset data with staging semantics and metadata.
 * Includes id and base snapshot for drift detection and auto-computed stats.
 */
export interface StagedChangesetData {
  id: string; // Unique changeset ID
  name: string;
  description?: string;
  created: string; // ISO timestamp of creation
  modified: string; // ISO timestamp of last modification
  status: ChangesetStatus;
  baseSnapshot: string; // SHA256 hash of base model at creation (for drift detection)
  changes: Change[] | StagedChange[]; // Changes (with optional sequence numbers)
  /** The highest sequence number used, unstage events included. Absent on older changesets. */
  lastSequence?: number;
  /** Recently unstaged changes, oldest first (bounded; see StagedChangesetStorage). */
  unstaged?: UnstagedChange[];
  /** Tombstones with `removedAt` at or below this were dropped to keep the list bounded. */
  unstagedPrunedThrough?: number;
  /** Where the changeset came from (metadata.yaml). Absent on changesets made before it was recorded. */
  origin?: ChangesetOrigin;
  /**
   * What the changeset is for, declared when it was made (metadata.yaml). Absent on changesets made
   * before it was declared: read it with purposeOf (changeset-purpose.ts), which infers it for them.
   */
  purpose?: ChangesetPurpose;
  /** For a verification record: the id of the plan changeset it verifies. */
  verifies?: string;
  /** For a verification record: what its extraction read. */
  scope?: VerificationScope;
  /** Parts of this plan that landed on their own: legacy ones in metadata.yaml, the rest in landed/ (#2167). */
  landed?: LandedPart[];
  /**
   * Ids of the staged changesets this one builds on (#1292). Their staged elements and links resolve
   * as if landed, for writes and reads; this changeset lands only after they have.
   */
  dependsOn?: string[];
  /** The reviewer's verdicts, read from review.yaml (never written by save; see updateReview). */
  review?: ChangesetReview;
  stats?: {
    additions: number;
    modifications: number;
    deletions: number;
  };
}

/**
 * A part of a plan that landed on its own (#1388): the committed changeset that holds what landed,
 * and what it was. The plan keeps the rest staged.
 */
export interface LandedPart {
  /** The committed changeset that holds the landed changes. */
  changeset: string;
  id: string;
  at: string;
  /** How the part was chosen, in words (ids, milestone, source references). */
  selection: string;
  /** Elements whose changes landed. */
  elements: string[];
  /** Relationship changes that landed. */
  relationships: number;
  /** Links that crossed the boundary and stayed staged in the plan. */
  leftStaged?: number;
  /**
   * The changes that left the plan, by sequence and content hash (#2167). Set on a part recorded in
   * a file of its own (`landed/<part id>.yaml`, see landed-part-records.ts); absent on a part
   * recorded in the plan's metadata.yaml before that.
   */
  changes?: Array<{ sequence: number; hash: string }>;
  /** The sequence number the removal took from the plan, so the plan never reuses it (#2167). */
  revision?: number;
}

/**
 * Changeset class for managing model changes.
 * Represents a staging workflow changeset (staged/committed/discarded).
 *
 * Stats are computed on-demand from the changes array, ensuring consistency.
 */
export class Changeset {
  name: string;
  description?: string;
  created: string;
  modified: string;
  changes: Change[] = [];
  status: ChangesetStatus = "staged";

  // Staging workflow fields (required)
  id: string;
  baseSnapshot: string;

  /** The highest sequence number used, unstage events included (see `nextSequenceNumber`). */
  lastSequence?: number;
  /** Recently unstaged changes, kept to rebuild earlier revisions; never committed or applied. */
  unstaged: UnstagedChange[] = [];
  /** Tombstones with `removedAt` at or below this were dropped to keep the list bounded. */
  unstagedPrunedThrough?: number;
  /** Where the changeset came from; absent on changesets made before it was recorded. */
  origin?: ChangesetOrigin;
  /** What it is for, as declared; absent before purposes were declared (see purposeOf). */
  purpose?: ChangesetPurpose;
  /** For a verification record: the plan changeset it verifies. */
  verifies?: string;
  /** For a verification record: what its extraction read. */
  scope?: VerificationScope;
  /** Parts of this plan that landed on their own, oldest first (#1388). */
  landed?: LandedPart[];
  /** Ids of the staged changesets this one builds on (#1292); see StagedChangesetData.dependsOn. */
  dependsOn?: string[];
  /**
   * The reviewer's verdicts as read from review.yaml when the changeset was loaded. Read-only here:
   * `save` never writes it; StagedChangesetStorage.updateReview does, under the changeset's lock.
   */
  review: ChangesetReview = { decisions: {} };

  /**
   * Get statistics derived from changes array, each element and link counted once (#2697).
   * Computed on-demand to ensure always accurate regardless of how changes were added.
   *
   * @returns Statistics object with count of additions, modifications, deletions
   */
  get stats(): {
    additions: number;
    modifications: number;
    deletions: number;
  } {
    // Compute stats from changes array on-demand (never stale)
    const { byOperation } = countStagedChanges(this.changes);
    const count = (...operations: Array<keyof typeof byOperation>) => operations.reduce((sum, op) => sum + (byOperation[op] ?? 0), 0);

    return {
      additions: count("add", "relationship-add"),
      modifications: count("update"),
      deletions: count("delete", "relationship-delete"),
    };
  }

  /**
   * Create changeset from data object.
   * Accepts only StagedChangesetData format with id and baseSnapshot.
   *
   * @param data - Changeset data from storage or API
   */
  constructor(data: StagedChangesetData) {
    this.name = data.name;
    this.description = data.description;
    this.created = data.created;
    this.modified = data.modified;
    // Store changes; preserve sequenceNumber if present from storage
    this.changes = (data.changes || []).map(asStored);
    this.status = data.status || "staged";
    this.id = data.id;
    this.baseSnapshot = data.baseSnapshot;
    if (typeof data.lastSequence === "number") this.lastSequence = data.lastSequence;
    if (Array.isArray(data.unstaged)) this.unstaged = data.unstaged;
    if (typeof data.unstagedPrunedThrough === "number") this.unstagedPrunedThrough = data.unstagedPrunedThrough;
    if (data.origin) this.origin = data.origin;
    if (data.purpose) this.purpose = data.purpose;
    if (data.verifies) this.verifies = data.verifies;
    if (data.scope) this.scope = data.scope;
    if (Array.isArray(data.landed) && data.landed.length > 0) this.landed = data.landed;
    if (Array.isArray(data.dependsOn) && data.dependsOn.length > 0) this.dependsOn = [...data.dependsOn];
    if (data.review) this.review = data.review;
    // Note: Stats are computed from changes array via getter; ignore any stored stats
  }

  /**
   * Create a new changeset with staged status.
   *
   * @param name - Human-readable name for the changeset
   * @param description - Optional description of changes
   * @param id - Unique changeset ID (required)
   * @param baseSnapshot - SHA256 hash of base model at creation (required)
   * @returns New Changeset instance in staged status
   */
  static create(
    name: string,
    description: string | undefined,
    id: string,
    baseSnapshot: string
  ): Changeset {
    const now = new Date().toISOString();
    return new Changeset({
      name,
      description,
      created: now,
      modified: now,
      changes: [],
      status: "staged",
      id,
      baseSnapshot,
    });
  }

  /**
   * Add a change to the changeset.
   * Records element mutation with before/after snapshots for audit purposes.
   *
   * @param type - Type of change (add, update, delete)
   * @param elementId - ID of the element being changed
   * @param layerName - Layer containing the element
   * @param before - Element state before change (for update/delete operations)
   * @param after - Element state after change (for add/update operations)
   * @throws No exceptions; updates modified timestamp on success
   */
  addChange(
    type: "add" | "update" | "delete",
    elementId: string,
    layerName: string,
    before?: Record<string, unknown>,
    after?: Record<string, unknown>
  ): void {
    // One past every number used, unstaged changes and unstage events included, as
    // StagedChangesetStorage.addChanges does
    const sequenceNumber = nextSequenceNumber(this);
    this.changes.push({
      type,
      elementId,
      layerName,
      before,
      after,
      timestamp: new Date().toISOString(),
      sequenceNumber,
    } as StagedChange);
    this.lastSequence = sequenceNumber;
    this.updateModified();
  }

  /**
   * Update the modified timestamp to current time.
   */
  updateModified(): void {
    this.modified = new Date().toISOString();
  }

  /**
   * Get the total number of changes in this changeset.
   *
   * @returns Number of changes (add + update + delete)
   */
  getChangeCount(): number {
    return this.changes.length;
  }

  /**
   * Get all changes of a specific type.
   *
   * @param type - Type of changes to filter for
   * @returns Array of changes matching the type
   */
  getChangesByType(type: "add" | "update" | "delete"): Change[] {
    return this.changes.filter((c) => c.type === type);
  }

  /**
   * Mark changeset as staged.
   * Enables the changeset to accept new changes via staging operations.
   * Updates status and modified timestamp.
   */
  markStaged(): void {
    this.status = "staged";
    this.updateModified();
  }

  /**
   * Mark changeset as committed.
   * Indicates changes have been committed to the base model.
   * Updates status and modified timestamp.
   */
  markCommitted(): void {
    this.status = "committed";
    this.updateModified();
  }

  /**
   * Mark a staged verification record as recorded: its plan landed, so it is kept as the record
   * of what was built and is no longer staged work.
   */
  markRecorded(): void {
    this.status = "recorded";
    this.updateModified();
  }

  /**
   * Mark changeset as discarded.
   * Indicates changes have been discarded without committing.
   * Updates status and modified timestamp.
   */
  markDiscarded(): void {
    this.status = "discarded";
    this.updateModified();
  }

  /**
   * Serialize changeset to JSON.
   * Always returns StagedChangesetData format with sequenceNumbers added.
   *
   * @returns Serialized changeset data suitable for storage
   */
  toJSON(): StagedChangesetData {
    return {
      id: this.id,
      name: this.name,
      description: this.description,
      created: this.created,
      modified: this.modified,
      baseSnapshot: this.baseSnapshot,
      status: this.status,
      // Sequence numbers are kept as staged: they may have gaps where changes were unstaged.
      changes: withSequenceNumbers(this.changes, nextSequenceNumber(this)),
      stats: this.stats,
      ...(this.lastSequence !== undefined ? { lastSequence: this.lastSequence } : {}),
      ...(this.unstaged.length > 0 ? { unstaged: this.unstaged } : {}),
      ...(this.unstagedPrunedThrough !== undefined ? { unstagedPrunedThrough: this.unstagedPrunedThrough } : {}),
      ...(this.origin ? { origin: this.origin } : {}),
      ...(this.purpose ? { purpose: this.purpose } : {}),
      ...(this.verifies ? { verifies: this.verifies } : {}),
      ...(this.scope ? { scope: this.scope } : {}),
      ...(this.dependsOn?.length ? { dependsOn: this.dependsOn } : {}),
    };
  }

  /**
   * Deserialize changeset from JSON data.
   * Accepts StagedChangesetData format.
   *
   * @param data - Serialized changeset data
   * @returns New Changeset instance
   */
  static fromJSON(data: StagedChangesetData): Changeset {
    return new Changeset(data);
  }
}
