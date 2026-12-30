/**
 * The versions on the overview site (site/index.html) are the published ones (#2825). The page keeps
 * placeholders ({{cli}}, {{spec}}, {{viewer}}), and the Pages workflow fills them at deploy from the latest
 * published GitHub releases. Merging a release pull request changes no version the site shows; publishing
 * the release does.
 *
 * Usage (from the repo root; needs `gh`, signed in or with GH_TOKEN):
 *   node scripts/site-versions.mjs fill site/index.html <out.html>   write the page with the published versions
 *   node scripts/site-versions.mjs check-live                        check the live page shows them
 *
 * Both exit 1 when a version can't be looked up. `fill` then writes nothing, so the deploy stops and the
 * site keeps what it showed: it never shows an empty version.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const REPO = "tinkermonkey/documentation_robotics";
export const LIVE_URL =
  "https://tinkermonkey.github.io/documentation_robotics/";
const VIEWER_SCRIPT = "cli/scripts/download-viewer.sh";
const VERSION = /^\d+\.\d+\.\d+$/;

export const KINDS = /** @type {const} */ (["cli", "spec", "viewer"]);

/** Every place the page names a version: <span data-version="kind"> and the release links by tag. */
export const SITE_VERSION = (kind) =>
  new RegExp(`data-version="${kind}">([^<]*)<`, "g");
export const SITE_RELEASE = {
  cli: /documentation_robotics\/releases\/tag\/cli-v([^"]*)"/g,
  spec: /documentation_robotics\/releases\/tag\/spec-v([^"]*)"/g,
  viewer: /documentation_robotics_viewer\/releases\/tag\/v([^"]*)"/g
};

export const placeholder = (kind) => `{{${kind}}}`;

/** The distinct versions the page names for one kind, in its spans and its release links. */
export function siteVersions(html, kind) {
  const found = [SITE_VERSION(kind), SITE_RELEASE[kind]].flatMap((pattern) =>
    [...html.matchAll(pattern)].map((match) => match[1])
  );
  return [...new Set(found)];
}

/**
 * The page with the published versions in its placeholders. Throws when a version is missing, the page
 * names one in writing (it would go stale) or a placeholder is left over.
 */
export function fillSite(html, versions) {
  let filled = html;
  for (const kind of KINDS) {
    const version = versions[kind];
    if (!VERSION.test(version ?? ""))
      throw new Error(`no published ${kind} version: got "${version ?? ""}"`);
    const written = siteVersions(html, kind).filter(
      (v) => v !== placeholder(kind)
    );
    if (written.length > 0)
      throw new Error(
        `the page names a ${kind} version in writing (${written.join(", ")}): put ${placeholder(kind)}`
      );
    if (!html.includes(placeholder(kind)))
      throw new Error(`the page has no ${placeholder(kind)} placeholder`);
    filled = filled.replaceAll(placeholder(kind), version);
  }
  const left = filled.match(/\{\{[^}]*\}\}/);
  if (left) throw new Error(`unknown placeholder ${left[0]} left in the page`);
  return filled;
}

/** The highest `<prefix>X.Y.Z` among release tags, as X.Y.Z; undefined when there is none. */
export function latestVersion(tags, prefix) {
  const parts = (v) => v.split(".").map(Number);
  return tags
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => tag.slice(prefix.length))
    .filter((version) => VERSION.test(version))
    .sort((a, b) => {
      const [x, y] = [parts(a), parts(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    })
    .at(-1);
}

function gh(args) {
  return execFileSync("gh", args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

/** The viewer version download-viewer.sh pins, as X.Y.Z; undefined when the site couldn't read it. */
export const viewerPin = (script) =>
  script.match(/^VIEWER_VERSION="(\d+\.\d+\.\d+)"/m)?.[1];

/**
 * The versions published now: the latest CLI and spec releases (not drafts or prereleases) and the viewer
 * that CLI release bundles (VIEWER_VERSION at its tag). Throws when one can't be read.
 */
export function publishedVersions(run = gh) {
  const tags = run([
    "api",
    "--paginate",
    `repos/${REPO}/releases?per_page=100`,
    "--jq",
    ".[] | select((.draft or .prerelease) | not) | .tag_name"
  ]).split("\n");
  const cli = latestVersion(tags, "cli-v");
  const spec = latestVersion(tags, "spec-v");
  if (!cli || !spec)
    throw new Error(`no published ${cli ? "spec" : "cli"} release found`);
  const script = run([
    "api",
    `repos/${REPO}/contents/${VIEWER_SCRIPT}?ref=cli-v${cli}`,
    "-H",
    "Accept: application/vnd.github.raw+json"
  ]);
  const viewer = viewerPin(script);
  if (!viewer)
    throw new Error(`no VIEWER_VERSION in ${VIEWER_SCRIPT} at cli-v${cli}`);
  return { cli, spec, viewer };
}

/** What the live page shows that differs from what is published, one line per kind. */
export function liveSiteProblems(html, versions) {
  return KINDS.flatMap((kind) => {
    const shown = siteVersions(html, kind);
    return shown.length === 1 && shown[0] === versions[kind]
      ? []
      : [
          `${kind}: shows ${shown.join(", ") || "none"}, published is ${versions[kind]}`
        ];
  });
}

const describe = (versions) =>
  KINDS.map((kind) => `${kind} ${versions[kind]}`).join(", ");

async function main([command, ...args]) {
  if (command === "fill" && args.length === 2) {
    const versions = publishedVersions();
    writeFileSync(args[1], fillSite(readFileSync(args[0], "utf-8"), versions));
    console.log(`Filled ${args[1]} with ${describe(versions)}.`);
  } else if (command === "check-live" && args.length === 0) {
    const versions = publishedVersions();
    const response = await fetch(LIVE_URL);
    if (!response.ok)
      throw new Error(`${LIVE_URL} answered ${response.status}`);
    const problems = liveSiteProblems(await response.text(), versions);
    if (problems.length > 0)
      throw new Error(
        `the live site is behind (${problems.join("; ")}). GitHub Pages caches the page for 10 minutes; ` +
          "if it is still behind after that, run `gh workflow run pages.yml`"
      );
    console.log(`The live site shows ${describe(versions)}.`);
  } else {
    throw new Error("usage: site-versions.mjs fill <in> <out> | check-live");
  }
}

// Run as a script, not imported. Node gives import.meta.url the real path, so compare with that.
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      `site-versions: ${error.message}${error.stderr ? `\n${error.stderr}` : ""}`
    );
    process.exit(1);
  });
}
