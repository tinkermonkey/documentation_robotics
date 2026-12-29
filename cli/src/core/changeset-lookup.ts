/**
 * Which changeset an id or name means (#2738). A name is unique when a changeset is created or
 * renamed, but two branches that each made one, merged, leave two with one name. Whatever acts on a
 * changeset by name refuses then, and an id always works.
 */

import { CLIError, ErrorCategory } from "../utils/errors.js";
import type { Changeset } from "./changeset.js";

/** The changesets `ref` means: the one with that id, else every one with that name. */
export function changesetsNamed(all: ReadonlyArray<Changeset>, ref: string): Changeset[] {
  const byId = all.filter((c) => c.id === ref);
  return byId.length > 0 ? byId : all.filter((c) => c.name === ref);
}

/** The refusal of a name more than one changeset has, with each one's id and status. */
export class SharedChangesetNameError extends CLIError {
  constructor(
    name: string,
    matches: ReadonlyArray<Changeset>,
    /** What the call left undone, and how to say which one is meant. */
    outcome = "Pass the id of the one you mean; nothing was changed.",
    suggestions = [
      "Pass the id of the one you mean instead of the name",
      'To give one a name of its own, use the "changeset_update" MCP tool with its id as "changeset" and a new "name" (a landed one keeps its name)',
    ]
  ) {
    const choices = matches.map((c) => `${c.id} (${c.status})`).join(", ");
    super(`More than one changeset is named '${name}': ${choices}. ${outcome}`, ErrorCategory.USER, suggestions);
    this.name = "SharedChangesetNameError";
  }
}

/**
 * For a caller that goes on without the changeset when its name is shared: a rejection handler that
 * answers null then, and rethrows anything else.
 */
export function noneWhenShared(error: unknown): null {
  if (error instanceof SharedChangesetNameError) return null;
  throw error;
}

/**
 * The changesets as a report that tells them apart by name should show them: one whose name another
 * shares is labelled with its id too. A copy for reading only, never to be saved.
 */
export function withDistinctNames(changesets: ReadonlyArray<Changeset>): Changeset[] {
  const shared = new Set(changesets.map((c) => c.name).filter((name, i, names) => names.indexOf(name) !== i));
  return changesets.map((c) =>
    shared.has(c.name) ? (Object.assign(Object.create(Object.getPrototypeOf(c)), c, { name: `${c.name} (${c.id})` }) as Changeset) : c
  );
}
