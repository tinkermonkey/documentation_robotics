/**
 * Default Read-Safe Permissions Module
 *
 * Defines the read-safe permission allowlist for AI agents (Claude Code and GitHub Copilot)
 * when launched in default (non-danger) mode. This module provides a centralized,
 * client-agnostic definition of permitted tools and operations that both integration
 * managers can consume identically, despite their different CLI permission models.
 *
 * Permission Model:
 * - Read-Safe (Default): Limited to read operations and CLI execution
 * - Unrestricted (--with-danger): Full tool access
 *
 * The read-safe allowlist covers exactly four capabilities:
 * 1. Running the read-only commands of the `dr` CLI (READ_SAFE_DR_COMMANDS)
 * 2. Reading the codebase
 * 3. Reading the `documentation-robotics/` folder
 * 4. Reading the `.dr/` folder
 */

import { spawnSync } from "child_process";
import ansis from "ansis";

/**
 * Represents a single tool permission with optional scoping
 */
export interface ToolPermission {
  /** Name of the tool (e.g., 'Bash', 'Read') */
  name: string;

  /** Human-readable description of what this permission allows */
  description: string;

  /** Optional directory/file path scope restriction (relative to project root) */
  scope?: string;

  /** Whether this tool allows write/modify operations (should be false for read-safe) */
  allowsWrite: boolean;
}

/**
 * Read-safe permission allowlist for default (non-danger) mode
 *
 * This is the core configuration that defines which tools are available
 * when launched without the --with-danger flag. Both Claude Code and
 * GitHub Copilot integrations consume this identically.
 *
 * IMPORTANT: This array is deeply immutable via Object.freeze() and validated at module load time.
 * Mutating or adding entries after module initialization will not re-validate constraints.
 */
/**
 * Every `dr` command that only reads the model, the spec or a changeset: what the chat agent may
 * run through Bash in every mode. Each becomes its own prefix rule, so `dr trace <id> --direction
 * up` and `dr trace --help` both match `dr trace`. `dr help <command>` gives the help of any
 * command, including the ones a mode doesn't allow.
 *
 * Left out on purpose:
 * - `dr analyzer`: the code index is the user's to build and query, as with the codebase_* MCP tools.
 * - `dr catalog docs`: it writes files.
 * - `dr chat`: it starts another agent, and `dr chat <client> with-danger` an unrestricted one.
 * - `dr changeset verify`: its `--adopt-source-references` writes the plan (the MCP
 *   `changeset_verify` changes no element and writes nothing in a read-only chat, and adopting is its
 *   own staging tool).
 * - `dr changeset show`: it only prints which subcommand to use.
 *
 * Several of these commands take `--output <path>` (export, validate, stats, report, audit) or
 * `--save-snapshot` (audit), which write a file wherever the path points. A prefix rule can't
 * leave an option out, so the launch denies those flags (drBotDisallowedTools) and dr refuses
 * them itself in a chat process (chat-guard.ts).
 */
export const READ_SAFE_DR_COMMANDS: readonly string[] = Object.freeze([
  "dr query",
  "dr show",
  "dr list",
  "dr search",
  "dr trace",
  "dr export",
  "dr validate",
  "dr info",
  "dr stats",
  "dr report",
  "dr audit",
  "dr version",
  "dr conformance",
  "dr element list",
  "dr element show",
  "dr relationship list",
  "dr relationship show",
  "dr schema",
  "dr catalog types",
  "dr catalog info",
  "dr catalog search",
  "dr catalog validate",
  "dr changeset list",
  "dr changeset status",
  "dr changeset staged",
  "dr changeset preview",
  "dr changeset diff",
  "dr help",
  "dr --help",
]);

const PERMISSIONS_DEFINITION: ToolPermission[] = [
  {
    name: "Bash",
    description: "Execute the dr CLI tool for read-safe model queries",
    scope: READ_SAFE_DR_COMMANDS.join("|"),
    allowsWrite: false,
  },
  {
    name: "Read",
    description: "Read files from the codebase",
    scope: ".",
    allowsWrite: false,
  },
  {
    name: "Read",
    description: "Read from the documentation-robotics model folder",
    scope: "documentation-robotics",
    allowsWrite: false,
  },
  {
    name: "Read",
    description: "Read from the dr configuration folder",
    scope: ".dr",
    allowsWrite: false,
  },
];

export const DEFAULT_READ_SAFE_PERMISSIONS: readonly ToolPermission[] = Object.freeze(
  PERMISSIONS_DEFINITION.map((p) => Object.freeze({ ...p }))
);

/**
 * Convert read-safe permissions to Claude Code CLI format
 *
 * Claude Code uses the --allowedTools flag with scoped tool permissions.
 * This function formats the permission list as expected by Claude Code's --allowedTools parameter,
 * including scope constraints for each tool (e.g., "Bash(dr query:*),Bash(dr show:*),...,Read(.),Read(documentation-robotics)").
 *
 * A Bash scope lists several commands separated by "|". Claude Code's rule syntax has no "or":
 * `Bash(dr query|dr show)` matches no command at all, so each command becomes its own prefix
 * rule, `Bash(dr show:*)`. Other tools keep their scope as-is, e.g. `Read(.dr)`.
 *
 * @returns String formatted for Claude Code --allowedTools flag
 */
export function formatForClaudeCode(): string {
  const formatted = DEFAULT_READ_SAFE_PERMISSIONS.flatMap((p) => {
    if (!p.scope) {
      return [p.name];
    }
    if (p.name === "Bash") {
      return bashCommands(p.scope).map((command) => `Bash(${command}:*)`);
    }
    return [`${p.name}(${p.scope})`];
  });
  return formatted.join(",");
}

/**
 * Extra dr commands for the changeset-only write mode (`dr visualize --with-changesets`).
 *
 * On top of the read-safe list (which already has the changeset reads), the agent can open and
 * work in a changeset and stage new elements, element updates and new relationships, and unstage
 * one element it staged by mistake. Committing, applying, reverting, discarding (which throws away every staged change,
 * the user's included) or deleting a changeset, and deleting elements or relationships, stay
 * with the user.
 *
 * `dr add`, `dr update` and `dr relationship add` write straight to the model when no
 * changeset is active, so the permissions alone don't keep writes in a changeset: the
 * agent also runs with `CHANGESET_ONLY_ENV` set, which makes the model refuse to save
 * (see core/changeset-only-guard.ts).
 */
export const CHANGESET_WRITE_COMMANDS: readonly string[] = Object.freeze([
  "dr changeset create",
  "dr changeset activate",
  "dr changeset deactivate",
  "dr changeset stage",
  "dr changeset unstage",
  "dr add",
  "dr update",
  "dr relationship add",
]);

/**
 * `dr` commands no chat mode short of --with-danger allows, with whose step each is. A refusal
 * names it (see drbot-permissions.ts), so the agent can tell the person what to do instead.
 */
export const USER_ONLY_DR_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  "dr changeset commit": "landing a changeset is the person's step: Apply in the viewer",
  "dr changeset apply": "landing a changeset is the person's step: Apply in the viewer",
  "dr changeset revert": "discarding a changeset is the person's step: Discard in the viewer",
  "dr changeset discard": "discarding staged changes is the person's step: Discard in the viewer",
  "dr changeset delete": "deleting a changeset is the person's step",
  "dr init": "creating a model is the person's step",
  "dr upgrade": "migrating the model to a new spec version is the person's step",
  "dr chat": "starting another chat agent is the person's step",
});

export { CHANGESET_ONLY_ENV } from "../core/changeset-only-guard.js";

/**
 * Claude Code --allowedTools value for changeset-only mode: the read-safe list plus one
 * `Bash(<cmd>:*)` rule per `CHANGESET_WRITE_COMMANDS` entry.
 */
export function formatForClaudeCodeWithChangesets(): string {
  return [formatForClaudeCode(), ...CHANGESET_WRITE_COMMANDS.map((command) => `Bash(${command}:*)`)].join(",");
}

/** The individual commands in a "|"-separated Bash scope, e.g. "dr query|dr show". */
export function bashCommands(scope: string): string[] {
  return scope
    .split("|")
    .map((command) => command.trim())
    .filter((command) => command.length > 0);
}

/**
 * Convert read-safe permissions to GitHub Copilot CLI format
 *
 * GitHub Copilot CLI may support a --allowedTools flag (or equivalent) for granular permission control.
 * This function formats the permission list similarly to Claude Code for potential future Copilot versions
 * that support granular scoped permissions. If the installed Copilot version doesn't support this flag,
 * the caller should gracefully degrade (e.g., launch without the flag, with a warning).
 *
 * Format: "Bash(dr query|dr show|dr list|...),Read(.),Read(documentation-robotics),Read(.dr)"
 *
 * @returns String formatted for Copilot --allowedTools flag (if supported)
 */
export function formatForCopilot(): string {
  return formatForClaudeCode();
}

/**
 * Validate a permission array against read-safe constraints
 *
 * Internal function that validates any permission array. Used by tests to verify
 * that invalid configurations are properly rejected.
 *
 * @param permissions The permission array to validate
 * @throws {Error} If any constraint is violated
 */
export function validatePermissions(permissions: readonly ToolPermission[]): void {
  // Constraint 1: Non-empty allowlist
  if (!Array.isArray(permissions) || permissions.length === 0) {
    throw new Error(
      "Permissions must be a non-empty array"
    );
  }

  // Constraint 2: All permissions must have required fields with correct types
  for (let i = 0; i < permissions.length; i++) {
    const perm = permissions[i];

    if (typeof perm.name !== "string" || perm.name.length === 0) {
      throw new Error(
        `Permission[${i}].name must be a non-empty string, got: ${typeof perm.name}`
      );
    }

    if (typeof perm.description !== "string" || perm.description.length === 0) {
      throw new Error(
        `Permission[${i}].description must be a non-empty string, got: ${typeof perm.description}`
      );
    }

    if (typeof perm.allowsWrite !== "boolean") {
      throw new Error(
        `Permission[${i}].allowsWrite must be a boolean, got: ${typeof perm.allowsWrite}`
      );
    }
  }

  // Constraint 3: No permission should allow write operations (read-safe invariant)
  const writePerms = permissions.filter((p) => p.allowsWrite);
  if (writePerms.length > 0) {
    throw new Error(
      `Read-safe permissions must not allow write operations. Found ${writePerms.length} permission(s) with allowsWrite=true`
    );
  }

  // Constraint 4: Only Bash and Read tools allowed (allowlist validation, not denylist)
  const allowedToolNames = new Set(["Bash", "Read"]);
  const disallowedTools = permissions.filter(
    (p) => !allowedToolNames.has(p.name)
  );
  if (disallowedTools.length > 0) {
    throw new Error(
      `Read-safe permissions must only include Bash and Read tools. Found disallowed tool(s): ${disallowedTools.map((p) => p.name).join(", ")}`
    );
  }

  // Constraint 5: Bash must be for dr CLI only with properly restricted scope (no wildcards or bare patterns)
  const bashPerms = permissions.filter((p) => p.name === "Bash");
  if (bashPerms.length > 0) {
    const invalidBash = bashPerms.filter((p) => {
      const hasValidDescription = p.description.toLowerCase().includes("dr") && p.description.toLowerCase().includes("cli");
      const hasValidScope = typeof p.scope === "string" && p.scope.length > 0;

      // Validate scope content: reject bare wildcards and unsafe patterns
      let hasValidScopeContent = true;
      if (hasValidScope) {
        const scope = p.scope;
        // Reject dangerous scope patterns: bare "*", ".", or "dr *"
        if (scope === "*" || scope === "." || scope === "dr *" || scope.startsWith("dr *")) {
          hasValidScopeContent = false;
        }
        // Ensure scope starts with "dr " for Bash tool
        if (!scope.startsWith("dr ")) {
          hasValidScopeContent = false;
        }
      }

      return !hasValidDescription || !hasValidScope || !hasValidScopeContent;
    });
    if (invalidBash.length > 0) {
      const errors = invalidBash.map((p) => {
        const issues = [];
        if (!p.description.toLowerCase().includes("dr") || !p.description.toLowerCase().includes("cli")) {
          issues.push("invalid description (must include 'dr' and 'cli')");
        }
        if (typeof p.scope !== "string" || p.scope.length === 0) {
          issues.push("missing or empty scope");
        } else {
          const scope = p.scope;
          if (scope === "*" || scope === "." || scope === "dr *" || scope.startsWith("dr *")) {
            issues.push("scope uses dangerous wildcard pattern (must specify read-safe commands)");
          }
          if (!scope.startsWith("dr ")) {
            issues.push("scope must start with 'dr ' for Bash tool");
          }
        }
        return `${p.description} (${issues.join(", ")})`;
      });
      throw new Error(
        `Bash permission must be for dr CLI only with properly restricted scope. Found invalid Bash permission(s): ${errors.join("; ")}`
      );
    }
  }

  // Constraint 6: Must have Read permission for codebase
  const codebaseRead = permissions.find(
    (p) => p.name === "Read" && p.description.toLowerCase().includes("codebase")
  );
  if (!codebaseRead) {
    throw new Error("Read-safe permissions must include Read permission for codebase");
  }

  // Constraint 7: Must have Read permission for documentation-robotics folder
  const docRoboticsRead = permissions.find(
    (p) => p.name === "Read" && p.description.includes("documentation-robotics")
  );
  if (!docRoboticsRead) {
    throw new Error("Read-safe permissions must include Read permission for documentation-robotics folder");
  }

  // Constraint 8: Must have Read permission for .dr folder
  const drFolderRead = permissions.find(
    (p) => p.name === "Read" && (p.scope === ".dr" || p.description.includes(".dr"))
  );
  if (!drFolderRead) {
    throw new Error("Read-safe permissions must include Read permission for .dr folder");
  }

  // All constraints passed
}

/**
 * Validate read-safe permission constraints
 *
 * Called during module initialization to verify the permission allowlist maintains
 * its safety invariants: all permissions are read-only, required tools are present,
 * and no dangerous tools are included.
 *
 * Throws an error if constraints are violated, preventing runtime with an invalid configuration.
 *
 * @throws {Error} If any constraint is violated
 */
export function validateReadSafeConstraints(): void {
  validatePermissions(DEFAULT_READ_SAFE_PERMISSIONS);
}

/**
 * Apply Copilot permissions to command arguments with graceful degradation
 *
 * Shared utility for both CopilotClient and VisualizationServer to probe
 * Copilot CLI capability and apply appropriate permission flags.
 * Handles both default mode (read-safe --allowedTools) and danger mode (--allow-all-tools).
 *
 * @param cmd The command array to modify (mutated in place)
 * @param variant Display name for error messages (e.g., "gh copilot" or "copilot")
 * @param copilotCommand The copilot CLI name ("copilot" or "gh")
 * @param withDanger Whether to use danger mode (--allow-all-tools)
 * @param onTelemetry Optional callback for telemetry logging
 * @param testSpawnSync Optional injected spawnSync for testing (allows mocking CLI probe)
 */
export function applyCopilotPermissions(
  cmd: string[],
  variant: string,
  copilotCommand: string,
  withDanger: boolean,
  onTelemetry?: (attr: string, value: any) => void,
  testSpawnSync?: typeof spawnSync
): void {
  const spawnSyncFn = testSpawnSync || spawnSync;

  if (withDanger) {
    try {
      const helpResult = spawnSyncFn(
        copilotCommand === "copilot" ? "copilot" : "gh",
        copilotCommand === "copilot" ? ["--help"] : ["copilot", "--help"],
        { stdio: "pipe", encoding: "utf-8", timeout: 1000 }
      );
      if (
        helpResult.stdout?.includes("--allow-all-tools") ||
        helpResult.stdout?.includes("allow-all-tools")
      ) {
        cmd.push("--allow-all-tools");
        onTelemetry?.("process.allowAllToolsSupported", true);
      } else {
        onTelemetry?.("process.allowAllToolsSupported", false);
        console.warn(
          ansis.yellow(`Note: --allow-all-tools flag not supported by your ${variant} version`)
        );
      }
    } catch {
      onTelemetry?.("process.allowAllToolsCheckFailed", true);
      console.warn(
        ansis.yellow(
          `WARNING: Could not verify --allow-all-tools support for ${variant}. ` +
            `Launching WITHOUT permission escalation. If you need full tool access, ` +
            `please ensure your ${variant} CLI is up-to-date.`
        )
      );
    }
  } else {
    try {
      const helpResult = spawnSyncFn(
        copilotCommand === "copilot" ? "copilot" : "gh",
        copilotCommand === "copilot" ? ["--help"] : ["copilot", "--help"],
        { stdio: "pipe", encoding: "utf-8", timeout: 1000 }
      );

      const helpText = helpResult.stdout || "";
      const supportsAllowedTools =
        helpText.includes("--allowedTools") ||
        helpText.includes("allowedTools") ||
        helpText.includes("--allowed-tools") ||
        helpText.includes("allowed-tools");

      if (supportsAllowedTools) {
        const allowedToolsValue = formatForCopilot();
        cmd.push("--allowedTools", allowedToolsValue);
        onTelemetry?.("process.readSafePermissionsApplied", true);
        onTelemetry?.("process.allowedTools", allowedToolsValue);
      } else {
        // Flag not advertised in help, but still try to apply it optimistically
        // (fail-safe: try to restrict access even if we're not 100% sure the flag exists)
        const allowedToolsValue = formatForCopilot();
        cmd.push("--allowedTools", allowedToolsValue);
        onTelemetry?.("process.readSafePermissionsApplied", true);
        onTelemetry?.("process.allowedTools", allowedToolsValue);
        console.warn(
          ansis.yellow(
            `Note: Your ${variant} version doesn't advertise --allowedTools in help, ` +
              `but attempting to apply it. If not supported, ` +
              `please upgrade @github/copilot for granular permission controls.`
          )
        );
      }
    } catch {
      onTelemetry?.("process.readSafePermissionCheckFailed", true);
      // Fail-closed approach: unable to verify support, so apply read-safe restrictions defensively
      // to maintain the read-safe guarantee even when the CLI probe fails.
      const allowedToolsValue = formatForCopilot();
      cmd.push("--allowedTools", allowedToolsValue);
      onTelemetry?.("process.readSafePermissionsApplied", true);
      onTelemetry?.("process.allowedTools", allowedToolsValue);
      console.warn(
        ansis.yellow(
          `WARNING: Could not verify read-safe permission support for ${variant}. ` +
            `Applying read-safe restrictions defensively. ` +
            `If this is not supported by your ${variant} version, please upgrade @github/copilot or copilot CLI.`
        )
      );
    }
  }
}

// Validate read-safe constraints during module initialization
validateReadSafeConstraints();
