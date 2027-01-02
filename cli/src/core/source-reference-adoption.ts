/**
 * Copy the source references verify found on the as-built side onto the plan
 * (`changeset_adopt_source_references`; `changeset_verify` only lists them).
 *
 * A plan's code-level elements are drawn before the code exists, so they carry no source file or
 * symbol. Verify matches them to the as-built elements extraction staged, which do. Landing the plan
 * without copying those references leaves the model unable to tie the elements to the code: the next
 * codebase_extract offers their symbols again, and adding them fails because the ids exist.
 *
 * Each copy amends the element's latest staged change in place, in one write: no new change, no
 * renumbering, no `lastSequence` bump, so two branches adopting different elements into one staged
 * plan merge cleanly in git (#1382). Only exact matches are copied by default: a probable match
 * (same name or source file, different id) may be the wrong element, so it is copied only when the
 * caller confirms it by its planned id. So is a match against an element extraction didn't stage
 * (`builtByAgent`, such as a type no extraction rule makes, staged with decide): the reference is the
 * agent's reading of the code, not extraction's evidence, so it is offered, and the agent decides by
 * confirming it. It is copied with provenance `manual` (#1562).
 *
 * A planned element extraction can't see (a feature, a requirement, a tool the code registers by a
 * name string) never has an as-built match to copy from. For those the caller passes the reference
 * it confirmed in the code (`references`: id, file, symbol), and it is amended the same way, with
 * provenance `manual` (#1159). The file must exist, so a mistyped path records nothing.
 *
 * Adoption adds to what an element already references (the staged reference, else the base model's)
 * and then reads every location of the plan's elements in the current code (`settleStaleLocations`):
 * one whose file is gone is removed when another of the element's locations resolves, and whatever
 * else the code does not hold is listed for the agent to check. changeset_verify lists the same
 * locations, writing nothing (`staleLocationsOnPlan`, #2744).
 *
 * `adoptVerifiedSourceReferences` is the whole flow from a verify report, shared by
 * `changeset_adopt_source_references` and `dr changeset verify --adopt-source-references`.
 */

import type { Changeset, StagedChange } from "./changeset.js";
import { ChangesetGraph } from "./changeset-graph.js";
import { sameField } from "./field-values.js";
import { asItLands, takerOf } from "./landing-merge.js";
import type { Model } from "./model.js";
import { StagingAreaManager } from "./staging-area.js";
import { JS_SOURCE } from "../analyzers/cards/js-tests.js";
import { TEST_PATH } from "../analyzers/cards/routes.js";
import { TITLE_SEPARATOR } from "../analyzers/cards/test-cases.js";
import { cbmIgnored } from "../analyzers/range-coverage.js";
import { routeKey } from "./code-matcher.js";
import { readSymbolInFile } from "./symbol-in-file.js";
import { readStagedSourceReference, setStagedSourceReference } from "./staged-source-reference.js";
import { extractionRecordBehind, fileHoldsSymbol, withLocations, type SourceReferenceGap, type VerifyReport } from "./changeset-verify.js";
import { filesChangedSince } from "./extraction-staleness.js";
import type { SourceLocation, SourceReference } from "../types/source-reference.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { LANDED_PLAN_NEXT_STEP } from "./changeset-write-refusal.js";

export interface AdoptionResult {
  adopted: SourceReferenceGap[];
  skipped: Array<{ planned: string; reason: string }>;
  /** Confirmed ids that name none of the gaps (so confirm nothing). */
  unknownIds?: string[];
}

type Amendment = { index: number; elementId: string; layerName: string; after: Record<string, unknown>; before?: Record<string, unknown>; madeOn?: Record<string, unknown> };

export interface AdoptionOptions {
  /** Planned element ids (dotted id, path or UUID) whose probable matches the caller confirmed. */
  confirmed?: readonly string[];
  /**
   * Which of these files (relative to the codebase root) changed since the as-built record read the
   * code, and the commit it read; absent when the record is not behind the branch or can't say.
   */
  changedSinceRead?: { commit: string; files: (files: string[]) => Set<string> };
}

/** The place a source location is named by, for a message: `file#symbol`, or the file alone. */
const where = (l: SourceLocation) => (l.symbol ? `${l.file}#${l.symbol}` : l.file);

/**
 * Whether a source location still resolves in the current code: the file exists under the codebase
 * root and, when a symbol is named, the file holds its name as text. A text check only: a miss means
 * "not confirmed here", which the agent checks; it never decides the location is wrong.
 */
export function sourceLocationResolves(codebaseRoot: string, location: SourceLocation): boolean {
  const root = path.resolve(codebaseRoot);
  const abs = path.resolve(root, location.file);
  if (path.relative(root, abs).startsWith("..")) return false;
  try {
    if (!statSync(abs).isFile()) return false;
  } catch {
    return false;
  }
  return !location.symbol || fileHoldsSymbol(root, location.file, location.symbol);
}

/**
 * Each element's latest staged add or update, in sequence order, keyed by the dotted id verify reports; a
 * later delete takes the element out.
 */
export function latestStaged(graph: ChangesetGraph, planned: Changeset): Map<string, StagedChange> {
  const latest = new Map<string, StagedChange>();
  const ordered = [...(planned.changes as StagedChange[])]
    .map((change, index) => ({ change, index }))
    .sort((a, b) => (a.change.sequenceNumber ?? a.index) - (b.change.sequenceNumber ?? b.index));
  for (const { change } of ordered) {
    if (change.type === "delete") latest.delete(graph.resolve(change.elementId));
    else if ((change.type === "add" || change.type === "update") && change.after) latest.set(graph.resolve(change.elementId), change);
  }
  return latest;
}

/** The source reference an element of the plan has once the plan lands, and the change that carries it. */
export interface PlannedReference {
  /** The element's latest staged add or update: where a reference the call writes goes. */
  change: StagedChange;
  reference: SourceReference | undefined;
  /**
   * No change of the plan sets the reference, so landing keeps the base model's (`reference` is that one,
   * whatever copy the update was staged with).
   */
  fromBase: boolean;
}

/**
 * The plan's elements with the reference each will have once landed. Landing merges an update field by
 * field (#2072): a reference the update leaves as it found it is the base's, so anything written over an
 * older copy of it would conflict.
 */
export async function plannedReferences(model: Model, graph: ChangesetGraph, planned: Changeset): Promise<Map<string, PlannedReference>> {
  const set = new Map<string, SourceReference | undefined>();
  const ordered = [...(planned.changes as StagedChange[])]
    .map((change, index) => ({ change, index }))
    .sort((a, b) => (a.change.sequenceNumber ?? a.index) - (b.change.sequenceNumber ?? b.index));
  for (const { change } of ordered) {
    const id = graph.resolve(change.elementId);
    if (change.type === "delete") set.delete(id);
    if ((change.type !== "add" && change.type !== "update") || !change.after) continue;
    // Once the base has the element that took the id, the update is an edit of that one (#2775).
    const landsOn = takerOf(change) && (await model.getVirtualProjectionEngine().projectDependencies(model, planned, change.layerName))?.getElement(id);
    const lands = landsOn ? asItLands(change, landsOn.toJSON() as unknown as Record<string, unknown>) : change;
    const after = readStagedSourceReference(lands.after);
    // One that replaces the element (`takerOf`) lands whole, its reference or the lack of one included (#2775).
    const sets = change.type === "add" || !!takerOf(lands) || (after.present && !sameField(readStagedSourceReference(lands.before).value, after.value));
    if (sets) set.set(id, after.value);
  }
  const references = new Map<string, PlannedReference>();
  for (const [id, change] of latestStaged(graph, planned)) {
    if (set.has(id)) {
      references.set(id, { change, reference: set.get(id), fromBase: false });
      continue;
    }
    const base = (await model.getLayer(change.layerName))?.getElement(id);
    const reference = base ? readStagedSourceReference(base.toJSON() as unknown as Record<string, unknown>).value : graph.getElement(id)?.sourceReference;
    references.set(id, { change, reference, fromBase: true });
  }
  return references;
}

/**
 * The amendment that gives a planned element a reference. Where the plan set none before, what the landing
 * compares the update with (its `before`, or `madeOn` once the base has the element that took the id) is
 * brought up to the base's reference too, so landing reads the change as the plan's alone.
 */
function referenceAmendment(changes: StagedChange[], planned: PlannedReference, after: Record<string, unknown>, reference: SourceReference): Amendment {
  const { change } = planned;
  setStagedSourceReference(after, reference);
  const side = takerOf(change) ? "madeOn" : "before";
  let found: Record<string, unknown> | undefined;
  if (planned.fromBase && change.type === "update" && change[side]) {
    found = structuredClone(change[side]);
    setStagedSourceReference(found, planned.reference);
  }
  return { index: changes.indexOf(change), elementId: change.elementId, layerName: change.layerName, after, ...(found ? { [side]: found } : {}) };
}

/**
 * Why a listed reference is not copied though extraction made it, or null when it can be: its
 * as-built location no longer resolves in the current code (the symbol moved or was renamed after the
 * as-built record was read), or the files it names changed since the record read them while the
 * plan's own reference still resolves. Listed for the agent to check; the agent's `ids` copies it anyway.
 */
function staleReferenceReason(codebaseRoot: string, gap: SourceReferenceGap, options: AdoptionOptions): string | null {
  const gone = gap.missing.filter((l) => !sourceLocationResolves(codebaseRoot, l));
  const own = (gap.plannedReference?.locations ?? []).filter((l) => typeof l?.file === "string");
  const ownResolves = own.length > 0 && own.every((l) => sourceLocationResolves(codebaseRoot, l));
  const tail =
    "check where the element's code is now: pass its planned id in ids to copy the as-built reference as it is, or set the right one with references " +
    "({id, sourceFile, sourceSymbol}) or model_update. Nothing was changed for it";
  if (gone.length > 0) {
    return (
      `its as-built reference ${gone.map(where).join(", ")} no longer resolves in the current code (the file is gone, or no longer holds the symbol): ` +
      `the as-built record may have been read before the code moved${ownResolves ? `, and the plan's own reference ${own.map(where).join(", ")} does resolve` : ""}; ${tail}`
    );
  }
  const changed = options.changedSinceRead?.files(gap.missing.map((l) => l.file));
  if (changed && changed.size > 0 && ownResolves) {
    return (
      `${[...changed].join(", ")} changed since the as-built record read it (at ${options.changedSinceRead!.commit.slice(0, 7)}), and the plan's own reference ${own.map(where).join(", ")} resolves: ` +
      `the as-built reference ${gap.missing.map(where).join(", ")} may be the older reading; ${tail}`
    );
  }
  return null;
}

export async function adoptSourceReferences(
  model: Model,
  manager: StagingAreaManager,
  planned: Changeset,
  gaps: SourceReferenceGap[],
  options: AdoptionOptions = {}
): Promise<AdoptionResult> {
  const adopted: SourceReferenceGap[] = [];
  const skipped: AdoptionResult["skipped"] = [];
  if (gaps.length === 0) {
    return { adopted, skipped, ...(options.confirmed?.length ? { unknownIds: [...options.confirmed] } : {}) };
  }
  if (planned.status !== "staged") {
    return {
      adopted,
      skipped: gaps.map((g) => ({
        planned: g.planned,
        reason:
          `the plan "${planned.name}" is ${planned.status === "committed" ? "landed" : planned.status}, so it can't be staged into: ` +
          (planned.status === "committed" ? LANDED_PLAN_NEXT_STEP : "set sourceFile and sourceSymbol on the element with model_update instead"),
      })),
    };
  }

  const graph = await ChangesetGraph.build(model, planned);
  const byElement = await plannedReferences(model, graph, planned);
  const confirmed = new Set((options.confirmed ?? []).map((id) => graph.resolve(id)));
  const listed = new Set(gaps.map((g) => g.planned));
  const unknownIds = (options.confirmed ?? []).filter((id) => !listed.has(graph.resolve(id)));

  const amendments: Amendment[] = [];
  for (const gap of gaps) {
    if (gap.builtByAgent && !confirmed.has(gap.planned)) {
      skipped.push({
        planned: gap.planned,
        reason:
          `its as-built match ${gap.built} was not staged by extraction (it was added by hand, with model_add or decide, or edited after extraction), so its source reference is the agent's reading of the code, ` +
          "not extraction's evidence: confirm in the code that it names the element, then pass its planned id in ids to copy it (provenance manual)",
      });
      continue;
    }
    if (!gap.builtByAgent && gap.match !== "exact" && !confirmed.has(gap.planned)) {
      skipped.push({
        planned: gap.planned,
        reason:
          `its match to ${gap.built} is probable, not exact${gap.matchReason ? ` (${gap.matchReason})` : ""}: confirm in ` +
          "the code that it is the same element, then pass its planned id in ids",
      });
      continue;
    }
    // Not what the code holds now: listed for the agent to check, never copied over a reference that resolves (#2275). `ids` copies it.
    const stale = confirmed.has(gap.planned) ? null : staleReferenceReason(model.codebaseRoot, gap, options);
    if (stale) {
      skipped.push({ planned: gap.planned, reason: stale });
      continue;
    }
    const element = byElement.get(gap.planned);
    if (!element?.change.after) {
      skipped.push({ planned: gap.planned, reason: "the plan has no staged add or update of it to carry the reference" });
      continue;
    }
    // Verify read the plan's snapshot, which can hold an older copy of the base's reference.
    const current = element.reference;
    const copied = current?.locations?.length && !sameField(current, gap.plannedReference) ? withLocations(current, gap.missing) : structuredClone(gap.adopt);
    // What the agent confirmed is manual, whatever the as-built side records: extraction didn't make it.
    const reference: SourceReference = gap.builtByAgent ? { ...copied, provenance: "manual" } : copied;
    // Amended in place (no new change, no renumbering), so two branches adopting different
    // elements into one plan merge cleanly in git (#1382).
    amendments.push(referenceAmendment(planned.changes as StagedChange[], element, structuredClone(element.change.after), reference));
    adopted.push(gap);
  }

  const amended = new Set(await manager.amendInPlace(planned.id!, amendments));
  const notAmended = adopted.filter((_, i) => !amended.has(amendments[i].index));
  for (const gap of notAmended) {
    adopted.splice(adopted.indexOf(gap), 1);
    skipped.push({ planned: gap.planned, reason: "the change that carries it is no longer staged in the plan" });
  }
  return { adopted, skipped, ...(unknownIds.length > 0 ? { unknownIds } : {}) };
}

/** A source reference the caller confirmed in the code, for a planned element with no as-built match. */
export interface ConfirmedReference {
  /** The planned element (dotted id, path or UUID). */
  id: string;
  /** The file that holds its code, relative to the codebase root. */
  sourceFile: string;
  /** The symbol, or the string the code registers it by. */
  sourceSymbol?: string;
}

export interface ConfirmedAdoptionResult {
  /** Each element that got references from the call: the element, the reference it now carries and how many locations were added. */
  confirmed: Array<{ planned: string; reference: SourceReference; added: number }>;
  /** Locations the element already named (the call changed nothing for them): not a failure. */
  alreadyPresent: Array<{ planned: string; location: string }>;
  skipped: Array<{ planned: string; reason: string }>;
}

/**
 * Amend onto the plan the references the caller confirmed in the code, for elements the plan adds
 * or updates. Each is added to the element's reference as a path relative to the codebase root,
 * beside what it already has (a copy from the as-built side included, #2335), and the reference's
 * provenance becomes `manual`: the caller confirmed it by hand. An element may be named several
 * times (one entry per location, #1393): its locations are appended, in order, in one amendment.
 * Skipped, with why: an id the plan doesn't stage, and a path that is not a file under the codebase
 * root (a folder, a path outside it, nothing there). A location the element already names is
 * reported in `alreadyPresent`, not skipped.
 */
export async function adoptConfirmedReferences(
  model: Model,
  manager: StagingAreaManager,
  planned: Changeset,
  references: readonly ConfirmedReference[]
): Promise<ConfirmedAdoptionResult> {
  const confirmed: ConfirmedAdoptionResult["confirmed"] = [];
  const alreadyPresent: ConfirmedAdoptionResult["alreadyPresent"] = [];
  const skipped: ConfirmedAdoptionResult["skipped"] = [];
  if (references.length === 0) return { confirmed, alreadyPresent, skipped };
  if (planned.status !== "staged") {
    return {
      confirmed,
      alreadyPresent,
      skipped: references.map((r) => ({ planned: r.id, reason: `the plan "${planned.name}" is ${planned.status === "committed" ? "landed" : planned.status}, so it can't be staged into${planned.status === "committed" ? `: ${LANDED_PLAN_NEXT_STEP}` : ""}` })),
    };
  }
  const graph = await ChangesetGraph.build(model, planned);
  const changes = planned.changes as StagedChange[];
  const byElement = await plannedReferences(model, graph, planned);
  // Each element's state as this call leaves it, so several references to one element build on each other.
  const working = new Map<string, { element: PlannedReference; after: Record<string, unknown>; reference: SourceReference | undefined; added: number }>();
  const root = path.resolve(model.codebaseRoot);
  for (const ref of references) {
    const id = graph.resolve(ref.id);
    const file = ref.sourceFile.trim();
    let state = working.get(id);
    if (!state) {
      const element = byElement.get(id);
      if (!element?.change.after) {
        skipped.push({ planned: ref.id, reason: "the plan stages no add or update of this element to carry the reference" });
        continue;
      }
      state = { element, after: structuredClone(element.change.after), reference: element.reference, added: 0 };
    }
    // The reference is stored as the model keeps every other one: a file path relative to the
    // codebase root, with forward slashes. An absolute path inside the root and a path with `..`
    // segments are brought to that form; a path outside the root, a directory, or nothing there
    // is refused.
    const abs = path.resolve(root, file);
    const relative = path.relative(root, abs).split(path.sep).join("/");
    const within = (p: string) => !!p && !p.startsWith("../") && p !== ".." && !path.isAbsolute(p);
    // A symbolic link is followed to where it points: that must be inside the root too, so a link
    // to a file elsewhere (`src/link.ts` -> `/etc/hosts`) is refused like the file itself would be.
    let real: string | null = null;
    try {
      real = existsSync(abs) ? realpathSync(abs) : null;
    } catch {
      real = null;
    }
    const realRoot = (() => {
      try {
        return realpathSync(root);
      } catch {
        return root;
      }
    })();
    const inside = !!file && within(relative) && !!real && within(path.relative(realRoot, real).split(path.sep).join("/"));
    const kind = !inside ? "none" : statSync(real!).isFile() ? "file" : "other";
    if (kind !== "file") {
      skipped.push({
        planned: id,
        reason:
          kind === "other"
            ? `${ref.sourceFile} is a folder, not a file: name the file that holds the element's code`
            : `${ref.sourceFile} is not a file under the codebase root: pass the path as the code has it, relative to the root`,
      });
      continue;
    }
    const current = state.reference;
    const location: SourceLocation = { file: relative, ...(ref.sourceSymbol ? { symbol: ref.sourceSymbol } : {}) };
    const locations = (current?.locations ?? []).filter((l) => typeof l?.file === "string");
    // Already there: the same file and symbol, or this file at all when no symbol is given.
    if (locations.some((l) => l.file === location.file && (!location.symbol || l.symbol === location.symbol))) {
      alreadyPresent.push({ planned: id, location: `${location.file}${location.symbol ? `#${location.symbol}` : ""}` });
      working.set(id, state);
      continue;
    }
    // A location naming only this file is sharpened by one that names its symbol too.
    const kept = location.symbol ? locations.filter((l) => !(l.file === location.file && !l.symbol)) : locations;
    // The caller confirmed this location by hand, so the reference is `manual` from here on,
    // whatever it was: it no longer rests on extraction alone.
    const reference: SourceReference = {
      ...(current ? structuredClone(current) : {}),
      provenance: "manual",
      locations: [...kept, location],
    };
    state.reference = reference;
    state.added++;
    working.set(id, state);
  }
  const touched = [...working].filter(([, s]) => s.added > 0);
  const amendments = touched.map(([, s]) => referenceAmendment(changes, s.element, s.after, s.reference!));
  const amended = new Set(await manager.amendInPlace(planned.id!, amendments));
  touched.forEach(([id, s], i) => {
    if (amended.has(amendments[i].index)) confirmed.push({ planned: id, reference: s.reference!, added: s.added });
    else skipped.push({ planned: id, reason: "the change that carries it is no longer staged in the plan" });
  });
  return { confirmed, alreadyPresent, skipped };
}

/** Why the current code does not confirm a source location. Only the first two say it is dead: the rest could not be told. */
export type StaleReason = "the file is gone" | "the file does not hold the symbol" | `not checked: ${string}`;

/** Whether a symbol is its file's own module path (`src.utils.graph` in `src/utils/graph.ts`), or for a component its file's name. */
function namesItsFile(file: string, symbol: string, component: boolean): boolean {
  const stem = file.replace(/\.[^./]+$/, "").replace(/\/(?:__init__|index)$/, "").split("/");
  const parts = symbol.split(/[./]/).filter(Boolean);
  if (parts.length === 1 && !component) return false;
  return parts.length > 0 && parts.length <= stem.length && stem.slice(-parts.length).join("/") === parts.join("/");
}

/** Test files {@link TEST_PATH} doesn't name. */
const MORE_TEST_PATHS = /(^|\/)([Ss]pecs?|Tests)\/|(^|\/)tests\.py$|_test\.[a-z]+$|Test\.php$|\.feature$/;

/** Whether the file gives a default export this name: its own (an `index` file, its folder's), however either is spelled. */
function isDefaultExport(root: string, file: string, symbol: string): boolean {
  const own = path.posix.parse(file);
  const stem = own.name === "index" ? path.posix.basename(own.dir) : own.name;
  const spelled = (name: string) => name.toLowerCase().replace(/[-_]/g, "");
  if (spelled(stem) !== spelled(symbol)) return false;
  if (own.ext === ".vue" || own.ext === ".svelte") return true;
  return JS_SOURCE.test(file) && /\bexport\s+default\b|\bmodule\.exports\s*=/.test(readFileSync(path.join(root, file), "utf8"));
}

/** Why a file that doesn't write a symbol may still be where its code is, or nothing when its text would have to. */
function mayBeUnwritten(root: string, file: string, symbol: string): string | undefined {
  // A router's prefix, a resource declaration or the file's own place (`app/users/route.ts`) can give a path.
  if (routeKey(symbol)) return "the route's path may be set elsewhere (a prefix, a resource, where the file is)";
  // Test titles are read as test cases in JavaScript only: elsewhere the code writes them apart (`t.Run`, `describe`).
  const testFile = TEST_PATH.test(file) || MORE_TEST_PATHS.test(file);
  const title = /[\s>[]/.test(symbol) || symbol.includes(TITLE_SEPARATOR) || (file.endsWith("_test.go") && symbol.includes("/"));
  if (testFile && title && !JS_SOURCE.test(file)) return "a test's title or case is not read in this language";
  // A default export takes its name from the file (`use-auth.ts`, `useAuth`).
  if (isDefaultExport(root, file, symbol)) return "the name may come from the file";
  return undefined;
}

/**
 * Why the location is not confirmed in this checkout, or no `why` when it is. The file's own text is read
 * (`readSymbolInFile`: whole words, comments left out), not the code index, which holds no node for many
 * declarations (#2708).
 */
function readLocation(root: string, location: SourceLocation, inRepository: boolean, component: boolean): { why?: StaleReason } {
  const abs = path.resolve(root, location.file);
  const relative = path.relative(root, abs);
  // What this checkout can't see is never called gone, and never removed.
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { why: "not checked: the path is outside the codebase root" };
  }
  const gone = !existsSync(abs);
  // A folder with no symbol is there, though it is no file.
  if (!gone && !location.symbol) return {};
  const read = gone ? ({ state: "gone" } as const) : readSymbolInFile(root, location.file, location.symbol!);
  if (read.state === "names") return {};
  if (read.state === "unread") return { why: `not checked: ${read.why}` };
  if (read.state === "lacks" && namesItsFile(relative.split(path.sep).join("/"), location.symbol!, component)) return {};
  if (inRepository) return { why: "not checked: not found here, and the reference names a repository" };
  if (read.state === "gone") return { why: "the file is gone" };
  if (read.unowned) return { why: "not checked: the file names the symbol's last part, not what qualifies it" };
  const unwritten = mayBeUnwritten(root, relative.split(path.sep).join("/"), location.symbol!);
  if (unwritten) return { why: `not checked: ${unwritten}` };
  if (cbmIgnored(root, [location.file]).size > 0) return { why: "not checked: the index leaves the file out" };
  return { why: "the file does not hold the symbol" };
}

/** A planned element's source location the current code does not confirm (#2440, #2744). */
export interface StaleLocation {
  planned: string;
  location: SourceLocation;
  why: StaleReason;
  /** Removes it, sent once the agent has read the code. A staged plan's call names the plan; a landed one names no changeset. */
  call: { tool: "model_update"; arguments: { id: string; removeSourceLocation: SourceLocation; changeset?: string } };
}

/** The element's reference as read location by location, and the entry for one the code does not confirm. */
function readReference(root: string, id: string, reference: SourceReference | undefined) {
  const component = id.startsWith("application.applicationcomponent.");
  return (reference?.locations ?? [])
    .filter((location) => typeof location?.file === "string")
    .map((location) => ({ location, ...readLocation(root, location, !!reference?.repository, component) }));
}

function staleEntry(planned: string, location: SourceLocation, why: StaleReason, changeset?: string): StaleLocation {
  return { planned, location, why, call: { tool: "model_update", arguments: { id: planned, removeSourceLocation: location, ...(changeset ? { changeset } : {}) } } };
}

/**
 * Each source location, of an element the plan adds or updates, that the current code does not confirm
 * (#2744): per location, so one gone beside one that resolves is named. A staged plan's elements are read
 * with the reference they will have once landed; a landed plan's as the base holds them. Writes nothing.
 */
export async function staleLocationsOnPlan(model: Model, planned: Changeset): Promise<StaleLocation[]> {
  if (planned.status === "staged") return (await settleStaleLocations(model, new StagingAreaManager(model.rootPath, model), planned)).stale;
  const root = path.resolve(model.codebaseRoot);
  const layers = new Map<string, string>();
  for (const change of planned.changes as StagedChange[]) {
    if (change.type === "delete") layers.delete(change.elementId);
    else if (change.type === "add" || change.type === "update") layers.set(change.elementId, change.layerName);
  }
  const stale: StaleLocation[] = [];
  for (const [id, layerName] of layers) {
    const element = (await model.getLayer(layerName))?.getElement(id);
    if (!element) continue;
    for (const r of readReference(root, id, readStagedSourceReference(element.toJSON() as unknown as Record<string, unknown>).value)) {
      if (r.why) stale.push(staleEntry(id, r.location, r.why));
    }
  }
  return stale;
}

/** The locations adoption removed from a planned element because their file is gone. */
export interface ReplacedLocations {
  planned: string;
  removed: SourceLocation[];
  /** What the element references now. */
  locations: SourceLocation[];
}

/**
 * Read every source location of the elements the plan adds or updates in the current code (#2440). A
 * location whose file is gone is removed when another location of the element resolves; anything else
 * the code does not hold is listed for the agent to check, and nothing is decided for it. A reference
 * that names a repository may point outside this checkout, so nothing is removed from it. Removals are
 * written only with `write`, into a staged plan; `only` narrows to those elements.
 */
export async function settleStaleLocations(
  model: Model,
  manager: StagingAreaManager,
  planned: Changeset,
  options: { write?: boolean; only?: ReadonlySet<string> } = {}
): Promise<{ replaced: ReplacedLocations[]; stale: StaleLocation[] }> {
  const replaced: ReplacedLocations[] = [];
  const stale: StaleLocation[] = [];
  if (planned.status !== "staged" || planned.changes.length === 0) return { replaced, stale };
  const graph = await ChangesetGraph.build(model, planned);
  const changes = planned.changes as StagedChange[];
  const root = path.resolve(model.codebaseRoot);
  const amendments: Amendment[] = [];
  for (const [id, planReference] of await plannedReferences(model, graph, planned)) {
    const element = graph.getElement(id);
    // A redundant add of an element the base holds is skipped on landing: its reference is the base's.
    if (!element || element.alreadyInBase || (options.only && !options.only.has(id))) continue;
    const { change, reference } = planReference;
    const read = readReference(root, id, reference);
    const replaceable = !!options.write && !reference?.repository && read.some((r) => !r.why);
    const removed = replaceable ? read.filter((r) => r.why === "the file is gone").map((r) => r.location) : [];
    for (const r of read) {
      if (!r.why || removed.includes(r.location)) continue;
      stale.push(staleEntry(id, r.location, r.why, planned.id));
    }
    if (removed.length === 0) continue;
    const locations = read.map((r) => r.location).filter((location) => !removed.includes(location));
    amendments.push(referenceAmendment(changes, planReference, structuredClone(change.after!), { ...structuredClone(reference!), locations }));
    replaced.push({ planned: id, removed, locations });
  }
  const amended = new Set(amendments.length > 0 ? await manager.amendInPlace(planned.id!, amendments) : []);
  return { replaced: replaced.filter((_, i) => amended.has(amendments[i].index)), stale };
}

/**
 * Whether verify matched a confirmed id's planned element exactly (or compared only fields extraction doesn't
 * write) and the as-built side has nothing the plan lacks: the id is known and fine, so it is not an unknown id
 * (#2489). A probable match stays out: whether it is the element is for the agent to confirm, and the plan may
 * have no source reference at all (`explainUnknownId` says what to do).
 */
export function needsNoCopy(id: string, elements: VerifyReport["elements"] | undefined): boolean {
  if (!elements) return false;
  if ([...elements.matched, ...elements.divergent].some((m) => m.planned === id && m.match === "exact")) return true;
  return elements.unverifiable.some((u) => u.planned === id && u.op === "update");
}

/**
 * Why a confirmed id names none of the listed references: what verify found for that planned element,
 * and what to do. changeset_adopt_source_references takes a match only when verify lists it in
 * sourceReferences.missing: a match whose as-built element names a file and symbol the plan lacks.
 */
export function explainUnknownId(id: string, elements: VerifyReport["elements"] | undefined): string {
  if (!elements) return "verify lists no source reference to copy for it";
  const matched = [...elements.matched, ...elements.divergent].find((m) => m.planned === id);
  if (matched) {
    return matched.match === "exact"
      ? `its match to ${matched.built} is exact and the plan already names every source location it has: nothing to copy`
      : `its match to ${matched.built} is probable, but that element names no source file and symbol the plan lacks: nothing to copy. If it is the element, set sourceFile and sourceSymbol on the plan with model_update`;
  }
  const unverifiable = elements.unverifiable.find((u) => u.planned === id);
  if (unverifiable?.op === "update") {
    return "it is matched, but only fields extraction doesn't write were compared: nothing to copy";
  }
  if (elements.missing.some((m) => m.planned === id) || unverifiable) {
    return "it has no as-built match to copy from: pass the file and symbol you confirmed in the code in references ({id, sourceFile, sourceSymbol})";
  }
  return "it is not a planned element verify compared (check the id as changeset_verify lists it)";
}

/** What adopting the references a verify report lists did: changeset_adopt_source_references' result. */
export interface VerifiedAdoptionReport {
  plannedChangeset: { id?: string; name: string };
  adopted: SourceReferenceGap[];
  /** Why each listed reference that was not copied was skipped. */
  skipped?: AdoptionResult["skipped"];
  /** The listed references still not on the plan. */
  missing?: SourceReferenceGap[];
  /** Confirmed ids that verify did not compare at all: nothing to confirm for them. An id that needs no copy is in `alreadyPresent`. */
  unknownIds?: string[];
  /** Why each of unknownIds is not taken, and what to do instead (#1253). */
  unknownIdReasons?: Array<{ id: string; reason: string }>;
  /** The references the caller confirmed in the code, staged onto planned elements with no as-built match. */
  confirmed?: ConfirmedAdoptionResult["confirmed"];
  /**
   * What needed no write: locations from references the element already named (`location`), and confirmed ids
   * whose matched element has nothing the plan lacks (`reason`, #2489). The id is known and fine, not unknown.
   */
  alreadyPresent?: Array<ConfirmedAdoptionResult["alreadyPresent"][number] | { planned: string; reason: string }>;
  /** What was written (#1324): references copied from the as-built side, and locations set from references. */
  written: { copied: number; fromReferences: number; elementsFromReferences: number };
  /**
   * Planned adds with no source reference anywhere: none on the plan, none on an as-built match to
   * copy (#1307). Counted apart from "nothing to copy", and still unreferenced after this call
   * unless `references` set them.
   */
  unreferenced?: { count: number; ids: string[] };
  /** Locations removed because their file is gone and another location of the element resolves. */
  replaced?: ReplacedLocations[];
  /** The plan's other source locations the current code does not hold, each with a call that removes it. */
  stale?: StaleLocation[];
  next: string;
}

export interface VerifiedAdoptionInputs {
  planned: Changeset;
  /** The as-built changeset verify compared against, when it compared against one (not the base). */
  asBuilt?: Changeset;
  /** The verify report of planned against what was built (its elements let an id that is not taken say why). */
  report: Pick<VerifyReport, "sourceReferences"> & Partial<Pick<VerifyReport, "elements">>;
  /** Planned element ids whose probable matches the caller confirmed. */
  confirmed?: readonly string[];
  /** References the caller confirmed in the code, for planned elements extraction can't see. */
  references?: readonly ConfirmedReference[];
  /** The planned elements the call is narrowed to (a milestone's), when it is. */
  only?: readonly string[];
  /** The hint for the refusal when planned and asBuilt are the same changeset (wording per caller). */
  sameChangesetHint: string;
}

/** The confirmed entries with the locations each element carries once the gone ones are removed. */
function afterSettle(confirmed: ConfirmedAdoptionResult["confirmed"], replaced: readonly ReplacedLocations[]): ConfirmedAdoptionResult["confirmed"] {
  const locations = new Map(replaced.map((r) => [r.planned, r.locations]));
  return confirmed.map((c) => (locations.has(c.planned) ? { ...c, reference: { ...c.reference, locations: locations.get(c.planned)! } } : c));
}

/** A stale location as one line, for a list. */
export function staleLine(l: StaleLocation): string {
  return `${l.planned}: ${where(l.location)} (${l.why})`;
}

/** What changeset_verify says to do about the locations it lists under `sourceReferences.stale` (#2744). */
export function staleOnPlanText(stale: StaleLocation[]): string {
  return (
    `${stale.length} source location(s) of the elements the plan adds or updates are not confirmed in the current code ` +
    '(sourceReferences.stale, each with why; one "not checked" is not known to be dead). Read where the element\'s code is ' +
    'now, and only for a location you find dead or moved send its model_update call (sections: ["sourceReferences"] has them): ' +
    "it removes the location with removeSourceLocation, and adding addSourceLocation to it points it at the new place instead." +
    (stale.some((l) => !l.call.arguments.changeset) ? " A call that names no changeset writes into the active one, else the model: check which is active." : "")
  );
}

/** What to do about the locations listed under `stale`. */
export function staleText(count: number): string {
  return (
    `${count} source location(s) on the plan are not confirmed in the current code (stale, each with why): read where the element's code is now and set it with references ` +
    "(a location whose file is gone is then replaced), and remove a dead one with its call (it names the plan, so it stages there whichever changeset is active)."
  );
}

/**
 * Copy onto the plan the source references a verify report lists in `sourceReferences.missing`:
 * the flow `changeset_adopt_source_references` and `dr changeset verify --adopt-source-references`
 * share. Refuses when the plan and the as-built changeset are the same changeset: codebase_extract
 * leaves its as-built changeset active, so an omitted plan resolves to it, and copying would write
 * the as-built side instead of the plan.
 */
export async function adoptVerifiedSourceReferences(
  model: Model,
  manager: StagingAreaManager,
  inputs: VerifiedAdoptionInputs
): Promise<VerifiedAdoptionReport> {
  const { planned, asBuilt, report } = inputs;
  if (asBuilt && asBuilt.id === planned.id) {
    throw new CLIError(
      `the plan and against name the same changeset ('${planned.name}'): nothing to copy onto a plan`,
      ErrorCategory.USER,
      [inputs.sameChangesetHint]
    );
  }
  const gaps = report.sourceReferences?.missing ?? [];
  // An as-built record read at an older commit than the branch has: which of the files it names changed since (#2275).
  const behind =
    asBuilt?.id && gaps.length > 0 ? await extractionRecordBehind(model.rootPath, model.codebaseRoot, { id: asBuilt.id, name: asBuilt.name }) : null;
  const { adopted, skipped, unknownIds: notListed } = await adoptSourceReferences(model, manager, planned, gaps, {
    confirmed: inputs.confirmed,
    ...(behind?.headMoved
      ? { changedSinceRead: { commit: behind.read.gitHead, files: (files: string[]) => filesChangedSince(model.codebaseRoot, behind.read.gitHead, files) } }
      : {}),
  });
  const adoptedIds = new Set(adopted.map((g) => g.planned));
  const left = gaps.filter((g) => !adoptedIds.has(g.planned));
  // Each step reads the plan again, so it builds on what the one before staged.
  const reload = async () => (await manager.load(planned.id!)) ?? planned;
  const references = inputs.references ?? [];
  const current = references.length > 0 && adopted.length > 0 ? await reload() : planned;
  const own = await adoptConfirmedReferences(model, manager, current, references);
  const beforeSettle = adopted.length > 0 || own.confirmed.length > 0 ? await reload() : planned;
  const { replaced, stale } = await settleStaleLocations(model, manager, beforeSettle, {
    write: true,
    ...(inputs.only ? { only: new Set(inputs.only) } : {}),
  });
  const allSkipped = [...skipped, ...own.skipped];
  // A confirmed id verify matched with nothing to copy is known and fine: said under alreadyPresent, not as an id that names nothing (#2489).
  const notListedIds = notListed ?? [];
  const noCopy = notListedIds.filter((id) => needsNoCopy(id, report.elements));
  const unknownIds = notListedIds.filter((id) => !noCopy.includes(id));
  const alreadyPresent: NonNullable<VerifiedAdoptionReport["alreadyPresent"]> = [
    ...own.alreadyPresent,
    ...noCopy.map((planned) => ({ planned, reason: explainUnknownId(planned, report.elements) })),
  ];
  // Planned adds that have no source reference anywhere, less the ones this call just set.
  const setNow = new Set(own.confirmed.map((c) => c.planned));
  const noReference = (report.sourceReferences?.unreferenced ?? []).map((u) => u.planned).filter((id) => !setNow.has(id));
  const unreferencedText =
    noReference.length > 0
      ? ` ${noReference.length} planned element(s) have no source reference anywhere (not on the plan, and no as-built match has one to copy; ` +
        "unreferenced lists them): for each one the build has code for, confirm the file in the code and pass it in references " +
        "({id, sourceFile, sourceSymbol}) before the plan lands, or the landed model can't tie it to the code. Leave the ones with no code of their own (a goal, a requirement) as they are."
      : "";
  const fromReferences = own.confirmed.reduce((n, c) => n + c.added, 0);
  const written = { copied: adopted.length, fromReferences, elementsFromReferences: own.confirmed.length };
  const total = written.copied + fromReferences;
  const parts: string[] = [];
  if (total > 0) {
    const how = [
      written.copied > 0 ? `${written.copied} copied from the as-built side (provenance as extraction recorded it)` : "",
      fromReferences > 0 ? `${fromReferences} location(s) of ${own.confirmed.length} element(s) set from references (provenance manual)` : "",
    ].filter(Boolean);
    parts.push(`Wrote ${total} source reference(s) onto the plan "${planned.name}": ${how.join("; ")}. The plan lands with them.`);
  } else if (gaps.length === 0 && references.length === 0) {
    parts.push("No matched plan element lacks a source reference its as-built match has: nothing to copy.");
  } else if (replaced.length === 0) {
    parts.push("Nothing was written.");
  }
  if (replaced.length > 0) {
    parts.push(`Removed the locations of ${replaced.length} element(s) whose file is gone, each having another that resolves (replaced).`);
  }
  if (stale.length > 0) parts.push(staleText(stale.length));
  if (own.alreadyPresent.length > 0) parts.push(`${own.alreadyPresent.length} location(s) from references were already on the plan (alreadyPresent).`);
  if (noCopy.length > 0) parts.push(`${noCopy.length} confirmed id(s) needed no copy (alreadyPresent says why): ${noCopy.join(", ")}.`);
  if (left.length > 0) parts.push(`${left.length} listed reference(s) were not copied (skipped says why).`);
  if (own.skipped.length > 0) parts.push(`${own.skipped.length} of references were not set (skipped says why).`);
  return {
    plannedChangeset: { id: planned.id, name: planned.name },
    adopted,
    written,
    ...(alreadyPresent.length > 0 ? { alreadyPresent } : {}),
    ...(own.confirmed.length > 0 ? { confirmed: afterSettle(own.confirmed, replaced) } : {}),
    ...(noReference.length > 0 ? { unreferenced: { count: noReference.length, ids: noReference } } : {}),
    ...(replaced.length > 0 ? { replaced } : {}),
    ...(stale.length > 0 ? { stale } : {}),
    ...(allSkipped.length > 0 ? { skipped: allSkipped } : {}),
    ...(left.length > 0 ? { missing: left } : {}),
    ...(unknownIds.length > 0
      ? { unknownIds, unknownIdReasons: unknownIds.map((id) => ({ id, reason: explainUnknownId(id, report.elements) })) }
      : {}),
    next: `${parts.join(" ")}${unreferencedText}`,
  };
}
