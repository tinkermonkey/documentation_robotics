/**
 * codebase_extract `decide`: decisions in bulk, by a stated rule or for one card.
 *
 * Each item says which code (`where`: files, label, visibility, nested, name, declaration,
 * ownerType; or one `card`; or a `relationship`) and what it is (`as`: a `layer.type`, or `none`),
 * with a reason. In a run the items are applied as project rules ahead of the project's own file
 * (src/analyzers/project-rules.ts), so they go through the same planning as Tier 0's decisions:
 * naming, attributes, validation, relationships. `keep: true` writes the item to
 * `documentation-robotics/extraction-rules.yaml`; without it a `none` decision is recorded for each
 * symbol it covered (as `reject` records them) and a typed one is simply staged.
 *
 * With `preview: true` nothing is written: the result gives each item's count and a sample.
 */
import { z } from "zod";
import { strictItem } from "../strict-schema.js";
import type { ExtractionGraph } from "../../analyzers/cards/extract.js";
import { parseRouteReference, type ElementPlan, type UndecidedCard } from "../../analyzers/extraction-plan.js";
import { sameRouteSymbol } from "../../core/code-matcher.js";
import {
  PROJECT_RULE_PREFIX,
  attributesNeedTypeMessage,
  compileRule,
  parseDecision,
  ruleNameFor,
  type CompiledRule,
  type ProjectRule,
} from "../../analyzers/project-rules.js";
import { CARD_DECISION_NAME_PREFIX, outcomeOfAccepted, suggestionFor } from "../../analyzers/suggestion.js";
import type { SkipReason } from "../../analyzers/decision-rules.js";
import type { Tier0Outcome } from "../../analyzers/tier0-rules.js";
import { normFile } from "../../analyzers/triage.js";
import type { BatchItemResult } from "./batch-result.js";
import type { DecisionTarget } from "./codebase-extract-target.js";

const whereSchema = strictItem("A decide[] item's where", {
  files: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("A file, a folder or a glob from the codebase root (scripts/, src/**/*.stories.tsx), or a list of them."),
  file: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("A file path from the codebase root, matched exactly (no folder, no glob: app/users/[id]/page.tsx names only itself), or a list."),
  label: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("The card's label: Function, Method, Class, Interface, Type, Enum, Route, ... or a list."),
  visibility: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("exported or local (a top-level declaration); public, private or protected (a member); none (a card with no visibility: a Route, an EnvVar, a Table, ...); or a list."),
  nested: z.boolean().optional().describe("true: declared inside another function. false: not."),
  name: z
    .string()
    .min(1)
    .optional()
    .describe("A regular expression on the symbol's bare name, without its class: _copy_grooves, not Assembly._copy_grooves (Error$)."),
  symbol: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A regular expression on the card's symbol as cards show it: Class.method for a method (^Assembly\\._copy_grooves$), METHOD /path for a route, else the name."
    ),
  declaration: z.string().min(1).optional().describe("A regular expression on the declaration (\\bextends\\s+\\w*Error\\b)."),
  ownerType: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("For a member: the layer.type of the element its class is (application.dataobject), or none when the class has no element."),
  suggestedBy: z.string().min(1).optional().describe("A regular expression on the name of the rule that made the card's Tier-0 or node-mapping suggestion (^node-mapping:, ^tier0_controller$, ^label-default: for a label's default type, low confidence). Tier 1's answers are hints on the card: take them with acceptTier1. Only cards with a suggestion match."),
  suggestedAs: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("The card's suggested layer.type (api.operation), or none, or a list. Only cards with a suggestion match."),
  confidence: z
    .union([z.enum(["high", "medium", "low"]), z.array(z.enum(["high", "medium", "low"])).min(1)])
    .optional()
    .describe("The suggestion's confidence, or a list."),
});

/** Arguments of codebase_extract that belong beside `decide` and `reject`, never inside one of their items (#2552). */
export const CALL_ARGUMENTS = ["preview", "confirm", "since", "changeset", "plan", "layers", "intent", "purpose", "detail", "verbose", "limit", "offset", "view", "acceptLinks", "acceptDeletes", "clearRejected"];

export const decideItemSchema = strictItem("A decide[] item", {
  name: z
    .string()
    .min(1)
    .optional()
    .describe(
      "With card: the staged element's name (\"Capture Recipes\"; its id is that name kebab-cased); default: the code's own name for it. " +
        "With where: a name for the rule (kebab-case), default derived from what it decides (a rule covers many cards, so it can't name one element)."
    ),
  where: whereSchema.optional().describe("Which cards: every condition given must hold. At least one condition."),
  card: z
    .string()
    .min(1)
    .optional()
    .describe("One card instead of where: its cardId, or a symbol (or file#symbol) only one card has, among the last run's cards or this run's symbols."),
  relationship: strictItem("A decide[] item's relationship", {
    source: z.string().min(1).optional().describe("The source element id."),
    predicate: z.string().min(1).describe("The predicate, e.g. realizes."),
    target: z.string().min(1).optional().describe("The target element id. Leave out for every target."),
  })
    .optional()
    .describe("Relationships instead of cards (as: none only): the predicate and a source, a target or both."),
  element: z
    .string()
    .min(1)
    .optional()
    .describe(
      "With card, instead of as: the id of the element the card is, one the plan has (the card stages under the plan's id and name) or one the model has (the card's code becomes one more source location of it, and replaces one that held the same symbol and no longer does: it moved). " +
        "A test sketch takes one test: a case written once and run over many rows (it.each, a loop) is one test, and any other live test keeps a sketch of its own."
    ),
  separate: z
    .literal(true)
    .optional()
    .describe(
      "With card and as: the card is an element of its own, though an element of the model names its symbol in a place the code no longer has it. " +
        "Without it such an item is held (hold: \"moved-symbol\"), with that element offered, so one symbol is not staged twice."
    ),
  description: z.string().min(1).optional().describe("With card: the element's description, as you read the code. It wins over the docstring."),
  as: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Required unless element is given. " +
      "What they are: a layer.type (application.applicationfunction), none (not a model element; not a relationship), or suggestion: take each covered card's own " +
        "suggestion (its type, or none) as your decision. suggestion is for where and card items and can't be kept; pick the cards with where.suggestedBy (the suggesting rule), " +
        "suggestedAs (api.operation, none) and confidence."
    ),
  reason: z.string().min(1).describe("Why, in a few words. Kept with the rule."),
  attributes: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "With a layer.type: attributes for the elements it stages, what the type requires and the code can't give ({type: \"button\"}; spec_type lists them). The code's own facts win. Kept with the rule."
    ),
  overrideTier0: z
    .boolean()
    .optional()
    .describe("Ignored. Tier 0 only suggests (#1492), so a suggestion never stops an item; ruleWarnings says how many suggestions it overrode."),
  keep: z
    .boolean()
    .optional()
    .describe("true: also write it to documentation-robotics/extraction-rules.yaml (commit that file), so every later run and checkout applies it."),
}, CALL_ARGUMENTS);

export type DecideItem = z.infer<typeof decideItemSchema>;

/** The cards a decision covers and did not decide, for one reason. */
export interface SkippedCards {
  reason: SkipReason;
  count: number;
  /** The first of them, as file#symbol. */
  symbols: string[];
  /** The rules that took them, or that share them. */
  by?: string[];
  /** What to do about them. */
  next: string;
}

/** How one decide item fared (the batch result shape of batch-result.ts). */
export interface DecideResult extends BatchItemResult {
  /** The rule's name (given or derived); absent for a card decision. */
  rule?: string;
  as?: string;
  /** Symbols it covered that had no element: those it staged and those it said are not elements. */
  matched?: number;
  staged?: number;
  /** Elements the model already has that it updated (it accepted a suggested update). */
  updated?: number;
  notElements?: number;
  /** Relationships it covered (a relationship item). */
  relationships?: number;
  /** Cards it covers whose files changed since the run was read, so nothing was decided for them (#2670): `waiting` in the answer names them. */
  waiting?: number;
  /** With a since run: symbols a typed item covers that the range did not change, so they were not staged. */
  untouched?: number;
  /** A sample of what it covered (symbols, or relationships as source::predicate::target). */
  sample?: string[];
  /** Whether it was written to the project's rules file. */
  kept?: boolean;
  /** Where the rule lives after this call (#1940): the rules file, or this run only. Absent on an item that was invalid. */
  saved?: RuleSaved;
  /** A none item: symbols Tier 0 or the node mapping suggested as elements that it decided are not. */
  tier0Overridden?: number;
  /** A kept none item: recorded rejections it covers, removed from decisions.json because the rule now holds them. */
  retired?: number;
  /** A where item: how many of the cards it covers no answer of this run listed to you (#1941, #2617). */
  beyondView?: number;
  /** A where item that covers cards beyond your view: how many of the cards it covers are in your view, so beyondView and inView are the whole of what it covers (#2614). */
  inView?: number;
  /** The cards it covers and did not decide, grouped by why (#2660). Cards that wait or that the range did not touch have counts of their own. */
  skipped?: SkippedCards[];
  /** Why a held item waits: `beyond-view` covers cards no answer of this run listed (confirm: true); `moved-symbol` would stage a second element (element, or separate: true). */
  hold?: "beyond-view" | "moved-symbol";
  /** A held item: the symbols it covers beyond your view, a page of them (file#symbol). */
  symbols?: string[];
  symbolsPage?: { total: number; offset: number; returned: number };
}

/**
 * One element takes one name in a call (#2761): of the card items that give an element they share (`sharedElement`) different names,
 * the first stands and each later one is refused, naming it.
 */
export function refuseSecondNames(decided: CompiledDecide, sharedElement: (cardId: string, decision: CompiledRule["decision"]) => string | undefined): void {
  const first = new Map<string, { index: number; name: string; symbol: string }>();
  for (const [cardId, d] of [...decided.byCard].sort(([, a], [, b]) => a.index - b.index)) {
    const element = d.name ? sharedElement(cardId, d.decision) : undefined;
    if (!element) continue;
    const held = first.get(element);
    if (!held) first.set(element, { index: d.index, name: d.name!, symbol: d.card.symbol });
    else if (held.name.trim() !== d.name!.trim()) {
      decided.byCard.delete(cardId);
      decided.refusedCards.add(cardId);
      decided.problems.push({
        index: d.index,
        status: "invalid",
        as: d.decision.kind === "type" ? `${d.decision.layer}.${d.decision.type}` : d.decision.kind,
        reason: `item ${held.index} of this call names the element '${held.name}': ${d.card.symbol} and ${held.symbol} are one element, which takes one name`,
        suggestions: ["Send the item again with that name, or with none"],
      });
    }
  }
}

/**
 * What a where item's `name` is, said when the item staged elements and the name reads as an element's (#1995): the rule's name, not the
 * element's. Elements are named from their cards; a card item with a name is how one element is given the name it should have. A name
 * that is a kebab-case rule name and sits on an item that staged several elements is just a rule name: nothing is said.
 */
export function ruleNameNote(name: string, stagedIds: readonly string[]): string | null {
  if (!stagedIds.length) return null;
  const kebab = /^[a-z0-9][a-z0-9-]*$/.test(name);
  const namesTheElement = stagedIds.length === 1 && stagedIds[0].split(".").slice(2).join(".") === name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (kebab && (stagedIds.length > 1 || namesTheElement)) return null;
  const one = stagedIds.length === 1;
  return (
    `name '${name}' is the name of this rule, not of the element${one ? "" : "s"} it staged: ${one ? `it was named from its card (${stagedIds[0]})` : "they were named from their cards"}. ` +
    "To give an element the name you mean, decide its card: {card: <cardId or file#symbol>, as, name, reason}."
  );
}

/** Whether a decide item that covers `cards` needs a confirm: it covers some the agent was not shown. */
export function cardsBeyondView(covered: Iterable<string>, shown: ReadonlySet<string>): string[] {
  return [...covered].filter((id) => !shown.has(id));
}

/**
 * What counts as in the agent's view, said in a held answer so it names the rule it applied (#2614): a card is in view when an answer the
 * agent got listed it, one by one. A page the agent read lists its cards (a page cut for size included: the cut says which cards it left
 * out and how to read them, and they are cards of the page the agent was told about), and a group lists its members; a grouped or compact
 * answer, and a page nobody read, list none.
 */
export const IN_VIEW_RULE =
  "A card is in your view when an answer you read listed it: a card of a page you read (a page cut for size counts whole, it says which cards it left out), a member of a group it listed, or one you name with card. " +
  "A grouped or compact answer, and a page you did not read, list none.";

/** The answer's words for the decide items held for confirm (#1941, #2552, #2614): which wait, whether the call's others applied, and what applies them. */
export function heldMessage(held: readonly number[], viewed: number, othersApplied: boolean): string {
  return (
    `${othersApplied ? "Not applied" : "Nothing was applied"}: item(s) ${held.join(", ")} cover cards no answer of this run listed to you. ${IN_VIEW_RULE} ` +
    `${viewed ? `The answers you read since this run listed ${viewed} card(s).` : "No answer of this run listed a card since it was made."} ` +
    "Each held item says how many it covers there and which symbols (offset and limit page them): read them, narrow the item, " +
    (othersApplied
      ? "or send it again with confirm: true to apply it as sent. Leave out the items that applied, and send with it, corrected, any item that was refused or left cards open (skipped, shared): sent alone, this one can take their cards."
      : "or call codebase_extract again with the same arguments and confirm: true to apply every item as sent.")
  );
}

export interface CompiledDecide {
  /** The where and relationship items as rules, in the order sent, each with its place in the call. */
  rules: Array<{ index: number; compiled: CompiledRule; keep: boolean; /** The name the item gave: a where item's name is its rule's, never the name of an element it stages. */ named?: string }>;
  /** Card decisions, by cardId: planned under a rule name of their own ({@link cardRuleName}). */
  byCard: Map<
    string,
    {
      index: number;
      decision: CompiledRule["decision"];
      rule: string;
      reason: string;
      card: CardRef;
      attributes?: Record<string, unknown>;
      name?: string;
      description?: string;
      /** The element of the plan or the model the item says the card is. */
      element?: DecisionTarget;
      /** The item says the card is an element of its own, though its symbol probably moved. */
      separate?: true;
    }
  >;
  /** Items that can't be applied as sent. */
  problems: DecideResult[];
  /** The cards a refused or waiting card item names (by cardId): no group decides them. */
  refusedCards: Set<string>;
}

/** What a card item resolves to: a card of the last run, or a symbol of this run. */
export type CardRef = Pick<UndecidedCard, "cardId" | "file" | "symbol" | "label" | "qualifiedName"> & Partial<UndecidedCard>;

/**
 * Whether a reference names a card's code: its symbol, its qualified name, or `file#symbol` (a ./
 * prefix or backslashes allowed). The whole `file#symbol` is compared, so a symbol with a `#` in it
 * (`Foo.#bar`) is read whole.
 */
export function namesCode(code: { file: string | null; symbol: string; qualifiedName?: string }, ref: string): boolean {
  return namesExactly(code, ref) || namesRoute(code, ref);
}

function namesExactly(code: { file: string | null; symbol: string; qualifiedName?: string }, ref: string): boolean {
  return code.symbol === ref || code.qualifiedName === ref || normFile(`${code.file ?? ""}#${code.symbol}`) === normFile(ref);
}

/** The same route under another spelling of its parameters (#2930): `METHOD /path`, or `file#METHOD /path` for one file's. */
function namesRoute(code: { file: string | null; symbol: string }, ref: string): boolean {
  const route = parseRouteReference(ref);
  return route ? normFile(route.file) === normFile(code.file) && sameRouteSymbol(code.symbol, route.symbol) : sameRouteSymbol(code.symbol, ref);
}

/**
 * The cards a card item names: by cardId, else by symbol, file#symbol or qualified name as written, else a route
 * under another spelling of its parameters.
 */
export function cardsNamed<T extends { cardId?: string; file: string | null; symbol: string; qualifiedName?: string }>(cards: readonly T[], ref: string): T[] {
  const byId = cards.filter((c) => c.cardId === ref);
  if (byId.length) return byId;
  const exact = cards.filter((c) => namesExactly(c, ref));
  return exact.length ? exact : cards.filter((c) => namesRoute(c, ref));
}

/**
 * Check the decide items and turn them into rules. A card item is resolved against the last run's
 * cards (`cards`), then against this run's symbols (`runCards`, #1394), so a symbol or file#symbol
 * the run has is found though the last run's record doesn't list it; a card nothing has, or that
 * several have, is a problem. An item that names none or several of where, card and relationship is
 * a problem; the other items still apply.
 */
export function compileDecide(
  items: readonly DecideItem[],
  cards: readonly CardRef[],
  takenNames: ReadonlySet<string>,
  runCards: readonly CardRef[] = [],
  /** The elements an item may name, and the live tests a test sketch already stands for. */
  targets: {
    find: (id: string) => DecisionTarget | null;
    separateTests: (target: DecisionTarget, card: CardRef) => string[];
    /** The live elements that already name a card's code. */
    owners: (card: CardRef) => string[];
    /** For a `card` that is no card of a run or symbol it read: what to say when an element names it (#2756). */
    modelled?: (ref: string) => string | null;
  } = {
    find: () => null,
    separateTests: () => [],
    owners: () => [],
  }
): CompiledDecide {
  const out: CompiledDecide = { rules: [], byCard: new Map(), problems: [], refusedCards: new Set() };
  // Names sent are taken before any is derived, so an unnamed item never holds the name a later one gives.
  const taken = new Set([...takenNames, ...items.flatMap((i) => (i.card === undefined && i.name !== undefined ? [i.name] : []))]);
  const sentNames = new Map<string, number>();
  items.forEach((item, index) => {
    const problem = (status: string, reason: string, suggestions?: string[]) =>
      out.problems.push({ index, status, reason, ...(suggestions ? { suggestions } : {}), ...(item.name ? { rule: item.name } : {}), ...(item.as ? { as: item.as } : {}) });
    // Whatever is wrong with an item, the card it names is one the agent meant to decide by name.
    const fromLast = item.card !== undefined ? cardsNamed(cards, item.card) : [];
    const matches = fromLast.length || item.card === undefined ? fromLast : cardsNamed(runCards, item.card);
    for (const m of matches) out.refusedCards.add(m.cardId);
    const named = (["where", "card", "relationship"] as const).filter((k) => item[k] !== undefined);
    if (named.length !== 1) {
      problem("invalid", `names ${named.length ? named.join(" and ") : "none of where, card and relationship"}: each item names exactly one of them`);
      return;
    }
    if (item.card === undefined && (item.element !== undefined || item.description !== undefined || item.separate !== undefined)) {
      const sent = [...(item.element !== undefined ? ["element"] : []), ...(item.description !== undefined ? ["description"] : []), ...(item.separate !== undefined ? ["separate"] : [])].join(" and ");
      problem("invalid", `${sent} is about one element, and ${named[0]} may cover many: decide each card with card`);
      return;
    }
    if (item.as === undefined && item.element === undefined) {
      problem("invalid", item.card !== undefined ? "says neither as (a layer.type, none or suggestion) nor element (the id of the element the card is)" : "has no as: a layer.type, none or suggestion");
      return;
    }
    if (item.element !== undefined && item.separate) {
      problem("invalid", "element says the card is that element, and separate says it is an element of its own: send one of them");
      return;
    }
    if (item.card !== undefined) {
      if (item.keep) {
        problem("invalid", "keep applies to a rule (where or relationship), not to one card", ["Leave keep out: a decision on one card is recorded as it is"]);
        return;
      }
      const ref = item.card;
      if (matches.length !== 1) {
        const modelled = matches.length ? null : targets.modelled?.(ref);
        problem(
          matches.length ? "ambiguous" : "no-match",
          matches.length
            ? `'${ref}' names more than one card: ${matches.map((c) => c.cardId).join(", ")}`
            : (modelled ?? `'${ref}' is not a card of the last run (or the last preview, when no run has been made), nor a symbol this run read`),
          modelled ? undefined : ["Pass the card's cardId, as the cards list it, or file#symbol with the card's file and symbol"]
        );
        return;
      }
      const before = out.byCard.get(matches[0].cardId);
      if (before) {
        problem("invalid", `item ${before.index} of this call names ${matches[0].symbol} too, and comes first`, ["Send one item for a card"]);
        return;
      }
      try {
        const target = item.element !== undefined ? targets.find(item.element) : null;
        if (item.element !== undefined) {
          const refused = !target
            ? `element '${item.element}' is not an element of the model or the plan`
            : item.as !== undefined && item.as !== `${target.layer}.${target.type}`
              ? `element ${target.id} is ${target.layer}.${target.type}, not ${item.as}: leave as out, or leave element out to record the card as another element`
              : item.name !== undefined
                ? `element ${target.id} has its name: name is for a new element`
                : null;
          if (refused) {
            problem("invalid", `card ${ref}: ${refused}`, target ? undefined : ["model_search finds an element's id; a card the plan names carries it as planned"]);
            return;
          }
          const owners = targets.owners(matches[0]).filter((id) => id !== target!.id);
          if (owners.length) {
            problem("invalid", `card ${ref}: ${owners.join(", ")} already names ${matches[0].symbol}, so it is not staged as ${target!.id}`, [
              `If it is ${target!.id}, take the location off ${owners[0]} with model_update (removeSourceLocation; when a changeset staged it, name that one as changeset) and send the item again`,
            ]);
            return;
          }
          const mates = [...out.byCard.values()].filter((d) => d.element?.id === target!.id && d.card.cardId !== matches[0].cardId).map((d) => ({ file: normFile(d.card.file)!, symbol: d.card.symbol }));
          const tests = targets.separateTests({ ...target!, locations: [...target!.locations, ...mates] }, matches[0]);
          if (tests.length) {
            problem("separate-test", `card ${ref}: ${target!.id} already stands for ${tests.slice(0, 5).join(", ")}${tests.length > 5 ? ` and ${tests.length - 5} more` : ""}, a separate test: a sketch stands for one test (one it.each counts as one)`, [
              "Give this test a sketch of its own (as: testing.testcasesketch), and link it to the same coverage target",
            ]);
            return;
          }
        }
        const decision = target ? { kind: "type" as const, layer: target.layer, type: target.type } : parseDecision(`card ${ref}`, item.as!);
        if (item.description && decision.kind === "none") throw new Error(`card ${ref}: description is the staged element's, and as: none stages no element; leave description out`);
        if (item.attributes && decision.kind === "none") throw new Error(`card ${ref}: ${attributesNeedTypeMessage(decision)}`);
        // name is the staged element's name: a card decided as not an element (or as its suggestion, which may be none) has no element to name when it is none.
        if (item.name && decision.kind === "none") throw new Error(`card ${ref}: name is the staged element's name, and as: none stages no element; leave name out`);
        out.refusedCards.delete(matches[0].cardId);
        out.byCard.set(matches[0].cardId, {
          index,
          decision,
          rule: `${PROJECT_RULE_PREFIX}${cardRuleName(index)}`,
          reason: item.reason,
          card: matches[0],
          ...(item.attributes ? { attributes: item.attributes } : {}),
          ...(item.name ? { name: item.name } : {}),
          ...(item.description ? { description: item.description } : {}),
          ...(target ? { element: target } : {}),
          ...(item.separate ? { separate: true as const } : {}),
        });
      } catch (error) {
        problem("invalid", error instanceof Error ? error.message : String(error), ["spec_type lists a layer's types"]);
      }
      return;
    }
    if (item.keep && item.as === "suggestion") {
      problem("invalid", "as: suggestion can't be kept: a suggestion changes with the code and the rules behind it", [
        "Leave keep out to take the suggestions of this run, or name the layer.type you decided (as: layer.type, or none) to keep a rule",
      ]);
      return;
    }
    const base: Pick<ProjectRule, "where" | "relationship" | "as"> = {
      ...(item.where ? { where: item.where as ProjectRule["where"] } : {}),
      ...(item.relationship ? { relationship: item.relationship } : {}),
      as: item.as!,
    };
    if (item.name?.startsWith(CARD_DECISION_NAME_PREFIX)) {
      problem("invalid", `names that start with '${CARD_DECISION_NAME_PREFIX}' are the card items' own`, ["Give it another name, or leave name out"]);
      return;
    }
    const sentBy = item.name !== undefined ? sentNames.get(item.name) : undefined;
    if (sentBy !== undefined) {
      problem("invalid", `item ${sentBy} of this call has the name '${item.name}' too: each rule needs its own`, ["Give it another name, or leave name out"]);
      return;
    }
    if (item.name !== undefined && takenNames.has(item.name) && !item.keep) {
      problem("invalid", `the rules file has a rule named '${item.name}'`, ["keep: true replaces that rule with this item; for this run only, give the item another name, or leave name out"]);
      return;
    }
    const name = item.name ?? ruleNameFor(base, taken);
    try {
      const compiled = compileRule({
        name,
        ...base,
        reason: item.reason,
        ...(item.attributes !== undefined ? { attributes: item.attributes } : {}),
      });
      taken.add(name);
      sentNames.set(name, index);
      out.rules.push({ index, compiled, keep: item.keep === true, ...(item.name ? { named: item.name } : {}) });
    } catch (error) {
      problem("invalid", error instanceof Error ? error.message : String(error));
    }
  });
  return out;
}

/** The rule name a decision on one card is planned and reported under. */
export function cardRuleName(index: number): string {
  return `${CARD_DECISION_NAME_PREFIX}${index}`;
}

/** The extraction with card decisions in place of those symbols' outcome, planned like a Tier-0 decision. */
export function withCardDecisions(extraction: ExtractionGraph, byCard: CompiledDecide["byCard"]): ExtractionGraph {
  if (!byCard.size) return extraction;
  return {
    ...extraction,
    symbols: extraction.symbols.map((s) => {
      const d = byCard.get(s.card.id);
      if (!d) return s;
      if (d.decision.kind === "suggestion") {
        // Taking the card's own suggestion: the agent's decision, with what the suggestion said.
        const suggested = suggestionFor(s);
        if (!suggested || suggested.as === "narrow") return s;
        const outcome = outcomeOfAccepted(suggested, d.rule, d.attributes);
        return {
          ...s,
          acceptedFrom: suggested.rule,
          tier0: outcome.kind === "decide" ? { ...outcome, ...(d.name ? { name: d.name } : {}), ...(d.description ? { description: d.description } : {}), ...(d.separate ? { separate: d.separate } : {}) } : outcome,
        };
      }
      const tier0: Tier0Outcome =
        d.decision.kind === "none"
          ? { kind: "reject", rule: d.rule, confidence: "high" }
          : {
              kind: "decide",
              layer: d.decision.layer,
              type: d.decision.type,
              ...(d.attributes ? { attributes: d.attributes } : {}),
              ...(d.name ? { name: d.name } : {}),
              ...(d.description ? { description: d.description } : {}),
              ...(d.element ? { element: { id: d.element.id, name: d.element.name } } : {}),
              ...(d.separate ? { separate: d.separate } : {}),
              rule: d.rule,
              confidence: "high",
            };
      return { ...s, tier0 };
    }),
  };
}

/** How many symbols a sample names. */
export const SAMPLE_SIZE = 5;

/** What a rule decided in a plan, as the response reports it. */
export interface RuleReport {
  rule: string;
  as: string;
  /** Symbols it said are not elements. */
  notElements: number;
  /** Elements it adds. */
  staged: number;
  /** Elements the model already has that it updates. */
  updated?: number;
  /** Relationships it kept from being staged. */
  relationships?: number;
  /** With a since run: symbols a typed rule covers that the range did not change. */
  untouched?: number;
  /** Of its notElements, symbols Tier 0 (or the node mapping) had decided as elements, or rejected, that this rule overrode. */
  overrodeTier0?: { decided: number; rejected: number; types?: Record<string, number> };
  /** The first few it decided: symbols as file#symbol, staged elements as ids. */
  sample: string[];
  /** How many the sample is taken from. */
  sampleOf: number;
  /**
   * Where the rule lives (#1940): `rules-file` is in documentation-robotics/extraction-rules.yaml (commit it), `this-run` was
   * applied to this run only (a none item is also recorded for this worktree, not in git), `would-save` is a
   * kept item a preview would write.
   */
  saved?: RuleSaved;
}

/** Where a rule lives: see {@link RuleReport.saved}. */
export type RuleSaved = "rules-file" | "this-run" | "would-save";

/** What `saved` means, said once beside the rules it labels. */
export const RULE_SAVED_NOTE =
  "saved: rules-file is in the project's rules file (committed with the code, applied by every later run and checkout); this-run was applied to this run only " +
  "(a none item is also recorded for this worktree, which git does not hold); would-save is a kept item a preview would write. A decide item with keep: true saves its rule.";

/** A rule's part of a plan as a report line: every rule gets one, one that decided nothing included (with 0s). */
export function ruleReport(
  rule: ProjectRule,
  plan: Pick<ElementPlan, "byRule">,
  untouched: ReadonlyMap<string, number>,
  relationships: ReadonlyMap<string, string[]>,
  sampleSize = SAMPLE_SIZE,
  overrode?: ReadonlyMap<string, { decided: number; rejected: number; types?: Record<string, number> }>
): RuleReport {
  const decided = plan.byRule.get(rule.name);
  const rels = relationships.get(rule.name) ?? [];
  const left = untouched.get(rule.name) ?? 0;
  const none = decided?.none ?? [];
  const staged = decided?.staged ?? [];
  const updated = decided?.updated ?? [];

  const all = [...staged, ...updated.map((id) => `${id} (update)`), ...none.map((n) => `${n.file ?? ""}#${n.symbol}`), ...rels];
  return {
    rule: rule.name,
    as: rule.as,
    notElements: none.length,
    staged: staged.length,
    ...(updated.length ? { updated: updated.length } : {}),
    ...(rels.length ? { relationships: rels.length } : {}),
    ...(left ? { untouched: left } : {}),
    ...(overrode?.get(rule.name) ? { overrodeTier0: overrode.get(rule.name)! } : {}),
    sample: all.slice(0, sampleSize),
    sampleOf: all.length,
  };
}

/** `type: n` for the first few types, largest first, and how many more. */
function typeCounts(types: Record<string, number> | undefined): string {
  const entries = Object.entries(types ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = entries.slice(0, 3).map(([t, n]) => `${t}: ${n}`);
  return entries.length > 3 ? `${shown.join(", ")}, and ${entries.length - 3} more type(s)` : shown.join(", ");
}

/**
 * The run's top-level notes about what a rule overrode (#1424, reworked for #1492): Tier 0 and the node
 * mapping only suggest, so a `none` rule always decides, and it says how many suggested elements it
 * took. Said where the answer starts, never only as a nested count, so the agent can check the rule
 * covers what it meant to.
 */
export function ruleWarnings(reports: readonly RuleReport[], preview: boolean): string[] {
  const out: string[] = [];
  for (const r of reports) {
    if (r.as !== "none" && (r.overrodeTier0?.decided || r.overrodeTier0?.rejected)) {
      const o = r.overrodeTier0;
      out.push(
        `Rule '${r.rule}' decided ${r.as} for ${o.decided + o.rejected} symbol(s) that Tier 0 or the node mapping suggested otherwise` +
          `${o.decided ? ` (${o.decided} as another type: ${typeCounts(o.types)})` : ""}${o.rejected ? `${o.decided ? ", " : " ("}${o.rejected} as not elements` : ""}${o.decided || o.rejected ? ")" : ""}. ` +
          "Check the rule's where covers only what you meant."
      );
      continue;
    }
    if (r.overrodeTier0?.decided) {
      out.push(
        `Rule '${r.rule}' decided ${r.overrodeTier0.decided} symbol(s) are not elements that Tier 0 or the node mapping suggested as elements (${typeCounts(r.overrodeTier0.types)}): ` +
          `they ${preview ? "would not be" : "are not"} staged. Check the rule's where covers only what you meant.`
      );
    }
  }
  return out;
}
