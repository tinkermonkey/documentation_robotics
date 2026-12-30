/**
 * model_export — export the model to a documentation/interchange format.
 * Mirrors `dr export`, which registers the same formats (createExportManager).
 *
 * An export is the size of the model (1.8 MB of markdown for 2,600 elements), more than an answer
 * can carry (#2539). So the call writes it to a file and answers with where it is, how big it is and
 * an outline: the agent reads the file, or reads the export through the tool a page at a time
 * (`offset`, `limit`), each page sized to the compact budget with the exact call for the next.
 */

import path from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createExportManager } from "../../export/default-exporters.js";
import { Validator } from "../../validators/validator.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { writeOutput } from "../../utils/file-io.js";
import { COMPACT_ANSWER_BYTES, nextPageCall, pageWithinBytes } from "../../core/paging.js";
import { limitArgument } from "../argument-vocabulary.js";
import { jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

const inputSchema = {
  format: z
    .string()
    .describe("Export format: archimate, openapi, json-schema, plantuml, graphml, markdown, or mermaid-markdown."),
  layers: z.array(z.string()).optional().describe("Restrict export to these layers (must be supported by the chosen format)."),
  includeSources: z.boolean().optional().describe("Include source_reference provenance in the export, where supported."),
  out: z
    .string()
    .optional()
    .describe(
      "The file to write the export to, inside the project (a path outside it, or in documentation-robotics/ or .git/, is refused). A relative path is relative to the project root. Default: .dr/exports/<format>.<extension> " +
        "(per checkout, git-ignored), replaced by the next export of that format."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Read the export through this call instead of from the file: the line to start at (0 is the first). Returns a page of lines, as many as fit " +
        "15 KB (limit takes any number), with the call for the next page. Nothing is written."
    ),
  limit: limitArgument("With offset: how many lines of the export to return (default as many as fit 15 KB, at least one). Reads a page as offset: 0 does."),
  rootPath: rootPathSchema,
};

export type ModelExportArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/** The file extension each export format is written under. */
const EXTENSIONS: Record<string, string> = {
  markdown: "md",
  "mermaid-markdown": "md",
  openapi: "json",
  "json-schema": "json",
  jsonschema: "json",
  archimate: "xml",
  graphml: "xml",
  plantuml: "puml",
};

/** The most headings the answer's outline lists. */
const OUTLINE_HEADINGS = 40;

/** What a line of the export weighs in a page: the line, its break and the JSON escaping around it. */
function lineBytes(line: string): number {
  return Buffer.byteLength(JSON.stringify(line), "utf-8") + 1;
}

/** `out` names a file under the project root: a path outside it, or one in the model or git folders, is refused. */
export function exportTarget(root: string, out: string): string {
  const target = path.resolve(root, out);
  const inside = path.relative(root, target).split(path.sep);
  if (inside[0] === ".." || path.isAbsolute(path.relative(root, target)) || inside[0] === ".git" || inside[0] === "documentation-robotics") {
    throw new CLIError(`out must be a file inside the project, not the model or .git: ${out}`, ErrorCategory.USER, [
      "Leave out to write to .dr/exports/, or name a path under the project root such as docs/model.md"
    ]);
  }
  return target;
}

/** Where an export is written when the caller names no file. */
function defaultExportPath(root: string, format: string, layers: string[] | undefined): string {
  const scope = layers?.length ? `-${[...layers].sort().join("+")}` : "";
  return path.join(root, ".dr", "exports", `${format}${scope}.${EXTENSIONS[format] ?? "txt"}`);
}

/** The markdown headings of an export (levels 1 and 2, outside code fences) with the offset of their line. */
function outlineOf(lines: string[]): Array<{ offset: number; heading: string }> {
  const headings: Array<{ offset: number; heading: string }> = [];
  let fenced = false;
  lines.forEach((line, offset) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && /^#{1,2} \S/.test(line)) headings.push({ offset, heading: line });
  });
  return headings;
}

/**
 * Writes an export to its file and describes it: the path, its size, how many lines, the first lines
 * and, for markdown, an outline of its headings with the offset each starts at (so a section can be
 * read with offset and limit).
 */
export async function writeExportFile(
  content: string,
  target: string
): Promise<{ path: string; bytes: number; lines: number; begins: string[]; outline?: Array<{ offset: number; heading: string }>; outlineTotal?: number }> {
  await writeOutput(target, content);
  const lines = content.split("\n");
  const outline = EXTENSIONS_WITH_OUTLINE.has(path.extname(target)) ? outlineOf(lines) : [];
  return {
    path: target,
    bytes: Buffer.byteLength(content, "utf-8"),
    lines: lines.length,
    begins: lines.filter((line) => line.trim()).slice(0, 3).map((line) => (line.length > 120 ? `${line.slice(0, 119)}…` : line)),
    ...(outline.length > 0 ? { outline: outline.slice(0, OUTLINE_HEADINGS), outlineTotal: outline.length } : {}),
  };
}

const EXTENSIONS_WITH_OUTLINE = new Set([".md"]);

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

    // Read through the call: a page of the export's lines, nothing written.
    if (args.offset !== undefined || args.limit !== undefined) {
      const lines = content.split("\n");
      const { items, page } = pageWithinBytes(lines, { limit: args.limit, offset: args.offset }, COMPACT_ANSWER_BYTES - 1536, lineBytes);
      const callArgs = { format: args.format, layers: args.layers, includeSources: args.includeSources, out: args.out, limit: args.limit, rootPath: args.rootPath };
      return jsonResult({
        format,
        warnings,
        page,
        content: items.join("\n"),
        more:
          page.nextOffset !== undefined
            ? `${page.returned} of ${page.total} lines (from ${page.offset}); next page: ${nextPageCall("model_export", callArgs, page.nextOffset)}.`
            : page.returned === 0
              ? `The export has ${page.total} lines: offset ${page.offset} is past its end.`
              : `Lines ${page.offset} to ${page.offset + page.returned - 1} of ${page.total}: the end of the export.`,
      });
    }

    const target = args.out ? exportTarget(model.rootPath, args.out) : defaultExportPath(model.rootPath, format, args.layers);
    const file = await writeExportFile(content, target);
    const read = { format: args.format, layers: args.layers, includeSources: args.includeSources, out: args.out, rootPath: args.rootPath };
    return jsonResult(
      {
        format,
        warnings,
        file,
        more:
          `The export is in ${file.path} (${file.bytes} bytes, ${file.lines} lines): read the file${file.outline ? `, a section from its outline's offset` : ""}, ` +
          `or read it through this tool a page at a time: ${nextPageCall("model_export", read, 0)}. ` +
          "It is the model on disk, without the active changeset's staged changes.",
      },
      { compact: true }
    );
  });
}

export const modelExportTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_export",
  description:
    "Export the architecture model to ArchiMate, OpenAPI, JSON Schema, PlantUML, GraphML, Markdown, or Markdown with Mermaid diagrams. " +
    "An export is as large as the model, so it is written to a file (.dr/exports/<format>.<extension>, or out) and the answer names the file, " +
    "its size in bytes and lines, its first lines and, for markdown, an outline of its headings with the offset each starts at. " +
    "Read the file, or read the export through this call with offset (and limit): a page of lines, as many as fit 15 KB, each page naming the call for the next. " +
    "The export is the model on disk, without the active changeset's staged changes.",
  inputSchema,
  // Without offset or limit it writes the export to a file.
  writes: (args) => args.offset === undefined && args.limit === undefined,
  handler: modelExportHandler,
};
