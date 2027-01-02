#!/usr/bin/env node

/**
 * Documentation Robotics CLI - Bun Implementation
 * Entry point for the command-line interface
 *
 * Instrumented with OpenTelemetry to create root spans for command execution.
 * Telemetry is controlled by the TELEMETRY_ENABLED build-time constant.
 */

import { Command, CommanderError, Option } from "commander";
import { setGlobalOptions } from "./utils/globals.js";
import { installAnsiSuppressor } from "./utils/ansi-suppressor.js";
import { initCommand } from "./commands/init.js";
import { addCommand } from "./commands/add.js";
import { updateCommand } from "./commands/update.js";
import { deleteCommand } from "./commands/delete.js";
import { showCommand } from "./commands/show.js";
import { listCommand } from "./commands/list.js";
import { searchCommand } from "./commands/search.js";
import { validateCommand } from "./commands/validate.js";
import { infoCommand } from "./commands/info.js";
import { relationshipCommands } from "./commands/relationship.js";
import { elementCommands } from "./commands/element.js";
import { schemaCommands } from "./commands/schema.js";
import { catalogCommands } from "./commands/catalog.js";
import { traceCommand } from "./commands/trace.js";
import { exportCommand, exportFormatsHelp } from "./commands/export.js";
import { importCommand } from "./commands/import.js";
import { chatCommand } from "./commands/chat.js";
import { upgradeCommand } from "./commands/upgrade.js";
import { conformanceCommand } from "./commands/conformance.js";
import { changesetCommands } from "./commands/changeset.js";
import { farmCommands } from "./commands/farm.js";
import { registerProjectCommands } from "./commands/project.js";
import { setCliProgram } from "./commands/mcp-command.js";
import { claudeCommands } from "./commands/claude.js";
import { copilotCommands } from "./commands/copilot.js";
import { analyzerCommands } from "./commands/analyzer.js";
import { versionCommand } from "./commands/version.js";
import { statsCommand } from "./commands/stats.js";
import { reportCommand } from "./commands/report.js";
import { reportsCommands } from "./commands/reports.js";
import { auditCommand } from "./commands/audit.js";
import { auditDiffCommand } from "./commands/audit-diff.js";
import { auditSnapshotsCommand } from "./commands/audit-snapshots.js";
import { repairAttributeCollisionCommand } from "./commands/repair.js";
import { mergeChangesetCommand } from "./commands/merge-changeset.js";
import { mergeModelCommand } from "./commands/merge-model.js";
import { initTelemetry, startActiveSpan, shutdownTelemetry } from "./telemetry/index.js";
import { installConsoleInterceptor } from "./telemetry/console-interceptor.js";
import { getErrorMessage, CLIError } from "./utils/errors.js";
import { getCliVersion } from "./utils/spec-version.js";
import {
  CHAT_PERMISSION_HOOK_COMMAND,
  HOOK_CANNOT_DECIDE,
  assertChatCommandAllowed,
  chatPermissionHookDecision,
  chatPermissionHookOutput,
} from "./coding-agents/chat-guard.js";

// Declare TELEMETRY_ENABLED as a build-time constant (substituted by esbuild)
// Provide runtime fallback when not running through esbuild
declare const TELEMETRY_ENABLED: boolean;
const isTelemetryEnabled = typeof TELEMETRY_ENABLED !== "undefined" ? TELEMETRY_ENABLED : false;

// Commands that require console interceptor for telemetry logging
const CONSOLE_LOGGING_COMMANDS = new Set(['chat', 'validate', 'import', 'export']);

// Suppress ANSI color output on non-TTY stdout
if (!process.stdout.isTTY) {
  process.env.FORCE_COLOR = "0";
  process.env.NO_COLOR = "1";
}

// Install the ANSI suppressor to strip color codes from console output when not on TTY
installAnsiSuppressor();

// Output piped into a reader that stops early (`dr upgrade --dry-run | head`) closes the pipe:
// exit quietly then, as other CLIs do, rather than crash on the write that follows
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      process.exit(0);
    }
    throw error;
  });
}

/**
 * Extract exit code from an error object.
 * Handles CLIError instances and duck-typed objects with exitCode property.
 */
async function extractExitCode(error: unknown): Promise<number> {
  const { CLIError } = await import("./utils/errors.js");

  if (error instanceof CLIError) {
    return error.exitCode;
  }

  // Commander's own errors (--help, unknown commands, etc.) carry exitCode as
  // expected control flow — handle them directly without duck-typing.
  if (error instanceof CommanderError) {
    return error.exitCode;
  }

  // Fallback for duck-typing (handles bundling/module issues)
  if (error && typeof error === "object" && "exitCode" in error) {
    const errorObj = error as any;
    if (typeof errorObj.exitCode === "number") {
      // Validate this looks like a CLIError before accepting
      if (errorObj.name === "CLIError" || errorObj.message) {
        if (process.argv.includes("--debug")) {
          console.warn(
            "[DEBUG] Using duck-typed error object as fallback - this may indicate a module loading issue"
          );
        }
        return errorObj.exitCode;
      }
    }
  }

  return 1;
}

const cliVersion = getCliVersion();

const program = new Command();

// Handle --version and -V flags by redirecting to version command
// This ensures they go through the telemetry wrapper
if (process.argv.includes("--version") || process.argv.includes("-V")) {
  process.argv = ["node", "dr", "version"];
}

program
  .name("dr")
  .description("Documentation Robotics CLI - Architecture Model Management")
  .option("-v, --verbose", "Enable verbose output")
  .option("--debug", "Enable debug mode")
  .option("--json", "Output as JSON (supported on mutating and query commands)")
  .option("--codebase-path <path>", "Override codebase root path (default: resolved from manifest or project root)")
  .exitOverride() // Prevent Commander from calling process.exit() - we handle exit ourselves
  .showSuggestionAfterError() // "Did you mean X?" on unknown commands/options
  .hook("preAction", async (thisCommand, actionCommand) => {
    // In a process the viewer's chat agent started (DR_CHAT_MODE), refuse what its mode does not
    // allow before the command touches the model or the disk (coding-agents/chat-guard.ts).
    assertChatCommandAllowed(actionCommand);
    // Set up global state (verbose/debug/json flags)
    const options = thisCommand.opts();
    setGlobalOptions({
      verbose: options.verbose as boolean | undefined,
      debug: options.debug as boolean | undefined,
      json: options.json as boolean | undefined,
      codebasePath: options.codebasePath as string | undefined,
    });
  });

// Model commands
program
  .command("init [name]")
  .description("Initialize a new architecture model")
  .option("--name <name>", "Model name (overrides positional argument)")
  .option("--author <author>", "Model author")
  .option("--description <desc>", "Model description")
  .addHelpText(
    "after",
    `
Examples:
  $ dr init
  $ dr init claudetoreum
  $ dr init "Enterprise Architecture" --author "Team A"
  $ dr init --name "My Project" --description "13-layer federated model"`
  )
  .action((name, options) => initCommand({ ...options, name: options.name || name }));

program
  .command("add <layer> <type> <name>")
  .description("Add an element to a layer")
  .option("--model <path>", "Path to model root (contains model/manifest.yaml)")
  .option("--name <name>", "Element display name (defaults to the name argument)")
  .option("--description <desc>", "Element description")
  .option("--attributes <json>", "Element attributes as a JSON object; a type may require some (see below), and dr add checks them against the type's schema")
  .option("--source-file <path>", "Source file path (relative from repository root)")
  .option("--source-symbol <name>", "Symbol name (class, function, variable) in source file")
  .option("--source-provenance <type>", "Provenance type: extracted, manual, inferred, generated")
  .option("--source-repo-remote <url>", "Git remote URL for repository context")
  .option("--source-repo-commit <sha>", "Git commit SHA (40 hex characters) for repository context")
  .option("--verbose", "Show detailed output (can also use global -v flag)")
  .addHelpText(
    "after",
    `
Examples:
  $ dr add business service "Customer Management"
  $ dr add api operation "Create Customer" --attributes '{"operationId":"createCustomer","summary":"Create a customer","tags":"customers"}'
  $ dr add application component "Customer API" --attributes '{"type":"service-component"}' --description "REST API for customer operations"
  $ dr add security policy "Auth Validator" --attributes '{"priority":1,"target":"endpoint"}' --source-file "src/auth/validator.ts" --source-symbol "validateToken" --source-provenance "extracted"

Required attributes: some types require attributes (api operation: operationId, summary, tags; application component: type; security policy: priority, target). dr add does not list them before it runs: it refuses an element that lacks one and names what the type requires. To see them first: dr schema node <layer>.<type> (e.g. dr schema node api.operation).

Note: Element IDs are generated automatically in format {layer}.{type}.{kebab-name}`
  )
  .action((layer, type, name, options) =>
    addCommand(layer, type, name, { ...options, verbose: options.verbose ?? program.opts().verbose }));

program
  .command("update <id>")
  .description("Update an element")
  .option("--model <path>", "Path to model root (contains model/manifest.yaml)")
  .option("--name <name>", "New element name")
  .option("--description <desc>", "New description")
  .option("--type <new-type>", "Change element type (must be valid for the element's layer; incompatible attributes must be cleaned up manually)")
  .option("--attributes <json>", "Updated type-specific attributes (JSON)")
  .option("--attribute-patch <json>", "Merge these attributes into the current ones (JSON object; null removes a key). Cannot be combined with --attributes")
  .option("--source-file <path>", "Source file path (relative from repository root). Replaces every source location the element has (a file it already has keeps its symbols); to add one beside them, use --add-source-location")
  .option("--source-symbol <name>", "Symbol name (class, function, variable) in source file. Without --source-file, added to the element's one source file, keeping its provenance")
  .option(
    "--add-source-location <file[:symbol]>",
    "Add a source location beside the element's others, keeping them and the reference's provenance (repeatable)",
    (value: string, previous: string[] = []) => [...previous, value]
  )
  .option("--source-provenance <type>", "Provenance type: extracted, manual, inferred, generated")
  .option("--source-repo-remote <url>", "Git remote URL for repository context")
  .option("--source-repo-commit <sha>", "Git commit SHA (40 hex characters) for repository context")
  .option("--clear-source-reference", "Remove source reference from element")
  .option("--verbose", "Show detailed output (can also use global -v flag)")
  .addHelpText(
    "after",
    `
Note: Changes are written immediately to model files.
To track changes for review, activate a changeset first:
  $ dr changeset activate my-changeset

Examples:
  $ dr update api-endpoint-create-customer --name "Create Customer (v2)"
  $ dr update business-service-order --description "Updated description"
  $ dr update application-applicationfunction-process-orders --type applicationservice
  $ dr update api.operation.create-customer --attribute-patch '{"summary":"Create a customer (v2)"}'
  $ dr update security-policy-auth --source-file "src/auth/policy.ts" --source-provenance "extracted"
  $ dr update security-policy-auth --add-source-location src/auth/policy.ts:validate --add-source-location src/auth/rules.ts`
  )
  .action((id, options) =>
    updateCommand(id, { ...options, verbose: options.verbose ?? program.opts().verbose }));

program
  .command("delete <id>")
  .description("Delete an element")
  .option("--model <path>", "Path to model root (contains model/manifest.yaml)")
  .option("--force", "Skip dependency checks (confirmation is also skipped in non-TTY environments)")
  .option("--cascade", "Remove dependent elements automatically")
  .option("--dry-run", "Show what would be removed without actually removing")
  .option("--verbose", "Show detailed output (can also use global -v flag)")
  .addHelpText(
    "after",
    `
Examples:
  $ dr delete api-endpoint-old-endpoint
  $ dr delete api-endpoint-old-endpoint --force
  $ dr delete api-endpoint-old-endpoint --cascade
  $ dr delete api-endpoint-old-endpoint --dry-run
  $ dr delete api-endpoint-old-endpoint --cascade --dry-run`
  )
  .action((id, options) =>
    deleteCommand(id, { ...options, verbose: options.verbose ?? program.opts().verbose }));

program
  .command("show <id>")
  .description("Display element details")
  .option("--model <path>", "Path to model root (contains model/manifest.yaml)")
  .addHelpText(
    "after",
    `
Examples:
  $ dr show api-endpoint-create-customer
  $ dr show business-service-order-mgmt`
  )
  .action((id, options) => showCommand(id, options));

program
  .command("list [layer]")
  .description("List elements in a layer (or all layers if omitted)")
  .option("--type <type>", "Filter by element type")
  .option("--json", "Output as JSON")
  .option("--model <path>", "Path to model root (contains model/manifest.yaml)")
  .addHelpText(
    "after",
    `
Examples:
  $ dr list
  $ dr list api
  $ dr list business --type businessservice
  $ dr list api --json
  $ dr list --json`
  )
  .action((layer, options) => {
    return listCommand(layer, { ...options, json: options.json ?? program.opts().json });
  });

program
  .command("search <query>")
  .description("Search for elements by name or ID")
  .option("--layer <layer>", "Limit search to specific layer")
  .option("--type <type>", "Filter by element type")
  .option(
    "--source-file <path>",
    "Find elements referencing a source file (takes precedence over pattern matching)"
  )
  .option("--json", "Output as JSON")
  .addHelpText(
    "after",
    `
Examples:
  $ dr search customer
  $ dr search "order processing" --layer business
  $ dr search create-* --type endpoint
  $ dr search "" --source-file src/api/customer.ts`
  )
  .action((query, options) => {
    return searchCommand(query, { ...options, json: options.json ?? program.opts().json });
  });

program
  .command("validate")
  .description("Validate the architecture model")
  .option("--layers <layers...>", "Specific layers to validate")
  .option("--strict", "Treat warnings as errors")
  .option("--verbose", "Show detailed validation output with relationship breakdown")
  .option("--quiet", "Show minimal output")
  .option("--output <path>", "Export validation report to file (JSON or Markdown)")
  .option("--model <path>", "Path to model root (contains model/manifest.yaml)")
  .option("--orphans", "Show only orphaned elements grouped by layer with relationship suggestions")
  .option("--all", "Run all validations (default behavior)")
  .option("--markdown", "Validate markdown structure")
  .option("--schemas", "Validate JSON schemas")
  .option("--schema", "Validate JSON schemas (alias for --schemas)")
  .option("--relationships", "Validate relationships")
  .option("--structure", "Validate documentation structure")
  .option("--naming", "Validate naming conventions")
  .option("--references", "Validate cross-layer references")
  .option("--scope <scope>", "Validation scope: 'local' (default) or 'composed' for cross-model validation")
  .option("--model-path <mapping...>", "Override filesystem path for external model (format: model-name=/path/to/project-root, can be repeated)")
  .addHelpText(
    "after",
    `
Examples:
  $ dr validate
  $ dr validate --all --strict
  $ dr validate --verbose
  $ dr validate --quiet
  $ dr validate --output report.json
  $ dr validate --output report.md
  $ dr validate --schemas
  $ dr validate --relationships
  $ dr validate --layers business api
  $ dr validate --orphans
  $ dr validate --orphans --output orphans.json
  $ dr validate --scope composed --model-path auth-service=/path/to/auth-service-repo
  $ dr validate --scope composed --model-path auth-service=/path/to/auth-service-repo --model-path payment-service=/path/to/payment-repo

Note: When using --model-path, pass the project root (where documentation-robotics/model/ is located).`
  )
  .action(validateCommand);

program
  .command("export <format>")
  .description("Export the architecture model to various formats")
  .option("--output <path>", "Output file path (default: print to stdout)")
  .option("--layers <layers...>", "Specific layers to export")
  .option("--model <path>", "Path to model root directory or manifest.yaml file")
  .option("--include-sources", "Include source file paths in PlantUML diagrams as notes")
  .addHelpText(
    "after",
    () => `
Supported formats:
${exportFormatsHelp()}

Examples:
  $ dr export archimate --output model.xml
  $ dr export openapi --layers api
  $ dr export plantuml --include-sources --output diagram.puml
  $ dr export markdown --output docs/architecture.md
  $ dr export mermaid-markdown --output docs/architecture.md`
  )
  .action(async (format, options) => {
    await exportCommand({
      format,
      output: options.output,
      layers: options.layers,
      model: options.model,
      includeSources: options.includeSources,
    });
  });

program
  .command("import <format>")
  .description("Import architecture model from various formats")
  .option("--input <path>", "Input file path (required)", undefined)
  .option("--model <path>", "Path to model root directory or manifest.yaml file")
  .option(
    "--merge-strategy <strategy>",
    "How to handle existing elements: add, update, skip (default: add)"
  )
  .addHelpText(
    "after",
    `
Supported formats:
  archimate    Import from ArchiMate XML (layers 1, 2, 5, 6)
  openapi      Import from OpenAPI 3.0 specification (layer 7)

Examples:
  $ dr import archimate --input model.xml
  $ dr import openapi --input api.json --merge-strategy add
  $ dr import archimate --input model.xml --model ./myproject`
  )
  .action(async (format, options) => {
    if (!options.input) {
      console.error("Error: --input path is required");
      process.exit(1);
    }
    await importCommand({
      format,
      input: options.input,
      model: options.model,
      mergeStrategy: options.mergeStrategy as "add" | "update" | "skip" | undefined,
    });
  });

program
  .command("info")
  .description("Show model information")
  .option("--layer <layer>", "Show specific layer details")
  .option("--verbose", "Show detailed breakdown by element type")
  .addHelpText(
    "after",
    `
Examples:
  $ dr info
  $ dr info --layer business
  $ dr info --layer api --verbose`
  )
  .action(infoCommand);

program
  .command("stats")
  .description("Display model statistics and health metrics")
  .option("--model <path>", "Path to the model directory")
  .option("--format <format>", "Output format: text (default), json, markdown, compact")
  .option("--output <path>", "Output file path (auto-detects format from extension)")
  .option("--compact", "Show compact one-line summary")
  .option("--verbose", "Show detailed information")
  .addHelpText(
    "after",
    `
Output formats:
  text       Full formatted statistics (default)
  json       JSON output for automation
  markdown   Markdown report format
  compact    Single-line summary

Examples:
  $ dr stats                           # Show full statistics
  $ dr stats --compact                 # Show one-line summary
  $ dr stats --format json             # Output as JSON
  $ dr stats --output stats.md         # Save as markdown file
  $ dr stats --output stats.json       # Save as JSON file
  $ dr stats --verbose                 # Show detailed information`
  )
  .action((options) => statsCommand(options));

program
  .command("report")
  .description("Generate comprehensive architecture reports")
  .option("--model <path>", "Path to the model directory")
  .option("--type <type>", "Report type: comprehensive (default), statistics, relationships, data-model, quality")
  .option("--format <format>", "Output format: text (default), json, markdown")
  .option("--output <path>", "Output file path (auto-detects format from extension)")
  .option("--verbose", "Show detailed information")
  .option("--include-data-model", "Include data model analysis (default: true)")
  .option("--include-quality", "Include quality metrics (default: true)")
  .addHelpText(
    "after",
    `
Report types:
  comprehensive  Full report with statistics, relationships, and data model (default)
  statistics     Statistics and quality metrics
  relationships  Relationship analysis and classification
  data-model     Layer 8 data model analysis
  quality        Quality metrics and recommendations

Output formats:
  text       Full formatted report (default)
  json       JSON output for automation
  markdown   Markdown report format

Examples:
  $ dr report                                      # Show comprehensive report
  $ dr report --type relationships                 # Show relationship analysis
  $ dr report --format json                        # Output as JSON
  $ dr report --output report.md                   # Save as markdown file
  $ dr report --type data-model --output dm.md     # Data model report as markdown
  $ dr report --verbose                            # Show detailed information`
  )
  .action((options) => reportCommand(options));

// Reports subcommands (managed layer report files)
const reportsGroup = program.command("reports").description("Manage architecture layer reports");
reportsCommands(reportsGroup);

// Audit command - Relationship analysis
program
  .command("audit [layer]")
  .description("Analyze relationship coverage, gaps, duplicates, and balance")
  .option("--type <type>", "Audit type: relationships (default), nodes, all")
  .option("--format <format>", "Output format: text (default), json, markdown")
  .option("--output <path>", "Output file path (auto-detects format from extension)")
  .option("--verbose", "Show detailed analysis")
  .option("--save-snapshot", "Save audit report as snapshot for differential analysis")
  .addHelpText(
    "after",
    `
Audit types:
  relationships  Relationship coverage, gaps, duplicates, balance (default)
  nodes          Node type usage distribution across model layers
  all            Both relationship and node audits

Output formats:
  text       Full formatted audit report (default)
  json       JSON output for automation
  markdown   Markdown audit report format

Examples:
  $ dr audit                           # Full relationship audit of all layers
  $ dr audit security                  # Audit security layer only
  $ dr audit --type nodes              # Node type distribution audit
  $ dr audit --type all                # Combined relationship + node audit
  $ dr audit --format json             # Output as JSON
  $ dr audit --output audit.md         # Save as markdown file
  $ dr audit --verbose                 # Show detailed analysis
  $ dr audit --save-snapshot           # Save snapshot for later comparison
  $ dr audit api --output api-audit.json  # API layer audit as JSON`
  )
  .action((layer, options) =>
    auditCommand({ ...options, layer, verbose: options.verbose ?? program.opts().verbose }));

// Audit diff command - Compare snapshots
program
  .command("audit:diff")
  .description("Compare before/after audit snapshots")
  .option("--before <id>", "Before snapshot ID or timestamp")
  .option("--after <id>", "After snapshot ID or timestamp")
  .option("--format <format>", "Output format: text (default), json, markdown")
  .option("--output <path>", "Output file path")
  .option("--verbose", "Show detailed comparison")
  .addHelpText(
    "after",
    `
Examples:
  $ dr audit:diff                                  # Compare latest two snapshots
  $ dr audit:diff --before 20260220-100000 --after 20260220-150000
  $ dr audit:diff --format markdown --output diff.md
  $ dr audit:diff --verbose                        # Show detailed changes`
  )
  .action((options) => auditDiffCommand(options));

// Audit snapshots command - Manage snapshots
program
  .command("audit:snapshots <action>")
  .description("Manage audit snapshots (list, delete, clear)")
  .option("--id <id>", "Snapshot ID (for delete action)")
  .addHelpText(
    "after",
    `
Actions:
  list     List all available snapshots
  delete   Delete a specific snapshot (requires --id)
  clear    Delete all snapshots

Examples:
  $ dr audit:snapshots list
  $ dr audit:snapshots delete --id 20260220-100000
  $ dr audit:snapshots clear`
  )
  .action((action, options) => auditSnapshotsCommand({ ...options, action }));

// Repair command - Detect and recover data lost to fixed data-integrity bugs
program
  .command("repair:attribute-collision")
  .description(
    'Find and best-effort-recover model data lost to a fixed bug where saveLayer() stripped "source"/"x-source-reference" attributes from every element, even when a node type\'s schema declared one as a real (sometimes required) attribute'
  )
  .option("--apply", "Restore recoverable values found in changeset history (default: report only)")
  .option("--format <format>", "Output format: text (default), json")
  .option("--output <path>", "Write the report to a file instead of stdout")
  .addHelpText(
    "after",
    `
This repairs damage from a fixed bug in Model.saveLayer(): a hardcoded, type-blind "internal
fields" blocklist unconditionally stripped any attribute literally named "source" or
"x-source-reference" from every element's attributes before writing YAML, regardless of whether
the element's own schema declared it as a real domain attribute. 41 of 191 node schemas across 8
layers do (3 mark it required, meaning affected elements fail validation today).

Recovery is best-effort: values can only be restored if they still exist in changeset history
(committing a changeset does not delete it). Elements with no recoverable value are always
reported, never fabricated — you'll need to re-supply those manually with
"dr update <id> --attributes '{...}'".

Examples:
  $ dr repair:attribute-collision                    # Report only — no changes made
  $ dr repair:attribute-collision --apply             # Restore every recoverable value
  $ dr repair:attribute-collision --format json --output report.json`
  )
  .action((options) => repairAttributeCollisionCommand(options));

// Relationship subcommands
const relationshipGroup = program.command("relationship").description("Relationship operations");
relationshipCommands(relationshipGroup, program);

// Element subcommands
const elementGroup = program.command("element").description("Element operations");
elementCommands(elementGroup, program);

// Schema introspection subcommands
schemaCommands(program);

// Catalog subcommands (modern relationship catalog)
catalogCommands(program);

// Dependency analysis commands
program
  .command("trace <elementId>")
  .description("Trace dependencies for an element")
  .option(
    "--direction <dir>",
    "Trace direction: up (dependencies), down (dependents), both (default)"
  )
  .option("--depth <num>", "Maximum traversal depth")
  .option("--metrics", "Show graph and element metrics")
  .option("--model <path>", "Path to model root (contains model/manifest.yaml)")
  .addHelpText(
    "after",
    `
Examples:
  $ dr trace api-endpoint-create-customer
  $ dr trace business-service-order --direction down --metrics
  $ dr trace application-component-api --depth 3`
  )
  .action(async (elementId, options) => {
    await traceCommand(elementId, {
      direction: options.direction as "up" | "down" | "both" | undefined,
      depth: options.depth ? parseInt(options.depth) : undefined,
      showMetrics: options.metrics,
      model: options.model,
    });
  });

program
  .command("visualize [path]")
  .description("Open the shared viewer at a project's checkout, starting the DR process when none runs")
  .option("--port <num>", "Where the port search starts, when it starts the DR process (default: 8080)")
  .option("--no-browser", "Print the link instead of opening the browser")
  .option("--no-auth", "Refused: every route of the DR process requires its token")
  .option("--token <token>", "Refused: the DR process makes its own token")
  .option("--with-danger", "Let chat land and delete changesets (when it starts the DR process)")
  .option("--read-only", "Limit chat to reading the model (when it starts the DR process)")
  .option(
    "--with-changesets",
    "Let chat stage model changes in a changeset (the default since 0.7.0; kept for older scripts)"
  )
  .option(
    "--viewer-path <path>",
    "Serve a custom viewer build (when it starts the DR process), e.g. ./dist/embedded/dr-viewer-bundle"
  )
  .option("--idle-exit <hours>", "Refused: the DR process exits after DR_VIEWER_IDLE_HOURS")
  .option("--exit-with-parent", "Refused: the DR process is shared")
  .option("--list", "Show the DR process and any older per-project viewers, and exit")
  .option("--stop", "Stop the DR process and exit")
  .option("--all", "With --stop: also stop the older per-project viewers")
  .option(
    "--include-unrecorded",
    "With --stop --all: also stop per-project viewers that are not in the registry (found only in the process table)"
  )
  .addHelpText(
    "after",
    `
Examples:
  $ dr visualize
  $ dr visualize ../other-project
  $ dr visualize --no-browser
  $ dr visualize --port 3000 --read-only
  $ dr visualize --viewer-path ./dist/embedded/dr-viewer-bundle
  $ dr visualize --list
  $ dr visualize --stop
  $ dr visualize --stop --all

One DR process per farm serves every project and checkout (dr serve). dr
visualize makes sure it runs, starting it detached when none does, and opens
the viewer at the checkout the path (default: the working directory) is in.
A repository no project owns yet is added to the farm first, as dr farm add
would. The link carries the process's token in its fragment.

Start-only options: --port, --viewer-path, --with-danger, --read-only and
--with-changesets apply only when dr visualize starts the process. When it is
already running, a notice says which were not applied; dr visualize --stop
and run again to start it with them.

--list shows the DR process (pid, port, CLI version, browser tabs, MCP
sessions, DrBot turns, checkouts loaded) and the per-project viewers older
CLIs left running, each with why the DR process's start-up sweep kept it. It
says what the list leaves out (viewers the registry lost when the process
table cannot be read, processes it could not confirm, other users' viewers).
--stop stops the DR process (as dr serve --stop does); --stop --all also
stops every per-project viewer whose pids are confirmed. Add --json to either.

The DR process exits after DR_VIEWER_IDLE_HOURS (default 24; 0 means never)
with no browser tab, MCP session or DrBot turn, and no request.

Default mode (changeset staging, Claude Code) lets chat:
  - Read the model through the dr MCP tools or read-only 'dr' commands
  - Read the codebase, the documentation-robotics/ folder and the .dr/ folder
  - Create and activate changesets, and stage new elements, element updates
    and relationships in the active changeset
  - Never commit, apply, revert, discard or delete a changeset: those stay
    with you (Apply in the viewer). Writes outside an active changeset are
    refused.
  - Run one plain 'dr' command per shell call, inside this project: no
    other command, pipe, redirect or --output flag. Claude settings files
    are not read, so none can widen this. The chat is told these rules,
    and a refused call says which rule refused it and how to allow it.

Read-only mode (--read-only; always the mode for GitHub Copilot):
  - The reads above, and no changes to the model at all

Dangerous mode (--with-danger) enables unrestricted access:
  - Claude Code: --dangerously-skip-permissions (full tool access)
  - GitHub Copilot: --allow-all-tools (full tool access)`
  )
  .action(async (path: string | undefined, options) => {
    const { CLIError } = await import("./utils/errors.js");
    if (options.list || options.stop) {
      if (path !== undefined) {
        throw new CLIError(
          `${options.list ? "--list" : "--stop"} takes no path: one DR process serves every project of the farm.`
        );
      }
      if (options.port !== undefined) {
        throw new CLIError("--port is used only when dr visualize starts the DR process.");
      }
      const { listViewersCommand, stopCommand } = await import("./commands/visualize-viewers.js");
      if (options.list) {
        await listViewersCommand();
      } else {
        await stopCommand({ all: options.all === true, includeUnrecorded: options.includeUnrecorded === true });
      }
      return;
    }
    if (options.all || options.includeUnrecorded) {
      throw new CLIError(
        `${options.all ? "--all" : "--include-unrecorded"} goes with --stop: dr visualize --stop ${options.all ? "--all" : "--all --include-unrecorded"}`
      );
    }
    const { visualizeCommand } = await import("./commands/visualize.js");
    await visualizeCommand({
      path,
      port: options.port,
      noBrowser: options.browser === false, // Commander sets 'browser' to false when --no-browser is used
      noAuth: options.auth === false, // Commander sets 'auth' to false when --no-auth is used
      token: options.token,
      withDanger: options.withDanger,
      withChangesets: options.withChangesets,
      readOnly: options.readOnly,
      viewerPath: options.viewerPath,
      idleExit: options.idleExit,
      exitWithParent: options.exitWithParent,
    });
  });

// Claude Code's PreToolUse hook for the viewer's chat (see coding-agents/chat-guard.ts): reads
// one tool call as JSON on stdin and prints a deny decision, with the reason, or nothing.
program
  .command(CHAT_PERMISSION_HOOK_COMMAND, { hidden: true })
  .description("Decide one chat tool call (used by dr visualize; not for direct use)")
  .action(async () => {
    // Fails closed: unreadable input is denied, and any error exits 2, which Claude Code treats
    // as blocking the call (any other non-zero exit would let it through).
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      let input: unknown = null;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // Not a hook call: denied below.
      }
      const reason = chatPermissionHookDecision(input);
      if (reason) process.stdout.write(chatPermissionHookOutput(reason));
    } catch (error) {
      process.stderr.write(`${HOOK_CANNOT_DECIDE} (${getErrorMessage(error)})\n`);
      process.exitCode = 2;
    }
  });

program
  .command("serve")
  .description("Run the central DR process for the farm in use (one per farm, serving every project)")
  .option("--port <num>", "Where the port search starts when it starts the process (default: 8080)")
  .option("--foreground", "Run attached to this terminal instead of detached")
  .option("--status", "Show the running process's record and health, or that none runs")
  .option("--stop", "Stop the running process and wait until it is gone (ends every session's tabs and DrBot turns)")
  .option(
    "--restart",
    "Move the running process onto this CLI without dropping other sessions' work: it finishes what is in flight, " +
      "hands over its port and token, and sessions reconnect (run after installing a new dr)"
  )
  .option("--wait <seconds>", "With --restart: the longest to wait for nothing to be in flight (default 300)")
  .option("--viewer-path <path>", "Serve a custom viewer build instead of the bundled one (when it starts the process)")
  .option("--with-danger", "Let chat land and delete changesets (when it starts the process)")
  .option("--read-only", "Limit chat to reading the model (when it starts the process)")
  .option("--with-changesets", "Let chat stage model changes in a changeset (the default; kept for older scripts)")
  .option(
    "--state-dir <dir>",
    "Run an isolated process (a test suite's): its record, token and log go in <dir>, it sweeps no viewers, " +
      "and --port is the exact port. Pass it to --status and --stop too"
  )
  .option(
    "--token-file <path>",
    "With --state-dir: use the token in this file (16 or more characters, mode 600, yours) instead of a new one; " +
      "every call still needs it"
  )
  .option("--no-sweep", "Leave other per-project viewers running at start-up (when it starts the process)")
  .addHelpText(
    "after",
    `
Examples:
  $ dr serve
  $ dr serve --foreground
  $ dr serve --port 9000
  $ dr serve --read-only --viewer-path ./dist/embedded/dr-viewer-bundle
  $ dr serve --status
  $ dr serve --restart
  $ dr serve --restart --wait 600 --json
  $ dr serve --stop
  $ (umask 077; openssl rand -hex 24 > ./e2e/token)
  $ DR_FARM_PATH=./e2e/farm dr serve --foreground --json --state-dir ./e2e/state --port 8099 --token-file ./e2e/token

A test suite (or a CLI run from source) gets a process of its own with
--state-dir: a farm of its own (DR_FARM_PATH, or a farm.yaml above the working
directory; never the user farm), its record in <dir>, no sweep, and the exact
--port. The token is still required on every call: --token-file gives the one
the suite chose (a file only you can read), and with --foreground --json the
process prints one line on stdout once it serves (its log goes to stderr):
{"ready":true,"pid":...,"port":...,"url":...,"farmRoot":...,"projects":[...]}.

One process serves every project and checkout of the farm (DR_FARM_PATH, a
farm.yaml above the working directory, or the user farm). It records itself
in the state directory (servers/<farm-hash>.json, its token in a 0600 file
beside it) and never opens a browser. It exits after DR_VIEWER_IDLE_HOURS
(default 24; 0 means never) with no browser tab, MCP session or DrBot turn
and no request. A second start for the same farm is refused.

--port, --viewer-path, --with-danger and --read-only apply to the process this
command starts; dr visualize passes its own start-only options here when it
starts the process. Chat stages model changes in a changeset by default.

After installing a new dr, run dr serve --restart: the process stops taking
DrBot turns, waits for a moment with nothing in flight (--wait, default 300
seconds), and hands its port and token to a process on the new CLI; browser
tabs and dr mcp sessions reconnect to it. Exit code 1 means it was kept
serving (still busy): nothing was cut, try again later. An older process that
can't hand over is replaced when idle, or gets a new process beside it.
dr serve --stop ends every session's tabs and DrBot turns.`
  )
  .action(async (options) => {
    const { serveCommand } = await import("./commands/serve.js");
    await serveCommand({
      port: options.port,
      foreground: options.foreground === true,
      status: options.status === true,
      stop: options.stop === true,
      restart: options.restart === true,
      ...(options.wait !== undefined ? { wait: options.wait } : {}),
      viewerPath: options.viewerPath,
      withDanger: options.withDanger === true,
      readOnly: options.readOnly === true,
      withChangesets: options.withChangesets === true,
      stateDir: options.stateDir,
      tokenFile: options.tokenFile,
      ...(options.sweep === false ? { sweep: false } : {}),
    });
  });

program
  .command("mcp")
  .description("MCP for AI assistants: a stdio bridge to the DR process (default), or its HTTP endpoint (--http)")
  .option(
    "--regenerate-key",
    "Rotate the old standalone MCP API key (no longer used by dr mcp --http) and print it"
  )
  .option("--http", "Find or start the DR process and print its MCP endpoint and token file, then exit")
  .option(
    "--transport <type>",
    "stdio (default) or http (the same as --http)",
    "stdio"
  )
  .option("--port <number>", "No longer applies: the DR process picks its port (dr serve --port)", "3100")
  .option("--host <address>", "No longer applies: the DR process listens on 127.0.0.1 only", "127.0.0.1")
  .addHelpText(
    "after",
    `
Examples:
  $ dr mcp           # stdio: bridge an MCP client to the DR process
  $ dr mcp --http    # print the DR process's MCP endpoint and token file

Stdio (the default):
MCP is served by the DR process for your farm (dr serve), one process for every project
and checkout. dr mcp finds it, or starts it detached, and forwards the client's messages
to it with its token. In Claude Code, install the dr plugin
(dr claude install --plugin-only); other clients use:

  {
    "command": "dr",
    "args": ["mcp"]
  }

Each session serves the checkout the client has open (its MCP roots), registering its
repository in the farm when it isn't there yet; DR_MCP_ROOT_PATH pins it to one checkout.
In a repository with more than one git worktree, or when those roots and the folder dr mcp
started in are in different checkouts, a call that writes must name its checkout with
rootPath, and is refused without it.

HTTP (--http):
Clients that speak streamable HTTP can use the DR process directly. dr mcp --http finds
or starts it and prints its endpoint, http://127.0.0.1:<port>/mcp, and the 0600 file
holding its token. Send the token as "Authorization: Bearer <token>". The port and token
change when the process restarts, which is why the stdio bridge is the default.`
  )
  .action(async (options) => {
    const { mcpCommand } = await import("./commands/mcp.js");
    const transport = options.http ? "http" : (options.transport as string).toLowerCase();
    if (transport !== "stdio" && transport !== "http") {
      throw new CLIError(`Invalid transport: ${transport}. Allowed values: stdio, http`, 1);
    }
    const port = parseInt(options.port as string, 10);
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      throw new CLIError(`Invalid port: ${options.port}. Must be a number between 1 and 65535`, 1);
    }
    await mcpCommand({
      regenerateKey: options.regenerateKey,
      transport: transport as "stdio" | "http",
      port,
      host: options.host as string,
    });
  });

// AI Integration command
program
  .command("chat [client] [withDanger]")
  .description("Interactive chat with AI about the architecture model")
  .addHelpText(
    "after",
    `
Arguments:
  client      Optional AI client to use: "claude-code" or "github-copilot"
  withDanger  Enable dangerous mode: "with-danger"

Examples:
  $ dr chat                           # Auto-detect or use saved preference
  $ dr chat claude-code               # Use Claude Code, save as preference
  $ dr chat github-copilot            # Use GitHub Copilot, save as preference
  $ dr chat with-danger               # Auto-detect with dangerous mode
  $ dr chat claude-code with-danger   # Use Claude Code with dangerous mode
  $ dr chat github-copilot with-danger # Use GitHub Copilot with dangerous mode

Default mode (read-safe permissions) enables:
  - Running 'dr' CLI commands to query the architecture model
  - Reading the codebase
  - Reading the documentation-robotics/ model folder
  - Reading the .dr/ configuration folder

Dangerous mode (--with-danger) enables unrestricted access:
  - Claude Code: --dangerously-skip-permissions (full tool access)
  - GitHub Copilot: --allow-all-tools (full tool access)

This launches an interactive chat interface where you can ask AI questions
about your architecture model. Supports Claude Code CLI and GitHub Copilot CLI.

Install instructions:
  - Claude Code: https://claude.ai
  - GitHub Copilot: gh extension install github/gh-copilot`
  )
  .action(async (client?: string, withDangerArg?: string) => {
    // Parse arguments - handle both "with-danger" as first or second arg
    let selectedClient: string | undefined;
    let withDanger = false;

    if (client === "with-danger") {
      // Format: dr chat with-danger
      withDanger = true;
      selectedClient = undefined;
    } else if (withDangerArg === "with-danger") {
      // Format: dr chat <client> with-danger
      withDanger = true;
      selectedClient = client;
    } else {
      // Format: dr chat <client>
      selectedClient = client;
    }

    await chatCommand(selectedClient, withDanger);
  });

// Advanced commands
program
  .command("version")
  .description("Show CLI and embedded spec version information")
  .addHelpText(
    "after",
    `
Examples:
  $ dr version`
  )
  .action(async () => {
    await versionCommand();
  });

program
  .command("upgrade")
  .description("Upgrade spec reference and migrate model to latest versions")
  .option("-y, --yes", "Automatically upgrade without prompting")
  .option("--dry-run", "Show what would be upgraded without making changes")
  .option("--force", "Force all upgrades regardless of current versions; skips migration validation")
  .option(
    "--model-only",
    "Upgrade the model and the .dr/ spec reference only: no integration files, no report removal, no ignore-file " +
      "lines or change to git's index (--dot-dr has no effect), no .gitattributes or merge driver, and no new changeset " +
      "(the dropped relationships and the values left empty are listed instead). Staged changesets in step with the model " +
      "are still re-baselined. Where git tracks files under .dr/, installing the reference rewrites them: the plan names " +
      "them"
  )
  .addOption(
    new Option(
      "--dot-dr <choice>",
      "What to do when git tracks files under .dr/: untrack them, keep them tracked (ignore the rest of .dr/), or skip"
    ).choices(["untrack", "keep-tracked", "skip"])
  )
  .option(
    "--remove-stale [paths...]",
    "Remove leftovers of older integration layouts (names an earlier dr installed that this one no longer has): the paths given, as the plan lists them, or all of them when none is given"
  )
  .option("--full", "List every file, element and derived value; long lists otherwise show their first entries with the total")
  .option(
    "--relayout",
    "Also sort the model files whose entries are not in id order, and lay out the ones an earlier dr wrote (long " +
      "strings folded at 80 columns), as this dr writes them, data unchanged"
  )
  .option(
    "--relayout-only",
    "Only sort the model files and lay them out (as --relayout), at the spec the model is on: no spec migration, " +
      "no spec reference, nothing else is written. For a model that is invalid or far behind the spec"
  )
  .addHelpText(
    "after",
    `
Examples:
  $ dr upgrade              # Scan, show plan, and prompt for upgrades
  $ dr upgrade --dry-run    # Preview: every file it would touch, in and outside the model
  $ dr upgrade --dry-run --full  # The same, with no list shortened
  $ dr upgrade --yes        # Upgrade without prompting
  $ dr upgrade --model-only # Migrate the model; leave integrations, reports and ignore files alone
  $ dr upgrade --relayout   # Also sort the model files and lay them out as this dr writes them (commit it on its own)
  $ dr upgrade --relayout-only  # Sort and lay out the model files only, without the spec migration
  $ dr upgrade --force      # Force all upgrades, ignoring version checks`
  )
  .action(async (options) => {
    await upgradeCommand({
      yes: options.yes,
      dryRun: options.dryRun,
      force: options.force,
      modelOnly: options.modelOnly,
      dotDr: options.dotDr,
      removeStale: options.removeStale,
      full: options.full,
      relayout: options.relayout,
      relayoutOnly: options.relayoutOnly,
    });
  });

program
  .command("conformance")
  .description("Check model conformance to layer specifications")
  .option("--layers <layers...>", "Specific layers to check")
  .option("--json", "Output as JSON")
  .option("--verbose", "Verbose output")
  .addHelpText(
    "after",
    `
Examples:
  $ dr conformance
  $ dr conformance --layers business api application
  $ dr conformance --json
  $ dr conformance --verbose`
  )
  .action(async (options) => {
    await conformanceCommand({
      layers: options.layers,
      json: options.json ?? program.opts().json,
      verbose: options.verbose ?? program.opts().verbose,
    });
  });

// git's custom merge driver for model files (#1937): registered in a clone by #2287
program
  .command("merge-model <base> <ours> <theirs> [path]")
  .description("Merge a model YAML file three ways, as git's merge driver (%O %A %B %P)")
  .addHelpText(
    "after",
    `
Merges a layer file by element and relationships.yaml by row, field by field, and writes the result
into <ours>. Exits 0 when the merge is clean; 1 when an entry both sides changed differently is left
between conflict markers, for you (or the agent) to decide. A file it can't read as a model file
falls back to git merge-file and exits with its result.

Git configuration (a clone's .git/config, and a .gitattributes line marking the files):
  [merge "dr-model"]
    name = Documentation Robotics model merge
    driver = dr merge-model %O %A %B %P

  documentation-robotics/model/**/*.yaml merge=dr-model`
  )
  .action(async (base: string, ours: string, theirs: string, filePath: string | undefined) => {
    process.exitCode = await mergeModelCommand(base, ours, theirs, filePath);
  });

// Changeset subcommands
changesetCommands(program);

// git's merge driver for a staged changeset's files (#2851)
program
  .command("merge-changeset <base> <ours> <theirs> [path] [oursLabel] [theirsLabel]")
  .description("Merge a staged changeset's file three ways, as git's merge driver (%O %A %B %P %X %Y)")
  .addHelpText(
    "after",
    `
Merges a staged changeset's changes.yaml by the element and the link each row is about, and its
unstaged.yaml by entry, and writes the result into <ours>. Git runs it; you don't need to. (To carry
another branch's model changes over, use the changeset_merge tool of dr mcp instead.)

Exits 0 when the two sides are settled. Exits 3 when it stopped because they clash, such as one
deleting an element the other changed: both sides are left between conflict markers, dr does not read
the changeset until that is settled, and the message names the elements and the calls that settle it.
Any other code is a failure, and the file is as it was.

dr registers it in a clone by itself: merge.dr-changeset in .git/config, and two lines in
.git/info/attributes. To keep it out: git config dr.changesetMerge false, and delete the two lines.`
  )
  .action(async (base: string, ours: string, theirs: string, filePath?: string, oursLabel?: string, theirsLabel?: string) => {
    process.exitCode = await mergeChangesetCommand(base, ours, theirs, filePath, oursLabel, theirsLabel);
  });

// Project subcommands
registerProjectCommands(program);

// Farm subcommands
farmCommands(program);

// Claude Code integration subcommands
claudeCommands(program);

// GitHub Copilot integration subcommands
copilotCommands(program);

// Analyzer integration subcommands
analyzerCommands(program);

// Every command is registered: an answer's next call is written against them (#2902).
setCliProgram(program);

// Execute CLI with proper telemetry span wrapping
// This creates a root span that all child spans will be linked to
(async () => {
  let exitCode = 0;
  try {
    if (isTelemetryEnabled) {
      // Initialize telemetry before execution
      await initTelemetry();

      // Only install console interceptor for commands that need it
      const commandName = process.argv[2] || "unknown";
      if (CONSOLE_LOGGING_COMMANDS.has(commandName)) {
        await installConsoleInterceptor();
      }

      const args = process.argv.slice(3).join(" ");

      // Wrap entire CLI execution in active span for proper context propagation
      await startActiveSpan(
        "cli.execute",
        async (span) => {
          // Attributes already set via options parameter - no duplicate setAttributes needed
          try {
            // Execute command - all child spans will now link to this root span
            await program.parseAsync(process.argv);

            // Set success status
            span.setStatus({ code: 0 }); // SpanStatusCode.OK
          } catch (error) {
            // Record exception and set error status
            // CommanderError with exitCode 0 is help text / unknown subcommand shown — not a real error
            if (error instanceof CommanderError) {
              if (error.exitCode === 0) {
                span.setStatus({ code: 0 }); // SpanStatusCode.OK
              } else {
                span.recordException(error as Error);
                span.setStatus({
                  code: 2, // SpanStatusCode.ERROR
                  message: error.message,
                });
              }
            } else {
              span.recordException(error as Error);
              span.setStatus({
                code: 2, // SpanStatusCode.ERROR
                message: getErrorMessage(error),
              });
            }

            // Print the error unless Commander already did (help text, unknown command) or
            // handleError already did (--json mode): reportTopLevelError tells them apart.
            const { reportTopLevelError } = await import("./utils/errors.js");
            if (!(error instanceof CommanderError)) {
              reportTopLevelError(error);
            }

            // Extract exit code from CLIError if available
            exitCode = await extractExitCode(error);
            // Don't throw - let telemetry shutdown complete
          }
        },
        {
          "cli.command": commandName,
          "cli.args": args,
          "cli.cwd": process.cwd(),
          "cli.version": cliVersion,
        }
      );

      // Shutdown telemetry after execution completes
      await shutdownTelemetry();

      // Exit with exit code (keepAlive disabled in exporters prevents hanging); a command that
      // set process.exitCode itself (merge-model, the chat permission hook above) keeps it (#2310)
      process.exit(exitCode !== 0 ? exitCode : Number(process.exitCode ?? 0));
    } else {
      // No telemetry - just parse normally with error handling
      try {
        await program.parseAsync(process.argv);
      } catch (error) {
        // Skip CommanderError: Commander already printed its own output (help text, unknown command).
        // reportTopLevelError prints what handleError did not, as JSON in --json mode.
        const { reportTopLevelError } = await import("./utils/errors.js");
        if (!(error instanceof CommanderError)) {
          reportTopLevelError(error);
        }
        const exitCodeFromError = await extractExitCode(error);
        process.exit(exitCodeFromError);
      }
    }
  } catch (error) {
    // Error during telemetry init or shutdown
    if (!isTelemetryEnabled) {
      // No telemetry - exit immediately with error
      process.exit(1);
    }
    // Telemetry enabled - try to shutdown before exit
    await shutdownTelemetry();
    process.exit(1);
  }
})();
