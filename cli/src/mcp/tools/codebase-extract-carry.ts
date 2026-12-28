/**
 * Decisions kept through later runs of the same extraction (#2454). A run reads its as-built record's decisions beside the code as it
 * is now: a decision whose code is the same stands without being sent again; one whose code changed is a card again, with what was
 * decided; an element staged for a symbol that is gone is unstaged, or follows the symbol when only its name changed.
 *
 * Nothing is decided here. A check-again card's element stays staged until the agent decides, and what the code can't settle (a symbol
 * the index lacks and the file still names, an element staged by hand) is listed for the agent to check.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ExtractedSymbol } from "../../analyzers/cards/extract.js";
import { decisionKey, extractedElementId, sourceSymbolOf, type CheckAgain, type UndecidedCard } from "../../analyzers/extraction-plan.js";
import { normFile } from "../../analyzers/triage.js";
import type { ChangesetGraph, GraphElement } from "../../core/changeset-graph.js";
import { Changeset, type StagedChange } from "../../core/changeset.js";
import { fileHoldsSymbol } from "../../core/changeset-verify.js";
import { stagedRelationshipChangesAtEnds, stagedRelationshipTriple } from "../../core/relationship-staging.js";
import { setStagedSourceReference, stagedSourceReference } from "../../core/staged-source-reference.js";
import type { NotElementDecision, StagedBySymbol } from "./codebase-extract-records.js";

type Unnumbered = Omit<StagedChange, "sequenceNumber">;
type Rewrite = { elementId: string; change: Unnumbered };

/** Items of a list the answer names; the rest are counted. */
const LISTED = 20;

/**
 * Edits to a staged changeset, made on a copy so the run plans over them, and written with the run's own changes in one write
 * ({@link StagedEdits.with}), so neither is staged without the other.
 */
export class StagedEdits {
  /** The changeset as the edits leave it. */
  readonly changeset: Changeset;
  private readonly removals = new Set<string>();
  private readonly rewrites = new Map<string, Unnumbered>();
  private readonly adds = new Map<string, Unnumbered>();

  constructor(
    original: Changeset,
    private readonly graph: ChangesetGraph
  ) {
    this.changeset = new Changeset(structuredClone(original.toJSON()));
  }

  get any(): boolean {
    return this.removals.size + this.rewrites.size + this.adds.size > 0;
  }

  /** Unstages an element's add with the links staged at it. Answers how many links went. */
  drop(id: string): number {
    const add = this.addOf(id);
    if (!add) return 0;
    const links = this.linksAt(id);
    for (const c of [add, ...links]) this.remove(c.elementId);
    return links.length;
  }

  /** The element no longer names this code: the location goes when it names other code too, else the element. */
  detach(id: string, file: string | null, symbol: string): { links: number; element: "kept" | "dropped" } {
    const add = this.addOf(id);
    const ref = stagedSourceReference(add?.after as Record<string, unknown> | undefined);
    const rest = (ref?.locations ?? []).filter((l) => !(normFile(l.file) === normFile(file) && l.symbol === symbol));
    if (!add || !ref || !rest.length) return { links: this.drop(id), element: "dropped" };
    const after = structuredClone(add.after) as Record<string, unknown>;
    setStagedSourceReference(after, { ...ref, locations: rest } as typeof ref);
    this.rewrite(add, after);
    return { links: 0, element: "kept" };
  }

  /** Points an element at the new place of its code, under a new id and name when `to` gives them, its links with it. */
  follow(id: string, from: { file: string | null; symbol: string }, to: { file: string; symbol: string; id?: string; name?: string }): void {
    const add = this.addOf(id);
    if (!add) return;
    const after = structuredClone(add.after) as Record<string, unknown>;
    const ref = stagedSourceReference(after);
    if (ref) {
      const locations = (ref.locations ?? []).map((l) => (normFile(l.file) === normFile(from.file) && l.symbol === from.symbol ? { ...l, file: to.file, symbol: to.symbol } : l));
      setStagedSourceReference(after, { ...ref, locations } as typeof ref);
    }
    if (to.name) after.name = to.name;
    if (!to.id || to.id === id) {
      this.rewrite(add, after);
      return;
    }
    after.path = to.id;
    const links = this.linksAt(id);
    for (const c of [add, ...links]) this.remove(c.elementId);
    this.add({ ...unnumbered(add), elementId: to.id, after });
    const moved = (end: string) => (this.graph.resolve(end) === id ? to.id! : end);
    for (const link of links) {
      const triple = stagedRelationshipTriple(link)!;
      const [source, target] = [moved(triple.source), moved(triple.target)];
      this.add({ ...unnumbered(link), elementId: `${source}::${triple.predicate}::${target}`, after: { ...(link.after as Record<string, unknown>), source, target } });
    }
  }

  /** The arguments of one `stageMany` that writes these edits with a run's own changes over them. */
  with(changes: readonly Unnumbered[], rewrites: readonly Rewrite[]): { changes: Unnumbered[]; rewrites: Rewrite[]; removals: string[] } {
    const adds = new Map(this.adds);
    const over = new Map(this.rewrites);
    // The run planned over the edits, so its rewrite of an element they touched holds theirs.
    for (const r of rewrites) (adds.has(r.elementId) ? adds : over).set(r.elementId, r.change);
    return { changes: [...adds.values(), ...changes], rewrites: [...over].map(([elementId, change]) => ({ elementId, change })), removals: [...this.removals] };
  }

  private addOf(id: string): StagedChange | undefined {
    return (this.changeset.changes as StagedChange[]).find((c) => c.type === "add" && (c.elementId === id || (c.after as { path?: string } | undefined)?.path === id));
  }

  private linksAt(id: string): StagedChange[] {
    const at = [...stagedRelationshipChangesAtEnds(this.graph, this.changeset, { source: id }), ...stagedRelationshipChangesAtEnds(this.graph, this.changeset, { target: id })];
    return [...new Set(at)].filter((c) => c.type === "relationship-add");
  }

  private remove(key: string): void {
    this.changeset.changes = this.changeset.changes.filter((c) => c.elementId !== key);
    this.rewrites.delete(key);
    if (!this.adds.delete(key)) this.removals.add(key);
  }

  private add(change: Unnumbered): void {
    this.adds.set(change.elementId, change);
    this.changeset.changes.push(change as StagedChange);
  }

  private rewrite(existing: StagedChange, after: Record<string, unknown>): void {
    const change: Unnumbered = { ...unnumbered(existing), after };
    (this.adds.has(existing.elementId) ? this.adds : this.rewrites).set(existing.elementId, change);
    const at = (this.changeset.changes as StagedChange[]).indexOf(existing);
    this.changeset.changes[at] = { ...existing, after } as StagedChange;
  }
}

function unnumbered(change: StagedChange): Unnumbered {
  const { sequenceNumber: _number, ...rest } = change;
  return rest;
}

/** What a run knows of a file: its symbols were `read`, it is `missing` from disk, `outside` the run's range, or `unread` (the index is behind on it). */
export type FileState = "read" | "missing" | "outside" | "unread";

export interface CarryInput {
  /** What extraction staged into this changeset and is still staged ({@link StagedBySymbol}). */
  staged: readonly StagedBySymbol[];
  notElements: Readonly<Record<string, NotElementDecision>>;
  /** The keys recorded as not elements when the run started. */
  notElementKeys: ReadonlySet<string>;
  /** The model with the changeset's changes. */
  graph: ChangesetGraph;
  /** The code live elements name, by {@link decisionKey}. */
  liveKeys: ReadonlySet<string>;
  symbols: readonly ExtractedSymbol[];
  /** Cards earlier runs listed: a symbol among them is not new, so no element is taken to be renamed to it. */
  cardsBefore: ReadonlyArray<{ file: string | null; symbol: string }>;
  fileState: (file: string) => FileState;
  /** Whether the graph holds the symbol in a file it read, a card or not. */
  inGraph: (file: string, symbol: string) => boolean;
  /** Whether the file's text still has the symbol's name. */
  inText: (file: string, symbol: string) => boolean;
  /** Whether the run looks for staged elements whose code is gone: not one planned from a saved run, or that read part of its range or fewer layers. */
  looksForGone: boolean;
  /** The files that differ between the commit the record was read at and now, or undefined when git can't say: for decisions kept without hashes. */
  changedSince: () => ReadonlySet<string> | undefined;
}

type StagedRef = { id: string; file: string | null; symbol: string };

/** What a run found of the decisions made before it. */
export interface CarriedDecisions {
  /** The decided symbols whose code changed, by {@link decisionKey}. */
  checkAgain: Map<string, CheckAgain>;
  /** Of those, the staged ones, with their record entry. */
  stagedAgain: Map<string, StagedBySymbol>;
  /** Decided symbols whose file changed since and whose decision was kept without its code's hash, so nothing says whether the symbol did. */
  cantTell: Array<{ file: string; symbol: string; decided: string }>;
  /** Staged elements whose symbol is gone from the code. */
  gone: StagedBySymbol[];
  /** Staged elements whose symbol has another name or file now, with the same body. */
  renamed: Array<{ staged: StagedBySymbol; to: ExtractedSymbol }>;
  /** Staged elements the run can't settle: listed for the agent. */
  toCheck: Array<StagedRef & { why: string }>;
  /** A not-an-element record had no hash and has one now: the decisions file is to be written. */
  hashed: boolean;
}

/** Reads the decisions a changeset's record holds against the symbols this run read. */
export function carryDecisions(input: CarryInput): CarriedDecisions {
  const out: CarriedDecisions = { checkAgain: new Map(), stagedAgain: new Map(), cantTell: [], gone: [], renamed: [], toCheck: [], hashed: false };
  const byKey = new Map<string, ExtractedSymbol[]>();
  for (const s of input.symbols) {
    const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push(s);
  }
  let changed: ReadonlySet<string> | undefined | null = null;
  const changedSince = (file: string) => {
    if (changed === null) changed = input.changedSince();
    return !changed || changed.has(normFile(file)!);
  };
  /** Same-named symbols of one file are told apart by nothing a decision keeps: it stands while any of them is as it was. */
  const compare = (code: StagedBySymbol["code"], now: readonly ExtractedSymbol[]): "same" | "changed" | "unknown" => {
    const read = now.filter((s) => s.code);
    if (!code || !read.length) return "unknown";
    return read.some((s) => s.code!.codeHash === code.codeHash || s.code!.bodyHash === code.bodyHash) ? "same" : "changed";
  };

  const missing: StagedBySymbol[] = [];
  for (const st of input.staged) {
    const element = input.graph.getElement(st.id);
    if (!st.file || !element || element.status !== "added" || element.alreadyInBase || !namesCode(element, st)) continue;
    const key = decisionKey(st.file, st.symbol);
    const now = byKey.get(key);
    if (!now) {
      missing.push(st);
      continue;
    }
    if (input.fileState(st.file) !== "read") continue;
    const verdict = compare(st.code, now);
    if (verdict === "changed") {
      out.checkAgain.set(key, { decided: st.id, ...(st.origin?.reason ? { reason: st.origin.reason } : {}) });
      out.stagedAgain.set(key, st);
    } else if (verdict === "unknown" && now[0].code) {
      if (changedSince(st.file)) out.cantTell.push({ file: st.file, symbol: st.symbol, decided: st.id });
      // Said once: later runs compare with the code as it is now.
      st.code = now[0].code;
    }
  }
  for (const [key, now] of byKey) {
    const d = input.notElementKeys.has(key) && !input.liveKeys.has(key) ? input.notElements[key] : undefined;
    if (!d?.file || input.fileState(d.file) !== "read") continue;
    const verdict = compare(d.code, now);
    if (verdict === "changed") out.checkAgain.set(key, { decided: "none", reason: d.reason });
    else if (verdict === "unknown" && now[0].code) {
      if (changedSince(d.file)) out.cantTell.push({ file: d.file, symbol: d.symbol, decided: "none" });
      d.code = now[0].code;
      out.hashed = true;
    }
  }
  if (!input.looksForGone) return out;

  const { gone, toCheck } = goneStagedItems(missing, input);
  const known = new Set([...input.cardsBefore, ...input.staged].map((c) => decisionKey(c.file, c.symbol)));
  const fresh = [...byKey].filter(([key]) => !known.has(key) && !input.liveKeys.has(key) && !input.notElementKeys.has(key)).flatMap(([, symbols]) => symbols);
  out.renamed = renamedStagedItems([...gone, ...toCheck.map((c) => c.staged)], fresh, input.fileState);
  const followed = new Set(out.renamed.map((r) => r.staged));
  out.gone = gone.filter((st) => !followed.has(st));
  out.toCheck = toCheck.filter((c) => !followed.has(c.staged)).map(({ staged, why }) => ({ id: staged.id, file: staged.file, symbol: staged.symbol, why }));
  return out;
}

/** Whether a file on disk still has a symbol's name: as a whole word, or for a test its title among the file's tests. */
export function fileNamesSymbol(root: string, file: string, symbol: string): boolean {
  const name = symbol.split(/[.#:]/).filter(Boolean).pop() ?? symbol;
  if (!/^[\w$]+$/.test(name) || /\s/.test(symbol)) return fileHoldsSymbol(root, file, symbol);
  try {
    return new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(readFileSync(path.resolve(root, file), "utf-8"));
  } catch {
    return false;
  }
}

function namesCode(element: GraphElement, st: { file: string | null; symbol: string }): boolean {
  return (element.sourceReference?.locations ?? []).some((l) => normFile(l.file) === normFile(st.file) && l.symbol === st.symbol);
}

/** Staged by a decision on a card, not added by hand: extraction made it from its code, so it goes when the code does. */
function fromCode(st: StagedBySymbol): boolean {
  return !(st.origin?.by === "agent" && !st.origin.rule);
}

/** Of the staged items with no card in this run, those whose symbol is gone, and those only the agent can tell. */
export function goneStagedItems(
  missing: readonly StagedBySymbol[],
  input: Pick<CarryInput, "fileState" | "inGraph" | "inText">
): { gone: StagedBySymbol[]; toCheck: Array<{ staged: StagedBySymbol; why: string }> } {
  const gone: StagedBySymbol[] = [];
  const toCheck: Array<{ staged: StagedBySymbol; why: string }> = [];
  for (const st of missing) {
    const file = normFile(st.file)!;
    const state = input.fileState(file);
    if (state === "unread" || (state === "read" && input.inGraph(file, st.symbol))) continue;
    if (state === "outside") {
      if (!input.inText(file, st.symbol)) toCheck.push({ staged: st, why: "the file is no longer among the range's changes, and no longer has its name" });
    } else if (state === "read" && input.inText(file, st.symbol)) toCheck.push({ staged: st, why: "the index has no such symbol in the file, and the file still has its name" });
    else gone.push(st);
  }
  return { gone, toCheck };
}

/**
 * The missing items that have a new name or file: exactly one new symbol of the same kind has the same body, and no other missing item
 * claims it. In the same file, or under the same name once the old file is gone. Routes and environment variables are named by their
 * path or container, not by code of their own, so they never follow.
 */
export function renamedStagedItems(missing: readonly StagedBySymbol[], fresh: readonly ExtractedSymbol[], fileState: (file: string) => FileState): CarriedDecisions["renamed"] {
  const claims = new Map<ExtractedSymbol, StagedBySymbol[]>();
  for (const st of missing) {
    if (!st.code || st.label === "Route" || st.label === "EnvVar") continue;
    const moved = fileState(normFile(st.file)!) === "missing";
    const matches = fresh.filter(
      (s) =>
        s.code?.bodyHash === st.code!.bodyHash &&
        s.card.label === st.label &&
        !!s.card.file_path &&
        (normFile(s.card.file_path) === normFile(st.file) || (moved && sourceSymbolOf(s) === st.symbol))
    );
    if (matches.length === 1) (claims.get(matches[0]) ?? claims.set(matches[0], []).get(matches[0])!).push(st);
  }
  return [...claims].flatMap(([to, items]) => (items.length === 1 ? [{ staged: items[0], to }] : []));
}

/** What the run did with the staged items the code moved on from, for its answer. */
export interface CarriedEdits {
  dropped: Array<StagedRef & { links: number; kept?: true }>;
  renamed: Array<{ from: StagedRef; to: StagedRef }>;
  /** Elements a new decision of this call replaces. */
  replaced: Array<StagedRef & { by: string }>;
}

/** Applies what {@link carryDecisions} found gone or renamed to the changeset's staged items, and answers with the record entries left. */
export function editCarried(carried: CarriedDecisions, staged: readonly StagedBySymbol[], edits: StagedEdits, graph: ChangesetGraph): { staged: StagedBySymbol[]; done: CarriedEdits } {
  const done: CarriedEdits = { dropped: [], renamed: [], replaced: [] };
  const left = new Map(staged.map((st) => [st, st] as const));
  const ref = (st: StagedBySymbol): StagedRef => ({ id: st.id, file: st.file, symbol: st.symbol });
  const drop = (st: StagedBySymbol) => {
    const { links, element } = edits.detach(st.id, st.file, st.symbol);
    left.delete(st);
    done.dropped.push({ ...ref(st), links, ...(element === "kept" ? { kept: true as const } : {}) });
  };
  for (const { staged: st, to } of carried.renamed) {
    const symbol = sourceSymbolOf(to);
    const file = to.card.file_path!;
    if (!fromCode(st)) {
      carried.toCheck.push({ ...ref(st), why: `you added it yourself, and its code looks like ${file}#${symbol} now: point it there (model_update with sourceFile and sourceSymbol) if it is` });
      continue;
    }
    const element = graph.getElement(st.id)!;
    // An element named for its symbol is renamed with it; one with a name of its own keeps it.
    const named = element.name === st.symbol && symbol !== st.symbol && (element.sourceReference?.locations?.length ?? 0) === 1;
    const id = named ? extractedElementId(element.layer, element.type, symbol) : st.id;
    if (id !== st.id && (graph.getElement(id) || done.renamed.some((r) => r.to.id === id))) {
      drop(st);
      continue;
    }
    edits.follow(st.id, st, { file, symbol, ...(named ? { id, name: symbol } : {}) });
    left.set(st, { ...st, id, file, symbol, ...(named ? { name: symbol } : {}), code: to.code });
    done.renamed.push({ from: ref(st), to: { id, file, symbol } });
  }
  for (const st of carried.gone) {
    if (fromCode(st)) drop(st);
    else carried.toCheck.push({ ...ref(st), why: "its code is gone, and you added it yourself: unstage it (changeset_unstage) or point it at the code it is now" });
  }
  return { staged: [...left.values()], done };
}

/**
 * Settles the check-again cards this call decides. One decided as the type it has keeps its element, now with the code it has. One
 * decided as something else (none, another type, another element) has its element unstaged, so the new decision is planned as any
 * other. Only the call's own decisions count (`callRules`): a rule kept earlier replaces nothing the agent staged.
 */
export function settleCarried(
  carried: CarriedDecisions,
  decided: readonly ExtractedSymbol[],
  callRules: ReadonlySet<string>,
  staged: readonly StagedBySymbol[],
  edits: StagedEdits,
  graph: ChangesetGraph,
  done: CarriedEdits
): StagedBySymbol[] {
  const gone = new Set<StagedBySymbol>();
  for (const s of decided) {
    const t = s.tier0;
    if (!t || t.kind === "narrow" || !callRules.has(t.rule)) continue;
    const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
    const st = carried.stagedAgain.get(key);
    if (!st) continue;
    const element = graph.getElement(st.id)!;
    const target = t.kind === "decide" ? t.element?.id : undefined;
    if (t.kind === "decide" && t.layer === element.layer && t.type === element.type && (!target || target === st.id)) {
      st.code = s.code;
    } else {
      edits.detach(st.id, st.file, st.symbol);
      gone.add(st);
      done.replaced.push({ id: st.id, file: st.file, symbol: st.symbol, by: t.kind === "reject" ? "none" : (target ?? `${t.layer}.${t.type}`) });
    }
    carried.checkAgain.delete(key);
    carried.stagedAgain.delete(key);
  }
  return staged.filter((st) => !gone.has(st));
}

/** The links the record says extraction staged, as the edits leave them: a followed element's under its new id, an unstaged one's gone. */
export function carriedLinks(keys: readonly string[], done: CarriedEdits): string[] {
  const renamed = new Map(done.renamed.map((r) => [r.from.id, r.to.id]));
  const gone = new Set([...done.dropped.filter((d) => !d.kept), ...done.replaced].map((d) => d.id));
  return keys.flatMap((key) => {
    const [source, predicate, target] = key.split("::");
    return gone.has(source) || gone.has(target) ? [] : [`${renamed.get(source) ?? source}::${predicate}::${renamed.get(target) ?? target}`];
  });
}

/** The `carried` block of a run's answer: absent when no decision was carried or nothing of them needs saying. */
export function carriedAnswer(
  carried: CarriedDecisions,
  done: CarriedEdits,
  open: readonly UndecidedCard[],
  run: { preview: boolean }
): { carried?: Record<string, unknown> } {
  const again = open.filter((c) => c.checkAgain).length;
  const list = <T>(items: readonly T[]) => ({ total: items.length, items: items.slice(0, LISTED) });
  const would = run.preview ? "would be " : "";
  const block = {
    ...(again ? { checkAgain: { total: again, note: "Decided before, and their code changed since: they come first among the cards, each with what was decided (checkAgain). Each decision stands until you send another." } } : {}),
    ...(done.renamed.length ? { renamed: { ...list(done.renamed), note: `The symbol has a new name or file and the same body, so its element ${run.preview ? "would follow" : "followed"} it, links included.` } } : {}),
    ...(done.dropped.length
      ? { dropped: { ...list(done.dropped), note: `Staged for code that is gone: ${would}unstaged with the links staged at them (kept: only that location went, as the element names other code). If one was rewritten under another name, its code is a new card.` } }
      : {}),
    ...(done.replaced.length ? { replaced: { ...list(done.replaced), note: `This call decided their cards as something else: the earlier elements ${would}unstaged.` } } : {}),
    ...(carried.toCheck.length ? { toCheck: { ...list(carried.toCheck), note: "Still staged: the run can't tell, so read the code and decide." } } : {}),
    ...(carried.cantTell.length
      ? { cantTell: { ...list(carried.cantTell), note: "Their file changed since, and they were decided before DR kept what the code was, so nothing says whether they changed. The decisions stand: read the ones you doubt. Said once: later runs compare with the code as it is now." } }
      : {}),
  };
  return Object.keys(block).length ? { carried: block } : {};
}
