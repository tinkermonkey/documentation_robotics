/**
 * Claude Code Integration Management Command
 *
 * Manages installation, upgrades, and configuration of Claude Code integration files.
 * Provides subcommands for install, upgrade, remove, status, and list operations.
 */

import { Command } from "commander";
import { ClaudeIntegrationManager } from "../integrations/claude-manager.js";
import { CLIError } from "../utils/errors.js";
import { getErrorMessage } from "../utils/errors.js";
import { findProjectRoot } from "../utils/project-paths.js";

/**
 * Register all Claude integration subcommands
 *
 * Usage:
 *   dr claude install [--no-plugin] [--plugin-only] [--reference-only] [--commands-only] [--agents-only] [--skills-only] [--templates-only] [-f|--force]
 *   dr claude upgrade [--dry-run] [-f|--force]
 *   dr claude remove [--reference] [--commands] [--agents] [--skills] [--templates] [-f|--force]
 *   dr claude status
 *   dr claude list
 */
export function claudeCommands(program: Command): void {
  const claude = program.command("claude").description("Manage Claude Code integration files");

  /**
   * Install subcommand
   *
   * Copies Claude integration files to .claude/ directory
   * Supports component-specific filtering via flags
   */
  claude
    .command("install")
    .description("Install the dr Claude Code plugin and the project's Claude Code integration files")
    .option("--no-plugin", "Skip installing the dr Claude Code plugin")
    .option("--plugin-only", "Install only the dr Claude Code plugin (once per user; no project needed)")
    .option("--reference-only", "Install only reference sheets")
    .option("--commands-only", "Install only commands")
    .option("--agents-only", "Install only agents")
    .option("--skills-only", "Install only skills")
    .option("--templates-only", "Install only templates")
    .option("-f, --force", "Skip confirmation prompts")
    .addHelpText(
      "after",
      `
The plugin is installed from the copy bundled with this dr, through the claude command, so the
GitHub marketplace need not be added first. If a dr plugin is already installed (for example
dr@documentation-robotics from the GitHub marketplace), it is left as it is.

Examples:
  $ dr claude install                    # Install the plugin and all components
  $ dr claude install --plugin-only      # Install only the plugin, from anywhere
  $ dr claude install --no-plugin        # Install only the project files
  $ dr claude install --reference-only   # Install only reference sheets
  $ dr claude install --skills-only -f   # Force install only skills
  $ dr claude install --commands-only --agents-only  # Install specific components`
    )
    .action(async (options) => {
      const manager = new ClaudeIntegrationManager();

      // Build component filter from flags
      const components: string[] = [];
      if (options.referenceOnly) components.push("reference_sheets");
      if (options.commandsOnly) components.push("commands");
      if (options.agentsOnly) components.push("agents");
      if (options.skillsOnly) components.push("skills");
      if (options.templatesOnly) components.push("templates");

      if (options.pluginOnly && options.plugin === false) {
        throw new CLIError("--plugin-only and --no-plugin cannot be used together", 1);
      }
      if (options.pluginOnly && components.length > 0) {
        throw new CLIError("--plugin-only cannot be combined with component flags", 1);
      }

      try {
        // The plugin is once per user: install it unless asked not to, or when only some project
        // components were asked for
        const wantPlugin = options.plugin !== false && (options.pluginOnly || components.length === 0);
        if (wantPlugin) {
          const outcome = await manager.installPlugin();
          if (options.pluginOnly && (outcome.status === "failed" || outcome.status === "no-claude")) {
            throw new Error("The plugin was not installed");
          }
        }
        if (options.pluginOnly) return;

        if (wantPlugin && !(await findProjectRoot())) {
          console.log("No DR project here, so no project files were installed. Run `dr init`, then `dr claude install --no-plugin`.");
          return;
        }
        await manager.install({
          components: components.length > 0 ? components : undefined,
          force: options.force,
        });
      } catch (error) {
        throw new CLIError(getErrorMessage(error), 1);
      }
    });

  /**
   * Upgrade subcommand
   *
   * Checks for upgrades to installed components and optionally applies them.
   * Supports dry-run mode to preview changes without modifying files.
   */
  claude
    .command("upgrade")
    .description("Upgrade installed Claude Code integration")
    .option("--dry-run", "Preview changes without applying them")
    .option("--no-plugin", "Leave the dr Claude Code plugin as it is")
    .option("-f, --force", "Skip confirmation prompts")
    .addHelpText(
      "after",
      `
A dr plugin installed by dr claude install is refreshed to this dr's copy; one installed from the
GitHub marketplace is updated with claude plugin update dr@documentation-robotics.

Examples:
  $ dr claude upgrade              # Check for upgrades and prompt to apply
  $ dr claude upgrade --dry-run    # Preview what would be upgraded
  $ dr claude upgrade -f           # Force upgrade without prompting`
    )
    .action(async (options) => {
      const manager = new ClaudeIntegrationManager();

      try {
        if (options.plugin !== false && !options.dryRun) {
          await manager.updatePlugin();
        }
        await manager.upgrade({
          dryRun: options.dryRun,
          force: options.force,
        });
      } catch (error) {
        throw new CLIError(getErrorMessage(error), 1);
      }
    });

  /**
   * Remove subcommand
   *
   * Removes installed Claude integration files
   * Supports component-specific removal via flags
   */
  claude
    .command("remove")
    .description("Remove Claude Code integration files")
    .option("--reference", "Remove only reference sheets")
    .option("--commands", "Remove only commands")
    .option("--agents", "Remove only agents")
    .option("--skills", "Remove only skills")
    .option("--templates", "Remove only templates")
    .option("--plugin", "Uninstall the dr Claude Code plugin that dr claude install added (user-wide)")
    .option("-f, --force", "Skip confirmation prompts")
    .addHelpText(
      "after",
      `
Examples:
  $ dr claude remove               # Remove all components
  $ dr claude remove --reference   # Remove only reference sheets
  $ dr claude remove --skills -f   # Force remove only skills`
    )
    .action(async (options) => {
      const manager = new ClaudeIntegrationManager();

      // Build component filter from flags
      const components: string[] = [];
      if (options.reference) components.push("reference_sheets");
      if (options.commands) components.push("commands");
      if (options.agents) components.push("agents");
      if (options.skills) components.push("skills");
      if (options.templates) components.push("templates");

      try {
        if (options.plugin) {
          await manager.removePlugin();
          if (components.length === 0) return;
        }
        await manager.remove({
          components: components.length > 0 ? components : undefined,
          force: options.force,
        });
      } catch (error) {
        throw new CLIError(getErrorMessage(error), 1);
      }
    });

  /**
   * Status subcommand
   *
   * Displays current installation status, version info, and component details
   */
  claude
    .command("status")
    .description("Show Claude Code integration status")
    .addHelpText(
      "after",
      `
Examples:
  $ dr claude status    # Show installation status and component details`
    )
    .action(async () => {
      const manager = new ClaudeIntegrationManager();

      try {
        await manager.status();
      } catch (error) {
        throw new CLIError(getErrorMessage(error), 1);
      }
    });

  /**
   * List subcommand
   *
   * Lists all available components that can be installed
   */
  claude
    .command("list")
    .description("List available Claude Code components")
    .addHelpText(
      "after",
      `
Examples:
  $ dr claude list    # Show all available components and descriptions`
    )
    .action(async () => {
      const manager = new ClaudeIntegrationManager();

      try {
        await manager.list();
      } catch (error) {
        throw new CLIError(getErrorMessage(error), 1);
      }
    });
}
