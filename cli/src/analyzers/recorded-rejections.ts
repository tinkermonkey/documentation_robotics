/**
 * Why a file's symbol has no card (#2684): a recorded "not an element" decision (codebase_extract
 * `reject`, or an unstage) or a project rule that says `none`. A tool that would otherwise say the
 * symbol is unchanged, or that the file has no card of that name, asks here first and names what
 * stopped it.
 */

import { readDecisionsText } from "../core/extraction-decisions.js";
import { decisionKey } from "./extraction-plan.js";
import { compileRule, loadProjectRules, PROJECT_RULES_FILE, type CompiledRule } from "./project-rules.js";

export interface RecordedRejection {
  file: string;
  symbol: string;
  /** The name asked for, when the decision is on a member of that name (`Invoice.render` for `render`), which may be another symbol. */
  asked?: string;
  reason: string;
  /** For a decision on one card: the changeset that recorded it. */
  changeset?: string;
  /** For a project rule that says `none`: its name. */
  rule?: string;
  /**
   * Kept rules that give the symbol a type, or may (a condition only its card can answer): the rule that covers fewer cards decides, and two
   * that cover the same cards leave it open (decision-rules.ts), so the `none` rule is not certain to have stopped it.
   */
  rivals?: string[];
  how: "rejected" | "unstaged" | "rule";
}

export type RejectionLookup = (file: string, symbol: string) => RecordedRejection | undefined;

export interface RecordedRejections {
  rejectionOf: RejectionLookup;
  /** What could not be read: the rejections it holds are not named. */
  errors: string[];
}

interface StoredDecision {
  file?: string | null;
  symbol?: string;
  reason?: string;
  how?: "rejected" | "unstaged";
  changeset?: string;
  changesetId?: string;
}

/** The conditions of a rule that a file and symbol alone can answer; a rule with any other needs the card. */
const ANSWERABLE = new Set(["files", "file", "symbol", "name"]);

/**
 * Whether a rule covers the symbol as far as its file and name say: conditions only the card can answer are taken as met, and so is one on
 * the card's `symbol` when a bare name was asked for, which may be a member's.
 */
function mayCover(rule: CompiledRule, bareName: boolean): CompiledRule["matches"] {
  const where = Object.fromEntries(Object.entries(rule.rule.where ?? {}).filter(([k]) => ANSWERABLE.has(k) && !(bareName && k === "symbol")));
  return Object.keys(where).length ? compileRule({ ...rule.rule, where }).matches : () => true;
}

/** A card shows a member as `Class.method`; a source reference may name the method alone. */
const isSymbol = (card: string, symbol: string) => card === symbol || card.endsWith(`.${symbol}`);

/**
 * `held` is the decisions a run already holds, its own among them and the dropped ones gone; without it they are read from the file.
 */
export async function recordedRejections(
  projectRoot: string,
  changesets: ReadonlyArray<{ id: string; status: string }>,
  held?: Record<string, StoredDecision>
): Promise<RecordedRejections> {
  const errors: string[] = [];
  const failed = (what: string, error: unknown) =>
    errors.push(`${what} could not be read, so what they reject is not named: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);

  // An unstage's decision holds while its changeset is staged or landed, as codebase_extract keeps it.
  const holding = new Set(changesets.filter((c) => c.status !== "discarded").map((c) => c.id));
  let decisions: Record<string, StoredDecision> = held ?? {};
  if (!held) try {
    const { text } = await readDecisionsText(projectRoot);
    const all = text === null ? {} : ((JSON.parse(text) as { notElements?: Record<string, StoredDecision> }).notElements ?? {});
    decisions = Object.fromEntries(Object.entries(all).filter(([, d]) => d.how !== "unstaged" || (!!d.changesetId && holding.has(d.changesetId))));
  } catch (error) {
    failed("The recorded decisions", error);
  }

  let rules: CompiledRule[] = [];
  let typed: CompiledRule[] = [];
  try {
    const groups = (await loadProjectRules(projectRoot)).filter((r) => !!r.rule.where);
    rules = groups.filter((r) => r.decision.kind === "none" && Object.keys(r.rule.where!).every((k) => ANSWERABLE.has(k)));
    typed = groups.filter((r) => r.decision.kind !== "none");
  } catch (error) {
    failed(`The project's ${PROJECT_RULES_FILE}`, error);
  }

  return {
    errors,
    rejectionOf: (file, symbol) => {
      const decision =
        decisions[decisionKey(file, symbol)] ??
        Object.values(decisions).find((d) => d.file === file && !!d.symbol && isSymbol(d.symbol, symbol));
      if (decision) {
        return {
          file,
          symbol: decision.symbol ?? symbol,
          ...(decision.symbol && decision.symbol !== symbol ? { asked: symbol } : {}),
          reason: decision.reason ?? "",
          ...(decision.changeset ? { changeset: decision.changeset } : {}),
          how: decision.how ?? "rejected",
        };
      }
      const subject = { file, label: "", name: symbol.split(".").pop() ?? symbol, symbol };
      const rule = rules.find((r) => r.matches(subject));
      if (!rule) return undefined;
      const rivals = typed.filter((r) => mayCover(r, !symbol.includes("."))(subject)).map((r) => r.rule.name);
      return { file, symbol, reason: rule.rule.reason, rule: rule.rule.name, ...(rivals.length ? { rivals } : {}), how: "rule" };
    },
  };
}

/** Whether the rejection is what stopped the card: not when it is on a member of the name asked for, nor when another kept rule may decide it. */
export const rejectionIsCertain = (r: RecordedRejection): boolean => !r.asked && !r.rivals?.length;

/** The start of the sentence. */
export const rejectionStopped = (r: RecordedRejection): string => `a recorded rejection ${rejectionIsCertain(r) ? "stopped" : "may have stopped"}`;

/** What stopped the card, as a clause. */
export function rejectionText(r: RecordedRejection): string {
  const why = `${r.reason ? ` ("${r.reason}")` : ""}${r.asked ? `; the plan names "${r.asked}" alone, so check that it means that member` : ""}`;
  const rivals = r.rivals?.length
    ? `; ${r.rivals.map((name) => `'${name}'`).join(", ")} may give it a type: the rule that covers fewer cards decides it, rules that cover the same cards leave it open, and a rule stages only what the range changed`
    : "";
  if (r.rule) return `the extraction rule '${r.rule}' (documentation-robotics/${PROJECT_RULES_FILE}) says ${r.file}#${r.symbol} is not an element${why}${rivals}`;
  return `${r.file}#${r.symbol} was ${r.how === "unstaged" ? "unstaged" : "rejected"} as not an element${r.changeset ? ` by changeset '${r.changeset}'` : ""}${why}`;
}

/** The call, or the edit, that brings the card back. */
export function rejectionRemedy(r: RecordedRejection): string {
  if (r.rivals?.length) return "model it with model_add (sourceFile and sourceSymbol), or change those rules so that only one covers it";
  return r.rule
    ? `remove or narrow that rule, and the next codebase_extract run shows its card`
    : `codebase_extract with clearRejected: [${JSON.stringify(`${r.file}#${r.symbol}`)}] forgets the rejection, and the next codebase_extract run with since shows its card`;
}
