/**
 * annotation_update — partially update an annotation's content, tags, or
 * resolved state. Mirrors `PATCH /api/annotations/:annotationId` (and the
 * REST server's equivalently-partial `PUT`) on the REST server.
 */

import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { annotationChangesetSchema, annotationContentSchema, annotationIdSchema, annotationResult, annotationTagsSchema, annotationWriteTarget, findAnnotation, NOT_FOUND_HINT } from "./annotation-shared.js";
import { jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

const inputSchema = {
  annotationId: annotationIdSchema,
  content: annotationContentSchema.optional(),
  tags: annotationTagsSchema,
  resolved: z.boolean().optional().describe("Mark the annotation resolved or unresolved."),
  changeset: annotationChangesetSchema,
  rootPath: rootPathSchema,
};

export type AnnotationUpdateArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export async function annotationUpdateHandler(args: AnnotationUpdateArgs): Promise<CallToolResult> {
  return runTool(async () => {
    if (args.content === undefined && args.tags === undefined && args.resolved === undefined) {
      throw new CLIError("At least one of content, tags, or resolved must be provided", ErrorCategory.USER);
    }

    const model = await loadModel(args.rootPath);
    const found = await findAnnotation(model, args.annotationId, args.changeset);
    const updated = found && (await found.store.update(args.annotationId, {
      content: args.content,
      tags: args.tags,
      resolved: args.resolved,
    }));

    if (!found || !updated) {
      throw new CLIError(`Annotation ${args.annotationId} not found`, ErrorCategory.NOT_FOUND, [
        NOT_FOUND_HINT,
      ]);
    }

    const result = annotationResult(updated, found);
    // An annotation made before the changeset lives in the base; only ones made while it is active are staged.
    if (!found.changeset && (await annotationWriteTarget(model, undefined, true)).changeset) {
      return jsonResult({
        ...result,
        note:
          "This annotation is in the base model (it was not made while a changeset was active), so the update was written to the base, not staged in the active changeset.",
      });
    }
    return jsonResult(result);
  });
}

export const annotationUpdateTool: McpToolDefinition<typeof inputSchema> = {
  name: "annotation_update",
  description: "Partially update an annotation's content, tags, or resolved state. An update to a staged annotation stays staged in its changeset; an annotation that is in the base model (made before the changeset, or with none active) is updated in the base even while a changeset is active, and the result says so.",
  inputSchema,
  writes: () => true,
  handler: annotationUpdateHandler,
};
