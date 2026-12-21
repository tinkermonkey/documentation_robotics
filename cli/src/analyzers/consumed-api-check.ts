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
  id: string;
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
  /** The element, for the findings about one. */
  element?: string;
  /** The generated client's folder, the host, the variable or the API description the finding is about. */
  where: string;
  /** What the code shows, in a line. */
  evidence: string;
  /** What the agent checks before it models or leaves the gap. */
  to_check: string;
}

export interface ConsumedApiCheck {
  findings: ConsumedApiFinding[];
  note: string;
}

const NOTE =
  "Leads to check against the code, never drift: the code calls an API (a generated client, a URL, a base URL variable) and the model leaves the link out, " +
  "or an operation of an API description the code holds has nothing reaching it. A call the model leaves out on purpose, or models another way, is fine; " +
  "otherwise model the client, link it to the operations it calls and to an external application component for the system behind them (codebase_extract's apiClientCandidates carries the evidence and what it asks).";

/** True when the relationship joins `id` to an element the test accepts. */
function linkedTo(id: string, relationships: readonly CheckedRelationship[], byId: ReadonlyMap<string, CheckedElement>, accepts: (e: CheckedElement) => boolean): boolean {
  return relationships.some((r) => {
    const other = r.source === id ? r.target : r.target === id ? r.source : undefined;
    const e = other ? byId.get(other) : undefined;
    return e !== undefined && accepts(e);
  });
}

const isOperation = (e: CheckedElement) => e.layer === "api" && e.type === "operation";
const isExternalComponent = (e: CheckedElement) => e.layer === "application" && e.type === "applicationcomponent" && e.kind === "external";

export function checkConsumedApis(
  candidates: readonly ApiClientCandidate[],
  elements: readonly CheckedElement[],
  relationships: readonly CheckedRelationship[]
): ConsumedApiCheck | undefined {
  const byId = new Map(elements.map((e) => [e.id, e]));
  const findings: ConsumedApiFinding[] = [];
  for (const c of candidates) {
    if (c.basedOn !== "api-description") {
      // The client side: elements sourced to the generated folder or to a file that calls the target.
      const inClient = (file: string) => (c.generatedFiles ? file === c.where || file.startsWith(`${c.where}/`) : (c.references ?? []).some((r) => r.file === file));
      // A test sketch sourced to the file is a test of the client, not the client (#2098).
      const clients = elements.filter((e) => e.layer !== "api" && e.layer !== "testing" && e.files.some(inClient));
      if (clients.length === 0) {
        findings.push({
          kind: "unmodelled-client",
          where: c.where,
          evidence: c.evidence,
          to_check: "Does the model need this client (an application component or interface, and the services that use it)? If it does, model it and link it to the operations it calls.",
        });
      } else if (!clients.some((e) => linkedTo(e.id, relationships, byId, (o) => isOperation(o) || isExternalComponent(o)))) {
        for (const e of clients) {
          findings.push({
            kind: "unlinked-client",
            element: e.id,
            where: c.where,
            evidence: `${e.id} is sourced to ${c.where}, which calls an API (${c.evidence})`,
            to_check: "Link it to the api.operation elements it calls and to an external application component for the system behind them, or say why it calls no API.",
          });
        }
      }
    }
    // The operation side: operations the code's API description lists that nothing reaches.
    if (c.description) {
      const file = c.description.file;
      for (const op of elements.filter((e) => isOperation(e) && e.files.includes(file))) {
        if (!relationships.some((r) => r.source === op.id || r.target === op.id)) {
          findings.push({
            kind: "unreached-operation",
            element: op.id,
            where: file,
            evidence: `${op.id} is sourced to ${file}, an API description the code holds, and no element is related to it`,
            to_check: "Is it called (by a client, a service or a flow step)? Link the one that calls it, or leave it out of the model if nothing does.",
          });
        }
      }
    }
  }
  return findings.length > 0 ? { findings, note: NOTE } : undefined;
}
