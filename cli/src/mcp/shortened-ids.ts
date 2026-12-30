/**
 * A name too long for an id is stored under a shortened one (utils/id-generator.ts, rule 5), so the id
 * an agent derives from the name it sent is not the element's (#2248). Every MCP call reads that
 * untruncated id as the stored one: in its arguments (mcp/tool-registry.ts) and in a batch file
 * (mcp/batch-file.ts). The hash is of the whole slug, so the shortened id is the one element the
 * untruncated id can mean. An untruncated id the model itself holds (an older release cut nothing)
 * stays as sent.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { ChangesetGraph } from "../core/changeset-graph.js";
import { StagingAreaManager } from "../core/staging-area.js";
import { shortenedElementId } from "../utils/id-generator.js";
import { loadModel } from "./tools/shared.js";

/** Arguments that hold content or free text, never a reference to an element. */
const CONTENT_ARGUMENTS = new Set([
  "name",
  "newName",
  "newId",
  "description",
  "descriptionPatch",
  "intent",
  "attributes",
  "attributePatch",
  "properties",
  "reason",
  "note",
  "text",
  "body",
  "comment",
  "query",
  "cypher",
  "file",
  "rootPath",
  "sourceFile",
  "sourceSymbol",
  "source_reference",
]);

/** The arguments that name the changesets a call reads, beside the active one. */
const CHANGESET_ARGUMENTS = ["changeset", "changesetId", "changesets", "against"];

/** How many ids the answer's note names; the rest are counted. */
const IDS_NOTED = 5;

/** A place in the arguments holding a reference: a plain id, or a link's `source::predicate::target`. */
interface Reference {
  holder: Record<string, unknown> | unknown[];
  key: string | number;
  value: string;
}

const partsOf = (value: string) => value.split("::");

function referencesIn(value: unknown, found: Reference[]): void {
  if (!value || typeof value !== "object") return;
  const holder = value as Record<string, unknown> | unknown[];
  for (const [key, item] of Array.isArray(holder) ? holder.entries() : Object.entries(holder)) {
    if (typeof key === "string" && CONTENT_ARGUMENTS.has(key)) continue;
    if (typeof item !== "string") referencesIn(item, found);
    else if (partsOf(item).some((part) => shortenedElementId(part))) found.push({ holder, key, value: item });
  }
}

/** Whether the model, the active changeset or a changeset the call names holds an element. */
async function elementLookup(
  rootPath: string | undefined,
  named: string[]
): Promise<(id: string) => Promise<boolean>> {
  const model = await loadModel(rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  const changesets = [await manager.getActive()];
  for (const name of named) changesets.push(await manager.resolve(name));
  const graphs: ChangesetGraph[] = [];
  for (const changeset of changesets) {
    if (changeset) graphs.push(await ChangesetGraph.build(model, changeset));
  }
  return async (id) =>
    graphs.some((graph) => graph.getElement(id) !== undefined) ||
    (await model.getLayer(id.split(".")[0]))?.getElement(id) !== undefined;
}

function namedChangesets(args: Record<string, unknown>): string[] {
  return CHANGESET_ARGUMENTS.flatMap((argument) => [args[argument]].flat()).filter(
    (name): name is string => typeof name === "string"
  );
}

const callNotes = new AsyncLocalStorage<string[]>();

/** Runs a tool call, collecting into `notes` what it has to tell the caller beside its answer (addCallNote). */
export function collectingCallNotes<T>(notes: string[], run: () => T): T {
  return callNotes.run(notes, run);
}

/** Tells the caller of the running tool call something beside its answer, once. */
export function addCallNote(note: string): void {
  const notes = callNotes.getStore();
  if (notes && !notes.includes(note)) notes.push(note);
}

/**
 * Rewrites, in place, each untruncated id `args` holds as the stored id, and returns what to tell the
 * caller. Nothing is read unless an argument holds an id too long to be one. `changesets` are the
 * changesets the call reads, when `args` does not name them itself.
 */
export async function acceptShortenedIds(
  args: unknown,
  rootPath: string | undefined,
  changesets?: string[]
): Promise<string[]> {
  const references: Reference[] = [];
  referencesIn(args, references);
  if (references.length === 0) return [];
  let holds: (id: string) => Promise<boolean>;
  try {
    holds = await elementLookup(rootPath, changesets ?? namedChangesets(args as Record<string, unknown>));
  } catch {
    // No model or changeset to read: the arguments stay as sent, and the tool says what is wrong.
    return [];
  }
  const read = new Map<string, string>();
  for (const { holder, key, value } of references) {
    const stored: string[] = [];
    for (const part of partsOf(value)) {
      const shortened = shortenedElementId(part);
      const meant = shortened && !(await holds(part)) && (await holds(shortened)) ? shortened : part;
      if (meant !== part) read.set(part, meant);
      stored.push(meant);
    }
    (holder as Record<string | number, unknown>)[key] = stored.join("::");
  }
  const notes = [...read].slice(0, IDS_NOTED).map(
    ([sent, stored]) => `${sent} was read as ${stored}, the id its long name is stored under.`
  );
  if (read.size > IDS_NOTED) notes.push(`${read.size - IDS_NOTED} more long ids were read the same way.`);
  return notes;
}

/** {@link acceptShortenedIds} for what a batch file holds: the notes go to the call that is running. */
export async function acceptShortenedIdsInFile(
  contents: unknown,
  rootPath: string | undefined,
  changeset?: string
): Promise<void> {
  const notes = await acceptShortenedIds(contents, rootPath, changeset === undefined ? [] : [changeset]);
  notes.forEach(addCallNote);
}
