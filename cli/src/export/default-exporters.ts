import {
  ArchiMateExporter,
  ExportManager,
  GraphMLExporter,
  JsonSchemaExporter,
  MarkdownExporter,
  MermaidMarkdownExporter,
  OpenAPIExporter,
  PlantUMLExporter,
} from "./index.js";

/**
 * An ExportManager with every format the model can be exported to. `dr export`, its help text
 * (exportFormatsHelp) and the model_export MCP tool all take their formats from it, so a format
 * registered here is offered, listed and accepted everywhere.
 */
export function createExportManager(): ExportManager {
  const manager = new ExportManager();

  manager.register("archimate", new ArchiMateExporter(), {
    description: "ArchiMate 3.2 XML format",
    mimeType: "application/xml",
  });

  manager.register("openapi", new OpenAPIExporter(), {
    description: "OpenAPI 3.0 specification",
    mimeType: "application/json",
  });

  manager.register("json-schema", new JsonSchemaExporter(), {
    description: "JSON Schema Draft 7",
    mimeType: "application/json",
  });

  // Register alias for jsonschema (without hyphen)
  manager.register("jsonschema", new JsonSchemaExporter(), {
    description: "JSON Schema Draft 7 (alias of json-schema)",
    mimeType: "application/json",
  });

  manager.register("plantuml", new PlantUMLExporter(), {
    description: "PlantUML diagram format",
    mimeType: "text/plain",
  });

  manager.register("graphml", new GraphMLExporter(), {
    description: "GraphML graph format",
    mimeType: "application/xml",
  });

  manager.register("markdown", new MarkdownExporter(), {
    description: "Markdown documentation",
    mimeType: "text/markdown",
  });

  manager.register("mermaid-markdown", new MermaidMarkdownExporter(), {
    description: "Markdown with Mermaid diagrams and formatted tables",
    mimeType: "text/markdown",
  });

  return manager;
}
