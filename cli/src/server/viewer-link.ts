/**
 * Deep links into the shared viewer (issue 1279, design section 9; the full set is issue 1430).
 *
 * A link names a checkout and, optionally, what to open in it. The route and its parameters are
 * the part after `#`; each link below is shown without its trailing `token=<token>`:
 *
 *   #/p/<project>/c/<checkout>/                                      the checkout's model
 *   .../model/graph?layer=<layer>                                    a layer
 *   .../elements/<element id>                                        an element, by its dotted id
 *   .../elements/<element id>?show=neighbourhood|trace               its neighbourhood, or what it traces to
 *   .../elements/<source id>?relationship=<predicate>:<target id>    a relationship, from its source
 *   .../elements/<element id>?annotation=<annotation id>             an annotation thread on an element
 *   .../architecture/diagram?level=<c4 level>[&scope=<id>][&node=<id>][&changeset=<id>]
 *                                                                    the C4 diagram, focused on an element
 *   .../spec/graph?layer=<layer>&node=<type id>                      a spec type, by its dotted id
 *   .../changesets/<id>[?element=<id>][&annotation=<id>]             a changeset, opened on an element
 *
 * The route and the token are both in the URL fragment, never the query string: a browser never
 * sends the fragment, so the token stays out of server logs and Referer headers. Each name is
 * URL-encoded, so a worktree or changeset name can't change the route.
 *
 * Elements are named by the dotted id an agent knows (`api.operation.get-mcp`), never the
 * viewer's internal id. The viewer accepts `elements/<id>` and the layer, spec type, changeset and
 * diagram forms today; `show`, `relationship` and `annotation`, and a dotted id as the diagram's
 * `scope` and `node`, are what it has still to accept (viewer issue 649 and its link workstream).
 * Until then each of those links lands on the element or diagram it names.
 *
 * A link is built from the server record alone and never starts a process
 * (`motivation.requirement.links-into-the-shared-viewer-start-no-process`).
 */

import type { CheckoutRef, ServerRecord, ViewerLink } from "../core/checkout-types.js";

/** The C4 levels of the architecture diagram. */
export const DIAGRAM_LEVELS = ["context", "container", "component"] as const;
export type DiagramLevel = (typeof DIAGRAM_LEVELS)[number];

/** What the viewer shows of an element beyond the element itself. */
export const ELEMENT_VIEWS = ["neighbourhood", "trace"] as const;
export type ElementView = (typeof ELEMENT_VIEWS)[number];

/** What a link opens in the checkout, beyond the checkout itself. */
export interface ViewerLinkTarget {
  /** A changeset of the checkout, by id. With a diagram, the changeset laid over it. */
  changeset?: string;
  /** An element of the checkout's model, by dotted id: the source of a relationship, the diagram's focus. */
  element?: string;
  /** With `element`: its neighbourhood (what it is linked to) or its trace (what it realizes, serves, depends on). */
  show?: ElementView;
  /** A layer, by canonical name. With `specType`, the layer the type is in. */
  layer?: string;
  /** A spec type, by dotted id (`api.operation`). */
  specType?: string;
  /** With `element` as its source: a relationship, by predicate and target element. */
  relationship?: { predicate: string; target: string };
  /** An annotation thread, by id, with `element` its element. */
  annotation?: string;
  /** The C4 diagram at a level, focused on `element`. `scope` is the element whose parts a component diagram shows. */
  diagram?: { level: DiagramLevel; scope?: string };
}

/**
 * The deep link to `ref` (and to what `target` opens in it) on the central process `record`
 * describes. `token` is the process's token (`readServerToken`), or null when it runs without
 * auth.
 */
export function viewerUrl(
  record: Pick<ServerRecord, "port">,
  ref: CheckoutRef,
  target: ViewerLinkTarget = {},
  token: string | null = null
): ViewerLink {
  if (!Number.isInteger(record.port) || record.port <= 0 || record.port > 65535) {
    throw new Error(`Server record has no usable port: ${record.port}`);
  }
  if (!ref.project || !ref.checkout) throw new Error("A viewer link needs a project and a checkout.");
  const enc = encodeURIComponent;
  let route = `/p/${enc(ref.project)}/c/${enc(ref.checkout)}/`;
  const params = new URLSearchParams();
  const set = (key: string, value: string | undefined) => {
    if (value) params.set(key, value);
  };

  if (target.diagram) {
    route += "architecture/diagram";
    set("level", target.diagram.level);
    if (target.diagram.level === "component") set("scope", target.diagram.scope);
    set("node", target.element);
    set("changeset", target.changeset);
  } else if (target.specType) {
    route += "spec/graph";
    set("layer", target.layer);
    set("node", target.specType);
  } else if (target.layer && !target.element && !target.changeset) {
    route += "model/graph";
    set("layer", target.layer);
  } else if (target.changeset) {
    route += `changesets/${enc(target.changeset)}`;
    set("element", target.element);
    set("annotation", target.annotation);
  } else if (target.element) {
    route += `elements/${enc(target.element)}`;
    set("show", target.show);
    if (target.relationship) set("relationship", `${target.relationship.predicate}:${target.relationship.target}`);
    set("annotation", target.annotation);
  }
  if (token) params.set("token", token);
  const query = params.toString();

  const link: ViewerLink = {
    url: `http://127.0.0.1:${record.port}/#${route}${query ? `?${query}` : ""}`,
    project: ref.project,
    checkout: ref.checkout,
  };
  if (target.changeset) link.changeset = target.changeset;
  if (target.element) link.element = target.element;
  if (target.layer) link.layer = target.layer;
  if (target.specType) link.specType = target.specType;
  if (target.annotation) link.annotation = target.annotation;
  return link;
}
