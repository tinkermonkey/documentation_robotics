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
import { matchElements, sharedStoredIds, type MatchedElement } from "./model-merge-match.js";
import { generateUUID, namesShareAnId, standInId } from "../utils/id-generator.js";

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
  /**
   * Elements where `theirs` wins, by the id they are listed with: its content where both sides changed a field or added the
   * element, and the element itself, with its links, where `ours` removed it or it may be another of `ours`.
   */
  takeTheirs?: ReadonlySet<string>;
}

export type OverlapKind =
  | "added-on-both-sides"
  | "changed-on-both-sides"
  | "removed-there-changed-here"
  | "moved-there-changed-here"
  | "changed-there-removed-here"
  | "id-taken-here"
  | "unclear-which-element"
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

const CONTENT_FIELDS = ["name", "description", "source_reference", "accepted_gaps", "references"] as const;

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

/**
 * The accepted gaps of both branches, one per triple: a gap that one accepted, reopened or gave another reason since the
 * base is as that one left it. Where both did something else to one, this branch's stands, or `theirs` with `take`.
 */
function mergeGaps(base: unknown, here: unknown, there: unknown, take = false): { gaps: AcceptedGap[]; isConflict: boolean } {
  const byKey = (gaps: unknown) => new Map(readAcceptedGaps(gaps).map((gap) => [acceptedGapKey(gap), gap]));
  const [was, mine, other] = [byKey(base), byKey(here), byKey(there)];
  const says = (gap: AcceptedGap | undefined) => gap && canonical([gap.reason, gap.disposition]);
  let isConflict = false;
  const gaps = [...new Set([...mine.keys(), ...other.keys()])].flatMap((key) => {
    const [before, ours, theirs] = [was.get(key), mine.get(key), other.get(key)];
    if (says(ours) === says(theirs) || says(theirs) === says(before)) return ours ?? [];
    if (says(ours) === says(before)) return theirs ?? [];
    isConflict = true;
    return (take ? theirs : ours) ?? [];
  });
  return { gaps, isConflict };
}

export function relationshipKey(rel: { source: string; predicate: string; target: string }): string {
  return `${rel.source}::${rel.predicate}::${rel.target}`;
}

/** `file#symbol` of each source location that names both. */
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

/** What the merge does with an element here: leaves it where it is, moves it to its id there, deletes it, or adds it. */
type Step = "stays" | "moves" | "goes" | "comes" | "none";

interface Merged extends MatchedElement {
  /** What `theirs` has under other ids, by accepted pairings. */
  paired?: MergeElement[];
  step: Step;
  /** This branch has made links to it since the base. */
  isLinkedHere?: boolean;
  /** One it is linked with here that shares its stored id. Landing a change of any link of this element can put that link on the other: #2948, which makes this unneeded. */
  tiedTo?: Merged;
}

/**
 * Compute what carrying `theirs`' changes (since `base`) onto `ours` takes. Changes that need no
 * guess are in `changes`; what needs a decision is in `overlaps` and `pairings`.
 *
 * It merges element by element, as {@link matchElements} finds them, and not by dotted id, which either
 * branch may have given to another (#2935). Where both branches changed the same thing, this branch's stays
 * and is listed. An element `theirs` removed also stays where this branch only linked it.
 */
export function computeModelMerge(base: ModelSide, theirs: ModelSide, ours: ModelSide, decisions: MergeDecisions = {}): MergeResult {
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
  /** By the id it is listed with: the one it has here, or there where this branch has it no more and no other at that id. */
  const isTaken = (el: MergeElement): boolean => takeTheirs.has(el.path) && !ours.elements.has(el.path);
  const takes = (el: MatchedElement): boolean => (el.ours ? takeTheirs.has(el.ours.path) : isTaken(el.theirs!));

  const elements: Merged[] = matchElements(base, theirs, ours).flatMap(apartWhereRemade).map((el) => ({ ...el, step: "none" as Step }));
  const sharedHere = sharedStoredIds(ours.elements.values());
  const isShared = (el: Merged): boolean => !!el.ours && sharedHere.has(el.ours.record.id);

  // --- What one that can't be told may be
  /** The elements there that may be one of the base's, by which. */
  const mayBe = new Map<MergeElement, Merged>();
  for (const el of elements) {
    const open = el.maybeTheirs?.filter((one) => !isTaken(one));
    el.maybeTheirs = open?.length ? open : undefined;
    for (const one of el.maybeTheirs ?? []) mayBe.set(one, el);
  }

  // --- Pairings
  const bySource = new Map<string, Merged[]>();
  for (const el of elements) for (const key of el.ours ? sourceKeys(el.ours.record) : []) bySource.set(`${el.ours!.type}|${key}`, [...(bySource.get(`${el.ours!.type}|${key}`) ?? []), el]);
  const waiting = new Set<string>();
  /** The elements here that a pairing nobody has decided names, by the one there. */
  const asked = new Map<Merged, string>();
  /** What is `ambiguous`, by the id there. */
  const severalHere = new Map<string, string[]>();
  const isPaired = new Set<Merged>();
  for (const el of elements) {
    const there = el.theirs;
    if (!there || el.base || el.ours || mayBe.has(there) || takes(el)) continue;
    const keys = sourceKeys(there.record);
    const candidates = [...new Set(keys.flatMap((key) => bySource.get(`${there.type}|${key}`) ?? []))];
    if (candidates.length === 0) continue;
    if (candidates.length > 1) {
      severalHere.set(there.path, candidates.map((one) => one.ours!.path));
      ambiguous.push({ theirs: there.path, candidates: severalHere.get(there.path)! });
    } else {
      const mine = candidates[0].ours!;
      const accepted = accepts(there.path);
      pairings.push({
        theirs: there.path,
        ours: mine.path,
        reason: `the same ${there.type} and source reference ${keys.find((key) => sourceKeys(mine.record).includes(key))}`,
        accepted,
        differs: differingFields(mine.record, there.record),
      });
      if (accepted) {
        candidates[0].paired = [...(candidates[0].paired ?? []), there];
        isPaired.add(el);
        continue;
      }
    }
    waiting.add(there.path);
    for (const one of candidates) asked.set(one, there.path);
  }

  // --- Links, by the elements at their ends wherever each has them
  const known = elements.filter((el) => !isPaired.has(el));
  const at = { base: new Map<string, Merged>(), theirs: new Map<string, Merged>(), ours: new Map<string, Merged>() };
  for (const el of known) {
    for (const side of ["base", "theirs", "ours"] as const) if (el[side]) at[side].set(el[side].path, el);
    for (const one of el.paired ?? []) at.theirs.set(one.path, el);
  }
  const numbers = new Map(known.map((el, index) => [el, index]));
  const keyOf = (source: Merged | string, predicate: string, target: Merged | string): string => {
    const nameOf = (one: Merged | string) => (typeof one === "string" ? one : String(numbers.get(one)));
    return `${nameOf(source)}::${predicate}::${nameOf(target)}`;
  };
  const linksOf = (side: "base" | "theirs" | "ours"): Map<string, LinkOf> => {
    const end = (id: string): Merged | string => at[side].get(id) ?? at.ours.get(id) ?? id;
    return new Map(
      [...{ base, theirs, ours }[side].relationships.values()].map((rel) => {
        const [source, target] = [end(rel.source), end(rel.target)];
        return [keyOf(source, rel.predicate, target), { rel, source, target }];
      })
    );
  };
  const links = { base: linksOf("base"), theirs: linksOf("theirs"), ours: linksOf("ours") };
  for (const [key, { source, target }] of links.ours) {
    if (typeof source === "string" || typeof target === "string") {
      for (const end of [source, target]) if (typeof end !== "string" && !links.base.has(key)) end.isLinkedHere = true;
      continue;
    }
    if (!links.base.has(key)) source.isLinkedHere = target.isLinkedHere = true;
    if (isShared(source)) target.tiedTo = source;
    if (isShared(target)) source.tiedTo = target;
  }
  // A move or a delete changes the links of what it is linked with.
  const neighbours = new Map<Merged, Merged[]>();
  for (const { source, target } of links.ours.values()) {
    if (typeof source === "string" || typeof target === "string") continue;
    neighbours.set(source, [...(neighbours.get(source) ?? []), target]);
    neighbours.set(target, [...(neighbours.get(target) ?? []), source]);
  }

  // --- What becomes of each
  const isEditedHere = (el: Merged): boolean => !!el.base && !!el.ours && !sameContent(el.base.record, el.ours.record);
  const isMovedHere = (el: Merged): boolean => !!el.base && !!el.ours && el.base.path !== el.ours.path;
  const isMovedThere = (el: Merged): boolean => !!el.theirs && el.theirs.path !== (el.base ?? el.ours)?.path;
  const isChangedThere = (el: Merged): boolean => isMovedThere(el) || (!!el.base && !!el.theirs && !sameContent(el.base.record, el.theirs.record));
  const isRetyped = ({ theirs: there, ours: mine }: Merged) => !!there && !!mine && there.type !== mine.type;
  const stepOf = (el: Merged): Step => {
    if (!el.ours) {
      if (!el.theirs) return "none";
      if (el.base || mayBe.has(el.theirs)) return takes(el) ? "comes" : "none";
      return waiting.has(el.theirs.path) ? "none" : "comes";
    }
    if (isShared(el)) return "stays";
    if (!el.theirs) {
      const isKept = !el.base || el.paired || el.maybeTheirs || asked.has(el) || isEditedHere(el) || isMovedHere(el) || el.isLinkedHere;
      return isKept ? "stays" : "goes";
    }
    const isFollowed = isMovedThere(el) && el.theirs.path !== el.ours.path && el.base && !isEditedHere(el) && !isMovedHere(el);
    return isFollowed ? "moves" : "stays";
  };
  const tied = new Map<Merged, Merged>();
  for (const el of known) {
    el.step = stepOf(el);
    if (el.step !== "moves" && el.step !== "goes") continue;
    const tie = [el, ...(neighbours.get(el) ?? [])].find((one) => one.tiedTo)?.tiedTo;
    if (!tie) continue;
    el.step = "stays";
    tied.set(el, tie);
  }
  /** The links of an element that stay here, and that the other branch doesn't have: the type it has there may not allow them. */
  const onlyHere = (el: Merged, asOne?: MergeElement): MergeRelationship[] =>
    [...links.ours].flatMap(([key, { rel, source, target }]) => {
      const one = asOne && at.theirs.get(asOne.path);
      const isThere = links.theirs.has(key) || (!!one && links.theirs.has(keyOf(source === el ? one : source, rel.predicate, target === el ? one : target)));
      if ((source !== el && target !== el) || isThere) return [];
      const isRemoved = links.base.has(key) && [source, target].every((end) => typeof end !== "string" && (end.theirs || end.step === "goes"));
      return isRemoved ? [] : [rel];
    });
  for (const el of known) if (el.step === "moves" && isRetyped(el) && onlyHere(el).length > 0) el.step = "stays";
  // One has the id it has there only where what is at that id here leaves it.
  const held = new Map(known.filter((el) => el.step === "stays").map((el) => [el.ours!.path, el]));
  const isHeld = (el: Merged) => (el.step === "moves" || el.step === "comes") && held.has(el.theirs!.path);
  const shutOut = new Set<Merged>();
  for (let el: Merged | undefined; (el = known.find(isHeld)); ) {
    el.step = el.step === "moves" ? "stays" : "none";
    if (el.ours) held.set(el.ours.path, el);
    else shutOut.add(el);
  }

  /** Where an element is once the merge has landed. */
  const placeOf = (el: Merged): string | undefined => (el.step === "stays" ? el.ours!.path : el.step === "moves" || el.step === "comes" ? el.theirs!.path : undefined);
  const spare = (id: string): string => {
    for (let n = 2; ; n++) if (![base, theirs, ours].some((side) => side.elements.has(`${id}-${n}`))) return `${id}-${n}`;
  };
  /** What gives the elements here that share `el`'s stored id one each: the one it isn't of gets its own. */
  const ownId = (el: Merged): string => {
    const id = el.ours!.record.id;
    const holders = known.filter((one) => one.ours?.record.id === id);
    const isItsOwn = (one: Merged) => [one.base, one.theirs].some((side) => side?.record.id === id);
    const ownOf = (one: Merged) => [one.theirs, one.base].find((side) => side && side.record.id !== id && !sharedStoredIds([...ours.elements.values(), side]).has(side.record.id))?.record.id;
    const wrong = holders.find((one) => ownOf(one)) ?? holders.find((one) => !isItsOwn(one)) ?? el;
    const { path } = wrong.ours!;
    return `${path} has the stored id of another element here (${holders.filter((one) => one !== wrong).map((one) => one.ours!.path).join(", ")}). Give it \`id: ${ownOf(wrong) ?? standInId(String(id), path)}\` in its model file in place of \`id: ${id}\`, commit that, and run changeset_merge again`;
  };
  /** The call, or what has to be done first where an element it changes shares its stored id: that wouldn't land. */
  const callOn = (paths: string[], call: string, then = ""): string => {
    const unclear = paths.map((id) => at.ours.get(id)).flatMap((el) => (el && isShared(el) ? [el] : el?.tiedTo ? [el.tiedTo] : []))[0];
    return unclear ? `first: ${ownId(unclear)}` : `${call}${then}`;
  };
  /** The call that gives an element another id, with what makes room for it there. */
  const moveCall = (from: string, to: string, then = "", there?: MergeElement): string => {
    // Another type has other attributes, and its id comes with it.
    const el = at.ours.get(from);
    const isRetype = !!there && !!el?.ours && there.type !== el.ours.type;
    const move = { id: from, newId: to, ...(isRetype ? { type: there.type, attributes: there.record.attributes ?? {} } : {}) };
    const unlink = isRetype ? onlyHere(el, there).map(({ source, predicate, target }) => `relationship_delete ${JSON.stringify({ source, predicate, target })}`) : [];
    const first = unlink.length > 0 ? `remove those of its links that a ${there!.type} can't have (${unlink.join(", ")}), then ` : "";
    return held.has(to) ? callOn([from, to], `${first}model_update ${JSON.stringify({ updates: [{ id: to, newId: spare(to) }, move] })}`, then) : callOn([from], `${first}model_update ${JSON.stringify(move)}`, then);
  };
  const deleteCall = (id: string): string => callOn([id], `model_delete ${JSON.stringify({ id, force: true })}`);
  const TIED = "landing that can put a link of an element that shares its stored id on the other.";
  const AGAIN = ", land and commit that, and run changeset_merge again";
  /** How takeTheirs brings in an element there, once its id is free here. */
  const takeCall = (id: string): string => {
    const take = `takeTheirs: ["${id}"]`;
    if (!ours.elements.has(id)) return take;
    return held.has(id) ? `this branch has another element at that id ("${held.get(id)!.ours!.record.name}"): give that one another, ${moveCall(id, spare(id), AGAIN)} with ${take}, which` : `once this merge has landed and is committed, ${take}`;
  };

  const withPaired = (el: Merged, record: Record<string, unknown>): Record<string, unknown> => {
    if (!el.paired) return record;
    // A gap that this branch reopened stays reopened.
    const keysOf = (gaps: unknown) => readAcceptedGaps(gaps).map(acceptedGapKey);
    const reopened = new Set(keysOf(el.base?.record.accepted_gaps).filter((key) => !keysOf(el.ours!.record.accepted_gaps).includes(key)));
    const gaps = unionGaps(record.accepted_gaps, el.paired.flatMap((one) => readAcceptedGaps(one.record.accepted_gaps).filter((gap) => !reopened.has(acceptedGapKey(gap)))));
    return gaps.length > readAcceptedGaps(record.accepted_gaps).length ? withField(record, "accepted_gaps", gaps) : record;
  };

  const labelOf = (rel: MergeRelationship) => `${rel.source} --${rel.predicate}--> ${rel.target}`;

  // --- What is listed of each
  const list = (kind: OverlapKind, id: string, detail: string, fields: string[] = []) => void overlaps.push({ kind, id, ...(fields.length > 0 ? { fields } : {}), detail });
  for (const el of known) {
    const { base: was, theirs: there, ours: mine } = el;
    if (el.paired && isShared(el) && !sameContent(withPaired(el, mine!.record), mine!.record)) {
      list("unclear-which-element", mine!.path, `The accepted gaps of ${el.paired.map((one) => one.path).join(" and ")}, paired with it, are not staged: ${ownId(el)}.`);
    }
    if (there && !mine && !was) {
      if (!shutOut.has(el)) {
        const one = mayBe.get(there);
        if (el.step === "none" && one && !one.ours && !one.maybeOurs) {
          list("changed-there-removed-here", there.path, `The other branch has ${there.path}, which may be ${one.base!.path} under another id, and this branch removed that. Nothing is added back. If it stands, ${takeCall(there.path)} adds it, with its links.`);
        }
        continue;
      }
      const holder = held.get(there.path)!;
      // Its id there, where only the other branch moved it: where this one did too, that would undo its move.
      const free = holder.theirs && isMovedThere(holder) && !isMovedHere(holder) && !held.has(holder.theirs.path) ? holder.theirs.path : spare(there.path);
      list(
        "id-taken-here",
        there.path,
        `The other branch has a new element at ${there.path} ("${there.record.name}"), and this one has another there ("${holder.ours!.record.name}"), which stays. The new one and its links are not staged. To bring it in, give the one here another id: ${moveCall(there.path, free, AGAIN, free === holder.theirs?.path ? holder.theirs : undefined)}.`
      );
      continue;
    }
    if (!was) {
      if (there && mine && isShared(el) && (there.path !== mine.path || !sameContent(there.record, mine.record))) {
        list("unclear-which-element", mine.path, `Both branches have it, and the other's ${there.path !== mine.path ? `at ${there.path}` : `has another ${differingFields(mine.record, there.record).join(", ")}`}, which is not staged: ${ownId(el)}.`);
      } else if (there && mine && there.path !== mine.path) {
        list("moved-there-changed-here", there.path, `Both branches have this element, by its stored id: the other at ${there.path}, this one at ${mine.path}. It stays there. If the other's id stands, once this merge has landed, ${moveCall(mine.path, there.path, "", there)}.`);
      }
      continue;
    }
    const fields = there ? differingFields(was.record, there.record) : [];
    if (mine && isShared(el) && (!there || isChangedThere(el))) {
      list("unclear-which-element", mine.path, `The other branch ${there ? [isMovedThere(el) ? `moved it to ${there.path}` : "", fields.length > 0 ? `changed its ${fields.join(", ")}` : ""].filter(Boolean).join(" and ") : "removed it"}, which is not staged: ${ownId(el)}.`, fields);
      continue;
    }
    if (mine && tied.has(el)) {
      list("unclear-which-element", mine.path, `The other branch ${there ? `moved ${mine.path} to ${there.path}` : "removed it"}, which is not staged: ${TIED} ${ownId(tied.get(el)!)}.`);
      continue;
    }
    if (mine && el.maybeTheirs) {
      const ids = el.maybeTheirs.map((one) => one.path);
      list(
        "unclear-which-element",
        mine.path,
        `The other branch no longer has ${was.path} at that id, and has ${ids.join(" and ")}, which may be the same element moved: no stored id tells. Neither is staged. If it is the same, ${moveCall(mine.path, ids[0], AGAIN, el.maybeTheirs[0])}. If it is another, ${ids.map(takeCall).join(" and ")} adds it as one.`
      );
      continue;
    }
    if (!mine && el.maybeOurs && (!there || isChangedThere(el)) && el.step === "none") {
      const ids = el.maybeOurs.map((one) => one.path);
      if (!there && el.maybeTheirs) {
        const [id] = el.maybeTheirs.map((one) => one.path);
        list(
          "unclear-which-element",
          id,
          `Neither branch has ${was.path} at that id any more. The other has ${el.maybeTheirs.map((one) => one.path).join(" and ")}, and this one ${ids.join(" and ")}, which may be the same element moved twice: no stored id tells. Nothing is staged. If it is the same and the other's id stands, ${moveCall(ids[0], id, AGAIN, el.maybeTheirs[0])}. If the two are different elements, ${el.maybeTheirs.map((one) => takeCall(one.path)).join(" and ")} adds the other branch's.`
        );
        continue;
      }
      list(
        "unclear-which-element",
        there?.path ?? was.path,
        `The other branch ${there ? `changed ${was.path}${there.path === was.path ? ` (${fields.join(", ")})` : ` and has it at ${there.path}`}` : `removed ${was.path}`}. This one no longer has it at that id, and has ${ids.join(" and ")}, which may be the same element moved: no stored id tells. Nothing is staged. If it is the same, ${there ? "make the change there with model_update" : `and the removal stands, ${deleteCall(ids[0])}`}.${there ? ` If it is another, ${takeCall(there.path)} adds the other branch's.` : ""}`,
        fields
      );
      continue;
    }
    if (!mine && there && el.step === "none" && isChangedThere(el)) {
      list(
        "changed-there-removed-here",
        there.path,
        `The other branch ${[isMovedThere(el) ? `moved ${was.path} to ${there.path}` : "", fields.length > 0 ? `changed ${fields.join(", ")} on ${there.path}` : ""].filter(Boolean).join(" and ")}, which this branch removed. Nothing is added back. If it stands, ${takeCall(there.path)} adds it as the other branch has it, with its links.`,
        fields
      );
      continue;
    }
    if (mine && !there && !el.paired && el.step === "stays") {
      if (asked.has(el) && !isEditedHere(el) && !isMovedHere(el) && !el.isLinkedHere) {
        const several = severalHere.get(asked.get(el)!);
        if (several) {
          list("waits-on-pairing", mine.path, `The other branch removed it, and added ${asked.get(el)} with the same source, which several here have (${several.join(", ")}): no pairing of it can be accepted. Nothing is removed until it is decided which it is. If it is none of them, ${takeCall(asked.get(el)!)} adds it and lets this one go. If it is another of them, ${deleteCall(mine.path)}.`);
          continue;
        }
        list("waits-on-pairing", mine.path, `The other branch removed it, and added ${asked.get(el)} with the same source. Nothing is removed until that is decided: accept the pairing if they are one element; if they are two, ${deleteCall(mine.path)}.`);
        continue;
      }
      const changed = differingFields(was.record, mine.record);
      const did = [isMovedHere(el) ? `moved it to ${mine.path}` : "", changed.length > 0 ? `changed its ${changed.join(", ")}` : "", el.isLinkedHere ? "made links to or from it" : ""].filter(Boolean).join(" and ");
      list("removed-there-changed-here", mine.path, `The other branch removed ${was.path}; this one ${did}. Nothing is removed. If the removal stands, ${deleteCall(mine.path)}.`, changed);
      continue;
    }
    if (mine && there && el.step === "stays" && isMovedThere(el) && there.path !== mine.path) {
      const why = isMovedHere(el) ? "moved it too" : isEditedHere(el) ? "changed it" : held.get(there.path) ? "keeps another element at that id" : "has links to or from it that the other branch doesn't have";
      const asAnother = ` It is a ${there.type} there, so nothing else the other branch changed on it, and no link it made to it, is staged before that: run changeset_merge again then.`;
      list(
        "moved-there-changed-here",
        there.path,
        `The other branch moved ${was.path} to ${there.path}; this one has it at ${mine.path}, and ${why}. It stays there${isRetyped(el) ? "" : `, and the other branch's new links to it are staged at ${mine.path}`}. If the move stands, once this merge has landed, ${moveCall(mine.path, there.path, "", there)}.${isRetyped(el) ? asAnother : ""} takeTheirs doesn't do it.`
      );
    }
  }

  // --- The elements' changes
  const adds: MergeChange[] = [];
  const updates: MergeChange[] = [];
  const deletes: MergeChange[] = [];
  const storedIds = new Set([...ours.elements.values()].map((el) => el.record.id));
  /** An element of `theirs` as a new one here: under a stored id of its own where another has its. */
  const asNew = (el: MergeElement): Record<string, unknown> => {
    const record = storedIds.has(el.record.id) ? { ...el.record, id: generateUUID() } : el.record;
    storedIds.add(record.id);
    return record;
  };
  const carry = (element: string, after: Record<string, unknown>, before: Record<string, unknown>) => {
    const had = new Set(readAcceptedGaps(before.accepted_gaps).map(acceptedGapKey));
    const gaps = readAcceptedGaps(after.accepted_gaps).filter((gap) => !had.has(acceptedGapKey(gap))).length;
    if (gaps > 0) carried.push({ element, gaps });
  };
  /** The elements that take, by a move, the id another has here. */
  const taker = new Map(known.filter((el) => el.step === "moves").map((el) => [el.theirs!.path, el]));
  for (const el of known) {
    const { base: was, theirs: there, ours: mine } = el;
    if (el.step === "goes" || el.step === "moves") {
      // What another moves to its id is an update there. Else its place here goes: one that moves is at its new id.
      if (!taker.has(mine!.path)) {
        deletes.push({ type: "delete", elementId: mine!.path, layerName: mine!.layer, before: mine!.record });
        counts.elementsRemoved++;
      }
    }
    if (el.step === "moves") {
      const after = withPaired(el, there!.record);
      const madeOn = { ...mine!.record, path: mine!.path };
      const occupant = ours.elements.get(there!.path);
      if (occupant) {
        updates.push({ ...updateOf(occupant, { ...after, id: occupant.record.id }), madeOn });
        counts.elementsUpdated++;
      } else {
        adds.push({ type: "add", elementId: there!.path, layerName: there!.layer, after: { ...after, id: generateUUID() }, madeOn });
        counts.elementsAdded++;
      }
      carry(there!.path, after, mine!.record);
    }
    if (el.step === "comes") {
      adds.push({ type: "add", elementId: there!.path, layerName: there!.layer, after: asNew(there!) });
      counts.elementsAdded++;
      carry(there!.path, there!.record, {});
    }
    if (!mine && !there) counts.alreadyAgreed++;
    if (el.step !== "stays" || isShared(el)) continue;

    let next = mine!.record;
    if (there && isRetyped(el)) {
      // Its fields are those of another type.
      if (was && there.path === was.path && !sameContent(was.record, there.record)) {
        const fields = differingFields(was.record, there.record);
        list("changed-on-both-sides", mine!.path, `The other branch changed ${fields.join(", ")} on ${was.path}, which is a ${mine!.type} here (${mine!.path}). Nothing of that is staged: make the change that still holds with model_update.`, fields);
      }
    } else if (there && (!was || !sameContent(was.record, there.record))) {
      const theirFields = differingFields(was?.record ?? mine!.record, there.record);
      const ourFields = new Set(was ? differingFields(was.record, mine!.record) : theirFields);
      const take = takes(el);
      const gaps = mergeGaps(was?.record.accepted_gaps, mine!.record.accepted_gaps, there.record.accepted_gaps, take);
      const conflicts = theirFields.filter((f) => (f !== "accepted_gaps" || gaps.isConflict) && ourFields.has(f) && canonical(getField(mine!.record, f)) !== canonical(getField(there.record, f)));
      if (theirFields.every((f) => canonical(getField(mine!.record, f)) === canonical(getField(there.record, f)))) counts.alreadyAgreed++;
      for (const field of theirFields) {
        if (field === "accepted_gaps") next = withField(next, field, gaps.gaps.length > 0 ? gaps.gaps : undefined);
        else if (take || !conflicts.includes(field)) next = withField(next, field, getField(there.record, field));
      }
      if (conflicts.length > 0 && !take) {
        if (was) {
          list("changed-on-both-sides", mine!.path, `Both branches changed ${conflicts.join(", ")} on ${mine!.path}. This branch's values are kept and the other fields merged; takeTheirs: ["${mine!.path}"] takes the other's.`, conflicts);
        } else {
          list(
            "added-on-both-sides",
            mine!.path,
            `Both branches added ${mine!.path} with different ${conflicts.join(", ")}. This branch's is kept${isOneThing(el) ? "" : ", and the other's links are not staged, as their names say they can be two elements"}; takeTheirs: ["${mine!.path}"] takes the other's.${isOneThing(el) ? "" : ` If they are two, give this one another id: ${moveCall(mine!.path, spare(mine!.path), AGAIN)}.`}`,
            conflicts
          );
        }
      }
    }
    next = withPaired(el, next);
    if (sameContent(next, mine!.record)) continue;
    if (el.tiedTo) {
      const fields = differingFields(next, mine!.record);
      list("unclear-which-element", mine!.path, `The other branch's ${fields.join(", ")} of it ${fields.length > 1 ? "are" : "is"} not staged: ${TIED} ${ownId(el.tiedTo)}.`, fields);
      continue;
    }
    // Made again there, it is another by its stored id: the change has the key, with nothing in it, so that landing doesn't ask which it is.
    updates.push({ ...updateOf(mine!, next), ...(el.isRemadeThere ? { madeOn: undefined } : {}) });
    counts.elementsUpdated++;
    carry(mine!.path, next, mine!.record);
  }

  // --- The links' changes
  const relAdds: MergeChange[] = [];
  const relDeletes: MergeChange[] = [];
  /** The links of the elements the merge removes: after the deletes, as what comes with them. */
  const deletedAlong: MergeChange[] = [];
  const planned = new Set<string>();
  const layerNameOf = (rel: MergeRelationship, source: string) => (rel.record.layer as string | undefined) ?? layerOf(source);
  const isBack = (end: Merged | string) => typeof end !== "string" && !!end.base && end.step === "comes";

  for (const [key, { rel, source, target }] of links.theirs) {
    // One that comes back has the links it has there.
    if (links.base.has(key) && !isBack(source) && !isBack(target)) continue;
    if (links.ours.has(key)) {
      counts.alreadyAgreed++;
      continue;
    }
    const ends = [
      { id: rel.source, end: source },
      { id: rel.target, end: target },
    ].map(({ id, end }) => ({ id, end, place: typeof end === "string" || (end.step === "stays" && (isShared(end) || (!end.base && end.theirs && !isOneThing(end) && !takes(end)))) ? undefined : placeOf(end) }));
    const without = ends.filter(({ place }) => !place);
    if (without.length > 0) {
      const holds = without.filter(({ id }) => waiting.has(id)).map(({ id }) => id);
      if (holds.length > 0) {
        const several = holds.filter((id) => severalHere.has(id));
        if (several.length > 0) {
          list("waits-on-pairing", labelOf(rel), `Held: several here have the source of ${several.join(" and ")} (see ambiguous), and no pairing of it can be accepted. If it is one of them, add the link there with relationship_add; if none, ${several.map(takeCall).join(" and ")} adds it, with its links.`);
          continue;
        }
        list("waits-on-pairing", labelOf(rel), `Held until ${holds.join(" and ")} ${holds.length > 1 ? "are" : "is"} paired with an element of this branch (acceptPairings). If it is another element, ${holds.map(takeCall).join(" and ")} adds it, with its links.`);
        continue;
      }
      const reasons = without.map(({ id, end }) => {
        if (typeof end === "string") return `${id} is not in this branch's model`;
        if (isShared(end)) return ownId(end);
        if (!end.ours && end.maybeOurs && !end.maybeTheirs) {
          const like = end.maybeOurs.map((one) => one.path);
          return `this branch no longer has ${id} at that id, and has ${like.join(" and ")}, which may be the same element moved: no stored id tells. If it is, add the link there with relationship_add; if it is another, ${takeCall(id)} adds the other branch's, with its links`;
        }
        if (!end.ours && end.base && !end.maybeOurs) return `this branch removed ${id}: ${takeCall(id)} adds it back, with its links`;
        return `this merge doesn't stage ${id}, which is listed: settle that first`;
      });
      list("endpoint-missing-here", labelOf(rel), `The link is not staged: ${reasons.join("; ")}.`);
      continue;
    }
    const tie = ends.map(({ end }) => (end as Merged).tiedTo).find((one) => one);
    if (tie) {
      list("unclear-which-element", labelOf(rel), `The other branch added this link, which is not staged: ${TIED} ${ownId(tie)}.`);
      continue;
    }
    const [from, to] = ends.map(({ place }) => place!);
    const others = ends.flatMap(({ id, end }) => {
      const [there, here] = [theirs.elements.get(id)?.type, typeof end === "string" ? undefined : (end.step === "stays" ? end.ours : end.theirs)?.type];
      return there && here && there !== here ? [`${id} is a ${here} here`] : [];
    });
    if (others.length > 0 || (from === to && rel.source !== rel.target)) {
      const call = `relationship_add ${JSON.stringify({ source: from, predicate: rel.predicate, target: to })}`;
      list("endpoint-missing-here", labelOf(rel), `The link is not staged: ${from === to ? "a pairing makes its two ends one element" : `${others.join(" and ")}. If it holds for that type, once this merge has landed, ${call}`}.`);
      continue;
    }
    const placed = relationshipKey({ source: from, predicate: rel.predicate, target: to });
    if (planned.has(placed)) continue;
    planned.add(placed);
    relAdds.push({ type: "relationship-add", elementId: placed, layerName: layerNameOf(rel, from), after: { ...rel.record, source: from, target: to } });
    counts.relationshipsAdded++;
  }

  /** What an end of a link may be here: itself, or the elements that may be the one this branch no longer has at its id. */
  const mayBeHere = (end: Merged | string) => (typeof end !== "string" && !end.ours && end.maybeOurs ? end.maybeOurs.map((one) => at.ours.get(one.path)!) : [end]);
  const mayBeThere = (end: Merged | string) => (typeof end !== "string" && !end.theirs && end.maybeTheirs ? end.maybeTheirs.map((one) => at.theirs.get(one.path) ?? one.path) : [end]);
  for (const [key, { rel, source, target }] of links.base) {
    if (links.theirs.has(key)) continue;
    const mine = links.ours.get(key)?.rel;
    if (!mine) {
      const like = mayBeHere(source).flatMap((from) => mayBeHere(target).map((to) => links.ours.get(keyOf(from, rel.predicate, to)))).find((one) => one);
      if (like) {
        const { rel: here } = like;
        list("unclear-which-element", labelOf(here), `The other branch removed ${labelOf(rel)}, which may be this link: no stored id tells. It is not removed. If it is the same and the removal stands, ${callOn([here.source, here.target], `relationship_delete ${JSON.stringify({ source: here.source, predicate: here.predicate, target: here.target })}`)}.`);
        continue;
      }
      counts.alreadyAgreed++;
      continue;
    }
    const ends = [source, target].filter((end): end is Merged => typeof end !== "string");
    const going = ends.filter((end) => end.step === "goes");
    if (going.length === 0) {
      // One that the other branch removed, and that stays here, keeps its links. One that may be at another id there has them there.
      if (ends.some((end) => !end.theirs && !end.paired)) {
        const isStill = mayBeThere(source).some((from) => mayBeThere(target).some((to) => links.theirs.has(keyOf(from, rel.predicate, to))));
        if (ends.every((end) => end.theirs || end.paired || end.maybeTheirs) && !isStill) {
          const gone = ends.filter((end) => end.maybeTheirs).map((end) => `${end.base!.path}, which may be ${end.maybeTheirs!.map((one) => one.path).join(" or ")} there`);
          list("unclear-which-element", labelOf(mine), `The other branch no longer has this link. It is one of ${gone.join(", and of ")}: no stored id tells. It is not removed. If the removal stands, ${callOn([mine.source, mine.target], `relationship_delete ${JSON.stringify({ source: mine.source, predicate: mine.predicate, target: mine.target })}`)}.`);
        }
        continue;
      }
      const unclear = ends.find(isShared) ?? ends.find((end) => end.tiedTo)?.tiedTo;
      if (unclear) {
        list("unclear-which-element", labelOf(mine), `The other branch removed this link, which is not staged: ${ownId(unclear)}.`);
        continue;
      }
    }
    counts.relationshipsRemoved++;
    // It goes with the element that another takes the id of: the landing takes it along.
    if (going.some((end) => taker.has(end.ours!.path))) continue;
    // Whether their branch removed the link before it deleted the element, two models can't say.
    (going.length > 0 ? deletedAlong : relDeletes).push({ type: "relationship-delete", elementId: relationshipKey(mine), layerName: layerNameOf(mine, mine.source), before: mine.record });
  }

  return {
    // Links and elements that go, at the ids they have here; then what comes to those ids; then the links made there.
    changes: [...relDeletes, ...deletes, ...deletedAlong, ...adds, ...updates, ...relAdds],
    counts,
    pairings,
    ambiguous,
    overlaps,
    acceptedGapsCarried: carried,
    notChecked: [
      "An element that a branch deleted and made again under its id and name is read as the same one, changed, unless this branch changed or moved the old one. Under another id it is read as a removal and an add: the pairings suggest the same code element under two ids; confirm them.",
      "Link properties and categories, and an element's metadata, are not compared.",
      "The merge reads each model's elements and links, not its generated reports or README: regenerate those after landing.",
    ],
  };
}

interface LinkOf {
  rel: MergeRelationship;
  /** The element at the end, or the end as written where none has it. */
  source: Merged | string;
  target: Merged | string;
}

/** Whether what both branches added reads as one thing: by its stored id, or its name. */
function isOneThing({ theirs, ours }: MatchedElement): boolean {
  return theirs!.record.id === ours!.record.id || namesShareAnId(ours!.layer, ours!.type, String(theirs!.record.name), String(ours!.record.name));
}

/**
 * An element `theirs` deleted and made again is the same one, changed, where this branch left it as it was. Where this
 * branch changed or moved it, what that was done to is gone there, and the one made again is another.
 */
function apartWhereRemade(el: MatchedElement): MatchedElement[] {
  const { base, theirs, ours } = el;
  if (!el.isRemadeThere || el.isRemadeHere || !base || !theirs || !ours) return [el];
  if (sameContent(base.record, theirs.record) || (ours.path === base.path && sameContent(base.record, ours.record))) return [el];
  return [{ theirs }, { ...el, theirs: undefined, isRemadeThere: false }];
}

function updateOf(here: MergeElement, after: Record<string, unknown>): MergeChange {
  return { type: "update", elementId: here.path, layerName: here.layer, before: here.record, after };
}
