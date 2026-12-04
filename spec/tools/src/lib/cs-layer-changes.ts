/**
 * Context Studio's layer-description operations (`layer_changes` in cs-dr-spec-changes/1, a scheme
 * operation on a DR layer), planned onto a SpecState's spec/layers/*.layer.json. Only the layer's
 * `description` is edited. A change gives either
 *   set.description  the whole new text (when `previous_description` is given it must equal the
 *                    description now, so a layer edited since the proposal was drafted is refused), or
 *   edits            exact text replacements [{old, new}], applied in order to the description as
 *                    the earlier ones left it. Each `old` must match exactly once: no match (the
 *                    text moved on) and more than one (ambiguous) are both refused, like a stale
 *                    relationship change.
 * Either way the layer's other keys, and their order, are untouched.
 */
import { SpecState } from "./spec-state.js";

export interface LayerEdit {
  old: string;
  new: string;
}

export interface LayerChange {
  seq: number;
  op_id?: string;
  op: "update";
  /** the layer's id: motivation, data-model, ... */
  layer_id: string;
  previous_description?: string | null;
  set?: { description?: string };
  edits?: LayerEdit[];
}

const clip = (s: string) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

/** How many times `needle` occurs in `text`, without overlapping. */
function occurrences(text: string, needle: string): number {
  let n = 0;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) n++;
  return n;
}

/** Plan one layer-description change; problems are returned and nothing is planned for it. */
export function planLayerChange(state: SpecState, c: LayerChange, summary: string[]): string[] {
  if (c.op !== "update") return [`'${c.op}' is not update (a layer description is edited, never created or deleted here)`];
  const file = state.layerFiles.get(c.layer_id);
  if (!file) return [`'${c.layer_id}' is not a layer in the spec`];
  const set = c.set ?? {};
  const edits = c.edits ?? [];
  const problems: string[] = [];
  for (const key of Object.keys(set)) if (key !== "description") problems.push(`sets '${key}', but only a layer's description is landed`);
  if (set.description !== undefined && (typeof set.description !== "string" || !set.description.trim())) problems.push("its description is empty or not a string");
  if (set.description === undefined && !edits.length) problems.push("it gives neither a description nor edits");
  if (set.description !== undefined && edits.length) problems.push("it gives both a description and edits; give one");
  if (problems.length) return problems;

  const layer = state.read(file);
  const current = layer.description;
  if (typeof current !== "string") return [`${state.rel(file)} has no description to change`];
  let text = current;
  if (set.description !== undefined) {
    if (typeof c.previous_description === "string" && c.previous_description !== current) {
      return [`the description in ${state.rel(file)} is not the one the proposal changed (it was edited since); redo the edit by hand`];
    }
    text = set.description;
  }
  edits.forEach((e, i) => {
    if (typeof e?.old !== "string" || !e.old || typeof e.new !== "string") {
      problems.push(`edit ${i + 1} needs a non-empty old text and a new text`);
      return;
    }
    const n = occurrences(text, e.old);
    if (n !== 1) {
      problems.push(
        `edit ${i + 1}: the text "${clip(e.old)}" ${n === 0 ? `is not in the ${c.layer_id} description (it changed since the proposal, or an earlier edit removed it)` : `occurs ${n} times in the ${c.layer_id} description; it must match exactly once`}`,
      );
      return;
    }
    text = text.replace(e.old, () => e.new);
  });
  if (problems.length) return problems;

  if (text === current) {
    summary.push(`layer ${c.layer_id}: description already reads as the proposal has it`);
    return [];
  }
  state.write(file, { ...layer, description: text });
  summary.push(`update layer ${c.layer_id} description${edits.length ? ` (${edits.length} text edit${edits.length === 1 ? "" : "s"})` : ""}`);
  return [];
}
