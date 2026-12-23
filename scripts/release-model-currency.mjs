/**
 * Release model currency (#2229): are the DR models released alongside the CLI on the versions being released?
 *
 * A model's manifest says which spec it follows (`spec_version`). Release prep never bumps it by hand, so a model left on
 * the previous spec is only noticed after the release (as with #1597). `scripts/release-versions.ts` reads this repo's
 * model and the viewer's (through `gh api`, so no sibling clone is needed) and turns a mismatch into a failing row that
 * names the manifest, the version it has and the one it needs.
 *
 * The manifest's `cli_version` is not compared (#2505): it only records which CLI last wrote the model, so it is always
 * behind a release that didn't change the model, and no release could pass without inventing a change to stamp it.
 *
 * This module is the pure part: reading a manifest's spec version and comparing it, with no git, network or disk.
 */

/** The top-level `spec_version` of a model manifest's YAML text (undefined when absent). */
export function manifestVersions(text) {
  return {
    spec_version: new RegExp(
      `^spec_version:[ \\t]*["']?([^"'\\s#]+)["']?[ \\t]*(?:#.*)?\\r?$`,
      "m"
    ).exec(text ?? "")?.[1]
  };
}

/**
 * How to bring a model that is behind onto the spec. The manifest is never edited by hand: `dr upgrade` moves
 * `spec_version`, so the release's own build has to be the one that writes it.
 */
export const HINT =
  "run `node <this repo>/cli/dist/cli.js upgrade --model-only --yes` from that model's checkout, with this repo's release build (`npm run build` in cli/), and commit the manifest; don't edit it by hand";

/**
 * The row for one model: its manifest's spec_version against the spec being released. `model` names it for the row
 * ("DR model", "viewer model"); `manifest` is where it was read from; `text` is the manifest's YAML, or undefined when it
 * could not be read (a row that fails and says so).
 */
export function modelCurrencyRows({ model, manifest, text, spec, readFix }) {
  if (text === undefined) {
    return [
      {
        location: `${model}: ${manifest}`,
        found: "(could not read)",
        ok: false,
        fix:
          readFix ??
          `read ${manifest} and compare its spec_version with ${spec}`
      }
    ];
  }
  const found = manifestVersions(text).spec_version;
  return [
    {
      location: `${model}: ${manifest} (spec_version)`,
      found: found ?? "(missing)",
      ok: found === spec,
      fix: `the manifest has ${found ?? "no spec_version"} and the release needs ${spec}: ${HINT}`
    }
  ];
}
