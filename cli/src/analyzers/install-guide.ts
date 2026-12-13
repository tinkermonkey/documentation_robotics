/**
 * How to get the code analyzer: the one install command and the minimum version DR needs,
 * kept in one place so `dr analyzer discover`, `dr analyzer status` and the `codebase_index`
 * error say the same thing.
 */

/** The npm package that ships codebase-memory-mcp (DeusData). */
export const ANALYZER_NPM_PACKAGE = "codebase-memory-mcp";

/** The oldest codebase-memory-mcp DR works with (its `detect_changes` response shape). */
export const ANALYZER_MIN_VERSION = "0.13.0";

/** The one command that installs it. */
export const ANALYZER_INSTALL_COMMAND = `npm install -g ${ANALYZER_NPM_PACKAGE}`;

/** The command with the minimum version, to finish a sentence: "To install: <this>". */
export const ANALYZER_INSTALL_STEP = `${ANALYZER_INSTALL_COMMAND} (${ANALYZER_MIN_VERSION} or later)`;

/** The install line for a message or a hint. */
export function analyzerInstallGuide(): string {
  return `Install codebase-memory-mcp with: ${ANALYZER_INSTALL_STEP}`;
}
