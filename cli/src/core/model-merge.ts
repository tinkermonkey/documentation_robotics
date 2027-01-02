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
  /** Elements where `theirs`' content wins a conflict (both sides changed the same field, or both added it). */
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

/** What the merge does with an element here: leaves it where it is, moves it to its id there, deletes it, or adds it. */
type Step = "stays" | "moves" | "goes" | "comes" | "none";

interface Merged extends MatchedElement {
  /** The element `theirs` has under another id, by an accepted pairing. */
  paired?: MergeElement;
  step: Step;
  /** This branch has made links to it since the base. */
  isLinkedHere?: boolean;
  /** One it is linked with here that shares its stored id: a move or a delete would change that link, which can't land. */
  tiedTo?: Merged;
}

/**
 * Compute what carrying `theirs`' changes (since `base`) onto `ours` takes. Changes that need no
 * guess are in `changes`; what needs a decision is in `overlaps` and `pairings`.
 *
 * It merges element by element, as {@link matchElements} finds them, and not by dotted id, which either
 * branch may have given to another (#2935). What this branch has changed, moved or linked stays as it is
 * here wherever `theirs` did something else to it, and is listed.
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
  /** By the id it is listed with: the one it has here, or there where this branch has it no more. */
  const takes = (el: MatchedElement): boolean => takeTheirs.has((el.ours ?? el.theirs)!.path);

  const elements: Merged[] = matchElements(base, theirs, ours).flatMap(apartWhereRemade).map((el) => ({ ...el, step: "none" as Step }));
  const sharedHere = sharedStoredIds(ours.elements.values());
  const isShared = (el: Merged): boolean => !!el.ours && sharedHere.has(el.ours.record.id);

  // --- What one that can't be told may be
  /** The elements there that may be one of the base's, by which. */
  const mayBe = new Map<MergeElement, Merged>();
  for (const el of elements) {
    const open = el.maybeTheirs?.filter((one) => !takeTheirs.has(one.path));
    el.maybeTheirs = open?.length ? open : undefined;
    for (const one of el.maybeTheirs ?? []) mayBe.set(one, el);
  }

  // --- Pairings
  const bySource = new Map<string, Merged[]>();
  for (const el of elements) for (const key of el.ours ? sourceKeys(el.ours.record) : []) bySource.set(`${el.ours!.type}|${key}`, [...(bySource.get(`${el.ours!.type}|${key}`) ?? []), el]);
  const waiting = new Set<string>();
  /** The elements here that a pairing nobody has decided names, by the one there. */
  const asked = new Map<Merged, string>();
  const isPaired = new Set<Merged>();
  for (const el of elements) {
    const there = el.theirs;
    if (!there || el.base || el.ours || mayBe.has(there)) continue;
    const keys = sourceKeys(there.record);
    const candidates = [...new Set(keys.flatMap((key) => bySource.get(`${there.type}|${key}`) ?? []))].filter((one) => !one.paired);
    if (candidates.length === 0) continue;
    if (candidates.length > 1) {
      ambiguous.push({ theirs: there.path, candidates: candidates.map((one) => one.ours!.path) });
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
        candidates[0].paired = there;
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
    if (el.paired) at.theirs.set(el.paired.path, el);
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

  // --- What becomes of each
  const isEditedHere = (el: Merged): boolean => !!el.base && !!el.ours && !sameContent(el.base.record, el.ours.record);
  const isMovedHere = (el: Merged): boolean => !!el.base && !!el.ours && el.base.path !== el.ours.path;
  const isMovedThere = (el: Merged): boolean => !!el.theirs && el.theirs.path !== (el.base ?? el.ours)?.path;
  const isChangedThere = (el: Merged): boolean => isMovedThere(el) || (!!el.base && !!el.theirs && !sameContent(el.base.record, el.theirs.record));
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
  const tied = new Set<Merged>();
  for (const el of known) {
    el.step = stepOf(el);
    if (!el.tiedTo || (el.step !== "moves" && el.step !== "goes")) continue;
    el.step = "stays";
    tied.add(el);
  }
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
  const ownId = (el: Merged): string => {
    const { path, record } = el.ours!;
    const own = [el.theirs, el.base].find((one) => one && one.record.id !== record.id && !sharedStoredIds([...ours.elements.values(), one]).has(one.record.id));
    return `${path} has the stored id of another element here (${[...ours.elements.values()].filter((one) => one.record.id === record.id && one.path !== path).map((one) => one.path).join(", ")}). Give it \`id: ${own?.record.id ?? standInId(String(record.id), path)}\` in its model file in place of \`id: ${record.id}\`, commit that, and run changeset_merge again`;
  };
  /** The call, or what has to be done first where an element it changes shares its stored id: that wouldn't land. */
  const callOn = (paths: string[], call: string, then = ""): string => {
    const unclear = paths.map((id) => at.ours.get(id)).flatMap((el) => (el && isShared(el) ? [el] : el?.tiedTo ? [el.tiedTo] : []))[0];
    return unclear ? `first: ${ownId(unclear)}` : `${call}${then}`;
  };
  /** The call that gives an element another id, with what makes room for it there. */
  const moveCall = (from: string, to: string, then = ""): string => {
    const move = { id: from, newId: to };
    return held.has(to) ? callOn([from, to], `model_update ${JSON.stringify({ updates: [{ id: to, newId: spare(to) }, move] })}`, then) : callOn([from], `model_update ${JSON.stringify(move)}`, then);
  };
  const deleteCall = (id: string): string => callOn([id], `model_delete ${JSON.stringify({ id, force: true })}`);
  const AGAIN = ", land and commit that, and run changeset_merge again";

  // --- What is listed of each
  const list = (kind: OverlapKind, id: string, detail: string, fields: string[] = []) => void overlaps.push({ kind, id, ...(fields.length > 0 ? { fields } : {}), detail });
  for (const el of known) {
    const { base: was, theirs: there, ours: mine } = el;
    if (there && !mine && !was) {
      if (!shutOut.has(el)) {
        const one = mayBe.get(there);
        if (el.step === "none" && one && !one.ours && !one.maybeOurs) {
          list("changed-there-removed-here", there.path, `The other branch has ${there.path}, which may be ${one.base!.path} under another id, and this branch removed that. Nothing is added back: takeTheirs: ["${there.path}"] adds it, with its links.`);
        }
        continue;
      }
      const holder = held.get(there.path)!;
      // Its id there, where only the other branch moved it: where this one did too, that would undo its move.
      const free = holder.theirs && isMovedThere(holder) && !isMovedHere(holder) && !held.has(holder.theirs.path) ? holder.theirs.path : spare(there.path);
      list(
        "id-taken-here",
        there.path,
        `The other branch has a new element at ${there.path} ("${there.record.name}"), and this one has another there ("${holder.ours!.record.name}"), which stays. The new one and its links are not staged. To bring it in, give the one here another id: ${moveCall(there.path, free, AGAIN)}.`
      );
      continue;
    }
    if (!was) {
      if (there && mine && there.path !== mine.path) {
        list("moved-there-changed-here", there.path, `Both branches have this element, by its stored id: the other at ${there.path}, this one at ${mine.path}. It stays there. If the other's id stands, ${moveCall(mine.path, there.path)}.`);
      }
      continue;
    }
    if (shutOut.has(el)) {
      list("id-taken-here", there!.path, `takeTheirs can't add ${there!.path} back: this branch has another element there ("${held.get(there!.path)!.ours!.record.name}"). Give that one another id: ${moveCall(there!.path, spare(there!.path), AGAIN)}.`);
      continue;
    }
    const fields = there ? differingFields(was.record, there.record) : [];
    if (mine && isShared(el) && (!there || isChangedThere(el))) {
      list("unclear-which-element", mine.path, `The other branch ${there ? [isMovedThere(el) ? `moved it to ${there.path}` : "", fields.length > 0 ? `changed its ${fields.join(", ")}` : ""].filter(Boolean).join(" and ") : "removed it"}, which is not staged: ${ownId(el)}.`, fields);
      continue;
    }
    if (mine && tied.has(el)) {
      list("unclear-which-element", mine.path, `The other branch ${there ? `moved ${mine.path} to ${there.path}` : "removed it"}, which is not staged: it is linked with an element that shares its stored id. ${ownId(el.tiedTo!)}.`);
      continue;
    }
    if (mine && el.maybeTheirs) {
      const ids = el.maybeTheirs.map((one) => one.path);
      list(
        "unclear-which-element",
        mine.path,
        `The other branch no longer has ${was.path} at that id, and has ${ids.join(" and ")}, which may be the same element moved: no stored id tells. Neither is staged. If it is the same, ${moveCall(mine.path, ids[0], AGAIN)}. If it is another, takeTheirs: ${JSON.stringify(ids)} adds it as one.`
      );
      continue;
    }
    if (!mine && el.maybeOurs && (!there || isChangedThere(el)) && el.step === "none") {
      const ids = el.maybeOurs.map((one) => one.path);
      list(
        "unclear-which-element",
        there?.path ?? was.path,
        `The other branch ${there ? `changed ${was.path}${there.path === was.path ? ` (${fields.join(", ")})` : ` and has it at ${there.path}`}` : `removed ${was.path}`}. This one no longer has it at that id, and has ${ids.join(" and ")}, which may be the same element moved: no stored id tells. Nothing is staged. If it is the same, ${there ? "make the change there with model_update" : `and the removal stands, ${deleteCall(ids[0])}`}.${there ? ` If it is another, takeTheirs: ["${there.path}"] adds the other branch's.` : ""}`,
        fields
      );
      continue;
    }
    if (!mine && there && el.step === "none" && isChangedThere(el)) {
      list(
        "changed-there-removed-here",
        there.path,
        `The other branch ${[isMovedThere(el) ? `moved ${was.path} to ${there.path}` : "", fields.length > 0 ? `changed ${fields.join(", ")} on ${there.path}` : ""].filter(Boolean).join(" and ")}, which this branch removed. Nothing is added back: takeTheirs: ["${there.path}"] adds it as the other branch has it, with its links.`,
        fields
      );
      continue;
    }
    if (mine && !there && !el.paired && el.step === "stays") {
      if (asked.has(el) && !isEditedHere(el) && !isMovedHere(el) && !el.isLinkedHere) {
        list("waits-on-pairing", mine.path, `The other branch removed it, and added ${asked.get(el)} with the same source. Nothing is removed until that is decided: accept the pairing if they are one element; if they are two, ${deleteCall(mine.path)}.`);
        continue;
      }
      const changed = differingFields(was.record, mine.record);
      const did = [isMovedHere(el) ? `moved it to ${mine.path}` : "", changed.length > 0 ? `changed its ${changed.join(", ")}` : "", el.isLinkedHere ? "made links to or from it" : ""].filter(Boolean).join(" and ");
      list("removed-there-changed-here", mine.path, `The other branch removed ${was.path}; this one ${did}. Nothing is removed. If the removal stands, ${deleteCall(mine.path)}.`, changed);
      continue;
    }
    if (mine && there && el.step === "stays" && isMovedThere(el) && there.path !== mine.path) {
      const why = isMovedHere(el) ? "moved it too" : isEditedHere(el) ? "changed it" : "keeps another element at that id";
      list(
        "moved-there-changed-here",
        there.path,
        `The other branch moved ${was.path} to ${there.path}; this one has it at ${mine.path}, and ${why}. It stays there, and the other branch's new links to it are staged at ${mine.path}. If the move stands, once this merge has landed, ${moveCall(mine.path, there.path)}. takeTheirs doesn't do it.`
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
    const gaps = readAcceptedGaps(after.accepted_gaps).length - readAcceptedGaps(before.accepted_gaps).length;
    if (gaps > 0) carried.push({ element, gaps });
  };
  const withPaired = (el: Merged, record: Record<string, unknown>): Record<string, unknown> => {
    if (!el.paired) return record;
    const gaps = unionGaps(record.accepted_gaps, el.paired.record.accepted_gaps);
    return gaps.length > readAcceptedGaps(record.accepted_gaps).length ? withField(record, "accepted_gaps", gaps) : record;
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
    if (there && (!was || !sameContent(was.record, there.record))) {
      const theirFields = differingFields(was?.record ?? mine!.record, there.record);
      const ourFields = new Set(was ? differingFields(was.record, mine!.record) : theirFields);
      const take = takes(el);
      const conflicts = theirFields.filter((f) => f !== "accepted_gaps" && ourFields.has(f) && canonical(getField(mine!.record, f)) !== canonical(getField(there.record, f)));
      if (theirFields.every((f) => canonical(getField(mine!.record, f)) === canonical(getField(there.record, f)))) counts.alreadyAgreed++;
      next = mergedRecord(mine!.record, there.record, new Set(theirFields.filter((f) => take || !conflicts.includes(f))), ourFields);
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
    // Made again there, it is another by its stored id: the change says nothing of which it is.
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
  const labelOf = (rel: MergeRelationship) => `${rel.source} --${rel.predicate}--> ${rel.target}`;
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
        list("waits-on-pairing", labelOf(rel), `Held until ${holds.join(" and ")} ${holds.length > 1 ? "are" : "is"} paired with an element of this branch (acceptPairings) or added (it is listed with the pairings).`);
        continue;
      }
      const reasons = without.map(({ id, end }) => {
        if (typeof end === "string") return `${id} is not in this branch's model`;
        if (isShared(end)) return ownId(end);
        if (!end.ours && end.base && !end.maybeOurs && !shutOut.has(end)) return `this branch removed ${id}: takeTheirs: ["${id}"] adds it back, with its links`;
        return `this merge doesn't stage ${id}, which is listed: settle that first`;
      });
      list("endpoint-missing-here", labelOf(rel), `The link is not staged: ${reasons.join("; ")}.`);
      continue;
    }
    const [from, to] = ends.map(({ place }) => place!);
    const placed = relationshipKey({ source: from, predicate: rel.predicate, target: to });
    if (planned.has(placed)) continue;
    planned.add(placed);
    relAdds.push({ type: "relationship-add", elementId: placed, layerName: layerNameOf(rel, from), after: { ...rel.record, source: from, target: to } });
    counts.relationshipsAdded++;
  }

  /** What an end of a link may be here: itself, or the elements that may be the one this branch no longer has at its id. */
  const mayBeHere = (end: Merged | string) => (typeof end !== "string" && !end.ours && end.maybeOurs ? end.maybeOurs.map((one) => at.ours.get(one.path)!) : [end]);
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
      // One that the other branch removed, and that stays here, keeps its links.
      if (ends.some((end) => !end.theirs && !end.paired)) continue;
      const unclear = ends.find(isShared);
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
      "An element is known by its stored id, wherever a branch moved it. One that a branch deleted and made again under the same id and name is read as the same element, changed; under another id, as a removal and an add: the pairings suggest the same code element under two ids; confirm them.",
      "Link properties and categories are not compared, only which links exist.",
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

/** Whether what both branches added at one id reads as one thing: by its name. */
function isOneThing({ theirs, ours }: MatchedElement): boolean {
  return namesShareAnId(ours!.layer, ours!.type, String(theirs!.record.name), String(ours!.record.name));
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
