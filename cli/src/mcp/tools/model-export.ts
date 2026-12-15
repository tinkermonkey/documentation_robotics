/**
 * model_export — export the model to a documentation/interchange format.
 * Mirrors `dr export`, which registers the same formats (createExportManager).
 */

import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createExportManager } from "../../export/default-exporters.js";
import { Validator } from "../../validators/validator.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

const inputSchema = {
  format: z
    .string()
    .describe("Export format: archimate, openapi, json-schema, plantuml, graphml, markdown, or mermaid-markdown."),
  layers: z.array(z.string()).optional().describe("Restrict export to these layers (must be supported by the chosen format)."),
  includeSources: z.boolean().optional().describe("Include source_reference provenance in the export, where supported."),
  rootPath: rootPathSchema,
};

export type ModelExportArgs = z.infer<z.ZodObject<typeof inputSchema>>;

const SEMANTIC_FORMATS = new Set(["openapi", "archimate", "jsonschema", "json-schema"]);

export async function modelExportHandler(args: ModelExportArgs): Promise<CallToolResult> {
  return runTool(async () => {
    // Unlike "model_validate", this exports the base model as-is and does not project
    // the active changeset onto it — matching `dr export`. A staged-but-uncommitted
    // change will not appear in the export output.
    const model = await loadModel(args.rootPath);
    const manager = createExportManager();
    const format = args.format.toLowerCase();

    if (!manager.hasFormat(format)) {
      const available = manager.getAllFormats().map((f) => f.format);
      throw new CLIError(`Unknown export format: ${args.format}`, ErrorCategory.USER, [
        `Available formats: ${available.join(", ")}`,
      ]);
    }

    const warnings: string[] = [];
    if (SEMANTIC_FORMATS.has(format)) {
      const validator = new Validator();
      const validationResult = await validator.validateModel(model);
      if (!validationResult.isValid()) {
        warnings.push(
          `Model has ${validationResult.errors.length} validation error(s). Export output may be incomplete or incorrect.`
        );
      }
    }

    const content = await manager.export(model, format, {
      layers: args.layers,
      includeSources: args.includeSources,
    });

    return jsonResult({ format, warnings, content });
  });
}

export const modelExportTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_export",
  description:
    "Export the architecture model to ArchiMate, OpenAPI, JSON Schema, PlantUML, GraphML, Markdown, or Markdown with Mermaid diagrams.",
  inputSchema,
  handler: modelExportHandler,
};
