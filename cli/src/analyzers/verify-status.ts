/**
 * What a layer's check says about itself (codebase_verify): in step, partial, drifted or not
 * checked, with how much of the layer it covered.
 *
 * A check that compared nothing, or 1 element of 144, used to read like a clean one. Both have
 * their own status here, and are never folded into `in_step`: a layer is in step only when every
 * one of its elements was compared, at least one, and nothing differs. `partial` is nothing
 * differing among what was compared with anything left over, with no percentage threshold (#2633).
 */
import type { LayerVerifyCoverage, LayerVerifyStatus, NotCheckedGroup } from "./types.js";

/** The reason on an entry a recorded rejection covers, in every layer's `ignored` bucket. */
export const REJECTED_REASON = "recorded as not an element (codebase_extract reject)";

/**
 * Why an entry a project rule keeps out of "in the code only" is ignored: a rule in
 * documentation-robotics/extraction-rules.yaml says it is not an element, as codebase_extract
 * applies it (#1414). The entry's reason adds the rule's name and reason.
 */
export const RULE_REASON = "a kept rule in documentation-robotics/extraction-rules.yaml says it is not an element";

/** The same two for a link, under `relationships.ignored` (#2821). */
export const REJECTED_LINK_REASON = "recorded as not a relationship (codebase_extract reject)";
export const RULE_LINK_REASON = "a kept rule in documentation-robotics/extraction-rules.yaml says it is not a relationship";

/** A model element a check could not compare, with why and what would make it checkable. */
export interface NotCheckedElement {
  id: string;
  reason: string;
  to_check?: string;
  /** The element this one duplicates. It goes beside the reason, never in it: a reason that names an element is a group of its own. */
  duplicate_of?: string;
}

/** Elements that could not be checked, grouped by reason, the largest group first. Every id is kept. */
export function groupNotChecked(elements: NotCheckedElement[]): NotCheckedGroup[] {
  const groups = new Map<string, NotCheckedGroup>();
  for (const e of elements) {
    let group = groups.get(e.reason);
    if (!group) {
      group = { reason: e.reason, ...(e.to_check ? { to_check: e.to_check } : {}), count: 0, ids: [] };
      groups.set(e.reason, group);
    }
    group.count++;
    group.ids.push(e.id);
    if (e.duplicate_of) (group.duplicate_of ??= {})[e.id] = e.duplicate_of;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** What a layer's check found, as counts. */
export interface LayerFindings {
  matched: number;
  /** In the code, not the model. */
  inCodeOnly: number;
  /** In the model, not found in the code. */
  inModelOnly: number;
  /** Sourced to files the analyzer didn't (fully) index. */
  notIndexed: number;
  /** Not compared, for any other reason (see {@link groupNotChecked}). */
  notChecked: number;
  /** Model-only entries an ignore rule covers: compared, and deliberately not drift. */
  ignoredInModel?: number;
  /** Code entries left out of the comparison (their files are stale in the index): they have no model element to count as not checked. */
  heldCodeEntries?: number;
  /** Relationships in the code only or the model only (the testing layer's `tests`). */
  relationshipDifferences?: number;
  /** `tests` links the code graph can't confirm: for the agent to check, never counted as differences (#1413). */
  testsToCheck?: number;
  /** Tests links the code shows only by inference (#2178): for the agent to check, never a difference. */
  inferredToCheck?: number;
  /** Symbols a rule suggests are elements the model lacks: for the agent to check, never counted as differences (#1579). */
  suggestedToCheck?: number;
  /** Tests links the code shows that a kept rule or a recorded rejection leaves out: said, so a rule can't hide drift unseen (#2821). */
  ignoredLinks?: number;
}

/** How a layer's check names what it compares, for its status sentence. */
export interface LayerNouns {
  /** The model's side: "API operations", "test cases". */
  model: string;
  /** The code's side: "HTTP routes", "test cases". */
  code: string;
  /** What the check reads to find them, for a layer with nothing on either side. */
  reads: string;
}

const count = (n: number) => n.toLocaleString("en-US");

/** The status, its sentence and the coverage of one layer's check. */
export function layerStatus(
  findings: LayerFindings,
  nouns: LayerNouns
): { status: LayerVerifyStatus; status_text: string; coverage: LayerVerifyCoverage } {
  const ignored = findings.ignoredInModel ?? 0;
  const checked = findings.matched + findings.inModelOnly + ignored;
  const notChecked = findings.notIndexed + findings.notChecked;
  const coverage: LayerVerifyCoverage = {
    model_elements: checked + notChecked,
    checked,
    not_checked: notChecked,
    code_entries: findings.matched + findings.inCodeOnly,
  };
  // Said once, in one sentence: the lists' own notes say how to read each (#2673).
  const toCheck = findings.testsToCheck ?? 0;
  const inferred = findings.inferredToCheck ?? 0;
  const suggested = findings.suggestedToCheck ?? 0;
  const yours = [
    toCheck > 0 ? `${count(toCheck)} tests link(s) the code graph can't confirm (relationships.tests_to_check)` : "",
    inferred > 0 ? `${count(inferred)} tests link(s) shown only by inference (relationships.inferred_to_check)` : "",
    suggested > 0 ? `${count(suggested)} symbol(s) a rule suggests are elements (buckets.suggested_to_check)` : "",
  ].filter(Boolean);
  const ignoredLinks = findings.ignoredLinks ?? 0;
  const forYou =
    (yours.length > 0 ? ` For you to check in the code, not drift: ${yours.join(", ")}.` : "") +
    (ignoredLinks > 0 ? ` Left out by a kept rule or a recorded rejection: ${count(ignoredLinks)} tests link(s) the code shows (relationships.ignored).` : "");
  const differences = findings.inCodeOnly + findings.inModelOnly + (findings.relationshipDifferences ?? 0);
  const unchecked =
    notChecked > 0
      ? ` ${count(notChecked)} of the model's ${count(coverage.model_elements)} ${nouns.model} could not be checked (not_checked says why).`
      : "";

  if (differences > 0) {
    const parts = [
      findings.inCodeOnly > 0 ? `${count(findings.inCodeOnly)} ${nouns.code} in the code only` : "",
      findings.inModelOnly > 0 ? `${count(findings.inModelOnly)} ${nouns.model} in the model only` : "",
      findings.relationshipDifferences ? `${count(findings.relationshipDifferences)} relationship difference(s)` : "",
    ].filter(Boolean);
    const text =
      coverage.model_elements === 0
        ? `Drifted: the model has no ${nouns.model}, and the analyzer found ${parts.join(", ")}.`
        : `Checked ${count(checked)} of the model's ${count(coverage.model_elements)} ${nouns.model}: drifted, ${parts.join(", ")}.`;
    return { status: "drifted", status_text: `${text}${unchecked}${forYou}`, coverage };
  }
  if (checked > 0) {
    const partial = notChecked > 0 || (findings.heldCodeEntries ?? 0) > 0;
    const agreement = partial ? "no differences in what was compared" : "in step with the code";
    // An element in the model only that an ignore rule covers was compared and did not match: the
    // layer agrees only by that rule, and the sentence says so.
    const byRule =
      ignored === 0
        ? `${agreement}.`
        : findings.matched === 0
          ? `none matched the code; all ${count(ignored)} are in the model only and covered by an ignore rule, so nothing counts as drift.`
          : `${agreement}, apart from ${count(ignored)} in the model only that an ignore rule covers.`;
    return {
      status: partial ? "partial" : "in_step",
      status_text: `Checked ${count(checked)} of the model's ${count(coverage.model_elements)} ${nouns.model}: ${partial ? "partial, " : ""}${byRule}${unchecked}${forYou}`,
      coverage,
    };
  }
  if (coverage.model_elements === 0) {
    return {
      status: "not_checked",
      status_text:
        `Not checked: nothing to compare. The model has no ${nouns.model} and the analyzer found no ${nouns.code}${suggested > 0 ? " it can compare" : ""} in the code ` +
        `(this check reads ${nouns.reads}).${forYou}`,
      coverage,
    };
  }
  return {
    status: "not_checked",
    status_text:
      `Not checked: none of the model's ${count(coverage.model_elements)} ${nouns.model} could be compared with the code, and the analyzer ` +
      `found no ${nouns.code}${suggested > 0 ? " it can compare" : ""} (this check reads ${nouns.reads}). not_checked says why for each group.${forYou}`,
    coverage,
  };
}
