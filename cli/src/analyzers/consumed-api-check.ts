/**
 * The consumed-API check (#1946, #1944): does the model link what the code calls?
 *
 * `codebase_extract` lists the APIs a codebase calls (`apiClientCandidates`, #1945). This reads the
 * model against them and lists, for the agent to check, where the model leaves one unlinked:
 *  - `unmodelled-client`: the code has a client (a generated client's folder, files that call a URL)
 *    and no element is sourced to it;
 *  - `unlinked-client`: an element is sourced to the client but has no relationship to an API
 *    operation or to an external application component, so it says nothing about what it calls;
 *  - `unreached-operation`: an operation sourced to an API description the code holds that no other
 *    element is related to: no client, service or flow step reaches it.
 *
 * Every entry is a lead to check, never a verdict (the founding rule): the code may call an API the
 * model deliberately leaves out, and a link may be modelled another way. Pure: it takes plain
 * element and relationship records, so the verify tool supplies them from the model.
 */
import type { ApiClientCandidate } from "./cards/api-client-candidates.js";

/** An element as the check reads it. */
export interface CheckedElement {
  /** The element's id; a relationship may name it by this or by `path`. */
  id: string;
  /** The dotted id (`layer.type.name`), what a finding names the element by. */
  path?: string;
  name?: string;
  layer: string;
  type: string;
  /** The `type` attribute (an application component is `external` or not). */
  kind?: string;
  /** Files the element's source references name. */
  files: string[];
}

export interface CheckedRelationship {
  source: string;
  predicate: string;
  target: string;
}

export type ConsumedApiFindingKind = "unmodelled-client" | "unlinked-client" | "unreached-operation";

export interface ConsumedApiFinding {
  kind: ConsumedApiFindingKind;
  /** The element's dotted id, for the findings about one. */
  element?: string;
  /** Its name. */
  name?: string;
  /** The generated client's folder, the host, the variable or the API description the finding is about. */
  where: string;
  /** What the code shows, in a line. */
  evidence: string;
  /** What the agent checks before it models or leaves the gap. */
  to_check: string;
  /**
   * The files it is about, read by `files` and `since` and not listed: for a finding about an element, that
   * element's own (other callers of the same host are theirs, not its); for a client the model lacks, every
   * file of the client and its API description.
   */
  files: string[];
}

export interface ConsumedApiCheck {
  findings: ConsumedApiFinding[];
  note: string;
}

const NOTE =
  "Leads to check against the code, never drift: the code calls an API (a generated client, a URL, a base URL variable) and the model leaves the link out, " +
  "or an operation of an API description the code holds has nothing reaching it. A call the model leaves out on purpose, or models another way, is fine; " +
  "otherwise model the client, link it to the operations it calls and to an external application component for the system behind them (codebase_extract's apiClientCandidates carries the evidence and what it asks).";

/** Every name a relationship may use for the element: its id and its dotted path (#2422). */
const namesOf = (e: CheckedElement): string[] => (e.path && e.path !== e.id ? [e.id, e.path] : [e.id]);
/** What a finding calls the element: its dotted id, which is what every other list names it by. */
const shownId = (e: CheckedElement): string => e.path || e.id;

/** True when the relationship joins the element to one the test accepts, whichever of its names the row uses. */
function linkedTo(element: CheckedElement, relationships: readonly CheckedRelationship[], byId: ReadonlyMap<string, CheckedElement>, accepts: (e: CheckedElement) => boolean): boolean {
  const names = new Set(namesOf(element));
  return relationships.some((r) => {
    const other = names.has(r.source) ? r.target : names.has(r.target) ? r.source : undefined;
    const e = other ? byId.get(other) : undefined;
    return e !== undefined && accepts(e);
  });
}

const isOperation = (e: CheckedElement) => e.layer === "api" && e.type === "operation";
const isExternalComponent = (e: CheckedElement) => e.layer === "application" && e.type === "applicationcomponent" && e.kind === "external";

export function checkConsumedApis(
  candidates: readonly ApiClientCandidate[],
  elements: readonly CheckedElement[],
  relationships: readonly CheckedRelationship[],
  /** Every file of a candidate's client (the reader's); without it, the sample the candidate lists. */
  filesOf: (c: ApiClientCandidate) => readonly string[] = (c) => [...(c.references ?? []).map((r) => r.file), ...(c.generatedFiles?.sample ?? [])]
): ConsumedApiCheck | undefined {
  // A relationship row names an element by its id or by its dotted path: look it up by either (#2422).
  const byId = new Map(elements.flatMap((e) => namesOf(e).map((n): [string, CheckedElement] => [n, e])));
  const findings: ConsumedApiFinding[] = [];
  for (const c of candidates) {
    if (c.basedOn !== "api-description") {
      // The client side: elements sourced to the generated folder or to a file that calls the target (any of them, not the sample listed).
      const clientFiles = filesOf(c);
      const calling = new Set(clientFiles);
      const inClient = (file: string) => (c.generatedFiles ? file === c.where || file.startsWith(`${c.where}/`) : calling.has(file));
      // A test sketch sourced to the file is a test of the client, not the client (#2098).
      const clients = elements.filter((e) => e.layer !== "api" && e.layer !== "testing" && e.files.some(inClient));
      if (clients.length === 0) {
        findings.push({
          kind: "unmodelled-client",
          where: c.where,
          files: [...new Set([...clientFiles, ...(c.description ? [c.description.file] : [])])],
          evidence: c.evidence,
          to_check: "Does the model need this client (an application component or interface, and the services that use it)? If it does, model it and link it to the operations it calls.",
        });
      } else if (!clients.some((e) => linkedTo(e, relationships, byId, (o) => isOperation(o) || isExternalComponent(o)))) {
        for (const e of clients) {
          findings.push({
            kind: "unlinked-client",
            element: shownId(e),
            ...(e.name ? { name: e.name } : {}),
            where: c.where,
            // An element sourced to a generated client's folder stands for every file in it.
            files: c.generatedFiles && e.files.some((f) => f.replace(/\/+$/, "") === c.where) ? [...new Set([...e.files, ...clientFiles])] : [...e.files],
            evidence: `${shownId(e)} is sourced to ${c.where}, which calls an API (${c.evidence})`,
            to_check: "Link it to the api.operation elements it calls and to an external application component for the system behind them, or say why it calls no API.",
          });
        }
      }
    }
    // The operation side: operations the code's API description lists that nothing reaches.
    if (c.description) {
      const file = c.description.file;
      for (const op of elements.filter((e) => isOperation(e) && e.files.includes(file))) {
        const names = new Set(namesOf(op));
        if (!relationships.some((r) => names.has(r.source) || names.has(r.target))) {
          findings.push({
            kind: "unreached-operation",
            element: shownId(op),
            ...(op.name ? { name: op.name } : {}),
            where: file,
            files: [...op.files],
            evidence: `${shownId(op)} is sourced to ${file}, an API description the code holds, and no element is related to it`,
            to_check: "Is it called (by a client, a service or a flow step)? Link the one that calls it, or leave it out of the model if nothing does.",
          });
        }
      }
    }
  }
  return findings.length > 0 ? { findings, note: NOTE } : undefined;
}

/** One element's findings of one kind, with every place the code calls (#2056: a client repeated once per environment variable). */
export interface GroupedConsumedApi {
  kind: ConsumedApiFindingKind;
  element?: string;
  name?: string;
  /** Every place the findings are about: a generated client's folder, a host, a variable, a description's file. */
  where: string[];
  /** The first finding's evidence; `findings` says how many were folded in. */
  evidence: string;
  to_check: string;
  findings: number;
}

/**
 * The findings grouped per element and kind: a finding about an element repeats once per variable
 * or host it calls, and says the same thing each time. A finding about no element (a client the
 * model lacks) stays as it is, one per place.
 */
export function groupConsumedApis(findings: readonly ConsumedApiFinding[]): GroupedConsumedApi[] {
  return consumedApiGroups(findings).map((g) => g.group);
}

/** Each group of {@link groupConsumedApis} with the findings in it. */
export function consumedApiGroups(findings: readonly ConsumedApiFinding[]): Array<{ group: GroupedConsumedApi; findings: ConsumedApiFinding[] }> {
  const groups = new Map<string, { group: GroupedConsumedApi; findings: ConsumedApiFinding[] }>();
  for (const f of findings) {
    const key = f.element ? `${f.kind}\u0000${f.element}` : `${f.kind}\u0000\u0000${f.where}`;
    const g = groups.get(key);
    if (g) {
      g.findings.push(f);
      g.group.findings++;
      if (!g.group.where.includes(f.where)) g.group.where.push(f.where);
    } else {
      groups.set(key, { findings: [f], group: {
        kind: f.kind,
        ...(f.element ? { element: f.element } : {}),
        ...(f.name ? { name: f.name } : {}),
        where: [f.where],
        evidence: f.evidence,
        to_check: f.to_check,
        findings: 1,
      } });
    }
  }
  return [...groups.values()];
}

/** What a compact answer says of the check: how many findings, of what kind, about how many elements. */
export function countConsumedApis(check: ConsumedApiCheck): { findings: number; groups: number; elements: number; byKind: Partial<Record<ConsumedApiFindingKind, number>> } {
  const byKind: Partial<Record<ConsumedApiFindingKind, number>> = {};
  for (const f of check.findings) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
  return {
    findings: check.findings.length,
    groups: groupConsumedApis(check.findings).length,
    elements: new Set(check.findings.flatMap((f) => (f.element ? [f.element] : []))).size,
    byKind,
  };
}

export const CONSUMED_APIS_NOTE = NOTE;
