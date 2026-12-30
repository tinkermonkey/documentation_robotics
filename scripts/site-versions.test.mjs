// Run: node --test scripts/site-versions.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  KINDS,
  fillSite,
  latestVersion,
  liveSiteProblems,
  placeholder,
  publishedVersions,
  siteVersions,
  viewerPin
} from "./site-versions.mjs";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const site = readFileSync(path("../site/index.html"), "utf-8");
const versions = { cli: "1.2.3", spec: "4.5.6", viewer: "7.8.9" };

test("the site names no version in writing: every span and release link is a placeholder (#2825)", () => {
  for (const kind of KINDS)
    assert.deepEqual(siteVersions(site, kind), [placeholder(kind)], kind);
});

test("filling the site puts the published versions in every span and release link", () => {
  const filled = fillSite(site, versions);
  for (const kind of KINDS)
    assert.deepEqual(siteVersions(filled, kind), [versions[kind]], kind);
  assert.doesNotMatch(filled, /\{\{/);
  assert.match(filled, /releases\/tag\/cli-v1\.2\.3"/);
});

test("filling fails on a missing version, a written one or an unknown placeholder, never showing an empty one", () => {
  assert.throws(
    () => fillSite(site, { ...versions, cli: "" }),
    /no published cli/
  );
  assert.throws(
    () => fillSite(site, { ...versions, viewer: undefined }),
    /no published viewer/
  );
  assert.throws(
    () => fillSite(`${site}<span data-version="spec">0.1.0</span>`, versions),
    /in writing \(0\.1\.0\)/
  );
  assert.throws(
    () => fillSite(`${site}{{clj}}`, versions),
    /unknown placeholder \{\{clj\}\}/
  );
});

test("the latest version is the highest by number, of its own prefix, releases only", () => {
  const tags = [
    "cli-v0.9.0",
    "cli-v0.10.0",
    "cli-v0.11.0-rc.1",
    "spec-v0.21.0",
    "v9.0.0",
    ""
  ];
  assert.equal(latestVersion(tags, "cli-v"), "0.10.0");
  assert.equal(latestVersion(tags, "spec-v"), "0.21.0");
  assert.equal(latestVersion([], "cli-v"), undefined);
});

const answers = (tags, script) => (args) =>
  args.includes("--paginate") ? tags : script;

test("the published viewer is the one the latest CLI release bundles", () => {
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    return answers(
      "cli-v0.3.0\nspec-v0.2.0\n",
      'VIEWER_VERSION="0.4.0"\n'
    )(args);
  };
  assert.deepEqual(publishedVersions(run), {
    cli: "0.3.0",
    spec: "0.2.0",
    viewer: "0.4.0"
  });
  assert.match(calls[1], /download-viewer\.sh\?ref=cli-v0\.3\.0/);
});

test("a release or viewer version that can't be read is an error", () => {
  assert.throws(
    () => publishedVersions(answers("spec-v0.2.0\n", "")),
    /no published cli/
  );
  assert.throws(
    () => publishedVersions(answers("cli-v0.3.0\n", "")),
    /no published spec/
  );
  assert.throws(
    () => publishedVersions(answers("cli-v0.3.0\nspec-v0.2.0\n", "no pin")),
    /no VIEWER_VERSION/
  );
});

test("this checkout's viewer pin is one the site deploy can read", () => {
  assert.match(
    viewerPin(
      readFileSync(path("../cli/scripts/download-viewer.sh"), "utf-8")
    ) ?? "",
    /^\d+\.\d+\.\d+$/
  );
  assert.equal(viewerPin('VIEWER_VERSION="${PIN:-1.2.3}"'), undefined);
  assert.equal(
    viewerPin('# VIEWER_VERSION="0.1.0"\nVIEWER_VERSION="0.2.0"\n'),
    "0.2.0"
  );
});

test("the Pages workflow fills the page, and deploys again after the Release workflow", () => {
  // Without the comment lines, so a step or trigger that is commented out doesn't count.
  const pages = readFileSync(path("../.github/workflows/pages.yml"), "utf-8")
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const release = readFileSync(
    path("../.github/workflows/release.yml"),
    "utf-8"
  );
  const name = release.match(/^name: (.+?)\s*$/m)?.[1];
  assert.match(
    pages,
    new RegExp(`workflow_run:\\n\\s+workflows: \\[${name}\\]`)
  );
  assert.match(
    pages,
    /^\s+node scripts\/site-versions\.mjs fill site\/index\.html _site\/index\.html$/m
  );
  // Nothing else copies from site/: it would put the placeholders back over the filled page.
  assert.deepEqual(
    pages.match(/^\s*cp .*\bsite\/.*$/gm)?.map((line) => line.trim()),
    ["cp -r site/assets _site/"]
  );
});

test("the live check finds a stale version", () => {
  const live = fillSite(site, versions);
  assert.deepEqual(liveSiteProblems(live, versions), []);
  assert.deepEqual(liveSiteProblems(live, { ...versions, cli: "1.3.0" }), [
    "cli: shows 1.2.3, published is 1.3.0"
  ]);
});

test(
  "when the lookup fails, fill exits 1 and writes no page",
  { skip: process.platform === "win32" },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "site-versions-"));
    writeFileSync(join(dir, "gh"), "#!/bin/sh\necho 'HTTP 502' >&2\nexit 1\n");
    chmodSync(join(dir, "gh"), 0o755);
    const out = join(dir, "out.html");
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            path("./site-versions.mjs"),
            "fill",
            path("../site/index.html"),
            out
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}${delimiter}${process.env.PATH}`
            },
            stdio: "pipe"
          }
        ),
      (error) => error.status === 1 && /HTTP 502/.test(String(error.stderr))
    );
    assert.equal(existsSync(out), false);
  }
);
