/**
 * Release model currency (#2229): are the DR models released alongside the CLI on the versions being released?
 *
 * A model's manifest says which CLI last wrote it (`cli_version`) and which spec it follows (`spec_version`). Release prep
 * never bumps either by hand, so a model left on the previous release is only noticed after the release (as with #1597).
 * `scripts/release-versions.ts` reads this repo's model and the viewer's (through `gh api`, so no sibling clone is needed)
 * and turns each mismatch into a failing row that names the manifest, the version it has and the one it needs.
 *
 * This module is the pure part: reading a manifest's two versions and comparing them, with no git, network or disk.
 */

/** The top-level `cli_version` and `spec_version` of a model manifest's YAML text (each undefined when absent). */
export function manifestVersions(text) {
  const read = (key) =>
    new RegExp(
      `^${key}:[ \\t]*["']?([^"'\\s#]+)["']?[ \\t]*(?:#.*)?\\r?$`,
      "m"
    ).exec(text ?? "")?.[1];
  return {
    cli_version: read("cli_version"),
    spec_version: read("spec_version")
  };
}

/**
 * How to bring a model that is behind onto the release. The manifest is never edited by hand: the dr that writes the model
 * stamps `cli_version` (a landed changeset, as a reconcile with the release's build does) and `dr upgrade` moves
 * `spec_version`, so the release's own build has to be the one that writes it.
 */
export const HINTS = {
  cli_version:
    "land a real model change with this release's CLI build (build this repo's cli/ with `npm run build`, run the dr MCP server from that checkout as `node <this repo>/cli/dist/cli.js mcp` against that model, and land the change, a /dr-extract reconcile being the usual one; the landing stamps the manifest) and commit the manifest in that model's own repository. If the model has nothing to change, say so to the maintainer: don't invent a change to stamp it, and don't edit the manifest by hand",
  spec_version:
    "run `node <this repo>/cli/dist/cli.js upgrade --model-only --yes` from that model's checkout, with this repo's release build (`npm run build` in cli/), and commit the manifest; don't edit it by hand"
};

/**
 * The rows for one model: its manifest's cli_version against the CLI being released and its spec_version against the spec.
 * `model` names it for the row ("DR model", "viewer model"); `manifest` is where it was read from; `text` is the manifest's
 * YAML, or undefined when it could not be read (a row that fails and says so).
 */
export function modelCurrencyRows({
  model,
  manifest,
  text,
  cli,
  spec,
  readFix
}) {
  if (text === undefined) {
    return [
      {
        location: `${model}: ${manifest}`,
        found: "(could not read)",
        ok: false,
        fix:
          readFix ??
          `read ${manifest} and compare its cli_version and spec_version with ${cli} and ${spec}`
      }
    ];
  }
  const found = manifestVersions(text);
  return [
    ["cli_version", cli],
    ["spec_version", spec]
  ].map(([key, needed]) => ({
    location: `${model}: ${manifest} (${key})`,
    found: found[key] ?? "(missing)",
    ok: found[key] === needed,
    fix: `the manifest has ${found[key] ?? "no " + key} and the release needs ${needed}: ${HINTS[key]}`
  }));
}
