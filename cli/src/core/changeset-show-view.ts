/**
 * One changeset as changeset_show answers it (#1257, #1294): its head, purpose and review, the
 * counts over all its changes per operation and per layer, and a page of the changes, narrowed by
 * layers, types and operations, as one line each (compact), one object each (summary) or whole
 * (full). `dr changeset show --json` returns the same object (#1219), so the CLI and the tool
 * answer alike.
 */

import type { Change, Changeset, StagedChange } from "./changeset.js";
import type { StagingAreaManager } from "./staging-area.js";
import {
  changeLine,
  countStagedChanges,
  summarizeChange,
  summarizeChangeset,
} from "./changeset-summary.js";
import { changesetRevision } from "./changeset-graph.js";
import { reviewForAgent } from "./changeset-review.js";
import { allowedActions } from "./changeset-purpose.js";
import { elementFilter, unknownFilterNote } from "./element-filter.js";
import { nextPageHint, pageOf } from "./paging.js";

/** Changes listed per page by default, per detail: about 20 KB of objects or snapshots, and compact lines within the 15 KB compact budget (#2461). */
export const SHOW_LIMITS = { compact: 75, summary: 100, full: 25, ids: 500 } as const;

/** The files an element change's snapshot is sourced to (its source reference's locations). */
function sourceFilesOf(change: Change | StagedChange): string[] {
  const snapshot = (change.after ?? change.before) as Record<string, unknown> | undefined;
  const ref = (snapshot?.source_reference ?? snapshot?.sourceReference) as { locations?: Array<{ file?: unknown }> } | undefined;
  const files = (ref?.locations ?? []).map((l) => l.file).filter((f): f is string => typeof f === "string");
  return files;
}

/** Each layer's distinct elements and links by operation, counted as the totals are, in the order layers first appear. */
function countsByLayer(changes: ReadonlyArray<Change | StagedChange>): Record<string, Record<string, number>> {
  const layers = new Map<string, Array<Change | StagedChange>>();
  for (const change of changes) layers.set(change.layerName, [...(layers.get(change.layerName) ?? []), change]);
  return Object.fromEntries([...layers].map(([layer, own]) => [layer, countStagedChanges(own).byOperation]));
}

/**
 * What changesetShowView reads from a call: the detail, the filters and the page. The rest of the
 * call's arguments (the changeset, rootPath) are named again in the next-page hint.
 */
export interface ChangesetShowViewArgs {
  detail?: "compact" | "summary" | "full" | "ids";
  sourceFile?: string;
  layers?: string[];
  types?: string[];
  operations?: string[];
  limit?: number;
  offset?: number;
  [argument: string]: unknown;
}

/**
 * changeset_show's answer for one changeset, as an object: its head, purpose and review, the
 * counts over all its changes, and a page of them in the form `detail` asks for. `dr changeset
 * show --json` returns the same object (detail "summary", every change on one page), so the CLI
 * and the tool answer alike (#1219).
 */
export async function changesetShowView(
  manager: StagingAreaManager,
  changeset: Changeset,
  args: ChangesetShowViewArgs
): Promise<Record<string, unknown>> {
  // The reviewer's verdicts from the viewer: which changes to keep, drop, or ask about (with the
  // note), and whether each still applies to the change as staged now.
  const review = reviewForAgent(changeset, changeset.review);
  // What it is for (a verification record also names its plan and scope), and the moves it allows.
  const { purpose, verifies, scope } = await manager.purposeOf(changeset);
  const reviewFields = {
    // The revision every tool reports (changeset_brief, changeset_unstage): the last sequence number used.
    revision: changesetRevision(changeset),
    ...(changeset.origin ? { origin: changeset.origin } : {}),
    purpose,
    ...(verifies ? { verifies } : {}),
    ...(scope ? { scope } : {}),
    actions: allowedActions(purpose, changeset.status),
    ...(review ? { review } : {}),
    // A plan landed in parts says which (#2167): each part's committed changeset, when, and its size.
    ...(changeset.landed?.length
      ? {
          landedParts: changeset.landed.map((part) => ({
            changeset: part.changeset,
            at: part.at,
            elements: part.elements.length,
            relationships: part.relationships,
            ...(part.leftStaged ? { leftStaged: part.leftStaged } : {}),
          })),
        }
      : {}),
  };

  const detail = args.detail ?? "compact";
  // Every change with its summary, in sequence order; the filter reads the summary.
  const changes = changeset.changes as Array<Change | StagedChange>;
  const rows = changes
    .map((change, index) => ({ change, entry: summarizeChange(change, index) }))
    .sort((a, b) => a.entry.sequence - b.entry.sequence);
  const totals = summarizeChangeset(changes).totals;
  const byLayer = countsByLayer(changes);

  const filter = elementFilter({ layers: args.layers, types: args.types });
  const operations = args.operations?.length ? new Set<string>(args.operations) : undefined;
  const keepsEnd = (id: string | undefined) => id !== undefined && filter.keeps(id);
  const kept = rows.filter(({ entry }) => {
    if (operations && !operations.has(entry.operation)) return false;
    if (!filter.active) return true;
    if (entry.source !== undefined) return keepsEnd(entry.source) || keepsEnd(entry.target);
    const type = entry.elementType ?? entry.elementId?.split(".")[1] ?? "";
    return filter.keepsLayerType(entry.layer, type);
  });
  // sourceFile: only element changes whose snapshot is sourced to a file that is this path or under it.
  const sourceFile = args.sourceFile?.replace(/\/+$/, "");
  const inSourceFile = (change: Change | StagedChange) =>
    sourceFilesOf(change).some((f) => f === sourceFile || f.startsWith(`${sourceFile}/`));
  const bySource = sourceFile ? kept.filter((r) => inSourceFile(r.change)) : kept;
  const narrowed = filter.active || !!operations || !!sourceFile;

  const { items, page } = pageOf(bySource, { limit: args.limit, offset: args.offset }, SHOW_LIMITS[detail]);
  const notes: string[] = [];
  if (totals.stagedEntries !== undefined) {
    notes.push(
      `totals count each element and link once; changes lists the ${totals.stagedEntries} staged entries, more than that because ` +
        "one has several (an update and then a delete, a delete and then an add, or updates an older version stacked): the last " +
        "takes effect. The next model_update of an element folds its stacked updates."
    );
  }
  const unknown = unknownFilterNote(filter);
  if (unknown) notes.push(unknown);
  const next = nextPageHint("changeset_show", narrowed ? "matching changes" : "changes", page, { ...args });
  if (next) notes.push(next);
  if (detail === "ids") {
    notes.push(
      "ids lists the element ids the matching changes name (a relationship change names its source and target " +
        "instead, as source--predicate-->target), nothing else; detail: compact, summary or full gives each change."
    );
  }
  if (detail === "compact") {
    notes.push(
      'One line per change. detail: "summary" gives each as an object, detail: "full" with its before and after ' +
        "snapshots; layers, types and operations narrow the list. changeset_brief is the plan's spec, with connections."
    );
  }

  const head = {
    id: changeset.id,
    name: changeset.name,
    description: changeset.description,
    status: changeset.status,
    created: changeset.created,
    modified: changeset.modified,
  };
  const counts = {
    totals,
    byLayer,
    ...(narrowed
      ? { filter: { ...filter.applied, ...(operations ? { operations: [...operations] } : {}), ...(sourceFile ? { sourceFile } : {}) }, matched: bySource.length }
      : {}),
  };
  const tail = { page, ...(notes.length > 0 ? { more: notes.join(" ") } : {}) };

  if (detail === "full") {
    return {
      ...head,
      baseSnapshot: changeset.baseSnapshot,
      stats: changeset.stats,
      ...reviewFields,
      ...counts,
      changes: items.map((r) => r.change),
      ...tail,
    };
  }
  return {
    ...head,
    detail,
    ...reviewFields,
    ...counts,
    changes:
      detail === "ids"
        ? items.map((r) => r.entry.elementId ?? `${r.entry.source}--${r.entry.predicate}-->${r.entry.target}`)
        : detail === "summary" ? items.map((r) => r.entry) : items.map((r) => changeLine(r.entry)),
    ...tail,
  };
}
