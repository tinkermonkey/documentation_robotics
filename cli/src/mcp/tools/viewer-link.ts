/**
 * viewer_link — hand the human a link to anything in the architecture the agent is talking about
 * (issue 1430): the model, a layer, an element, an element's neighbourhood or trace, the C4 diagram
 * focused on an element, a spec type, a relationship, an annotation thread, or a changeset.
 *
 * The agent names the target the way it knows it, with dotted element ids and spec type ids; the
 * link builder (server/viewer-link.ts) puts the route and the token in the URL fragment. One tool,
 * not one per kind: `target` says which. It shares review_open's resolution of the checkout and the
 * central process (review-open.ts), so it starts the process when none runs.
 */

import { z } from "zod";
import { changesetArgument, elementIdArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Model } from "../../core/model.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { getAllLayerIds, isValidLayer } from "../../generated/layer-registry.js";
import { getNodeTypesForLayer, isValidNodeType, normalizeNodeType } from "../../generated/node-types.js";
import { DIAGRAM_LEVELS, ELEMENT_VIEWS, type ViewerLinkTarget } from "../../server/viewer-link.js";
import { CLIError, ErrorCategory, findSimilar, formatValidOptions } from "../../utils/errors.js";
import { findAnnotation, NOT_FOUND_HINT } from "./annotation-shared.js";
import { resolveChangeset } from "./changeset-shared.js";
import { createViewerLinkOpener, type ResolvedLinkTarget, type ReviewOpenDeps } from "./review-open.js";
import { rootPathSchema, type McpToolDefinition } from "./shared.js";

export const LINK_TARGETS = ["model", "layer", "element", "diagram", "spec_type", "relationship", "annotation", "changeset"] as const;
export type LinkTarget = (typeof LINK_TARGETS)[number];

const inputSchema = {
  target: z
    .enum(LINK_TARGETS)
    .optional()
    .describe(
      "What to link to. model (default): this project's checkout. layer: a layer's graph (needs layer). " +
        "element: one element (needs element; show opens its neighbourhood or trace). diagram: the C4 diagram, " +
        "focused on element (level picks the diagram). spec_type: a spec type's page (needs type). " +
        "relationship: one relationship (needs element as its source, predicate and to). " +
        "annotation: an annotation thread (needs annotation). changeset: a changeset for review (default the active one)."
    ),
  layer: z.string().optional().describe("Canonical layer name, e.g. 'api', 'data-model'. For target layer; with spec_type, the layer of a short type name."),
  element: elementIdArgument("Element id, e.g. 'api.operation.create-order' (the dotted id the other tools use). The element, the " +
        "relationship's source, the diagram's focus, or the element a changeset opens on."),
  show: z
    .enum(ELEMENT_VIEWS)
    .optional()
    .describe("With target element: open its neighbourhood (what it is linked to) or its trace (what it realizes, serves, depends on)."),
  level: z.enum(DIAGRAM_LEVELS).optional().describe("With target diagram: the C4 level. Default context."),
  scope: z.string().optional().describe("With target diagram at the component level: the element whose parts the diagram shows."),
  type: z
    .string()
    .optional()
    .describe("With target spec_type: the type's dotted id, e.g. 'api.operation', or a type name with layer."),
  predicate: z.string().optional().describe("With target relationship: its predicate, e.g. 'realizes'."),
  to: z.string().optional().describe("With target relationship: the id of the element it points to."),
  annotation: z.string().optional().describe("With target annotation: the annotation id. The element is read from the annotation."),
  changeset: changesetArgument("Changeset ID or name. For target changeset, default the active one. With element, annotation or diagram, " +
        "open it in that changeset's review (the diagram with the plan laid over it)."),
  restart: z
    .boolean()
    .optional()
    .describe(
      "Replace the central DR process serving the viewer with a fresh one. Use it when the result says the process is " +
        "older than this CLI; it ends every DrBot chat running in it, in every project, so ask the user first."
    ),
  rootPath: rootPathSchema,
};

export type ViewerLinkArgs = z.infer<z.ZodObject<typeof inputSchema>>;

function need(args: ViewerLinkArgs, field: keyof ViewerLinkArgs & string, target: LinkTarget): string {
  const value = args[field];
  if (typeof value !== "string" || value === "") {
    throw new CLIError(`target ${target} needs ${field}`, ErrorCategory.USER, [`Pass "${field}" with target "${target}"`]);
  }
  return value;
}

function canonicalLayer(layer: string): string {
  if (isValidLayer(layer)) return layer;
  const similar = findSimilar(layer, getAllLayerIds());
  throw new CLIError(`Unknown layer '${layer}'`, ErrorCategory.USER, [
    similar.length > 0 ? `Did you mean ${similar.join(", ")}?` : formatValidOptions(getAllLayerIds(), "Layers are"),
  ]);
}

/** A spec type's layer and dotted id from `type` ('api.operation', or 'operation' with `layer`). */
function specTypeOf(args: ViewerLinkArgs): { layer: string; specType: string } {
  const type = need(args, "type", "spec_type");
  const dot = type.indexOf(".");
  const layer = canonicalLayer(dot > 0 ? type.slice(0, dot) : need(args, "layer", "spec_type"));
  const name = dot > 0 ? type.slice(dot + 1) : type;
  if (!isValidNodeType(layer, name)) {
    const types = getNodeTypesForLayer(layer).map((t) => t.type);
    const similar = findSimilar(name, types);
    throw new CLIError(`Layer ${layer} has no type '${name}'`, ErrorCategory.USER, [
      similar.length > 0 ? `Did you mean ${similar.map((s) => `${layer}.${s}`).join(", ")}?` : formatValidOptions(types, `${layer} types are`),
    ]);
  }
  return { layer, specType: `${layer}.${normalizeNodeType(layer, name)}` };
}

/** A notice when the base model has no element `id`, which a staged element won't. */
function absentElementNotice(model: Model, id: string): string | undefined {
  if (model.getElementById(id)) return undefined;
  return (
    `No element ${id} in the model as it stands. If a changeset adds it, pass changeset to open it in that plan; ` +
    "otherwise the link lands on a page that says the element isn't there."
  );
}

/** Where a call points: the viewer target, what to say beside the link, and any notice. */
async function resolveViewerLink(args: ViewerLinkArgs, model: Model, manager: StagingAreaManager): Promise<ResolvedLinkTarget> {
  const target: LinkTarget = args.target ?? "model";
  // A changeset a call names beside another target; never defaulted to the active one.
  const named = async () => (args.changeset ? (await resolveChangeset(manager, args.changeset)).id : undefined);

  switch (target) {
    case "model":
      return { target: {}, details: { target } };

    case "layer": {
      const layer = canonicalLayer(need(args, "layer", target));
      return { target: { layer }, details: { target, layer } };
    }

    case "element": {
      const element = need(args, "element", target);
      const changeset = await named();
      const link: ViewerLinkTarget = { element, ...(changeset ? { changeset } : {}), ...(args.show && !changeset ? { show: args.show } : {}) };
      return { target: link, details: { target, element }, notice: absentElementNotice(model, element) };
    }

    case "diagram": {
      const level = args.level ?? "context";
      const changeset = await named();
      const element = args.element;
      return {
        target: {
          diagram: { level, ...(args.scope ? { scope: args.scope } : {}) },
          ...(element ? { element } : {}),
          ...(changeset ? { changeset } : {}),
        },
        details: { target, level, ...(element ? { element } : {}) },
        notice: element ? absentElementNotice(model, element) : undefined,
      };
    }

    case "spec_type": {
      const { layer, specType } = specTypeOf(args);
      return { target: { layer, specType }, details: { target, specType } };
    }

    case "relationship": {
      const element = need(args, "element", target);
      const predicate = need(args, "predicate", target);
      const to = need(args, "to", target);
      return {
        target: { element, relationship: { predicate, target: to } },
        details: { target, element, predicate, to },
        notice: absentElementNotice(model, element) ?? absentElementNotice(model, to),
      };
    }

    case "annotation": {
      const id = need(args, "annotation", target);
      const found = await findAnnotation(model, id, args.changeset);
      if (!found) throw new CLIError(`Annotation ${id} not found`, ErrorCategory.NOT_FOUND, [NOT_FOUND_HINT]);
      const element = found.annotation.elementId;
      // A staged annotation is read in its changeset's review; a base one on its element.
      return {
        target: { element, annotation: id, ...(found.changeset ? { changeset: found.changeset.id } : {}) },
        details: { target, annotation: id, element, ...(found.changeset ? { changesetId: found.changeset.id, changesetName: found.changeset.name } : {}) },
      };
    }

    case "changeset": {
      const changeset = await resolveChangeset(manager, args.changeset, "changeset");
      return {
        target: { changeset: changeset.id, ...(args.element ? { element: args.element } : {}) },
        details: { target, changesetId: changeset.id, changesetName: changeset.name, ...(args.element ? { element: args.element } : {}) },
      };
    }
  }
}

/** Builds the viewer_link handler; tests inject the registry, the central process and the stop. */
export function createViewerLinkHandler(overrides: Partial<ReviewOpenDeps> = {}) {
  const open = createViewerLinkOpener(overrides);
  return async function viewerLinkHandler(args: ViewerLinkArgs): Promise<CallToolResult> {
    return open(args, (model, manager) => resolveViewerLink(args, model, manager));
  };
}

export const viewerLinkHandler = createViewerLinkHandler();

export const viewerLinkTool: McpToolDefinition<typeof inputSchema> = {
  name: "viewer_link",
  description:
    "Get a link into the DR viewer for the human to open, to anything in the architecture you are discussing: the " +
    "model (default), a layer, an element by its id (target element; show: neighbourhood or trace), the C4 diagram " +
    "focused on an element (diagram), a spec type (spec_type), a relationship (relationship), an annotation thread " +
    "(annotation) or a changeset (changeset, which review_open also gives). Give the url as it is, with a short " +
    "line on what it shows: link instead of describing a diagram or a set of relationships in prose. One central DR " +
    "process serves every project and checkout; the link names this project and checkout, and viewer_link starts " +
    "that process when none runs. The token is in the link's fragment; never send the human to the CLI. When the " +
    "running process is older than this CLI and something is connected to it, it is kept: the result has " +
    "outdated: true and a notice to relay, and restart: true replaces it (ask the user first: it ends every DrBot " +
    "chat in it). A notice may also say the element isn't in the model as it stands. A dr mcp started from a build " +
    "other than the installed dr (server.serving in project_status says) links only when its CLI is not newer than the " +
    "shared process; when newer it registers and starts nothing and says to open the viewer from the installed dr, or " +
    "to set DR_MCP_IN_PROCESS=0; restart is refused there.",
  inputSchema,
  writes: () => false,
  handler: (args) => viewerLinkHandler(args),
};
