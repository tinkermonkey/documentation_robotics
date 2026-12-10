/**
 * Differences between two Context Studio bundles of the same taxonomy, as one line each: what the
 * round trip check (spec-to-bundle.ts check) reports. `here` is the bundle built from the spec,
 * `there` the one Context Studio holds. Entries match on identifier, as Context Studio's own
 * planning does; a changed field is reported with both values.
 */
import { isDeepStrictEqual } from "node:util";
import type { Json } from "./spec-reader.js";

const SECTIONS = ["schemes", "predicates", "classes", "properties"] as const;
// Fields of an entry compared, per section; nothing else the bundle carries is judged.
const FIELDS: Record<(typeof SECTIONS)[number], string[]> = {
  schemes: ["title", "description"],
  predicates: ["description", "inverse", "transitive", "symmetric", "reflexive", "functional", "external_references"],
  classes: ["scheme", "title", "description", "standard_reference", "evidence_signals", "distinguish_from", "external_references"],
  properties: ["title", "description", "predicate", "domain", "range", "cardinality", "external_references"],
};

const show = (value: unknown): string => {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > 90 ? `${text.slice(0, 87)}...` : text;
};

function attributeDifferences(owner: string, here: Json[] = [], there: Json[] = []): string[] {
  const out: string[] = [];
  const hereBy = new Map(here.map((a) => [a.identifier, a]));
  const thereBy = new Map(there.map((a) => [a.identifier, a]));
  for (const id of hereBy.keys()) if (!thereBy.has(id)) out.push(`attribute ${owner}.${id}: only in the spec`);
  for (const id of thereBy.keys()) if (!hereBy.has(id)) out.push(`attribute ${owner}.${id}: only in Context Studio`);
  for (const [id, a] of hereBy) {
    const b = thereBy.get(id);
    if (!b) continue;
    for (const field of ["title", "datatype", "description", "required", "allowed_values", "schema"]) {
      const x = a[field] ?? (field === "required" ? false : undefined);
      const y = b[field] ?? (field === "required" ? false : undefined);
      if (!isDeepStrictEqual(x, y)) out.push(`attribute ${owner}.${id} ${field}: spec ${show(x)}, Context Studio ${show(y)}`);
    }
  }
  return out;
}

export function diffBundles(here: Json, there: Json): string[] {
  const out: string[] = [];
  for (const field of ["title", "description", "vision"]) {
    if (!isDeepStrictEqual(here.taxonomy?.[field], there.taxonomy?.[field])) out.push(`taxonomy ${field}: spec ${show(here.taxonomy?.[field])}, Context Studio ${show(there.taxonomy?.[field])}`);
  }
  for (const section of SECTIONS) {
    const hereBy = new Map<string, Json>((here[section] ?? []).map((e: Json) => [e.identifier, e]));
    const thereBy = new Map<string, Json>((there[section] ?? []).map((e: Json) => [e.identifier, e]));
    const noun = { schemes: "scheme", predicates: "predicate", classes: "class", properties: "relationship type" }[section];
    for (const id of hereBy.keys()) if (!thereBy.has(id)) out.push(`${noun} ${id}: only in the spec`);
    for (const id of thereBy.keys()) if (!hereBy.has(id)) out.push(`${noun} ${id}: only in Context Studio`);
    for (const [id, a] of hereBy) {
      const b = thereBy.get(id);
      if (!b) continue;
      for (const field of FIELDS[section]) {
        if (!isDeepStrictEqual(a[field], b[field])) out.push(`${noun} ${id} ${field}: spec ${show(a[field])}, Context Studio ${show(b[field])}`);
      }
      if (section === "classes") out.push(...attributeDifferences(id, a.attributes, b.attributes));
    }
  }
  return out;
}
