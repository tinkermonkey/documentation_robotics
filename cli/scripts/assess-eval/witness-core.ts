/**
 * Evaluating the question bank's model witnesses over a model. Pure: witnesses.ts writes the
 * agent's input from it, and the `witness` finder (finders.ts) turns the `has` witnesses into
 * findings. Code witnesses are not evaluated here; they are the agent's to run against the CBM index.
 */
import {
  matches,
  type Alt,
  type Direction,
  type Question,
  type Witness
} from "./bank.js";
import type { El, Model, ModelIndex } from "./model.js";

export interface Edge {
  predicate: string;
  direction: Direction;
  other: string;
}

export function adjacency(model: Model): Map<string, Edge[]> {
  const adj = new Map<string, Edge[]>();
  const add = (id: string, e: Edge) => {
    const list = adj.get(id);
    if (list) list.push(e);
    else adj.set(id, [e]);
  };
  for (const r of model.rels) {
    add(r.source, {
      predicate: r.predicate,
      direction: "out",
      other: r.target
    });
    add(r.target, { predicate: r.predicate, direction: "in", other: r.source });
  }
  return adj;
}

export interface WitnessResult {
  question: string;
  witness: string;
  kind: Witness["kind"];
  /** Whether the witness could run on this model (its subject type is present). */
  ran: boolean;
  fired: boolean;
  /** Elements the answer is missing (has, trace), with what the trace reached. */
  items: Array<{ element: string; reached?: string[] }>;
  /** For code witnesses: the query and the model's count of the types it is compared with. */
  cbm?: string;
  modelCount?: number;
}

export function hasShape(
  el: El,
  a: Alt,
  adj: Map<string, Edge[]>,
  model: Model
): boolean {
  return (adj.get(el.id) ?? []).some(
    (e) =>
      e.direction === a.direction &&
      e.predicate === a.predicate &&
      matches(model.elements.get(e.other)!.type, a.otherType)
  );
}

export function runWitness(
  q: Question,
  w: Witness,
  model: Model,
  idx: ModelIndex,
  adj: Map<string, Edge[]>
): WitnessResult {
  const base = { question: q.id, witness: w.id, kind: w.kind };
  const countOf = (patterns: string[]) =>
    [...model.elements.values()].filter((el) =>
      patterns.some((p) => matches(el.type, p))
    ).length;
  switch (w.kind) {
    case "present": {
      const n = countOf(w.anyType);
      return { ...base, ran: true, fired: n === 0, items: [] };
    }
    case "code":
      return {
        ...base,
        ran: false,
        fired: false,
        items: [],
        cbm: w.cbm,
        modelCount: countOf(w.compareTo)
      };
    case "has": {
      const els = idx.byType.get(w.type) ?? [];
      const items = els
        .filter((el) => !w.anyOf.some((a) => hasShape(el, a, adj, model)))
        .map((el) => ({ element: el.id }));
      return { ...base, ran: els.length > 0, fired: items.length > 0, items };
    }
    case "trace": {
      const entries = [...model.elements.values()].filter((el) =>
        w.from.some((p) => matches(el.type, p))
      );
      const items: WitnessResult["items"] = [];
      for (const start of entries) {
        const seen = new Set([start.id]);
        let frontier = [start.id];
        let reached = false;
        for (let d = 0; d < w.maxDepth && frontier.length && !reached; d++) {
          const next: string[] = [];
          for (const id of frontier)
            for (const e of adj.get(id) ?? []) {
              if (seen.has(e.other)) continue;
              const step = w.via.find(
                (v) =>
                  v.predicate === e.predicate &&
                  (v.direction === "both" || v.direction === e.direction)
              );
              if (!step) continue;
              seen.add(e.other);
              next.push(e.other);
              if (
                w.to.some((p) => matches(model.elements.get(e.other)!.type, p))
              )
                reached = true;
            }
          frontier = next;
        }
        if (!reached)
          items.push({
            element: start.id,
            reached: [
              ...new Set(
                [...seen]
                  .filter((id) => id !== start.id)
                  .map((id) => model.elements.get(id)!.type)
              )
            ].sort()
          });
      }
      return {
        ...base,
        ran: entries.length > 0,
        fired: items.length > 0,
        items
      };
    }
  }
}

/** Whether the question applies, from the model alone; a code precondition is the agent's. */
export function applies(q: Question, idx: ModelIndex): "yes" | "no" | "code" {
  if (!q.applies) return "yes";
  const { anyLayer, anyType, code } = q.applies;
  if (anyLayer?.some((l) => (idx.byLayer.get(l)?.length ?? 0) > 0))
    return "yes";
  if (anyType?.some((t) => (idx.byType.get(t)?.length ?? 0) > 0)) return "yes";
  return code ? "code" : "no";
}
