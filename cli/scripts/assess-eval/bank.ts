/**
 * The review question bank (questions.json): its shape, loading, validation against the spec, and
 * the assignment of ledger rows to questions. Pure; witnesses.ts runs it over models.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { HARNESS_DIR, pairKey, type Catalog } from "./catalog.js";

export type Direction = "out" | "in";
export interface Alt {
  direction: Direction;
  predicate: string;
  /** A spec node id, a prefix ending in "." (a layer or `layer.type`), or "" for any type. */
  otherType: string;
}
export type Witness =
  | { id: string; kind: "present"; anyType: string[] }
  | { id: string; kind: "has"; type: string; anyOf: Alt[] }
  | {
      id: string;
      kind: "trace";
      from: string[];
      to: string[];
      via: Array<{ predicate: string; direction: Direction | "both" }>;
      maxDepth: number;
    }
  | { id: string; kind: "code"; cbm: string; compareTo: string[] };
export interface Question {
  id: string;
  view: string;
  question: string;
  layers: string[];
  applies?: { anyLayer?: string[]; anyType?: string[]; code?: string };
  /**
   * Layer pairs ("application ~ data-model", `pairKey` order) whose open ledger rows go to this
   * question whatever the narrowest fit says.
   */
  ledgerPairs?: string[];
  /** false: the question takes no ledger row by layer fit (only its `ledgerPairs`). */
  ledgerFit?: boolean;
  witnesses: Witness[];
  evidence: string[];
  answer: string;
}
export interface Bank {
  version: string;
  questions: Question[];
}

export function loadBank(): Bank {
  return JSON.parse(
    readFileSync(path.join(HARNESS_DIR, "questions.json"), "utf8")
  ) as Bank;
}

export const matches = (type: string, pattern: string): boolean =>
  pattern === "" ||
  (pattern.endsWith(".") ? type.startsWith(pattern) : type === pattern);

/** Every type and shape the bank names must exist in the spec. */
export function validateBank(bank: Bank, catalog: Catalog): string[] {
  const errors: string[] = [];
  const types = new Set(catalog.nodeTypes);
  const known = (t: string, where: string) => {
    if (t === "" || t.endsWith(".")) {
      if (!catalog.nodeTypes.some((n) => matches(n, t)))
        errors.push(`${where}: no type matches ${t}`);
    } else if (!types.has(t)) errors.push(`${where}: unknown type ${t}`);
  };
  for (const q of bank.questions) {
    for (const p of q.ledgerPairs ?? []) {
      const [a, b, ...more] = p.split(" ~ ");
      if (
        !b ||
        more.length ||
        !catalog.layers.includes(a) ||
        !catalog.layers.includes(b)
      )
        errors.push(
          `${q.id}: ledgerPairs entry "${p}" is not "<layer> ~ <layer>"`
        );
    }
    for (const w of q.witnesses) {
      const where = `${q.id}/${w.id}`;
      if (w.kind === "present") w.anyType.forEach((t) => known(t, where));
      if (w.kind === "code") w.compareTo.forEach((t) => known(t, where));
      if (w.kind === "trace")
        [...w.from, ...w.to].forEach((t) => known(t, where));
      if (w.kind !== "has") continue;
      known(w.type, where);
      for (const a of w.anyOf) {
        known(a.otherType, where);
        const ok = catalog.triples.some((t) =>
          a.direction === "out"
            ? t.source === w.type &&
              t.predicate === a.predicate &&
              matches(t.destination, a.otherType)
            : t.destination === w.type &&
              t.predicate === a.predicate &&
              matches(t.source, a.otherType)
        );
        if (!ok)
          errors.push(
            `${where}: no catalog triple for ${a.direction === "out" ? `${w.type} ${a.predicate} ${a.otherType || "*"}` : `${a.otherType || "*"} ${a.predicate} ${w.type}`}`
          );
      }
    }
  }
  return errors;
}

/**
 * Assign an open ledger row (a layer pair, or a relationship type's two layers) to a question: a
 * question's pinned `ledgerPairs` first, else the question whose layers cover it most narrowly.
 */
export function assign(bank: Bank, a: string, b: string): string {
  const key = pairKey(a, b);
  const pinned = bank.questions.find((q) =>
    q.ledgerPairs?.some((p) => p.split(" ~ ").sort().join(" ~ ") === key)
  );
  if (pinned) return pinned.id;
  const fits = (need: string[]) =>
    bank.questions
      .filter((q) => q.ledgerFit !== false)
      .filter((q) => need.every((l) => q.layers.includes(l)))
      .sort((x, y) => x.layers.length - y.layers.length)[0]?.id;
  return fits([a, b]) ?? fits([a]) ?? fits([b]) ?? "other";
}
