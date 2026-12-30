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
import type { ExtractedSymbol, ExtractionGraph } from "../../analyzers/cards/extract.js";
import { decisionKey, extractedElementId, infrastructureKey, sourceSymbolOf, type CandidateDelete, type CheckAgain, type ElementPlan, type PlannedElement, type UndecidedCard } from "../../analyzers/extraction-plan.js";
import { PROJECT_RULE_PREFIX, isProjectRule } from "../../analyzers/project-rules.js";
import type { Tier0Outcome } from "../../analyzers/tier0-rules.js";
import { normFile } from "../../analyzers/triage.js";
import type { ChangesetGraph, GraphElement } from "../../core/changeset-graph.js";
import { fileHoldsSymbol } from "../../core/changeset-verify.js";
import type { StagedEdits } from "../../core/staged-edits.js";
import type { CompiledRule } from "../../analyzers/project-rules.js";
import type { AppliedDecisions } from "./codebase-extract-apply.js";
import type { NotElementDecision, StagedBySymbol } from "./codebase-extract-records.js";

/** Items of a list the answer names; the rest are counted. */
const LISTED = 20;

/** What a run knows of a file: its symbols were `read`, it is `missing` from disk, `outside` the run's range, or `unread` (the index is behind on it). `empty`: read, with no symbol in it. */
export type FileState = "read" | "empty" | "missing" | "outside" | "unread";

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
  /** Whether the file is a document whose decision record is the symbol: no code, so the index has no symbol for it. */
  isRecord: (file: string, symbol: string) => boolean;
  /** Whether the run looks for staged elements whose code is gone: not one planned from a saved run, or that read part of its range or fewer layers. */
  looksForGone: boolean;
  /** The changeset and the commit its record was last read at, when it has one. */
  changesetId?: string;
  recordHead?: string;
  /** Whether a file may have changed since a commit: true when git can't say, or no commit is known. */
  changedSince: (file: string, commit: string | undefined) => boolean;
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
  /** A not-an-element record had no hash, and has one now or the commit it stands for: the decisions file is to be written. */
  hashed: boolean;
}

/**
 * Reads the decisions a changeset's record holds against the symbols this run read. An entry kept without its code's hash is given the
 * one it has now (`code`, on the entry itself), so later runs can compare it.
 */
export function carryDecisions(input: CarryInput): CarriedDecisions {
  const out: CarriedDecisions = { checkAgain: new Map(), stagedAgain: new Map(), cantTell: [], gone: [], renamed: [], toCheck: [], hashed: false };
  const byKey = new Map<string, ExtractedSymbol[]>();
  for (const s of input.symbols) {
    const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push(s);
  }
  /** Same-named symbols of one file are told apart by nothing a decision keeps: it stands while any of them is as it was. */
  const compare = (code: StagedBySymbol["code"], now: readonly ExtractedSymbol[]): "same" | "changed" | "unknown" => {
    const read = now.filter((s) => s.code);
    if (!code || !read.length) return "unknown";
    return read.some((s) => s.code!.codeHash === code.codeHash || s.code!.bodyHash === code.bodyHash) ? "same" : "changed";
  };

  /** The commit an entry kept without a hash was last read at: this changeset's record says it, and nothing does for another's. */
  const readAt = (kept: StagedBySymbol | NotElementDecision) => kept.readAt ?? ("how" in kept && kept.changesetId !== input.changesetId ? undefined : input.recordHead);
  const hash = (kept: StagedBySymbol | NotElementDecision, now: ExtractedSymbol) => {
    kept.code = now.code;
    delete kept.readAt;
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
      if (input.changedSince(st.file, readAt(st))) out.cantTell.push({ file: st.file, symbol: st.symbol, decided: st.id });
      // Said once: later runs compare with the code as it is now.
      hash(st, now[0]);
    }
  }
  for (const [key, now] of byKey) {
    const d = input.notElementKeys.has(key) && !input.liveKeys.has(key) ? input.notElements[key] : undefined;
    if (!d?.file || input.fileState(d.file) !== "read") continue;
    const verdict = compare(d.code, now);
    if (verdict === "changed") out.checkAgain.set(key, { decided: "none", reason: d.reason });
    else if (verdict === "unknown" && now[0].code) {
      if (input.changedSince(d.file, readAt(d))) out.cantTell.push({ file: d.file, symbol: d.symbol, decided: "none" });
      hash(d, now[0]);
      out.hashed = true;
    }
  }
  // The record moves on to this commit, so an entry this run did not read keeps the one it stands for.
  for (const st of input.staged) if (!st.code && !st.readAt && input.recordHead) st.readAt = input.recordHead;
  for (const d of Object.values(input.notElements)) {
    const from = d.code || d.readAt ? undefined : readAt(d);
    if (!from) continue;
    d.readAt = from;
    out.hashed = true;
  }
  if (!input.looksForGone) return out;

  const { gone, toCheck } = goneStagedItems(missing, input);
  const known = new Set([...input.cardsBefore, ...input.staged].map((c) => decisionKey(c.file, c.symbol)));
  const fresh = [...byKey].filter(([key]) => !known.has(key) && !input.liveKeys.has(key) && !input.notElementKeys.has(key)).flatMap(([, symbols]) => symbols);
  out.renamed = renamedStagedItems(gone, fresh, input.fileState, input.inText);
  const followed = new Set(out.renamed.map((r) => r.staged));
  out.gone = gone.filter((st) => !followed.has(st));
  // One whose file still has its name may be a copy's original, so its look-alike is named and not followed.
  const alike = new Map(renamedStagedItems(toCheck.map((c) => c.staged), fresh, input.fileState, input.inText).map((r) => [r.staged, r.to]));
  out.toCheck = toCheck.map(({ staged, why }) => {
    const to = alike.get(staged);
    return { id: staged.id, file: staged.file, symbol: staged.symbol, why: to ? `${why}; ${to.card.file_path}#${sourceSymbolOf(to)} is new and has the same body` : why };
  });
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
  input: Pick<CarryInput, "fileState" | "inGraph" | "inText" | "isRecord">
): { gone: StagedBySymbol[]; toCheck: Array<{ staged: StagedBySymbol; why: string }> } {
  const gone: StagedBySymbol[] = [];
  const toCheck: Array<{ staged: StagedBySymbol; why: string }> = [];
  for (const st of missing) {
    const file = normFile(st.file)!;
    const state = input.fileState(file);
    if (state === "unread" || (state !== "missing" && input.isRecord(file, st.symbol)) || (state === "read" && input.inGraph(file, st.symbol))) continue;
    if (state === "outside") {
      if (!input.inText(file, st.symbol)) toCheck.push({ staged: st, why: "the file is no longer among the range's changes, and no longer has its name" });
    } else if (state !== "missing" && input.inText(file, st.symbol)) toCheck.push({ staged: st, why: "the index has no such symbol in the file, and the file still has its name" });
    // A path can come from a constant, or from the class's part and the method's.
    else if (state !== "missing" && (st.label === "Route" || st.label === "EnvVar")) toCheck.push({ staged: st, why: "the index has no such symbol in the file, and the code may not spell the name out" });
    else gone.push(st);
  }
  return { gone, toCheck };
}

/**
 * The missing items that have a new name or file: exactly one new symbol of the same kind has the same body, and no other missing item
 * claims it. In the same file, or under the same name once the old file is gone or (`inText`) no longer has the name: a function moved
 * unchanged (#2797). A name alone never pairs them. Routes and environment variables are named by their path or container, not by code
 * of their own, so they never follow.
 */
export function renamedStagedItems(
  missing: readonly StagedBySymbol[],
  fresh: readonly ExtractedSymbol[],
  fileState: (file: string) => FileState,
  inText?: (file: string, symbol: string) => boolean
): CarriedDecisions["renamed"] {
  const claims = new Map<ExtractedSymbol, StagedBySymbol[]>();
  for (const st of missing) {
    if (!st.code || st.label === "Route" || st.label === "EnvVar") continue;
    const moved = fileState(normFile(st.file)!) === "missing" || inText?.(normFile(st.file)!, st.symbol) === false;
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
  /** Elements this call's decisions say again, with the rule or card decision (as the plan's `byRule` names it). */
  confirmed: Array<{ id: string; rule: string }>;
  /** Elements a new decision of this call replaces, with the staged links that went with them. */
  replaced: Array<StagedRef & { by: string; links: string[]; kept?: true }>;
}

/** Applies what {@link carryDecisions} found gone or renamed to the changeset's staged items, and answers with the record entries left. */
export function editCarried(carried: CarriedDecisions, staged: readonly StagedBySymbol[], edits: StagedEdits, graph: ChangesetGraph): { staged: StagedBySymbol[]; done: CarriedEdits } {
  const done: CarriedEdits = { dropped: [], renamed: [], confirmed: [], replaced: [] };
  const left = new Map(staged.map((st) => [st, st] as const));
  const ref = (st: StagedBySymbol): StagedRef => ({ id: st.id, file: st.file, symbol: st.symbol });
  const drop = (st: StagedBySymbol) => {
    const { links, element } = edits.detach(st.id, st.file, st.symbol);
    left.delete(st);
    done.dropped.push({ ...ref(st), links: links.length, ...(element === "kept" ? { kept: true as const } : {}) });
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

/** Whether a decision on a check-again card says what was decided before. */
function saysTheSame(tier0: Tier0Outcome, again: CheckAgain, graph: ChangesetGraph): boolean {
  if (again.decided === "none") return tier0.kind === "reject";
  const element = graph.getElement(again.decided);
  return tier0.kind === "decide" && tier0.layer === element?.layer && tier0.type === element.type && (!tier0.element || tier0.element.id === again.decided);
}

/**
 * The element a card decision shares with other cards: the staged one a check-again card says again, else the one infrastructure of a
 * name merges into. None for a decision that makes an element of its own.
 */
export function sharedElementOf(
  carried: Pick<CarriedDecisions, "stagedAgain">,
  symbols: readonly ExtractedSymbol[],
  graph: ChangesetGraph
): (cardId: string, decision: CompiledRule["decision"]) => string | undefined {
  const byCard = new Map(symbols.map((s) => [s.card.id, s] as const));
  return (cardId, decision) => {
    const s = byCard.get(cardId);
    if (!s || decision.kind !== "type") return undefined;
    const st = carried.stagedAgain.get(decisionKey(s.card.file_path, sourceSymbolOf(s)));
    const element = st && graph.getElement(st.id);
    if (element && element.layer === decision.layer && element.type === decision.type) return element.id;
    return infrastructureKey(s.card, `${decision.layer}.${decision.type}`) ?? undefined;
  };
}

/**
 * The run's symbols, with no check-again card decided otherwise by a rule kept earlier: the decision stands until the agent sends another,
 * so the card says what the rule would make of it (`checkAgain.keptRule`) and stays a card. So does a card whose decision was `refused`.
 */
export function leftToTheAgent(applied: AppliedDecisions, read: ExtractionGraph, carried: CarriedDecisions, callRules: ReadonlySet<string>, graph: ChangesetGraph, refused: ReadonlySet<string>): AppliedDecisions {
  if (!carried.checkAgain.size) return applied;
  const asRead = new Map(read.symbols.map((s) => [s.card.id, s]));
  const left = new Set<string>();
  const symbols = applied.extraction.symbols.map((s) => {
    const t = s.tier0;
    const again = t && t.kind !== "narrow" && isProjectRule(t.rule) && !callRules.has(t.rule) ? carried.checkAgain.get(decisionKey(s.card.file_path, sourceSymbolOf(s))) : undefined;
    if (refused.has(s.card.id)) {
      left.add(s.card.id);
      return asRead.get(s.card.id) ?? s;
    }
    if (!again || saysTheSame(t!, again, graph)) return s;
    again.keptRule = `${t!.rule.slice(PROJECT_RULE_PREFIX.length)} (${t!.kind === "decide" ? `${t!.layer}.${t!.type}` : "none"})`;
    left.add(s.card.id);
    return asRead.get(s.card.id) ?? s;
  });
  if (!left.size) return applied;
  const covered = new Map([...applied.covered].map(([rule, cards]) => [rule, new Set([...cards].filter((c) => !left.has(c)))]));
  return { ...applied, extraction: { ...applied.extraction, symbols }, covered };
}

/**
 * Settles the check-again cards this call decides. One decided as the type it has keeps its element, now with the code it has, under the
 * name the decision gives. One decided as something else (none, another type, another element) has its element unstaged, so the new
 * decision is planned as any other. Only the call's own decisions count (`callRules`), or a kept rule that says the same. `except`: the
 * cards whose decision turned out to stage nothing, which keep what they have.
 */
export function settleCarried(
  carried: CarriedDecisions,
  decided: readonly ExtractedSymbol[],
  callRules: ReadonlySet<string>,
  staged: readonly StagedBySymbol[],
  edits: StagedEdits,
  graph: ChangesetGraph,
  done: CarriedEdits,
  except: ReadonlySet<string> = new Set()
): StagedBySymbol[] {
  const gone = new Set<StagedBySymbol>();
  const settled = new Map<StagedBySymbol, StagedBySymbol>();
  /** The elements said again, with the name the decision gives; renamed last, as one can stand for other symbols too. */
  const again: Array<{ st: StagedBySymbol; rule: string; element: GraphElement; name?: string }> = [];
  /** The ids this call's names give, each to one element. */
  const claimed = new Map<string, string>();
  for (const s of decided) {
    const t = s.tier0;
    // A rule of DR's own only suggests: it settles nothing.
    if (!t || t.kind === "narrow" || !(callRules.has(t.rule) || isProjectRule(t.rule))) continue;
    const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
    const st = carried.stagedAgain.get(key);
    if (!st || except.has(key)) continue;
    const same = saysTheSame(t, carried.checkAgain.get(key)!, graph);
    if (!callRules.has(t.rule) && !same) continue;
    const element = graph.getElement(st.id)!;
    const name = t.kind === "decide" && t.name && t.name !== element.name ? t.name : undefined;
    const id = same && name ? extractedElementId(element.layer, element.type, name) : st.id;
    if (same && (id === st.id || (!graph.getElement(id) && (claimed.get(id) ?? st.id) === st.id))) {
      claimed.set(id, st.id);
      const sent = callRules.has(t.rule) && t.kind === "decide" ? t.attributes : undefined;
      if (sent) edits.setAttributes(st.id, sent);
      // The record says what the decision gave too, or a verify would read it as edited by hand.
      const given = sent ? { attributes: { ...st.attributes, ...sent }, ...(st.defaulted ? { defaulted: st.defaulted.filter((k) => !(k in sent)) } : {}) } : {};
      settled.set(st, { ...st, ...given, code: s.code });
      again.push({ st, rule: t.rule.replace(PROJECT_RULE_PREFIX, ""), element, ...(name ? { name } : {}) });
    } else {
      const { links, element: left } = edits.detach(st.id, st.file, st.symbol);
      gone.add(st);
      done.replaced.push({
        id: st.id,
        file: st.file,
        symbol: st.symbol,
        by: t.kind === "reject" ? "none" : (t.element?.id ?? `${t.layer}.${t.type}`),
        links,
        ...(left === "kept" ? { kept: true as const } : {}),
      });
    }
    carried.checkAgain.delete(key);
    carried.stagedAgain.delete(key);
  }
  /** Where each renamed element is now, by the id it had. */
  const now = new Map<string, string>();
  for (const { st, element, name } of again) {
    if (!name) continue;
    const from = now.get(st.id) ?? st.id;
    const id = extractedElementId(element.layer, element.type, name);
    edits.follow(from, st, { file: st.file!, symbol: st.symbol, id, name });
    // Every symbol the element stands for goes with it, decided in this call or still to check.
    for (const other of staged) if (other.id === st.id && !gone.has(other)) settled.set(other, { ...(settled.get(other) ?? other), id, name });
    if (id === from) continue;
    now.set(st.id, id);
    const row = done.renamed.find((r) => r.from.id === st.id && r.to.id === from);
    if (row) row.to = { ...row.to, id };
    else done.renamed.push({ from: { id: st.id, file: st.file, symbol: st.symbol }, to: { id, file: st.file, symbol: st.symbol } });
  }
  for (const [key, st] of carried.stagedAgain) {
    const to = settled.get(st);
    if (!to) continue;
    carried.stagedAgain.set(key, to);
    carried.checkAgain.set(key, { ...carried.checkAgain.get(key)!, decided: to.id });
  }
  for (const { st, rule } of again) done.confirmed.push({ id: now.get(st.id) ?? st.id, rule });
  return staged.filter((st) => !gone.has(st)).map((st) => settled.get(st) ?? st);
}

/** The decisions of this call that say a check-again card's type again with attributes it can't have: the card keeps its element as it is. */
export async function refusedAttributes(
  carried: CarriedDecisions,
  decided: readonly ExtractedSymbol[],
  callRules: ReadonlySet<string>,
  graph: ChangesetGraph,
  refused: RefusedAdds
): Promise<NotReplaced[]> {
  const again = decided.flatMap((s) => {
    const t = s.tier0;
    const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
    const st = carried.stagedAgain.get(key);
    if (!st || t?.kind !== "decide" || !t.attributes || !callRules.has(t.rule) || !saysTheSame(t, carried.checkAgain.get(key)!, graph)) return [];
    const { id, layer, type, name, description, attributes } = graph.getElement(st.id)!;
    const add: PlannedElement = { id, layer, type, name, ...(description ? { description } : {}), attributes: { ...attributes, ...t.attributes }, symbol: s, rule: t.rule };
    return [{ key, cardId: s.card.id, rule: t.rule.replace(PROJECT_RULE_PREFIX, ""), add }];
  });
  const out: NotReplaced[] = [];
  // Two cards can stand for one element, and each answers for its own attributes: no pass holds an id twice.
  for (let left = again; left.length; ) {
    const first = new Map(left.map((a) => [a.add.id, a] as const).reverse());
    const pass = [...first.values()];
    const why = await refused(pass.map((a) => a.add));
    for (const { key, cardId, rule, add } of pass) if (why.has(add.id)) out.push({ key, cardId, rule, ...why.get(add.id)! });
    left = left.filter((a) => first.get(a.add.id) !== a);
  }
  return out;
}

/** Notes the decisions settled so far, with the changeset's edits. The function it answers with puts them back. */
export function markCarried(carried: CarriedDecisions, edits: StagedEdits, done: CarriedEdits): () => void {
  const unedit = edits.mark();
  const [again, staged, renamed, replaced] = [[...carried.checkAgain], [...carried.stagedAgain], done.renamed.length, done.replaced.length];
  const confirmed = done.confirmed.length;
  return () => {
    unedit();
    for (const [key, value] of again) carried.checkAgain.set(key, value);
    for (const [key, value] of staged) carried.stagedAgain.set(key, value);
    done.renamed.length = renamed;
    done.replaced.length = replaced;
    done.confirmed.length = confirmed;
  };
}

/** Counts the elements said again as what their decisions did: an update, so the answer calls them applied. */
export function countConfirmed(plan: Pick<ElementPlan, "byRule">, done: CarriedEdits): void {
  for (const { id, rule } of done.confirmed) {
    const did = plan.byRule.get(rule) ?? plan.byRule.set(rule, { none: [], staged: [], updated: [] }).get(rule)!;
    if (!did.updated.includes(id)) did.updated.push(id);
  }
}

/** A new decision on a check-again card that stages nothing, so the element it would replace stays. */
export interface NotReplaced {
  key: string;
  cardId: string;
  /** The rule or card decision that decided it, as the plan's `byRule` names it. */
  rule: string;
  /** Why, when its attributes or its type are refused; empty when the run left its layer out. */
  errors: string[];
  /** Of those, the attribute values the agent sent that are refused. */
  sent: string[];
  /** The other element that names the symbol already, so the decision made none. */
  heldBy?: string;
}

/** Why planned adds can't be staged, by id: only those that can't. */
type RefusedAdds = (adds: PlannedElement[]) => Promise<ReadonlyMap<string, { errors: string[]; sent: string[] }>>;

/** Of the elements this call's decisions replace, the ones whose new decision the plan made nothing of. */
export async function replacedByNothing(
  done: CarriedEdits,
  symbols: readonly ExtractedSymbol[],
  plan: Pick<ElementPlan, "adds" | "elementOf">,
  graph: ChangesetGraph,
  refused: RefusedAdds
): Promise<NotReplaced[]> {
  const keys = new Set(done.replaced.map((r) => decisionKey(r.file, r.symbol)));
  const decided = symbols.flatMap((s) => {
    const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
    if (s.tier0?.kind !== "decide" || !keys.has(key)) return [];
    const id = plan.elementOf.get(s.qualifiedName);
    return [{ key, cardId: s.card.id, rule: s.tier0.rule.replace(PROJECT_RULE_PREFIX, ""), id, add: plan.adds.find((a) => a.id === id), type: `${s.tier0.layer}.${s.tier0.type}` }];
  });
  const why = await refused(decided.flatMap((d) => (d.add ? [d.add] : [])));
  return decided.flatMap(({ key, cardId, rule, id, add, type }) => {
    if (id && !add) {
      // One the model has already is that element now, unless it is of another type: then nothing was made of the decision.
      const holder = graph.getElement(id);
      return holder && `${holder.layer}.${holder.type}` !== type ? [{ key, cardId, rule, errors: [], sent: [], heldBy: id }] : [];
    }
    const { errors, sent } = add ? (why.get(add.id) ?? { errors: [], sent: [] }) : { errors: [], sent: [] };
    return add && !errors.length ? [] : [{ key, cardId, rule, errors, sent }];
  });
}

/** The links the record says extraction staged, as the edits leave them: a followed element's under its new id, an unstaged one's gone. */
export function carriedLinks(keys: readonly string[], done: CarriedEdits): string[] {
  const renamed = new Map(done.renamed.map((r) => [r.from.id, r.to.id]));
  const gone = new Set([...done.dropped.filter((d) => !d.kept), ...done.replaced.filter((d) => !d.kept)].map((d) => d.id));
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
  run: { preview: boolean; /** The call that lists every item. */ listed: string; /** The most items of each list, at most {@link LISTED}: an answer over its budget shows fewer, or none (#2911). */ limit?: number }
): { carried?: Record<string, unknown> } {
  const again = open.filter((c) => c.checkAgain).length;
  const limit = Math.min(run.limit ?? LISTED, LISTED);
  const list = <T>(items: readonly T[]) => ({ total: items.length, items: items.slice(0, limit) });
  // A list that shows no item drops the note on how to read them: its count and the call stand.
  const reading = (note: string) => (limit ? { note } : {});
  const would = run.preview ? "would be " : "";
  const block = {
    ...(again ? { checkAgain: { total: again, note: "Decided before, and their code changed since: they come first among the cards, each with what was decided (checkAgain). Each decision stands until you send another." } } : {}),
    ...(done.renamed.length ? { renamed: { ...list(done.renamed), ...reading(`The symbol has a new name or file and the same body, or this call gave the element another name: it ${run.preview ? "would follow" : "followed"}, links included.`) } } : {}),
    ...(done.dropped.length
      ? { dropped: { ...list(done.dropped), ...reading(`Staged for code that is gone: ${would}unstaged with the links staged at them (kept: only that location went, as the element names other code). If one was rewritten under another name, its code is a new card.`) } }
      : {}),
    ...(done.replaced.length ? { replaced: { ...list(done.replaced), ...reading(`This call decided their cards as something else: the earlier elements ${would}unstaged, with the links staged at them (links: relationship_add the ones that still hold for the new element). kept: the element names other code too, so only this location went.`) } } : {}),
    ...(carried.toCheck.length ? { toCheck: { ...list(carried.toCheck), ...reading("Still staged: the run can't tell, so read the code and decide.") } } : {}),
    ...(carried.cantTell.length
      ? { cantTell: { ...list(carried.cantTell), ...reading("Their file changed since, and they were decided before DR kept what the code was, so nothing says whether they changed. The decisions stand: read the ones you doubt. Said once: later runs compare with the code as it is now.") } }
      : {}),
  };
  const cut = [done.renamed, done.dropped, done.replaced, carried.toCheck, carried.cantTell].some((items) => items.length > limit);
  return Object.keys(block).length ? { carried: { ...block, ...(cut ? { more: run.listed } : {}) } } : {};
}

/** Every item of the `carried` block but the cards, for the run's record: the answer names the first of each kind. */
export function carriedItems(carried: CarriedDecisions, done: CarriedEdits): Array<{ what: string } & Record<string, unknown>> {
  const as = (what: string, items: readonly object[]) => items.map((item) => ({ what, ...item }));
  return [...as("renamed", done.renamed), ...as("dropped", done.dropped), ...as("replaced", done.replaced), ...as("toCheck", carried.toCheck), ...as("cantTell", carried.cantTell)];
}

/** The suggested deletes without the changeset's own adds: nothing of the model is to be deleted there, so they are listed to check with the rest. */
export function addedForNoCode(deletes: readonly CandidateDelete[], graph: ChangesetGraph, carried: CarriedDecisions): CandidateDelete[] {
  const listed = new Set(carried.toCheck.map((c) => c.id));
  return deletes.filter((d) => {
    const element = graph.getElement(d.id);
    if (element?.status !== "added" || element.alreadyInBase) return true;
    if (!listed.has(d.id)) carried.toCheck.push({ id: d.id, file: d.file, symbol: d.symbol ?? "", why: `this changeset adds it, and ${d.detail.replace(/[.\s]*$/, ".")} Unstage it (changeset_unstage) or point it at the code it is` });
    return false;
  });
}

/** A check-again card as a read shows it once the agent has unstaged its element. */
export function unstagedSince(card: UndecidedCard, graph: ChangesetGraph): UndecidedCard {
  const id = card.checkAgain!.decided;
  const element = id === "none" ? undefined : graph.getElement(id);
  if (id === "none" || (element && element.status !== "deleted")) return card;
  const { checkAgain: _, ...rest } = card;
  return { ...rest, reason: `${id} was staged for this symbol, and you unstaged it: the next run records the symbol as not an element, unless you decide it first.` };
}
