/**
 * Question set dr-qset-3: dr-qset-2 with a wider kind list, so a class can be offered
 * `application.message`. Issue #1148.
 *
 * What differs from dr-qset-2 is one option in one list, for the type question on a card the kind
 * rule governs (no Tier-0 rule names application types): Class adds `message`.
 *
 * The issue also proposed `message` and `applicationevent` for Module. CBM labels a source file a
 * Module, and a file is never a candidate element (maintainer ruling, 2026-11-18): extraction builds
 * no Module card and Tier 1 is never asked about one, so a Module list would be dead text in the
 * set. The five gold labels it would reach are file cards, out of the scored set.
 *
 * Everything else (the state, stage 1, the criteria, the concerns, the other lists) is dr-qset-2's.
 * The lists are candidates on the card, listed for the model to weigh with the code in front of it:
 * `message` is offered, never chosen for it, and no symbol is staged, hidden or rejected because of
 * what a list holds. Whether a handler class is an application function or a component is a
 * labelling ruling the issue leaves open, so `applicationfunction` is not added to Class here.
 *
 * Not the question set Tier 1 asks yet: dr-qset-2 stays current until a paired run against it on
 * the labelled corpora has been made (TIER1_CALIBRATION.md section 4 is the precedent), and
 * `DEFAULT_THRESHOLDS` has no record for it, so it runs in suggest mode (no bands).
 */
import type { StateCard, StateFacts } from "../state.js";
import type { SpecCriteria } from "../criteria.js";
import type { Question } from "../decision-model/types.js";
import { KIND_CANDIDATES as KIND_CANDIDATES_V2, stage2QuestionsWith, type Narrowing } from "./v1.js";
import { STATE_OPTIONS, stateOf as stateOfV2 } from "./v2.js";

export * from "./v1.js";
export { STATE_OPTIONS };

export const QSET_ID: string = "dr-qset-3";

/** dr-qset-2's kind lists plus `message` for Class. */
export const KIND_CANDIDATES: Record<string, Record<string, string[]>> = {
  application: {
    ...KIND_CANDIDATES_V2.application,
    Class: [...KIND_CANDIDATES_V2.application.Class, "message"],
  },
};

/** The state is dr-qset-2's. */
export function stateOf(card: StateCard, facts?: StateFacts): string {
  return stateOfV2(card, facts);
}

/** Stage 2 with this set's kind lists. */
export function stage2Questions(spec: SpecCriteria, layer: string, kind?: string, kindNarrow = false, narrow?: Narrowing): Record<string, Question> {
  return stage2QuestionsWith(KIND_CANDIDATES, spec, layer, kind, kindNarrow, narrow);
}
