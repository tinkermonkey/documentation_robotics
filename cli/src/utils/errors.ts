/**
 * Error handling utilities with formatted output
 * Matches Python CLI error message formatting
 *
 * Error Categories:
 * - User Error (exit code 1): Invalid input, wrong format, element exists
 * - Not Found (exit code 2): File/element/model not found
 * - System Error (exit code 3): Permission denied, I/O failure
 * - Validation Error (exit code 4): Schema/reference/semantic validation failed
 * - Breaking Change (exit code 5): Version migration required
 */

import ansis from "ansis";
import { isJson } from "./globals.js";

const MAX_SUGGESTIONS = 5;

export enum ErrorCategory {
  USER = 1,
  NOT_FOUND = 2,
  SYSTEM = 3,
  VALIDATION = 4,
  BREAKING_CHANGE = 5,
}

export interface ErrorContext {
  operation?: string;
  context?: string;
  relatedElements?: string[];
  partialProgress?: { completed: number; total: number };
}

export class CLIError extends Error {
  constructor(
    message: string,
    public exitCode: number = ErrorCategory.USER,
    public suggestions?: string[],
    public context?: ErrorContext
  ) {
    super(message);
    this.name = "CLIError";
  }

  format(): string {
    const lines: string[] = [];

    lines.push(ansis.red(`Error: ${this.message}`));

    if (this.context?.operation) {
      lines.push(ansis.dim(`During: ${this.context.operation}`));
    }

    if (this.context?.partialProgress) {
      const { completed, total } = this.context.partialProgress;
      lines.push(
        ansis.yellow(`⚠ Partial progress: ${completed}/${total} completed (operation rolled back)`)
      );
    }

    if (this.context?.relatedElements && this.context.relatedElements.length > 0) {
      lines.push(ansis.dim("Related elements:"));
      for (const elem of this.context.relatedElements.slice(0, MAX_SUGGESTIONS)) {
        lines.push(ansis.dim(`  • ${elem}`));
      }
      if (this.context.relatedElements.length > MAX_SUGGESTIONS) {
        lines.push(
          ansis.dim(`  ... and ${this.context.relatedElements.length - MAX_SUGGESTIONS} more`)
        );
      }
    }

    if (this.suggestions && this.suggestions.length > 0) {
      lines.push("");
      lines.push(ansis.dim("Suggestions:"));
      for (const suggestion of this.suggestions) {
        lines.push(ansis.dim(`  • ${suggestion}`));
      }
    }

    return lines.join("\n");
  }
}

export class ValidationError extends CLIError {
  constructor(
    message: string,
    public errors: Array<{ layer?: string; elementId?: string; message: string }> = [],
    suggestions?: string[],
    context?: ErrorContext
  ) {
    super(message, ErrorCategory.VALIDATION, suggestions, context);
    this.name = "ValidationError";
  }

  format(): string {
    const lines: string[] = [];

    lines.push(ansis.red(`Error: ${this.message}`));

    if (this.errors.length > 0) {
      // Show error count and grouping
      const errorsByLayer: Record<string, Array<{ elementId?: string; message: string }>> = {};
      for (const error of this.errors) {
        const layer = error.layer || "general";
        if (!errorsByLayer[layer]) {
          errorsByLayer[layer] = [];
        }
        errorsByLayer[layer].push({ elementId: error.elementId, message: error.message });
      }

      lines.push("");
      lines.push(ansis.dim(`Validation errors: ${this.errors.length} found`));
      lines.push("");

      const layerNames = Object.keys(errorsByLayer).sort();

      for (const layer of layerNames) {
        const layerErrors = errorsByLayer[layer];
        lines.push(ansis.dim(`  [${layer}] ${layerErrors.length} error(s):`));

        for (let i = 0; i < Math.min(layerErrors.length, MAX_SUGGESTIONS); i++) {
          const error = layerErrors[i];
          let detail = "";
          if (error.elementId) {
            detail = `    ${error.elementId}: ${error.message}`;
          } else {
            detail = `    ${error.message}`;
          }
          lines.push(ansis.dim(detail));
        }

        if (layerErrors.length > MAX_SUGGESTIONS) {
          lines.push(
            ansis.dim(`    ... and ${layerErrors.length - MAX_SUGGESTIONS} more in this layer`)
          );
        }
      }
    }

    if (this.suggestions && this.suggestions.length > 0) {
      lines.push("");
      lines.push(ansis.dim("Suggestions:"));
      for (const suggestion of this.suggestions) {
        lines.push(ansis.dim(`  • ${suggestion}`));
      }
    }

    return lines.join("\n");
  }
}

export class FileNotFoundError extends CLIError {
  constructor(path: string, context?: string) {
    const message = context ? `${context}: ${path}` : `File not found: ${path}`;
    super(message, ErrorCategory.NOT_FOUND, [
      `Check that the path is correct: ${path}`,
      'Use "dr init" to create a new model',
      'Use "dr list <layer>" to see available elements',
    ]);
    this.name = "FileNotFoundError";
  }
}

export class ElementNotFoundError extends CLIError {
  constructor(elementId: string) {
    super(`Element not found: ${elementId}`, ErrorCategory.NOT_FOUND, [
      `Use "dr search ${elementId}" to find similar elements`,
      'Use "dr list <layer>" to list all elements in a layer',
      "Check the element ID format: {layer}.{type}.{kebab-case-name}",
    ]);
    this.name = "ElementNotFoundError";
  }
}

export class ModelNotFoundError extends CLIError {
  /** Over MCP: the full message and the fixes, when the caller knows which root was read and why (#1723). */
  readonly mcpSuggestions?: string[];

  constructor(rootPath: string = ".", mcp?: { message: string; suggestions: string[] }) {
    super(mcp?.message ?? `No model found at ${rootPath}`, ErrorCategory.NOT_FOUND, [
      `Run "dr init" to initialize a new model`,
      "Check that you are in the correct directory",
    ]);
    this.name = "ModelNotFoundError";
    this.mcpSuggestions = mcp?.suggestions;
  }
}

export class InvalidJSONError extends CLIError {
  constructor(input: string, context?: string) {
    const message = context ? `Invalid JSON in ${context}` : "Invalid JSON format";
    super(message, ErrorCategory.USER, [
      `Check your JSON syntax: ${input}`,
      'Use single quotes to wrap JSON: --attributes \'{"key":"value"}\'',
      "Escape special characters properly",
    ]);
    this.name = "InvalidJSONError";
  }
}

/**
 * The errors handleError already printed, as JSON (--json) or as text, so the top-level report does
 * not print them twice.
 */
const printedAsJson = new WeakSet<object>();
const printedAsText = new WeakSet<object>();

/** The JSON object a failed `--json` command prints on stdout. */
function jsonErrorOutput(error: unknown): Record<string, unknown> {
  if (error instanceof CLIError) {
    const output: Record<string, unknown> = {
      status: "error",
      code: error.exitCode,
      message: error.message,
    };
    if (error.suggestions && error.suggestions.length > 0) {
      output.suggestions = error.suggestions;
    }
    if (error.context) {
      if (error.context.operation) output.operation = error.context.operation;
      if (error.context.relatedElements && error.context.relatedElements.length > 0) {
        output.relatedElements = error.context.relatedElements;
      }
      if (error.context.partialProgress) {
        output.partialProgress = error.context.partialProgress;
      }
    }
    return output;
  }
  if (error instanceof Error) {
    const output: Record<string, unknown> = {
      status: "error",
      code: ErrorCategory.USER,
      message: error.message,
    };
    if (process.env.DEBUG && error.stack) {
      output.stack = error.stack;
    }
    return output;
  }
  const output: Record<string, unknown> = {
    status: "error",
    code: ErrorCategory.USER,
    message: "An unexpected error occurred",
  };
  if (process.env.DEBUG) {
    output.details = String(error);
  }
  return output;
}

export function handleError(error: unknown): never {
  if (error instanceof CLIError) {
    if (isJson()) {
      console.log(JSON.stringify(jsonErrorOutput(error)));
      printedAsJson.add(error);
    } else {
      console.error(error.format());
      printedAsText.add(error);
    }
    // Don't call process.exit() - rethrow so CLI wrapper can handle telemetry shutdown
    throw error;
  } else if (error instanceof Error) {
    if (isJson()) {
      console.log(JSON.stringify(jsonErrorOutput(error)));
      printedAsJson.add(error);
    } else {
      console.error(ansis.red(`Error: ${error.message}`));
      if (process.env.DEBUG) {
        console.error(ansis.dim(error.stack));
      }
      printedAsText.add(error);
    }
    // Rethrow to allow CLI wrapper to handle shutdown
    throw error;
  } else {
    if (isJson()) {
      console.log(JSON.stringify(jsonErrorOutput(error)));
    } else {
      console.error(ansis.red("An unexpected error occurred"));
      if (process.env.DEBUG) {
        console.error(ansis.dim(String(error)));
      }
    }
    // Create proper error to throw
    const thrown = new Error(String(error));
    printedAsJson.add(thrown);
    printedAsText.add(thrown);
    throw thrown;
  }
}

/**
 * The CLI's last-resort report of an error that ended a command. In --json mode it prints one
 * error object on stdout, so a command that threw without calling handleError (analyzer status,
 * #2015) is not silent, and prints nothing for an error handleError already printed. In text
 * mode it prints what handleError did not (an error thrown without it): a CLIError's formatted
 * text, or an Error's message; one handleError printed is not printed again.
 */
export function reportTopLevelError(error: unknown): void {
  if (isJson()) {
    if (typeof error === "object" && error !== null && printedAsJson.has(error)) return;
    console.log(JSON.stringify(jsonErrorOutput(error)));
    return;
  }
  if (typeof error === "object" && error !== null && printedAsText.has(error)) return;
  if (error instanceof CLIError) {
    console.error(error.format());
  } else if (error instanceof Error) {
    console.error(error.message);
  } else {
    console.error(String(error));
  }
}

export function handleWarning(message: string, suggestions?: string[]): void {
  if (isJson()) {
    // In JSON mode, emit warnings to stderr as structured JSON
    const output: Record<string, unknown> = {
      level: "warning",
      message,
    };
    if (suggestions && suggestions.length > 0) {
      output.suggestions = suggestions;
    }
    console.error(JSON.stringify(output));
  } else {
    const lines: string[] = [];
    lines.push(ansis.yellow(`Warning: ${message}`));
    if (suggestions && suggestions.length > 0) {
      lines.push("");
      lines.push(ansis.dim("Suggestions:"));
      for (const suggestion of suggestions) {
        lines.push(ansis.dim(`  • ${suggestion}`));
      }
    }
    console.warn(lines.join("\n"));
  }
}

export function handleSuccess(message: string, details?: Record<string, unknown>, options?: { verbose?: boolean }): void {
  if (isJson()) {
    const output: Record<string, unknown> = {
      ...details,
      status: "ok",
    };
    console.log(JSON.stringify(output));
  } else {
    console.log(ansis.green(`✓ ${message}`));
    // Only show details in non-JSON mode if verbose flag is set or details include changesetStatus/status
    if (details && (options?.verbose || details.changesetStatus)) {
      // Convert camelCase keys to PascalCase for display
      for (const [key, value] of Object.entries(details)) {
        const displayKey = keyToDisplayName(key);
        console.log(ansis.dim(`  ${displayKey}: ${formatDetailValue(value)}`));
      }
    }
  }
}

/**
 * A detail value as one line of text. A relationship row (source, predicate, target) reads as the
 * link it is; any other object or list is JSON, never "[object Object]" (#1864).
 */
export function formatDetailValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(formatDetailValue).join("; ");
  if (value && typeof value === "object") {
    const row = value as { source?: unknown; predicate?: unknown; target?: unknown };
    if (typeof row.source === "string" && typeof row.predicate === "string" && typeof row.target === "string") {
      return `${row.source} --[${row.predicate}]--> ${row.target}`;
    }
    return JSON.stringify(value);
  }
  return String(value);
}

function keyToDisplayName(key: string): string {
  // Convert camelCase and snake_case to PascalCase/Title Case
  return key
    .replace(/([a-z])([A-Z])/g, '$1 $2') // camelCase to words
    .replace(/_/g, ' ') // snake_case to words
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function handleInfo(message: string, details?: Record<string, string>): void {
  if (isJson()) {
    const output: Record<string, unknown> = {
      level: "info",
      message,
    };
    if (details) {
      output.details = details;
    }
    console.error(JSON.stringify(output));
  } else {
    console.log(message);
    if (details) {
      for (const [key, value] of Object.entries(details)) {
        console.log(ansis.dim(`  ${key}: ${value}`));
      }
    }
  }
}

/**
 * Utility to extract common valid options for better error suggestions
 */
export function formatValidOptions(options: string[], heading: string = "Valid options"): string {
  if (options.length === 0) return "";
  if (options.length === 1) return `${heading}: ${options[0]}`;
  return `${heading}: ${options.slice(0, -1).join(", ")} or ${options[options.length - 1]}`;
}

/**
 * Categorize errors based on type, using stable error.code for system errors
 * Returns the appropriate ErrorCategory for a given error
 */
export function categorizeError(error: unknown): ErrorCategory {
  if (error instanceof CLIError) {
    return error.exitCode;
  }

  // Check for system errors using stable error.code
  if (error instanceof Error && "code" in error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string") {
      // File not found errors should map to NOT_FOUND category
      if (code === "ENOENT") {
        return ErrorCategory.NOT_FOUND;
      }
      // Other system-level errors
      const SYSTEM_ERROR_CODES = new Set(["EACCES", "ENOSPC", "EIO", "EROFS", "EPERM"]);
      if (SYSTEM_ERROR_CODES.has(code)) {
        return ErrorCategory.SYSTEM;
      }
    }
  }

  // Default to USER for other errors
  return ErrorCategory.USER;
}

/**
 * Extract error message from any error type
 * Handles Error instances, strings, and unknown types consistently
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Simple fuzzy match to find similar strings (for typo suggestions)
 */
export function findSimilar(input: string, options: string[], maxDistance: number = 2): string[] {
  return options
    .map((option) => ({
      option,
      distance: levenshteinDistance(input.toLowerCase(), option.toLowerCase()),
    }))
    .filter(({ distance }) => distance <= maxDistance)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map(({ option }) => option);
}

/**
 * Calculate Levenshtein distance for typo detection
 */
function levenshteinDistance(a: string, b: string): number {
  const matrix: number[][] = [];

  for (let i = 0; i <= b.length; i++) {
    matrix[i] = [i];
  }

  for (let j = 0; j <= a.length; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1
        );
      }
    }
  }

  return matrix[b.length][a.length];
}
