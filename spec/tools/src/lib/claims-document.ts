/**
 * DR's enrichment claims as a Context Studio claims file (`context-studio-claims`, version 1; #1608).
 *
 * DR splits a spec maintainer's notes into atomic claims (cli/scripts/spec-enrich/split-notes.ts) and
 * names what each is about by DR id: a node type `api.callback`, an attribute `api.callback.expression`,
 * a relationship `api.callback.uses.api.server`. Context Studio names things by bundle identifier, so
 * the translation here is the same naming the exported spec bundle uses: class `api_callback`,
 * attribute `api_callback.expression`, and the relationship type's (possibly compressed) identifier.
 * A name that matches nothing is passed through as it is: Context Studio keeps it on the claim as an
 * unresolved reference, so it is listed here and never dropped.
 */
import { attributeIdentifier, DR_TAXONOMY_IDENTIFIER, fullIdentifier, relationshipIdentifiers, slugifySpecNodeId, type NodeRecord, type RelationshipRecord } from "./spec-reader.js";
import { CATEGORIES } from "../../../../cli/scripts/spec-enrich/lib/triage-types.js";
import type { KeptIdentifiers } from "./spec-bundle.js";

/** A claim as split-notes.ts writes it (data/triage/claims.jsonl). */
export interface DrClaim {
  id: string;
  note_id: string;
  layer?: string;
  subject: string;
  kind?: string;
  text: string;
  category_hint?: string;
  affected_ids?: string[];
  proposed_change?: string;
}

/** A person's or gold set's judgment of a claim (bench-gold.jsonl). */
export interface DrGold {
  claim_id: string;
  validity: string;
  category?: string;
  severity?: number;
  fix_scope?: number;
  rationale?: string;
  adjudicated_by: string;
}

export interface ClaimsFile {
  lines: Record<string, unknown>[];
  /** Names that matched no entity of the spec, as `claim id: name`. */
  unresolved: string[];
  /** Gold verdicts naming a claim that is not in the file. */
  orphanVerdicts: string[];
}

export interface ClaimsOptions {
  /** Verdicts by claim id: carried on the claim when given. */
  gold?: DrGold[];
  kept?: KeptIdentifiers;
  source?: string;
  /** Who wrote the notes: `maintainer` (the default; DR's notes are written by the model defining a type) or `reviewer`. */
  noteSource?: "maintainer" | "reviewer";
}

/** The categories the claims use, as `category: when it applies`, for a Context Studio pipeline configuration. */
export const claimCategories = (): Record<string, string> => ({ ...CATEGORIES });

export function claimsToFile(claims: DrClaim[], nodes: NodeRecord[], relationships: RelationshipRecord[], options: ClaimsOptions = {}): ClaimsFile {
  const kept = options.kept ?? {};
  const nodeIds = new Set(nodes.map((n) => n.specNodeId));
  const attributes = new Map(nodes.map((n) => [n.specNodeId, new Set(n.attributes.map((a) => a.name))]));
  const classes = new Set(nodes.map((n) => slugifySpecNodeId(n.specNodeId)));
  const identifiers = relationshipIdentifiers(relationships, classes);
  const relationshipTypes = new Map(relationships.map((r) => [fullIdentifier(r), kept.relationships?.[fullIdentifier(r)] ?? identifiers.get(fullIdentifier(r))!]));
  const keptAttributes = kept.attributes ?? {};

  const resolve = (name: string): string | null => {
    if (nodeIds.has(name)) return slugifySpecNodeId(name);
    if (relationshipTypes.has(name)) return relationshipTypes.get(name)!;
    const at = name.split(".");
    if (at.length === 3) {
      const type = `${at[0]}.${at[1]}`;
      if (attributes.get(type)?.has(at[2])) return `${slugifySpecNodeId(type)}.${keptAttributes[`${type}.${at[2]}`] ?? attributeIdentifier(at[2])}`;
    }
    return null;
  };

  const unresolved: string[] = [];
  const name = (claim: DrClaim, value: string): string => {
    const found = resolve(value);
    if (found === null) unresolved.push(`${claim.id}: ${value}`);
    return found ?? value;
  };

  const gold = new Map((options.gold ?? []).map((g) => [g.claim_id, g]));
  const lines: Record<string, unknown>[] = [{ format: "context-studio-claims", version: 1, taxonomy: DR_TAXONOMY_IDENTIFIER, source: options.source ?? "documentation-robotics" }];
  for (const claim of claims) {
    const line: Record<string, unknown> = {
      key: claim.id,
      note_ref: claim.note_id,
      note_source: options.noteSource ?? "maintainer",
      text: claim.text,
      subject: name(claim, claim.subject),
      affected: [...new Set((claim.affected_ids ?? []).map((id) => name(claim, id)))],
    };
    if (claim.category_hint) line.category_hint = claim.category_hint;
    if (claim.proposed_change) line.proposed_change = claim.proposed_change;
    const verdict = gold.get(claim.id);
    if (verdict) {
      line.verdict = { validity: verdict.validity, adjudicated_by: verdict.adjudicated_by };
      for (const key of ["category", "severity", "fix_scope", "rationale"] as const) if (verdict[key] !== undefined) (line.verdict as Record<string, unknown>)[key] = verdict[key];
    }
    lines.push(line);
  }
  const ids = new Set(claims.map((c) => c.id));
  const orphanVerdicts = [...gold.keys()].filter((id) => !ids.has(id));
  return { lines, unresolved, orphanVerdicts };
}

export const claimsFileText = (file: ClaimsFile): string => file.lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
