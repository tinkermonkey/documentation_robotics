/**
 * Every dr MCP tool keeps the tool contract (#2460), walking the registry (tool-registry.ts
 * registeredTools):
 *
 * 1. **Shared names.** An argument named for a shared concept (argument-vocabulary.ts
 *    ARGUMENT_CONCEPTS: changeset, id, base, detail, sections, limit, since, files) is built from the
 *    concept's fragment, and a fragment-built argument is named for its concept; each of the concept's
 *    other names is read as the tool's argument. A tool that takes a concept under a name the
 *    vocabulary doesn't list (CONCEPT_ALIASES: `verbose` for a detail level) also takes the shared one.
 *    A tool-local meaning of a shared name is listed by name in OWN_MEANINGS.
 * 2. **Every list answers.** Every `list` and `sections` value a schema offers answers on the empty
 *    fixture (contract/empty-fixture.ts), where every list is empty: no error, a list empty with
 *    `total: 0`, and no "no such list".
 * 3. **Every hint is a call that works.** Every call an answer names (contract/hints.ts) parses
 *    against the named tool's registered input schema: here on the empty fixture, through every
 *    contract call (most refuse there: their refusals are checked) and the list calls; on the large
 *    fixture in tool-size-budget.test.ts, which weighs the same answers.
 * 4. **Every refusal of an argument names what the tool takes (#2586).** A call that sends an argument
 *    the tool doesn't take, at the top level or inside one of the strict objects its arguments carry
 *    (an `elements[]` item, `against`), is refused naming that argument and every argument that
 *    object does take, and one that sends a near-miss of one of them names the one meant.
 *
 * 5. **Every refusal of input is the shared error shape (#2590).** A call a tool refuses on its input
 *    (an argument it doesn't take, a wrong type, a missing required argument, a bad key inside one of
 *    its strict objects) is answered, through a real server, as every other refusal is: an `isError`
 *    result whose text is `{error, category: "user", suggestions}`, the suggestions carrying every
 *    argument the tool takes (and the nearest match for a near-miss), never the MCP SDK's
 *    `Input validation error` text. A call with no `arguments` at all is read as one with none.
 *
 * A tool that can't pass yet is named in contract/contract-gaps.ts CONTRACT_GAPS with the issue that
 * fixes it; a failure names the tool and the argument or hint.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpToolRegistry, registeredInputSchema, registeredTools } from "../../../src/mcp/tool-registry.js";
import { ARGUMENT_CONCEPTS, conceptOf, conceptTarget, vocabularyArgumentOf, type VocabularyArgument } from "../../../src/mcp/argument-vocabulary.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { CONTRACT_GAPS, staleGaps, unallowed, type ContractFailure } from "./contract/contract-gaps.js";
import { emptyCode, emptyFixture, type EmptyFixture } from "./contract/empty-fixture.js";
import { hintFailures, hintProblem, hintsIn, repeatFailures } from "./contract/hints.js";
import { CONTRACT_CALLS, callName, contractHandlers, initFolder, parsedArguments, type CallState } from "./contract/tool-calls.js";

const SLOW = 120_000;
const tools = new Map(registeredTools().map((tool) => [tool.name, tool]));

// ------------------------------------------------------------------------------------------------
// 1. Shared names

/**
 * A shared name a tool takes with a meaning of its own, by `<tool>.<argument>`, with why. Not a gap:
 * the decision that kept it (0.24.0 tool contract shape) or the vocabulary's own note says so.
 */
export const OWN_MEANINGS: Record<string, string> = {
  "changeset_merge.base": "the merge base's git ref (decision 0.24.0 tool contract shape, addendum 2026-12-22)",
  "changeset_brief.since": "a revision of the brief (argument-vocabulary.ts: not a git ref)",
  "codebase_extract.files": "narrows a re-run to files (argument-vocabulary.ts: not the shared files filter)",
  "codebase_extract.pageSize": "the cards' page size, beside limit for its lists (strict-schema.ts ARGUMENT_SYNONYMS)",
  "changeset_adopt_unplanned.files": "the as-built elements' source files to adopt, a list of paths",
  "codebase_tests.files": "the test files to read, a list of paths",
};

/**
 * Names that carry a shared concept but are not among its names in the vocabulary: a tool that takes
 * one must also take the concept's shared argument (an older name can stay beside it).
 */
const CONCEPT_ALIASES: Record<string, VocabularyArgument> = {
  verbose: "detail",
  maxElements: "limit",
};

/**
 * A shared name a tool reads as another of its arguments, or not at all, by `<tool>.<name>`, with why
 * (strict-schema.ts ARGUMENT_SYNONYMS).
 */
const SYNONYMS_OF_ITS_OWN: Record<string, string> = {
  "viewer_link.id": "its target is an element, a changeset or an annotation: id names none of them on its own",
};

/** A value `schema` takes, to send under a synonym: the first that parses. */
function sampleFor(schema: z.ZodType): unknown {
  const def = schema._zod.def as { type: string; innerType?: z.ZodType; element?: z.ZodType; entries?: Record<string, string> };
  if (def.type === "optional" || def.type === "default" || def.type === "nullable") return sampleFor(def.innerType!);
  if (def.type === "enum") return Object.values(def.entries!)[0];
  if (def.type === "array" && def.element) return [sampleFor(def.element)];
  return ["changeset-x", 3, true, ["x"]].find((value) => schema.safeParse(value).success);
}

function nameFailures(): ContractFailure[] {
  const failures: ContractFailure[] = [];
  for (const tool of registeredTools()) {
    const shape = tool.inputSchema as Record<string, z.ZodType>;
    const accepted = [...Object.keys(shape), "rootPath"];
    const fail = (detail: string) => failures.push({ key: `names ${tool.name}`, detail: `${tool.name}: ${detail}` });
    const taken = new Set<VocabularyArgument>();
    for (const [name, schema] of Object.entries(shape)) {
      const concept = conceptOf(name);
      const fragment = vocabularyArgumentOf(schema);
      if (fragment) taken.add(fragment);
      if (`${tool.name}.${name}` in OWN_MEANINGS) continue;
      if (concept && fragment !== concept)
        fail(`'${name}' is the shared ${concept} argument's name but is not built from its fragment (argument-vocabulary.ts)`);
      if (fragment && concept !== fragment) fail(`'${name}' is built as the shared ${fragment} argument but is not one of its names (${ARGUMENT_CONCEPTS[fragment].names.join(", ")})`);
    }
    for (const [name, concept] of Object.entries(CONCEPT_ALIASES)) {
      if (name in shape && !(`${tool.name}.${name}` in OWN_MEANINGS) && !taken.has(concept))
        fail(`takes '${name}' for the ${concept} concept but not the shared '${concept}' argument`);
    }
    // Every other name of a concept the tool takes is read as its argument.
    const schema = registeredInputSchema(tool.name, tool.inputSchema);
    for (const concept of taken) {
      for (const synonym of ARGUMENT_CONCEPTS[concept].names) {
        if (accepted.includes(synonym) || `${tool.name}.${synonym}` in SYNONYMS_OF_ITS_OWN) continue;
        const to = conceptTarget(synonym, accepted);
        if (!to) {
          fail(`the synonym '${synonym}' of ${concept} is read as no argument`);
          continue;
        }
        const value = sampleFor(shape[to]);
        const sent = concept === "sections" && synonym === "section" && Array.isArray(value) ? value[0] : value;
        const result = schema.safeParse({ [synonym]: sent });
        const refused = result.success ? [] : result.error.issues.filter((issue) => issue.code === "unrecognized_keys" || issue.path[0] === to);
        if (refused.length > 0) fail(`the synonym '${synonym}' of ${concept} is refused: ${refused.map((issue) => issue.message).join("; ")}`);
        // Read as an argument of the concept: the shared one, or the tool's own (codebase_extract's pageSize for maxResults).
        else if (result.success && (synonym in (result.data as object) || !Object.keys(result.data as object).some((key) => conceptOf(key) === concept)))
          fail(`the synonym '${synonym}' of ${concept} is not read as '${to}'`);
      }
    }
  }
  return failures;
}

// ------------------------------------------------------------------------------------------------
// 4. Refusals of arguments a tool doesn't take

const STRANGER = "zzUnknownArgument";

type SchemaDef = { type: string; innerType?: z.ZodType; element?: z.ZodType; options?: z.ZodType[]; shape?: Record<string, z.ZodType>; catchall?: unknown };

/** The objects inside a tool's arguments that take a fixed set of keys: lists' items, unions' forms, nested objects, each with where it is. */
function objectsIn(schema: z.ZodType, where: string, found: Array<{ where: string; schema: z.ZodType; keys: string[]; strict: boolean }> = []) {
  const def = schema._zod.def as SchemaDef;
  if (def.type === "optional" || def.type === "default" || def.type === "nullable") objectsIn(def.innerType!, where, found);
  else if (def.type === "array") objectsIn(def.element!, `${where}[]`, found);
  else if (def.type === "union") for (const option of def.options!) objectsIn(option, where, found);
  else if (def.type === "object") {
    found.push({ where, schema, keys: Object.keys(def.shape!), strict: def.catchall !== undefined });
    for (const [key, value] of Object.entries(def.shape!)) objectsIn(value, `${where}.${key}`, found);
  }
  return found;
}

/** A near-miss of `name`: two neighbouring letters swapped, which the refusal reads as one edit away. */
function typoOf(name: string): string {
  return `${name[0]}${name[2]}${name[1]}${name.slice(3)}`;
}

/** What the refusal of `schema` for `input` says, or "" when it refuses nothing. */
function refusalOf(schema: z.ZodType, input: Record<string, unknown>): string {
  const result = schema.safeParse(input);
  if (result.success) return "";
  return result.error.issues.filter((issue) => issue.code === "unrecognized_keys").map((issue) => issue.message).join("; ");
}

function refusalFailures(): ContractFailure[] {
  const failures: ContractFailure[] = [];
  for (const tool of registeredTools()) {
    const fail = (detail: string) => failures.push({ key: `refusals ${tool.name}`, detail: `${tool.name}: ${detail}` });
    const registered = registeredInputSchema(tool.name, tool.inputSchema);
    const accepted = Object.keys((registered._zod.def as SchemaDef).shape!);
    const named = (message: string, keys: string[], what: string) => {
      if (!message.includes(`doesn't take '${STRANGER}'`)) fail(`${what} sent '${STRANGER}' and the refusal does not name it: ${message || "(not refused)"}`);
      const missing = keys.filter((key) => !message.includes(key));
      if (missing.length > 0) fail(`${what} refused '${STRANGER}' without naming what it takes: missing ${missing.join(", ")} in: ${message}`);
    };
    named(refusalOf(registered, { [STRANGER]: 1 }), accepted, "the call");
    // A near-miss of one of the tool's own names (not one a synonym or concept reads as another argument) says which it meant.
    const near = accepted.find((name) => name.length >= 5 && !conceptOf(typoOf(name)) && typoOf(name) !== name);
    if (near) {
      const message = refusalOf(registered, { [typoOf(near)]: 1 });
      if (!message.includes(`'${near}'`)) fail(`'${typoOf(near)}' was sent for '${near}' and the refusal does not name it: ${message || "(not refused)"}`);
    }
    for (const object of objectsIn(registered, tool.name).slice(1)) {
      if (!object.strict) {
        fail(`${object.where.slice(tool.name.length + 1)} takes any key: an argument it doesn't take is dropped, not refused`);
        continue;
      }
      named(refusalOf(object.schema, { [STRANGER]: 1 }), object.keys, object.where.slice(tool.name.length + 1));
    }
  }
  return failures;
}

// ------------------------------------------------------------------------------------------------
// 5. The shape of a refusal (#2590)

/** The args that send STRANGER inside the strict object `where` names (`tool.elements[]`, `tool.against`). */
function strangerAt(toolName: string, where: string): Record<string, unknown> {
  let value: unknown = { [STRANGER]: 1 };
  for (const part of where.slice(toolName.length + 1).split(".").reverse()) {
    value = part.endsWith("[]") ? { [part.slice(0, -2)]: [value] } : { [part]: value };
  }
  return value as Record<string, unknown>;
}

/** Every tool's refusals of input, through a real server, as the shared error shape. */
async function refusalShapeFailures(): Promise<ContractFailure[]> {
  const failures: ContractFailure[] = [];
  const server = new McpServer({ name: "dr-contract", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "contract", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    for (const tool of registeredTools()) {
      const fail = (detail: string) => failures.push({ key: `shapes ${tool.name}`, detail: `${tool.name}: ${detail}` });
      const registered = registeredInputSchema(tool.name, tool.inputSchema);
      const accepted = Object.keys((registered._zod.def as SchemaDef).shape!);
      /** Sends `args`, checks the answer is the shared error shape, and returns it. */
      const refused = async (what: string, args: Record<string, unknown> | undefined) => {
        const result = await client.callTool({ name: tool.name, arguments: args });
        const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
        if (!result.isError) return fail(`${what} was not refused: ${text.slice(0, 120)}`);
        if (/Input validation error|MCP error/.test(text)) return fail(`${what} was answered with the SDK's validation text, not the shared error shape: ${text.slice(0, 160)}`);
        let body: { error?: unknown; category?: unknown; suggestions?: unknown };
        try {
          body = JSON.parse(text);
        } catch {
          return fail(`${what} was answered with text that is not the shared error shape (JSON with error, category, suggestions): ${text.slice(0, 160)}`);
        }
        if (typeof body.error !== "string" || body.error === "") fail(`${what}: the answer has no error sentence`);
        if (body.category !== "user") fail(`${what}: the answer's category is ${JSON.stringify(body.category)}, not "user"`);
        const suggestions = body.suggestions;
        if (!Array.isArray(suggestions) || suggestions.length === 0 || !suggestions.every((item) => typeof item === "string")) {
          fail(`${what}: the answer has no suggestions (a list of strings)`);
        } else if (!suggestions.some((item) => item.startsWith(`${tool.name} takes: `) && accepted.every((name) => item.includes(name)))) {
          fail(`${what}: the suggestions do not carry every argument the tool takes (${accepted.join(", ")}): ${JSON.stringify(suggestions)}`);
        }
        return body as { error: string; suggestions: string[] };
      };

      const stranger = await refused("an argument it doesn't take", { [STRANGER]: 1 });
      if (stranger && !stranger.error.includes(STRANGER)) fail(`the error does not name '${STRANGER}': ${stranger.error}`);
      // A near-miss of one of its own names: the nearest match is a suggestion of its own.
      const near = accepted.find((name) => name.length >= 5 && !conceptOf(typoOf(name)) && typoOf(name) !== name);
      if (near) {
        const typo = await refused(`'${typoOf(near)}'`, { [typoOf(near)]: 1 });
        if (typo && !typo.suggestions.some((item) => item.startsWith("Did you mean") && item.includes(`'${near}'`))) {
          fail(`'${typoOf(near)}' was sent for '${near}' and no suggestion says "Did you mean '${near}'": ${JSON.stringify(typo.suggestions)}`);
        }
      }
      // A wrong type: the first argument that refuses an object it can't hold.
      const wrong = accepted.find((name) => !registered.safeParse({ [name]: { zzWrongType: true } }).success);
      if (wrong) {
        const body = await refused(`a wrong type for '${wrong}'`, { [wrong]: { zzWrongType: true } });
        if (body && !body.error.includes(wrong)) fail(`a wrong type for '${wrong}' was refused without naming it: ${body.error}`);
      }
      // A missing required argument, and a call with no arguments at all.
      const required = accepted.filter((name) => !z.safeParse((registered._zod.def as SchemaDef).shape![name], undefined).success);
      if (required.length > 0) {
        const body = await refused(`a call without '${required[0]}'`, {});
        if (body && !body.error.includes(required[0])) fail(`a call without '${required[0]}' was refused without naming it: ${body.error}`);
        await refused("a call with no arguments at all", undefined);
      } else if (!registered.safeParse(undefined).success) {
        fail("a call with no arguments at all is refused although the tool needs none");
      }
      // A key a strict object inside its arguments doesn't take.
      for (const object of objectsIn(registered, tool.name).slice(1)) {
        if (!object.strict) continue;
        const body = await refused(`${object.where.slice(tool.name.length + 1)} sent '${STRANGER}'`, strangerAt(tool.name, object.where));
        if (body && !body.error.includes(STRANGER)) fail(`${object.where.slice(tool.name.length + 1)} sent '${STRANGER}' and the error does not name it: ${body.error}`);
      }
    }
  } finally {
    await client.close();
  }
  return failures;
}

// ------------------------------------------------------------------------------------------------
// 2 and 3: the empty fixture

/** The values of an enum argument (`list`) or of a list of an enum (`sections`), or none. */
function enumValues(schema: z.ZodType | undefined): string[] {
  let current: z.ZodType | undefined = schema;
  for (let depth = 0; current && depth < 6; depth++) {
    const def = current._zod.def as { type: string; innerType?: z.ZodType; element?: z.ZodType; entries?: Record<string, string> };
    if (def.type === "enum") return Object.values(def.entries!);
    current = def.type === "array" ? def.element : def.innerType;
  }
  return [];
}

/** What a list call needs beside its list: the tools whose lists read a changeset or an element. */
interface ListCall {
  tool: string;
  argument: "list" | "sections";
  value: string;
  /** The rest of the call: what the tool needs to read the list at all. */
  args: Record<string, unknown>;
  /** Arguments of the call's other form, whose own sections the first form refuses (changeset_verify against the code). */
  otherForm?: Record<string, unknown>;
}

/** Text an answer must never carry for a list it offers. */
const NO_SUCH_LIST = /\b(no such (list|section)|has no (list|section)|(isn't|is not|not) a (list|section)|unknown (list|section))\b/i;

/** The lists and sections answers with nothing in them: empty, with `total: 0`. */
function listProblem(call: ListCall, text: string, isError: boolean): string | undefined {
  if (isError) return `refused: ${text.slice(0, 300)}`;
  if (NO_SUCH_LIST.test(text)) return `says it has no such list: ${text.slice(0, 300)}`;
  if (call.argument !== "list") return undefined;
  const answer = JSON.parse(text);
  const totals: number[] = [];
  const walk = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach(walk);
    for (const [key, child] of Object.entries(value)) {
      if (key === "total" && typeof child === "number") totals.push(child);
      else walk(child);
    }
  };
  walk(answer);
  if (!totals.includes(0)) return `no total: 0 in ${text.slice(0, 300)}`;
  const items = answer.items;
  if (Array.isArray(items) && items.length > 0) return `${items.length} items on an empty model: ${JSON.stringify(items).slice(0, 200)}`;
  return undefined;
}

let fixture: EmptyFixture;
let init: Awaited<ReturnType<typeof initFolder>>;
const listFailures: ContractFailure[] = [];
const hintFails: ContractFailure[] = [];
const listCalls: ListCall[] = [];
/** Hints read on the empty fixture: a run that finds none checks nothing. */
let hintsRead = 0;

beforeAll(async () => {
  fixture = await emptyFixture();
  init = await initFolder();
  const handlers = contractHandlers(fixture, emptyCode(fixture));
  const call = async (tool: string, args: Record<string, unknown>) => {
    clearModelCache();
    const result = await handlers.get(tool)!(parsedArguments(tools.get(tool)!, args));
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return { text, isError: result.isError === true };
  };
  const root = fixture.root;
  const readList = async (listCall: ListCall) => {
    listCalls.push(listCall);
    const send = (args: Record<string, unknown>) =>
      call(listCall.tool, { ...args, rootPath: root, [listCall.argument]: listCall.argument === "list" ? listCall.value : [listCall.value] });
    let { text, isError } = await send(listCall.args);
    // A section of another form of the call (changeset_verify's against: {code: true} sections) answers in that form.
    if (isError && listCall.otherForm && /takes sections/.test(text)) ({ text, isError } = await send({ ...listCall.args, ...listCall.otherForm }));
    const name = `${listCall.tool} ${listCall.argument}: ${listCall.value}`;
    const problem = listProblem(listCall, text, isError);
    if (problem) listFailures.push({ key: `lists ${listCall.tool}`, detail: `${name}: ${problem}` });
    hintsRead += hintsIn(text).length;
    hintFails.push(...hintFailures(name, text));
    hintFails.push(...repeatFailures(name, { ...listCall.args, rootPath: root, [listCall.argument]: listCall.argument === "list" ? listCall.value : [listCall.value] }, text));
  };
  const listsOf = (tool: string, args: Record<string, unknown>, otherForm?: Record<string, unknown>): ListCall[] =>
    (["list", "sections"] as const).flatMap((argument) =>
      enumValues(tools.get(tool)!.inputSchema[argument] as z.ZodType | undefined).map((value) => ({ tool, argument, value, args, otherForm }))
    );

  // The empty model, no changeset: every list of the tools that read the model or the code, codebase_extract's
  // before any run, and after a run that read no code.
  for (const listCall of [...listsOf("project_status", {}), ...listsOf("codebase_verify", {})]) await readList(listCall);
  // Before any run in the checkout (#2581): each list answers, or is an error naming the exact call that makes a run. Nothing is run first.
  for (const listCall of listsOf("codebase_extract", {})) {
    const args = listCall.value === "ruleDecided" ? { rule: "decided-nothing" } : {};
    const { text, isError } = await call("codebase_extract", { ...args, rootPath: root, list: listCall.value });
    const name = `codebase_extract list: ${listCall.value} (no run yet)`;
    hintsRead += hintsIn(text).length;
    hintFails.push(...hintFailures(name, text));
    hintFails.push(...repeatFailures(name, { ...args, rootPath: root, list: listCall.value }, text));
    if (isError) {
      if (!/codebase_extract with [^"]*since:/.test(text) || !/codebase_extract with no page, view or list/.test(text))
        listFailures.push({ key: "lists codebase_extract", detail: `${name}: an error that does not name the codebase_extract calls that make a run: ${text.slice(0, 300)}` });
    } else {
      const problem = listProblem({ ...listCall, args }, text, false);
      if (problem) listFailures.push({ key: "lists codebase_extract", detail: `${name}: ${problem}` });
    }
  }
  const run = await call("codebase_extract", { rootPath: root, since: "main" });
  hintFails.push(...hintFailures("codebase_extract (empty run)", run.text));
  if (run.isError) listFailures.push({ key: "lists codebase_extract", detail: `codebase_extract since: "main" on the empty model: ${run.text.slice(0, 300)}` });
  for (const listCall of listsOf("codebase_extract", { since: "main" }))
    // ruleDecided reads one rule's decisions: a rule that decided nothing.
    await readList(listCall.value === "ruleDecided" ? { ...listCall, args: { ...listCall.args, rule: "decided-nothing" } } : listCall);

  // An empty plan and an empty as-built record beside it: the changeset lists.
  await call("changeset_create", { rootPath: root, name: "empty-as-built", activate: false });
  await call("changeset_create", { rootPath: root, name: "empty-plan" });
  for (const listCall of [
    ...listsOf("changeset_brief", { changeset: "empty-plan" }),
    ...listsOf("changeset_impact", { changeset: "empty-plan" }),
    ...listsOf("changeset_verify", { changeset: "empty-plan", against: "empty-as-built" }, { against: { code: true } }),
  ])
    await readList(listCall);
  await call("changeset_deactivate", { rootPath: root });

  // One element with nothing around it: model_show's sections.
  await call("model_add", { rootPath: root, layer: "motivation", type: "goal", name: "Lonely goal", attributes: { priority: "high" } });
  for (const listCall of listsOf("model_show", { id: "motivation.goal.lonely-goal" })) await readList(listCall);

  // Every contract call on the empty fixture: most are refused here, and a refusal's hints count too.
  clearModelCache();
  const state: CallState = { initRoot: init.dir };
  for (const contractCall of CONTRACT_CALLS) {
    const tool = tools.get(contractCall.tool)!;
    let text: string;
    try {
      clearModelCache();
      const result = await handlers.get(contractCall.tool)!(parsedArguments(tool, contractCall.args(fixture, state)));
      text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      if (!result.isError) {
        try {
          contractCall.after?.(JSON.parse(text), state);
        } catch {
          // An answer that isn't JSON leaves nothing for a later call.
        }
      }
    } catch (error) {
      text = String(error);
    }
    hintsRead += hintsIn(text).length;
    hintFails.push(...hintFailures(callName(contractCall), text));
  }
}, SLOW);

afterAll(async () => {
  clearModelCache();
  await fixture?.cleanup();
  await init?.cleanup();
});

describe("every dr MCP tool keeps the tool contract (#2460)", () => {
  it("takes the shared argument for each concept it takes, and reads the concept's other names", () => {
    const failures = nameFailures();
    expect(unallowed(failures)).toEqual([]);
    expect(staleGaps(failures, /^names /)).toEqual([]);
  });

  it("names only tool-local meanings of shared names that the tools still take", () => {
    expect(
      Object.keys(OWN_MEANINGS).filter((key) => {
        const [tool, argument] = key.split(".");
        return !(argument in (tools.get(tool)?.inputSchema ?? {}));
      })
    ).toEqual([]);
  });

  it("refuses an argument it doesn't take naming it and every argument it does take, at the top level and in its strict objects (#2586)", () => {
    const failures = refusalFailures();
    expect(unallowed(failures)).toEqual([]);
    expect(staleGaps(failures, /^refusals /)).toEqual([]);
  });

  it("answers a refusal of input as the shared error shape, through a real server, for every tool (#2590)", async () => {
    const failures = await refusalShapeFailures();
    expect(unallowed(failures)).toEqual([]);
    expect(staleGaps(failures, /^shapes /)).toEqual([]);
  }, SLOW);

  it("answers every list and sections value a schema offers on an empty model, empty with total 0", () => {
    // Every tool with a list or sections argument is read here.
    const offering = registeredTools()
      .filter((tool) => enumValues(tool.inputSchema.list as z.ZodType).length + enumValues(tool.inputSchema.sections as z.ZodType).length > 0)
      .map((tool) => tool.name);
    expect(offering.filter((name) => !listCalls.some((call) => call.tool === name))).toEqual([]);
    expect(unallowed(listFailures)).toEqual([]);
    expect(staleGaps(listFailures, /^lists /)).toEqual([]);
  });

  it("gives only hints their tool accepts, refusals included, on the empty model", () => {
    expect(hintsRead).toBeGreaterThan(0);
    expect(unallowed(hintFails)).toEqual([]);
    expect(staleGaps(hintFails, /^hints (?!.*\(large fixture\)$)/)).toEqual([]);
  });

  it("names an issue for every tool it lets off", () => {
    expect(Object.entries(CONTRACT_GAPS).filter(([key, gap]) => !/^(names|lists|hints|refusals|shapes) [a-z_0-9]+( \(large fixture\))?$/.test(key) || !(gap.issue > 0))).toEqual([]);
  });
});

describe("the hint reader finds the calls an answer names (#2460)", () => {
  it("reads a call object, a call in prose and a call written as an object", () => {
    const text = JSON.stringify({
      nextStep: { tool: "changeset_brief", args: { sections: ["changes"] } },
      more: 'project_status with list: "stagedChangesets", offset: 50 returns the rest; next page: model_search {"query":"x","offset":20}.',
    });
    const hints = hintsIn(text);
    expect(hints.map((hint) => [hint.tool, hint.args])).toEqual([
      ["changeset_brief", { sections: ["changes"] }],
      ["project_status", { list: "stagedChangesets", offset: 50 }],
      ["model_search", { query: "x", offset: 20 }],
    ]);
    expect(hints.map(hintProblem)).toEqual([undefined, undefined, undefined]);
  });

  it("fails a hint that names an argument its tool doesn't take, or a value it refuses, naming both", () => {
    const failures = hintFailures(
      "model_list",
      JSON.stringify({
        more: 'project_status with lists: "stagedChangesets" pages it; changeset_brief with sections: ["nothing"]; codebase_extract with limit: <count> is fine.',
      })
    );
    expect(failures.map((failure) => failure.key)).toEqual(["hints model_list", "hints model_list"]);
    expect(failures[0].detail).toContain("project_status");
    expect(failures[0].detail).toContain("lists");
    expect(failures[1].detail).toContain("changeset_brief");
    expect(failures[1].detail).toContain("nothing");
  });

  it("lets a step that points at a tool leave out what the agent supplies, but a ready call must parse whole (#2576)", () => {
    const pointing = hintsIn(
      JSON.stringify({
        nextStep: { tool: "changeset_create", then: { tool: "changeset_create", args: { name: 7 } }, also: { tool: "changeset_create", args: { nme: "x" } } },
      })
    );
    expect(pointing.map((hint) => hint.pointer)).toEqual([true, true, true]);
    expect(hintProblem(pointing[0])).toBeUndefined();
    expect(hintProblem(pointing[1])).toContain("name");
    expect(hintProblem(pointing[2])).toContain("nme");
    const [ready] = hintsIn(JSON.stringify({ takeBuilt: { tool: "changeset_create", args: {} } }));
    expect(ready.pointer).toBe(false);
    expect(hintProblem(ready)).toContain("name");
  });
});

describe("a hint moves on, and a key an answer hands out is taken back (#2595, #2596)", () => {
  it("fails a next-page hint that repeats the call that gave it (a limit: 0 page never moves on)", () => {
    const sent = { list: "suggestedLinks", limit: 0, rootPath: "/p" };
    const loop = 'Call codebase_extract with list: "suggestedLinks", limit: 0 and offset: 0 for the next ones.';
    const failures = repeatFailures("codebase_extract list: suggestedLinks", sent, JSON.stringify({ more: loop }));
    expect(failures.map((failure) => failure.key)).toEqual(["hints codebase_extract"]);
    expect(failures[0].detail).toContain("repeats the call that gave it");
    // A hint that moves the offset, or names a page size that lists, is a call that works; so is a hint to another tool.
    const moves = ['Call codebase_extract with list: "suggestedLinks", limit: 1 and offset: 1 for the next ones.', "codebase_extract with the same arguments and offset: 2", 'project_status with list: "stagedChangesets"'];
    for (const hint of moves) expect(repeatFailures("codebase_extract list: suggestedLinks", { ...sent, limit: 1 }, JSON.stringify({ more: hint })), hint).toEqual([]);
    expect(repeatFailures("codebase_extract list: suggestedLinks", { list: "suggestedLinks", limit: 1, offset: 0, rootPath: "/p" }, JSON.stringify({ more: moves[0] }))).toEqual([]);
    expect(repeatFailures("codebase_extract list: suggestedLinks", { list: "suggestedLinks", limit: 1, offset: 1, rootPath: "/p" }, JSON.stringify({ more: moves[0] }))).toHaveLength(1);
  });

  it("takes the key codebase_extract hands out wherever a call takes it back: a reject's relationship, clearRejected, acceptLinks and a linkFilter", () => {
    const tool = tools.get("codebase_extract")!;
    const schema = registeredInputSchema(tool.name, tool.inputSchema);
    const key = "application.applicationfunction.a::depends-on::application.applicationfunction.b";
    const object = { source: "application.applicationfunction.a", predicate: "depends-on", target: "application.applicationfunction.b" };
    const takes = (args: Record<string, unknown>) => schema.safeParse(args);
    for (const args of [
      { reject: [{ relationship: key, reason: "not in the code" }] },
      { reject: [{ relationship: object, reason: "not in the code" }] },
      { clearRejected: [key] },
      { acceptLinks: [{ keys: [key] }] },
      { acceptLinks: key },
      { list: "suggestedLinks", linkFilter: { keys: [key] } },
    ])
      expect(takes(args).success, JSON.stringify(args)).toBe(true);
    // A shape that is neither names both forms the relationship takes.
    for (const relationship of [7, { source: "a" }, ["a", "depends-on", "b"], { source: "a", predicate: "depends-on", target: "b", files: "x" }]) {
      const refused = takes({ reject: [{ relationship, reason: "x" }] });
      expect(refused.success, JSON.stringify(relationship)).toBe(false);
      const message = refused.error!.issues.map((issue) => issue.message).join("; ");
      expect(message, JSON.stringify(relationship)).toContain("source::predicate::target");
      expect(message, JSON.stringify(relationship)).toContain("{source, predicate, target}");
    }
  });
});
