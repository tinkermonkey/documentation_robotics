/**
 * A model-aware merge (#1421): what one branch's model changed since the merge base, carried onto
 * another branch's model as a plan the agent reviews.
 *
 * Git merges a model's YAML by line and conflicts in every file both sides touched. This works on the
 * model instead: it takes each side's elements and relationships, finds what `theirs` added, removed
 * and changed against the common `base`, and finds where that meets what `ours` did.
 *
 * Following the founding rule (agents interpret everything), a pairing of elements by type and source
 * reference is a suggestion, never a rule: the same code element under two ids is listed for the agent
 * to confirm, and only an accepted pairing maps ids. Nothing is staged that the model can place without
 * a guess (an element only `theirs` has, an edit to an element `ours` left alone); everything that
 * overlaps is listed for a decision, and what the tool can't see is listed under `notChecked`.
 *
 * The functions here take plain {@link ModelSide}s, so they run on any two models and a base; reading a
 * side from git is {@link modelSideAtRef}.
 */

import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { acceptedGapKey, readAcceptedGaps, type AcceptedGap } from "./accepted-gaps.js";
import type { Change } from "./changeset.js";
import { GIT_READ_CONFIG } from "./git-read-config.js";
import { Model } from "./model.js";
import { deterministicUUID, generateUUID } from "../utils/id-generator.js";

/** What the description of a changeset that changeset_merge staged says, for an unstage to know it by. */
export const STAGED_BY_MERGE = "Staged by changeset_merge";

const run = promisify(execFile);

/** An element as a model side holds it: its stored record, keyed by its dotted path. */
export interface MergeElement {
  path: string;
  layer: string;
  type: string;
  /** The element as stored (`Element.toJSON()`). */
  record: Record<string, unknown>;
}

export interface MergeRelationship {
  /** Dotted paths: UUID ends are resolved when the side is read. */
  source: string;
  predicate: string;
  target: string;
  record: Record<string, unknown>;
}

export interface ModelSide {
  /** By dotted path. */
  elements: Map<string, MergeElement>;
  /** By `source::predicate::target`. */
  relationships: Map<string, MergeRelationship>;
}

export type MergeChange = Omit<Change, "timestamp">;

export interface MergeDecisions {
  /**
   * Pairings the agent accepted, by the id `theirs` calls the element, or `true` for all of them (the
   * agent may accept in bulk, as its own decision). An accepted pairing maps `theirs`' id onto `ours`'
   * element: its links follow, and its accepted gaps are carried onto it.
   */
  acceptPairings?: true | ReadonlySet<string>;
  /** Elements where `theirs`' content wins a conflict (both sides changed the same field, or both added it). */
  takeTheirs?: ReadonlySet<string>;
}

export type OverlapKind =
  | "added-on-both-sides"
  | "changed-on-both-sides"
  | "removed-there-changed-here"
  | "moved-there-changed-here"
  | "changed-there-removed-here"
  | "endpoint-missing-here"
  | "waits-on-pairing";

export interface MergeOverlap {
  kind: OverlapKind;
  /** An element id, or a link as `source --predicate--> target`. */
  id: string;
  /** What differs and what to decide, as a sentence. */
  detail: string;
  /** The fields both sides changed to different values, for a change on both sides. */
  fields?: string[];
}

export interface MergePairing {
  /** The id `theirs` gave the element. */
  theirs: string;
  /** The `ours` element it looks like. */
  ours: string;
  reason: string;
  accepted: boolean;
  /** Fields where the two differ (shown so the agent can judge whether it is one element). */
  differs: string[];
}

export interface MergeResult {
  /** The changes to stage, in an order that lands: elements before the links that need them. */
  changes: MergeChange[];
  counts: {
    elementsAdded: number;
    elementsUpdated: number;
    elementsRemoved: number;
    relationshipsAdded: number;
    relationshipsRemoved: number;
    /** What both sides already agree on: nothing to stage. */
    alreadyAgreed: number;
  };
  /** Elements added by `theirs` that `ours` has under another id, as suggestions. */
  pairings: MergePairing[];
  /** Elements added by `theirs` that match several of `ours`, so no one pairing is suggested. */
  ambiguous: Array<{ theirs: string; candidates: string[] }>;
  /** Where the two meet, for a decision. */
  overlaps: MergeOverlap[];
  /** Accepted gaps that came across on an add or a pairing, by element. */
  acceptedGapsCarried: Array<{ element: string; gaps: number }>;
  /** What the merge could not see, so a clean result is not read as "nothing else differs". */
  notChecked: string[];
}

// ---------------------------------------------------------------------------
// Reading a side
// ---------------------------------------------------------------------------

/** Every element and relationship of the model at `projectRoot`. */
export async function loadModelSide(projectRoot: string): Promise<ModelSide> {
  const model = await Model.load(projectRoot, { lazyLoad: false });
  const elements = new Map<string, MergeElement>();
  const byUuid = new Map<string, string>();
  for (const [layerName, layer] of model.layers) {
    for (const element of layer.listElements()) {
      const record = element.toJSON() as unknown as Record<string, unknown>;
      const dotted = element.path || element.id;
      elements.set(dotted, { path: dotted, layer: element.layer_id || layerName, type: element.type, record });
      if (element.id) byUuid.set(element.id, dotted);
    }
  }
  const relationships = new Map<string, MergeRelationship>();
  // The base's, as the elements are: not what a changeset open here makes of them.
  for (const rel of model.getBaseRelationships()) {
    const source = byUuid.get(rel.source) ?? rel.source;
    const target = byUuid.get(rel.target) ?? rel.target;
    relationships.set(relationshipKey({ source, predicate: rel.predicate, target }), {
      source,
      predicate: rel.predicate,
      target,
      record: { ...(rel as unknown as Record<string, unknown>), source, target },
    });
  }
  return { elements, relationships };
}

/**
 * The model as a git ref holds it, read from a copy of its `documentation-robotics/model/` folder in
 * a temporary directory: the committed model alone. The changeset folders beside it are not read, and
 * on a long-lived model they are most of what git would have to copy (#2748). Throws when the ref has
 * no model.
 */
export async function modelSideAtRef(projectRoot: string, ref: string): Promise<ModelSide> {
  assertRef(ref);
  const top = (await run("git", [...GIT_READ_CONFIG, "rev-parse", "--show-toplevel"], { cwd: projectRoot })).stdout.trim();
  // git names its top folder with symlinks resolved, so the project's path has to be too.
  const rel = path.relative(top, await realpath(projectRoot));
  const folder = path.posix.join(rel.split(path.sep).join("/"), "documentation-robotics", "model");
  const dir = await mkdtemp(path.join(os.tmpdir(), "dr-merge-"));
  try {
    await new Promise<void>((resolve, reject) => {
      const archive = spawn("git", [...GIT_READ_CONFIG, "archive", ref, "--", folder], { cwd: top });
      const tar = spawn("tar", ["-x", "-C", dir]);
      let failure = "";
      archive.stderr.on("data", (d: Buffer) => (failure += d.toString()));
      archive.stdout.pipe(tar.stdin);
      archive.on("error", reject);
      tar.on("error", reject);
      tar.on("close", (code: number) => (code === 0 && !failure ? resolve() : reject(new Error(failure.trim() || `tar exited ${code}`))));
    });
    return await loadModelSide(path.join(dir, rel));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A ref that git would read as an option is refused: refs come from a caller. */
function assertRef(ref: string): void {
  if (ref.startsWith("-")) throw new Error(`'${ref}' is not a branch, tag or commit`);
}

/** The merge base of HEAD and a ref. */
export async function mergeBaseOf(projectRoot: string, ref: string): Promise<string> {
  assertRef(ref);
  return (await run("git", ["merge-base", "HEAD", ref], { cwd: projectRoot })).stdout.trim();
}

// ---------------------------------------------------------------------------
// Comparing content
// ---------------------------------------------------------------------------

const CONTENT_FIELDS = ["name", "description", "source_reference", "accepted_gaps"] as const;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** An element's fields by name: its own, and `attributes.<key>` for each attribute. */
function fieldsOf(record: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of CONTENT_FIELDS) {
    const v = record[f];
    if (v !== undefined && !(Array.isArray(v) && v.length === 0)) out.set(f, canonical(v));
  }
  out.set("type", canonical(record.type));
  const attrs = (record.attributes as Record<string, unknown> | undefined) ?? {};
  for (const [k, v] of Object.entries(attrs)) out.set(`attributes.${k}`, canonical(v));
  return out;
}

/** Fields whose value differs between two records. */
function differingFields(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const fa = fieldsOf(a);
  const fb = fieldsOf(b);
  return [...new Set([...fa.keys(), ...fb.keys()])].filter((k) => fa.get(k) !== fb.get(k)).sort();
}

function sameContent(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return differingFields(a, b).length === 0;
}

function getField(record: Record<string, unknown>, field: string): unknown {
  if (field.startsWith("attributes.")) return (record.attributes as Record<string, unknown> | undefined)?.[field.slice(11)];
  return record[field];
}

function withField(record: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  if (field.startsWith("attributes.")) {
    const attributes = { ...((record.attributes as Record<string, unknown> | undefined) ?? {}) };
    if (value === undefined) delete attributes[field.slice(11)];
    else attributes[field.slice(11)] = value;
    return { ...record, attributes };
  }
  const next = { ...record };
  if (value === undefined) delete next[field];
  else next[field] = value;
  return next;
}

/** Accepted gaps of both sides, one per triple (the first side's entry wins). */
function unionGaps(first: unknown, second: unknown): AcceptedGap[] {
  const seen = new Set<string>();
  const out: AcceptedGap[] = [];
  for (const gap of [...readAcceptedGaps(first), ...readAcceptedGaps(second)]) {
    const key = acceptedGapKey(gap);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(gap);
  }
  return out;
}

export function relationshipKey(rel: { source: string; predicate: string; target: string }): string {
  return `${rel.source}::${rel.predicate}::${rel.target}`;
}

/** `file#symbol` of the first source location that names both; falls back to the file alone only when there is no symbol. */
function sourceKeys(record: Record<string, unknown>): string[] {
  const locations = ((record.source_reference as { locations?: Array<{ file?: string; symbol?: string }> } | undefined)?.locations ?? []);
  return locations.filter((l) => l.file && l.symbol).map((l) => `${l.file}#${l.symbol}`);
}

function layerOf(id: string): string {
  return id.split(".")[0];
}

// ---------------------------------------------------------------------------
// The merge
// ---------------------------------------------------------------------------

/**
 * Compute what carrying `theirs`' changes (since `base`) onto `ours` takes. Changes that need no
 * guess are in `changes`; what needs a decision is in `overlaps` and `pairings`.
 */
export function computeModelMerge(base: ModelSide, theirs: ModelSide, ours: ModelSide, decisions: MergeDecisions = {}): MergeResult {
  const changes: MergeChange[] = [];
  const overlaps: MergeOverlap[] = [];
  const pairings: MergePairing[] = [];
  const ambiguous: MergeResult["ambiguous"] = [];
  const carried: MergeResult["acceptedGapsCarried"] = [];
  const counts: MergeResult["counts"] = {
    elementsAdded: 0,
    elementsUpdated: 0,
    elementsRemoved: 0,
    relationshipsAdded: 0,
    relationshipsRemoved: 0,
    alreadyAgreed: 0,
  };
  const takeTheirs = decisions.takeTheirs ?? new Set<string>();
  const accepts = (id: string): boolean => decisions.acceptPairings === true || !!decisions.acceptPairings?.has(id);

  /** `theirs`' id → `ours`' id, for the ends of links. */
  const idMap = new Map<string, string>();
  const removed = new Set<string>();
  const waiting = new Set<string>();
  /** The elements that `theirs` removed and this branch changed: they stay, with their links. */
  const staysHere = new Set<string>();
  const moves = readMoves(base, ours, theirs);
  const baseById = new Map([...base.elements.values()].map((el) => [el.record.id, el]));
  const movedElsewhere = new Set([...moves.kept.values()].map((el) => el.record.id));
  const claimed = new Set<string>();
  /** `theirs`' id → `ours`' id, of the accepted pairings. */
  const paired = new Map<string, string>();
  const inBase = (id: string): string => paired.get(id) ?? moves.inBase(id);

  const adds: MergeChange[] = [];
  const updates: MergeChange[] = [];
  const deletes: MergeChange[] = [];

  /** Accepted gaps that come with an element, beyond those it had. */
  const carryGaps = (there: MergeElement, was: MergeElement): void => {
    const gain = readAcceptedGaps(there.record.accepted_gaps).length - readAcceptedGaps(was.record.accepted_gaps).length;
    if (gain > 0) carried.push({ element: there.path, gaps: gain });
  };
  const keepHere = (there: MergeElement): void => {
    const here = moves.kept.get(there.path)!;
    idMap.set(there.path, here.path);
    const was = baseById.get(there.record.id);
    const fields = was ? differingFields(was.record, there.record) : [];
    overlaps.push({
      kind: "moved-there-changed-here",
      id: there.path,
      ...(fields.length > 0 ? { fields } : {}),
      detail: `The other branch moved ${was?.path ?? here.path} to ${there.path}; this one has it at ${here.path}, and has changed or moved it or what it would take the id of. It stays there, and the other branch's new links to it are staged at ${here.path}. If the move stands, model_update {"id":"${here.path}","newId":"${there.path}"}${ours.elements.has(there.path) ? ", once what is at that id has another: where the two change places, give one a temporary id first" : ""}. takeTheirs doesn't do it.${fields.length > 0 ? ` The other branch also changed its ${fields.join(", ")}, which is not staged: set what stands with model_update.` : ""}`,
    });
  };

  const oursBySource = new Map<string, string[]>();
  for (const el of ours.elements.values()) {
    if (moves.replaced.has(el.path)) continue;
    for (const key of sourceKeys(el.record)) {
      const k = `${el.type}|${key}`;
      oursBySource.set(k, [...(oursBySource.get(k) ?? []), el.path]);
    }
  }

  // --- Elements `theirs` added
  for (const el of theirs.elements.values()) {
    if (base.elements.has(el.path)) continue;
    const from = moves.from.get(el.path);
    if (from) {
      idMap.set(el.path, el.path);
      adds.push({ type: "add", elementId: el.path, layerName: el.layer, after: { ...el.record, id: generateUUID() }, madeOn: { ...from.record, path: from.path } });
      counts.elementsAdded++;
      carryGaps(el, from);
      continue;
    }
    if (moves.kept.has(el.path)) {
      keepHere(el);
      continue;
    }
    const mine = ours.elements.get(el.path);
    if (mine) {
      idMap.set(el.path, el.path);
      const differs = differingFields(mine.record, el.record);
      if (differs.length === 0) {
        counts.alreadyAgreed++;
      } else if (takeTheirs.has(el.path)) {
        updates.push(updateOf(mine, mergedRecord(mine.record, el.record, new Set(differs))));
        counts.elementsUpdated++;
      } else {
        // Accepted gaps never conflict: they are carried across, one per triple.
        const rest = differs.filter((f) => f !== "accepted_gaps");
        if (differs.includes("accepted_gaps")) {
          const gaps = unionGaps(mine.record.accepted_gaps, el.record.accepted_gaps);
          if (gaps.length > readAcceptedGaps(mine.record.accepted_gaps).length) {
            updates.push(updateOf(mine, withField(mine.record, "accepted_gaps", gaps)));
            counts.elementsUpdated++;
            carried.push({ element: el.path, gaps: gaps.length - readAcceptedGaps(mine.record.accepted_gaps).length });
          }
        }
        if (rest.length > 0) {
          overlaps.push({
            kind: "added-on-both-sides",
            id: el.path,
            fields: rest,
            detail: `Both branches added ${el.path} with different ${rest.join(", ")}. This branch's is kept; takeTheirs: ["${el.path}"] takes the other's.`,
          });
        }
      }
      continue;
    }
    const keys = sourceKeys(el.record);
    const candidates = [...new Set(keys.flatMap((k) => oursBySource.get(`${el.type}|${k}`) ?? []))].filter((id) => !claimed.has(id));
    if (candidates.length === 1) {
      const other = candidates[0];
      const accepted = accepts(el.path);
      pairings.push({
        theirs: el.path,
        ours: other,
        reason: `the same ${el.type} and source reference ${keys.find((k) => sourceKeys(ours.elements.get(other)!.record).includes(k))}`,
        accepted,
        differs: differingFields(ours.elements.get(other)!.record, el.record),
      });
      if (accepted) {
        claimed.add(other);
        paired.set(el.path, other);
        idMap.set(el.path, [...moves.from].find(([, moved]) => moved.path === other)?.[0] ?? other);
        const mineOther = ours.elements.get(other)!;
        const gaps = unionGaps(mineOther.record.accepted_gaps, el.record.accepted_gaps);
        const gain = gaps.length - readAcceptedGaps(mineOther.record.accepted_gaps).length;
        if (gain > 0) {
          updates.push(updateOf(mineOther, withField(mineOther.record, "accepted_gaps", gaps)));
          counts.elementsUpdated++;
          carried.push({ element: other, gaps: gain });
        }
      } else {
        waiting.add(el.path);
      }
      continue;
    }
    if (candidates.length > 1) {
      ambiguous.push({ theirs: el.path, candidates });
      waiting.add(el.path);
      continue;
    }
    // Nothing of ours is like it: it is new here.
    idMap.set(el.path, el.path);
    adds.push({ type: "add", elementId: el.path, layerName: el.layer, after: moves.asNew(el) });
    counts.elementsAdded++;
    const gapCount = readAcceptedGaps(el.record.accepted_gaps).length;
    if (gapCount > 0) carried.push({ element: el.path, gaps: gapCount });
  }

  // --- Elements `theirs` removed or changed
  for (const baseEl of base.elements.values()) {
    const at = theirs.elements.get(baseEl.path);
    if (at && moves.kept.has(at.path)) keepHere(at);
    const there = at && !moves.kept.has(at.path) ? at : undefined;
    const here = ours.elements.get(baseEl.path);
    if (here && moves.left.has(here.path) && !moves.from.has(here.path)) {
      // Moved away: what goes is its place here, and the element and its links are at the new id.
      deletes.push({ type: "delete", elementId: here.path, layerName: here.layer, before: here.record });
      counts.elementsRemoved++;
      if (there) {
        idMap.set(there.path, there.path);
        adds.push({ type: "add", elementId: there.path, layerName: there.layer, after: moves.asNew(there) });
        counts.elementsAdded++;
        const gaps = readAcceptedGaps(there.record.accepted_gaps).length;
        if (gaps > 0) carried.push({ element: there.path, gaps });
      }
      continue;
    }
    if (here && movedElsewhere.has(here.record.id)) {
      // It stays, and is listed with the id it moved to. What came to its id there has no place here.
      if (there) overlaps.push({ kind: "added-on-both-sides", id: there.path, fields: differingFields(here.record, there.record), detail: `The other branch moved the element at ${there.path} and added another there. This branch keeps the first at that id, so the new one is not staged: rename one of them.` });
      continue;
    }
    // Paired with one that `theirs` has under another id, it isn't gone.
    if (!there && claimed.has(baseEl.path)) continue;
    if (!there) {
      if (!here) {
        counts.alreadyAgreed++;
      } else if (at && !moves.isKnown(here)) {
        staysHere.add(here.path);
        overlaps.push({
          kind: "removed-there-changed-here",
          id: baseEl.path,
          detail: `The other branch has another element at ${baseEl.path}. Whether it removed this one or moved it can't be told: its stored id is missing, or another element has it too. Nothing is removed: delete it with model_delete if it should go.`,
        });
      } else if (sameContent(baseEl.record, here.record)) {
        deletes.push({ type: "delete", elementId: here.path, layerName: here.layer, before: here.record });
        removed.add(here.path);
        counts.elementsRemoved++;
      } else {
        staysHere.add(here.path);
        overlaps.push({
          kind: "removed-there-changed-here",
          id: baseEl.path,
          fields: differingFields(baseEl.record, here.record),
          detail: `The other branch removed ${baseEl.path}; this one changed ${differingFields(baseEl.record, here.record).join(", ")}. Nothing is removed: delete it with model_delete if the removal stands.`,
        });
      }
      continue;
    }
    if (moves.from.has(there.path) && here) {
      // Another takes the id, also where it reads the same as the one that was there.
      const from = moves.from.get(there.path)!;
      idMap.set(there.path, there.path);
      updates.push({ ...updateOf(here, { ...there.record, id: here.record.id }), madeOn: { ...from.record, path: from.path } });
      counts.elementsUpdated++;
      carryGaps(there, from);
      continue;
    }
    if (sameContent(baseEl.record, there.record)) {
      continue;
    }
    // `theirs` changed it
    const theirFields = differingFields(baseEl.record, there.record);
    if (!here) {
      if (takeTheirs.has(baseEl.path)) {
        adds.push({ type: "add", elementId: there.path, layerName: there.layer, after: moves.asNew(there) });
        idMap.set(there.path, there.path);
        counts.elementsAdded++;
      } else {
        overlaps.push({
          kind: "changed-there-removed-here",
          id: baseEl.path,
          fields: theirFields,
          detail: `The other branch changed ${theirFields.join(", ")} on ${baseEl.path}, which this branch removed. Nothing is added back: takeTheirs: ["${baseEl.path}"] adds it as the other branch has it.`,
        });
      }
      continue;
    }
    idMap.set(baseEl.path, baseEl.path);
    if (sameContent(here.record, there.record)) {
      counts.alreadyAgreed++;
      continue;
    }
    const ourFields = new Set(differingFields(baseEl.record, here.record));
    const take = takeTheirs.has(baseEl.path);
    const conflicts = theirFields.filter(
      (f) => f !== "accepted_gaps" && ourFields.has(f) && canonical(getField(here.record, f)) !== canonical(getField(there.record, f))
    );
    const apply = new Set(theirFields.filter((f) => take || !conflicts.includes(f)));
    const next = mergedRecord(here.record, there.record, apply, ourFields);
    if (!sameContent(next, here.record)) {
      // Another element there, and not one whose move can be told: the change says nothing of which it is.
      const isOther = there.record.id !== here.record.id && there.record.id !== baseEl.record.id;
      updates.push({ ...updateOf(here, next), ...(isOther ? { madeOn: undefined } : {}) });
      counts.elementsUpdated++;
      const gain = readAcceptedGaps(next.accepted_gaps).length - readAcceptedGaps(here.record.accepted_gaps).length;
      if (gain > 0) carried.push({ element: baseEl.path, gaps: gain });
    }
    if (conflicts.length > 0 && !take) {
      overlaps.push({
        kind: "changed-on-both-sides",
        id: baseEl.path,
        fields: conflicts,
        detail: `Both branches changed ${conflicts.join(", ")} on ${baseEl.path}. This branch's values are kept and the other fields merged; takeTheirs: ["${baseEl.path}"] takes the other's.`,
      });
    }
  }

  // --- Links
  const mapEnd = (id: string): string | undefined => idMap.get(id) ?? (ours.elements.has(id) && !moves.unplaced.has(id) ? id : undefined);
  const relAdds: MergeChange[] = [];
  const relDeletes: MergeChange[] = [];
  /** The links of the elements the merge removes: after the deletes, as what comes with them. */
  const deletedAlong: MergeChange[] = [];
  const planned = new Set<string>();

  /** The links of the base that `theirs` still has, moved along with an element or not. */
  const stillThere = new Set([...theirs.relationships.values()].map((rel) => relationshipKey({ source: inBase(rel.source), predicate: rel.predicate, target: inBase(rel.target) })));
  /** What `ours` calls the element at this id of `theirs`, before the merge moves it. */
  const inOurs = (id: string, mapped: string): string => moves.from.get(id)?.path ?? paired.get(id) ?? (moves.left.has(id) ? moves.inBase(id) : mapped);

  for (const rel of theirs.relationships.values()) {
    if (base.relationships.has(relationshipKey({ source: inBase(rel.source), predicate: rel.predicate, target: inBase(rel.target) }))) continue;
    const source = mapEnd(rel.source);
    const target = mapEnd(rel.target);
    const label = `${rel.source} --${rel.predicate}--> ${rel.target}`;
    if (!source || !target) {
      const holds = [rel.source, rel.target].filter((e) => waiting.has(e));
      if (holds.length > 0) {
        overlaps.push({
          kind: "waits-on-pairing",
          id: label,
          detail: `Held until ${holds.join(" and ")} ${holds.length > 1 ? "are" : "is"} paired with an element of this branch (acceptPairings) or added (it is listed with the pairings).`,
        });
      } else {
        const gone = [rel.source, rel.target].filter((e) => !mapEnd(e));
        overlaps.push({
          kind: "endpoint-missing-here",
          id: label,
          detail: `${gone.join(" and ")} is not in this branch's model (it was removed or never added here, or this merge doesn't stage it), so the link is not staged.`,
        });
      }
      continue;
    }
    if (removed.has(source) || removed.has(target)) {
      overlaps.push({
        kind: "endpoint-missing-here",
        id: label,
        detail: `${removed.has(source) ? source : target} is removed by this merge, so the link is not staged.`,
      });
      continue;
    }
    const key = relationshipKey({ source, predicate: rel.predicate, target });
    if (ours.relationships.has(relationshipKey({ source: inOurs(rel.source, source), predicate: rel.predicate, target: inOurs(rel.target, target) })) || planned.has(key)) {
      counts.alreadyAgreed++;
      continue;
    }
    planned.add(key);
    relAdds.push({
      type: "relationship-add",
      elementId: key,
      layerName: (rel.record.layer as string | undefined) ?? layerOf(source),
      after: { ...rel.record, source, target },
    });
    counts.relationshipsAdded++;
  }

  const deletedLinks = new Set<string>();
  for (const rel of base.relationships.values()) {
    if (stillThere.has(relationshipKey(rel)) || staysHere.has(rel.source) || staysHere.has(rel.target)) continue;
    const key = relationshipKey(rel);
    const mine = ours.relationships.get(key);
    if (!mine) {
      counts.alreadyAgreed++;
      continue;
    }
    deletedLinks.add(key);
    // It goes with the element that another takes the id of.
    if (moves.replaced.has(mine.source) || moves.replaced.has(mine.target)) {
      counts.relationshipsRemoved++;
      continue;
    }
    // Whether their branch removed the link before it deleted the element, two models can't say.
    (removed.has(mine.source) || removed.has(mine.target) ? deletedAlong : relDeletes).push({ type: "relationship-delete", elementId: key, layerName: (mine.record.layer as string | undefined) ?? layerOf(mine.source), before: mine.record });
    counts.relationshipsRemoved++;
  }
  // Links of this branch that end on an element the merge removes go with it: the delete would leave them dangling.
  for (const rel of ours.relationships.values()) {
    const key = relationshipKey(rel);
    if (deletedLinks.has(key)) continue;
    // With the element that another takes the id of: the landing takes them along.
    if (moves.replaced.has(rel.source) || moves.replaced.has(rel.target)) counts.relationshipsRemoved++;
    else if (removed.has(rel.source) || removed.has(rel.target)) {
      deletedLinks.add(key);
      deletedAlong.push({ type: "relationship-delete", elementId: key, layerName: (rel.record.layer as string | undefined) ?? layerOf(rel.source), before: rel.record });
      counts.relationshipsRemoved++;
    }
  }

  // Links and elements that go, at the ids they have here; then what comes to those ids; then the links made there.
  changes.push(...relDeletes, ...deletes, ...deletedAlong, ...adds, ...updates, ...relAdds);

  return {
    changes,
    counts,
    pairings,
    ambiguous,
    overlaps,
    acceptedGapsCarried: carried,
    notChecked: [
      "A rename is known by the element's stored id. An element made again under another id, or one that both branches moved under ids that others had, is read as a removal and an add or as a change at its id: the pairings suggest the same code element under two ids; confirm them.",
      "Link properties and categories are not compared, only which links exist.",
      "An element's relationships are matched by dotted id; a link `theirs` added from or to an element `ours` renamed is listed as missing an endpoint, and one it removed there is not listed: it is still at the new id (#2935).",
      "The merge reads each model's elements and links, not its generated reports or README: regenerate those after landing.",
    ],
  };
}

/** The stored ids that two elements of a side have, as an entry copied by hand does: they don't say which element is which. */
function sharedIds(side: ModelSide): unknown[] {
  const seen = new Set<unknown>();
  return [...side.elements.values()].flatMap(({ record }) => (seen.size === seen.add(record.id).size ? [record.id] : []));
}

/** Which elements `theirs` moved to another id, by their stored ids: a merge reads the sides by dotted id. */
interface Moves {
  /** By the id an element has in `theirs`: the one of ours the merge moves there, as it is here. */
  from: Map<string, MergeElement>;
  /** By the id an element has in `theirs`: where ours has it, which changed or moved it too, so the merge leaves it. */
  kept: Map<string, MergeElement>;
  /** The ids here that a moved element leaves. */
  left: Set<string>;
  /** The ids here of elements that another takes the id of, and that are nowhere in `theirs`. */
  replaced: Set<string>;
  /** The ids of elements that are new in `theirs`, where this branch keeps the one that had the id: they aren't staged. */
  unplaced: Set<string>;
  /** Whether its stored id says which element it is: it has one, and no other has the same. */
  isKnown(el: MergeElement): boolean;
  /** An element of `theirs` as a new one here: under a stored id of its own where another has its. */
  asNew(el: MergeElement): Record<string, unknown>;
  /** What the base calls the element at this id of `theirs`: one that is new at the id of a moved one is none of the base's. */
  inBase(id: string): string;
}

function readMoves(base: ModelSide, ours: ModelSide, theirs: ModelSide): Moves {
  const shared = new Set([base, ours, theirs].flatMap(sharedIds));
  const byId = (side: ModelSide) => new Map([...side.elements.values()].filter((el) => !shared.has(el.record.id)).map((el) => [el.record.id, el]));
  const [oursById, baseById] = [byId(ours), byId(base)];
  const isUnchanged = (el: MergeElement) => {
    const was = base.elements.get(el.path)?.record;
    return !!was && was.id === el.record.id && sameContent(was, el.record);
  };
  const from = new Map<string, MergeElement>();
  for (const el of theirs.elements.values()) {
    const here = oursById.get(el.record.id);
    if (!here || here.path === el.path || here.type !== el.type) continue;
    const there = ours.elements.get(el.path);
    if (isUnchanged(here) && (there ? isUnchanged(there) : !base.elements.has(el.path))) from.set(el.path, here);
  }
  // One moves only where what is at its new id goes too: deleted there, or moved as well.
  const theirIds = new Set([...theirs.elements.values()].map((el) => el.record.id));
  const isFreed = (path: string) => {
    const there = ours.elements.get(path);
    return !there || !theirIds.has(there.record.id) || [...from.values()].includes(there);
  };
  for (let blocked: string | undefined; (blocked = [...from.keys()].find((path) => !isFreed(path))); ) from.delete(blocked);
  const left = new Set([...from.values()].map((el) => el.path));
  const kept = new Map<string, MergeElement>();
  for (const el of theirs.elements.values()) {
    const here = oursById.get(el.record.id);
    if (here && here.path !== el.path && here.type === el.type && !from.has(el.path) && baseById.get(el.record.id)?.path !== el.path) kept.set(el.path, here);
  }
  const places = new Set([...kept.values()].map((el) => el.path));
  const unplaced = new Set([...places].filter((path) => theirs.elements.has(path) && !from.has(path) && !kept.has(path) && baseById.get(theirs.elements.get(path)!.record.id)?.path !== path));
  return {
    from,
    kept,
    left,
    unplaced,
    isKnown: (el) => !shared.has(el.record.id) && el.record.id !== deterministicUUID(el.path),
    asNew: (el) => (shared.has(el.record.id) || oursById.has(el.record.id) ? { ...el.record, id: generateUUID() } : el.record),
    replaced: new Set([...from.keys()].filter((path) => ours.elements.has(path) && !left.has(path))),
    inBase: (id) => {
      const was = from.get(id)?.path ?? (kept.has(id) ? baseById.get(kept.get(id)!.record.id)?.path : undefined);
      return was ?? (left.has(id) || unplaced.has(id) ? `${id} (new)` : id);
    },
  };
}

function updateOf(here: MergeElement, after: Record<string, unknown>): MergeChange {
  return { type: "update", elementId: here.path, layerName: here.layer, before: here.record, after };
}

/**
 * `here`'s record with `apply`'s fields taken from `there`. Accepted gaps are merged, never replaced,
 * when this side changed them too: `there`'s are added to `here`'s, one per triple. When only `there`
 * changed them (a gap reopened, say), its list stands.
 */
function mergedRecord(
  here: Record<string, unknown>,
  there: Record<string, unknown>,
  apply: ReadonlySet<string>,
  ourFields: ReadonlySet<string> = new Set()
): Record<string, unknown> {
  let next = { ...here };
  for (const field of apply) {
    if (field === "accepted_gaps" && ourFields.has(field)) {
      const gaps = unionGaps(here.accepted_gaps, there.accepted_gaps);
      next = withField(next, field, gaps.length ? gaps : undefined);
    } else {
      next = withField(next, field, getField(there, field));
    }
  }
  return next;
}
